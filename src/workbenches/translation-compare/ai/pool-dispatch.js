const { MODEL_RESPONSE_TIMEOUT_MS } = require("../../../ai/llm-client");
const { createStageDispatch } = require("./stage-dispatch");
const { normalizePresetPool } = require("./preset-pool");
const { classifyAiError } = require("./error-kinds");
const { formatDuration } = require("./circuit-breaker");

const POOL_STAGES = Object.freeze(["stage1", "stage2", "stage3"]);
const MAX_POOL_ROW_ATTEMPTS = 3;

const TIMEOUT_SCHEDULING_POLICY = Object.freeze({
  maxTimeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
  minPeerSamples: 2,
  minSelfSamples: 8,
  recentWindowSize: 8,
  ewmaAlpha: 0.35,
  slowRatioThreshold: 2.5,
  slowAbsoluteFloorMs: 20000,
  slowConcurrencyRatioThreshold: 3.0,
  stageFactors: Object.freeze({ stage1: 1.0, stage2: 1.2, stage3: 1.35 }),
  peerLoopMultiplier: 4.0,
  peerLoopTimeoutMultiplier: 3.0,
  peerLoopFloorMs: Object.freeze({ stage1: 45000, stage2: 60000, stage3: 60000 }),
  peerLoopTightFloorMs: Object.freeze({ stage1: 30000, stage2: 45000, stage3: 45000 }),
  peerNormalMultiplier: 6.0,
  peerNormalFloorMs: 90000,
  selfMultiplier: 5.0,
  selfFloorMs: 90000,
  coldStartFailoverMs: 90000,
  timeoutCooldownsMs: Object.freeze([15000, 30000, 60000, 120000]),
  adaptiveBreakerStreak: 5,
  tailGuardRatio: 0.85,
  fastTimeoutRetryDelayMs: 200,
  sameSpeedTolerance: 0.15,
});

function scaleDuration(ms, scale) {
  return Math.max(1, Math.round(ms * scale));
}

function resolveTimeoutPolicy(overrides = {}, scale = 1) {
  const factor = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1;
  const base = TIMEOUT_SCHEDULING_POLICY;
  const scaleStageMap = (source) => Object.freeze(Object.fromEntries(
    Object.entries(source).map(([key, value]) => [key, scaleDuration(value, factor)]),
  ));
  const merged = {
    ...base,
    maxTimeoutMs: scaleDuration(base.maxTimeoutMs, factor),
    slowAbsoluteFloorMs: scaleDuration(base.slowAbsoluteFloorMs, factor),
    peerLoopFloorMs: scaleStageMap(base.peerLoopFloorMs),
    peerLoopTightFloorMs: scaleStageMap(base.peerLoopTightFloorMs),
    peerNormalFloorMs: scaleDuration(base.peerNormalFloorMs, factor),
    selfFloorMs: scaleDuration(base.selfFloorMs, factor),
    coldStartFailoverMs: scaleDuration(base.coldStartFailoverMs, factor),
    timeoutCooldownsMs: Object.freeze(base.timeoutCooldownsMs.map((ms) => scaleDuration(ms, factor))),
    fastTimeoutRetryDelayMs: scaleDuration(base.fastTimeoutRetryDelayMs, factor),
    ...overrides,
  };
  return Object.freeze({
    ...merged,
    stageFactors: Object.freeze({ ...base.stageFactors, ...(overrides.stageFactors || {}) }),
    peerLoopFloorMs: Object.freeze({ ...merged.peerLoopFloorMs, ...(overrides.peerLoopFloorMs || {}) }),
    peerLoopTightFloorMs: Object.freeze({ ...merged.peerLoopTightFloorMs, ...(overrides.peerLoopTightFloorMs || {}) }),
    timeoutCooldownsMs: Object.freeze([...(overrides.timeoutCooldownsMs || merged.timeoutCooldownsMs)]),
  });
}

function normalizePoolPreset(preset) {
  const stages = Array.isArray(preset.stages)
    ? POOL_STAGES.filter((stage) => preset.stages.includes(stage)) : [...POOL_STAGES];
  const stagePriorities = Object.fromEntries(POOL_STAGES.map((stage) => {
    const value = Number(preset.stagePriorities?.[stage]);
    return [stage, Number.isFinite(value) ? Math.max(0, Math.min(9, Math.round(value))) : 0];
  }));
  return { ...preset, stages, stagePriorities };
}

function createPoolDispatch({
  presets = [], priorityEnabled = false, mode = "normal", policy,
  timeoutPolicy = {}, timeoutScale = 1,
  now = Date.now, timers = { setTimeout, clearTimeout }, wake = () => {},
} = {}) {
  const tp = resolveTimeoutPolicy(timeoutPolicy, timeoutScale);
  const current = new Map();
  const owned = new Set();
  const pending = [];
  const requests = new Map();
  const activeCalls = new Map();
  const refusals = new Map();
  const coldStartFailoverRows = new Set();
  const stageTurns = Object.fromEntries(POOL_STAGES.map((stage) => [stage, 0]));
  let turn = 0;
  let presetCursor = 0;
  let sequence = 0;
  let disposed = false;
  let wakeTimer = null;
  let wakeAt = 0;
  let watchdogTimer = null;
  let watchdogAt = 0;

  const indexOf = (item) => item?.row?.index ?? item?.index;
  const keyOf = (stage, item) => `${stage}:${indexOf(item)}`;
  const sizeOf = (item) => {
    const row = item.row || item;
    return [row.jp, row.cn, row.tw, item.targetText, item.counterpartText]
      .reduce((sum, value) => sum + String(value || "").length, 0);
  };
  const statsOf = (generation) => generation.dispatch.snapshot({ includeIdleWait: true });
  const emptyLatency = () => ({ latencyTotalMs: 0, latencySamples: 0 });
  const latencyOutcomes = new Set(["success", "failure", "fatal", "not-limited", "rate-limit", "refusal"]);
  const average = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
  const clampTimeout = (value, floor, ceil) => Math.max(floor, Math.min(ceil, value));
  const attemptOf = (generation, entry) => {
    const key = keyOf(entry.stageKey, entry.item);
    return { count: generation.attempts.get(key) || 0, refused: refusals.get(generation.preset.presetId)?.has(key) || false };
  };

  function eligible(generation, entry, state = statsOf(generation)) {
    if (generation.retired || !generation.preset.stages.includes(entry.stageKey)) return false;
    const attempt = attemptOf(generation, entry);
    return !state.breakerBroken && !attempt?.refused && (attempt?.count || 0) < MAX_POOL_ROW_ATTEMPTS;
  }

  function add(preset) {
    const generation = {
      preset, retired: false, attempts: new Map(),
      profile: { timeouts: 0, rateLimits: 0, refusals: 0, successes: 0, failures: 0, latencyMs: 0, characters: 0 },
      latency: emptyLatency(),
      stageLatency: Object.fromEntries(POOL_STAGES.map((stage) => [stage, emptyLatency()])),
      recentLatencies: [],
      recentStageLatencies: Object.fromEntries(POOL_STAGES.map((stage) => [stage, []])),
      ewmaLatencyMs: null,
      stageEwmaLatencyMs: Object.fromEntries(POOL_STAGES.map((stage) => [stage, null])),
      consecutiveTimeouts: 0,
      timeoutCooldownUntil: 0,
      timeoutConcurrencyCap: null,
      dispatch: createStageDispatch({
        stageKey: "pool", label: `预设池·${preset.name}`, presets: [preset], fallbackConfig: preset,
        policy, now, timers, wake, retryKeyOf: (entry) => keyOf(entry.stageKey, entry.item),
      }),
    };
    current.set(preset.presetId, generation);
    owned.add(generation);
  }

  function recordLatencySample(generation, stageKey, elapsed) {
    const sample = Math.max(1, Number(elapsed) || 0);
    const update = (list, prevEwma) => {
      list.push(sample);
      if (list.length > tp.recentWindowSize) list.splice(0, list.length - tp.recentWindowSize);
      return prevEwma == null ? sample : (tp.ewmaAlpha * sample + (1 - tp.ewmaAlpha) * prevEwma);
    };
    generation.ewmaLatencyMs = update(generation.recentLatencies, generation.ewmaLatencyMs);
    if (stageKey && generation.recentStageLatencies[stageKey]) {
      generation.stageEwmaLatencyMs[stageKey] = update(generation.recentStageLatencies[stageKey], generation.stageEwmaLatencyMs[stageKey]);
    }
  }

  function observedLatencyMs(generation, stageKey = null) {
    if (stageKey && generation.recentStageLatencies[stageKey]?.length >= 2) {
      return Math.max(generation.stageEwmaLatencyMs[stageKey] || 0, average(generation.recentStageLatencies[stageKey]) || 0);
    }
    if (generation.recentLatencies.length >= 1) {
      return Math.max(generation.ewmaLatencyMs || 0, average(generation.recentLatencies) || 0);
    }
    return null;
  }

  function liveInFlightElapsedMs(generation, timestamp) {
    let maxElapsed = 0;
    for (const call of activeCalls.values()) {
      if (call.record.generation !== generation || call.triggered) continue;
      maxElapsed = Math.max(maxElapsed, Math.max(0, timestamp - call.startedAt));
    }
    if (maxElapsed > 0) return maxElapsed;
    for (const record of requests.values()) {
      if (record.generation !== generation) continue;
      maxElapsed = Math.max(maxElapsed, Math.max(0, timestamp - record.startedAt));
    }
    return maxElapsed;
  }

  function effectiveLatencyMs(generation, stageKey, timestamp) {
    const observed = observedLatencyMs(generation, stageKey);
    const live = liveInFlightElapsedMs(generation, timestamp);
    if (live >= tp.slowAbsoluteFloorMs && live > (observed || 0)) return live;
    return observed;
  }

  function hasHealthyAlternative(generation, stageKey = null) {
    for (const other of current.values()) {
      if (other === generation || other.retired) continue;
      const otherState = statsOf(other);
      if (otherState.breakerBroken) continue;
      if (stageKey) {
        if (other.preset.stages.includes(stageKey)) return true;
      } else if (other.preset.stages.some((stage) => generation.preset.stages.includes(stage))) {
        return true;
      }
    }
    return false;
  }

  function effectiveTimeoutCooldownUntil(generation, timestamp, stageKey = null) {
    if (generation.timeoutCooldownUntil <= timestamp) return 0;
    return hasHealthyAlternative(generation, stageKey) ? generation.timeoutCooldownUntil : 0;
  }

  function peerSampleInfo(other, stageKey, timestamp) {
    const stageSamples = stageKey ? (other.recentStageLatencies[stageKey]?.length || 0) : 0;
    const totalSamples = other.recentLatencies.length;
    if (stageSamples < tp.minPeerSamples && totalSamples < tp.minPeerSamples) return null;
    const latencyMs = effectiveLatencyMs(other, stageKey, timestamp);
    if (latencyMs == null) return null;
    return { latencyMs, fromStageSamples: stageSamples >= tp.minPeerSamples };
  }

  function peerBaselineFor(stageKey, excludeGeneration, entry, timestamp) {
    let fastest = null;
    for (const other of current.values()) {
      if (other === excludeGeneration || other.retired || other.consecutiveTimeouts > 0) continue;
      const otherState = statsOf(other);
      if (otherState.breakerBroken) continue;
      if (entry ? !eligible(other, entry, otherState) : !other.preset.stages.includes(stageKey)) continue;
      const info = peerSampleInfo(other, stageKey, timestamp);
      if (!info) continue;
      if (!fastest || info.latencyMs < fastest.fastestMs) {
        fastest = {
          fastestMs: info.latencyMs,
          fromStageSamples: info.fromStageSamples,
          fastestPresetName: other.preset.name,
        };
      }
    }
    return fastest;
  }

  function effectiveQuotaOf(generation, state, timestamp) {
    if (state.breakerBroken) return 0;
    const base = Math.max(1, state.concurrency);
    if (!hasHealthyAlternative(generation)) return base;
    let quota = generation.timeoutConcurrencyCap != null
      ? Math.min(base, Math.max(1, generation.timeoutConcurrencyCap))
      : base;
    for (const stageKey of generation.preset.stages) {
      const genLatency = effectiveLatencyMs(generation, stageKey, timestamp);
      if (genLatency == null || genLatency < tp.slowAbsoluteFloorMs) continue;
      const peer = peerBaselineFor(stageKey, generation, null, timestamp);
      if (!peer || !peer.fastestMs) continue;
      const ratio = genLatency / peer.fastestMs;
      if (ratio >= tp.slowConcurrencyRatioThreshold) {
        const divisor = Math.min(4, Math.floor(ratio));
        if (divisor >= 2) quota = Math.min(quota, Math.max(1, Math.floor(base / divisor)));
      }
    }
    return Math.max(1, quota);
  }

  function cleanup(generation) {
    if (!generation.retired || statsOf(generation).inFlight) return;
    generation.dispatch.dispose();
    owned.delete(generation);
  }

  function cancelWatchdog() {
    if (watchdogTimer != null) timers.clearTimeout(watchdogTimer);
    watchdogTimer = null;
    watchdogAt = 0;
  }

  function cancelWakeups() {
    if (wakeTimer != null) timers.clearTimeout(wakeTimer);
    wakeTimer = null;
    wakeAt = 0;
    cancelWatchdog();
    for (const generation of owned) generation.dispatch.cancelWakeups();
  }

  function scheduleWake(timestamp) {
    if (disposed || !timestamp || (wakeTimer != null && wakeAt <= timestamp)) return;
    if (wakeTimer != null) timers.clearTimeout(wakeTimer);
    wakeAt = timestamp;
    wakeTimer = timers.setTimeout(() => {
      wakeTimer = null;
      wakeAt = 0;
      if (!disposed) wake();
    }, Math.max(10, timestamp - now()));
  }

  function scheduleWatchdog(timestamp) {
    if (disposed || !timestamp || (watchdogTimer != null && watchdogAt <= timestamp)) return;
    if (watchdogTimer != null) timers.clearTimeout(watchdogTimer);
    watchdogAt = timestamp;
    watchdogTimer = timers.setTimeout(() => {
      watchdogTimer = null;
      watchdogAt = 0;
      if (!disposed) evaluateInFlightTimeouts();
    }, Math.max(10, timestamp - now()));
  }

  function computeTimeout(request, timestamp = now()) {
    const fallback = { timeoutMs: tp.maxTimeoutMs, reason: "default", referenceMs: null, referencePresetName: "" };
    const record = requests.get(request);
    if (!record) return fallback;
    const { generation, entry } = record;
    const stageKey = entry.stageKey;
    const rowKey = keyOf(stageKey, entry.item);
    let best = fallback;

    const peer = peerBaselineFor(stageKey, generation, entry, timestamp);
    if (peer) {
      const stageFactor = peer.fromStageSamples ? 1.0 : (tp.stageFactors[stageKey] || 1.0);
      let ms;
      if (mode === "loop") {
        const tight = generation.consecutiveTimeouts > 0;
        const mult = tight ? tp.peerLoopTimeoutMultiplier : tp.peerLoopMultiplier;
        const floor = (tight ? tp.peerLoopTightFloorMs : tp.peerLoopFloorMs)[stageKey] || tp.peerLoopFloorMs.stage1;
        ms = clampTimeout(Math.round(peer.fastestMs * mult * stageFactor), floor, tp.maxTimeoutMs);
      } else {
        ms = clampTimeout(Math.round(peer.fastestMs * tp.peerNormalMultiplier * stageFactor), tp.peerNormalFloorMs, tp.maxTimeoutMs);
      }
      if (ms < best.timeoutMs) {
        best = {
          timeoutMs: ms,
          reason: "peer_baseline",
          referenceMs: Math.round(peer.fastestMs),
          referencePresetName: peer.fastestPresetName,
        };
      }
    }

    if (mode === "loop" && best.reason === "default" && !coldStartFailoverRows.has(rowKey)) {
      let idlePeer = null;
      for (const other of current.values()) {
        if (other === generation || other.retired) continue;
        const otherState = statsOf(other);
        if (otherState.breakerBroken || !eligible(other, entry, otherState)) continue;
        if (attemptOf(other, entry).count > 0) continue;
        if (otherState.inFlight >= effectiveQuotaOf(other, otherState, timestamp)) continue;
        const waitUntil = Math.max(otherState.retryAt || 0, effectiveTimeoutCooldownUntil(other, timestamp, stageKey));
        if (waitUntil > timestamp) continue;
        idlePeer = other;
        break;
      }
      if (idlePeer && tp.coldStartFailoverMs < best.timeoutMs) {
        best = {
          timeoutMs: tp.coldStartFailoverMs,
          reason: "cold_start_failover",
          referenceMs: null,
          referencePresetName: idlePeer.preset.name,
        };
      }
    }

    if (!coldStartFailoverRows.has(rowKey) && generation.profile.successes >= tp.minSelfSamples) {
      const selfMs = observedLatencyMs(generation, stageKey);
      if (selfMs != null) {
        const hasStageSelf = (generation.recentStageLatencies[stageKey]?.length || 0) >= 2;
        const stageFactor = hasStageSelf ? 1.0 : (tp.stageFactors[stageKey] || 1.0);
        const ms = clampTimeout(Math.round(selfMs * tp.selfMultiplier * stageFactor), tp.selfFloorMs, tp.maxTimeoutMs);
        if (ms < best.timeoutMs) {
          best = {
            timeoutMs: ms,
            reason: "self_baseline",
            referenceMs: Math.round(selfMs),
            referencePresetName: generation.preset.name,
          };
        }
      }
    }

    return best;
  }

  function evaluateInFlightTimeouts() {
    if (disposed || !activeCalls.size) {
      cancelWatchdog();
      return;
    }
    const timestamp = now();
    let earliestDeadline = 0;
    for (const [request, call] of [...activeCalls]) {
      if (call.triggered) continue;
      const budget = computeTimeout(request, timestamp);
      if (budget.reason === "default") continue;
      const elapsed = Math.max(0, timestamp - call.startedAt);
      if (elapsed >= budget.timeoutMs) {
        call.triggered = true;
        const { generation, entry } = call.record;
        if (budget.reason === "cold_start_failover") {
          coldStartFailoverRows.add(keyOf(entry.stageKey, entry.item));
        }
        call.abort({
          ...budget,
          elapsedMs: elapsed,
          presetId: generation.preset.presetId,
          presetName: generation.preset.name,
          stageKey: entry.stageKey,
          rowIndex: entry.index,
        });
      } else {
        const deadline = call.startedAt + budget.timeoutMs;
        if (!earliestDeadline || deadline < earliestDeadline) earliestDeadline = deadline;
      }
    }
    if (earliestDeadline) {
      if (watchdogTimer != null && watchdogAt > earliestDeadline) cancelWatchdog();
      scheduleWatchdog(earliestDeadline);
    } else {
      cancelWatchdog();
    }
  }

  function attachCall(request, { startedAt = now(), abort } = {}) {
    const record = requests.get(request);
    if (!record || disposed || typeof abort !== "function") return false;
    activeCalls.set(request, { record, startedAt, abort, triggered: false });
    evaluateInFlightTimeouts();
    return true;
  }

  function detachCall(request) {
    if (!activeCalls.delete(request)) return false;
    if (!activeCalls.size) cancelWatchdog();
    else evaluateInFlightTimeouts();
    return true;
  }

  function enqueue(stageKey, itemOrItems, { front = false } = {}) {
    if (disposed) return;
    const items = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
    const entries = items.filter(Boolean).map((item) => ({ stageKey, item, index: indexOf(item), sequence: sequence++ }));
    if (front) pending.unshift(...entries);
    else pending.push(...entries);
  }

  function candidateFor(generation, isStageEnabled, state) {
    const candidates = pending.filter((entry) => isStageEnabled(entry.stageKey) && eligible(generation, entry, state));
    const counts = Object.fromEntries(POOL_STAGES.map((stage) => [stage, candidates.filter((entry) => entry.stageKey === stage).length]));
    const compare = (a, b) => {
      const priority = priorityEnabled ? generation.preset.stagePriorities[b.stageKey] - generation.preset.stagePriorities[a.stageKey] : 0;
      if (priority) return priority;
      const attempts = (attemptOf(generation, a)?.count || 0) - (attemptOf(generation, b)?.count || 0);
      if (attempts) return attempts;
      if (generation.profile.rateLimits && counts[a.stageKey] !== counts[b.stageKey]) return counts[a.stageKey] - counts[b.stageKey];
      const fair = stageTurns[a.stageKey] - stageTurns[b.stageKey];
      if (fair) return fair;
      if (generation.profile.timeouts) {
        const length = sizeOf(a.item) - sizeOf(b.item);
        if (length) return length;
      }
      return a.sequence - b.sequence;
    };
    return candidates.reduce((best, entry) => !best || compare(entry, best) < 0 ? entry : best, null);
  }

  function shouldHoldForFasterPeers(generation, entry, timestamp) {
    const stageKey = entry.stageKey;
    const genLat = effectiveLatencyMs(generation, stageKey, timestamp);
    const fasterPeers = [];
    for (const other of current.values()) {
      if (other === generation || other.retired || other.consecutiveTimeouts > 0) continue;
      const otherState = statsOf(other);
      if (otherState.breakerBroken || !eligible(other, entry, otherState)) continue;
      const info = peerSampleInfo(other, stageKey, timestamp);
      if (!info) continue;
      const isFaster = generation.consecutiveTimeouts > 0
        ? (genLat == null || info.latencyMs < genLat)
        : (genLat != null && genLat >= tp.slowAbsoluteFloorMs && info.latencyMs * tp.slowRatioThreshold <= genLat);
      if (!isFaster) continue;
      const waitUntil = Math.max(otherState.retryAt || 0, effectiveTimeoutCooldownUntil(other, timestamp, stageKey));
      fasterPeers.push({
        other,
        quota: effectiveQuotaOf(other, otherState, timestamp),
        inFlight: otherState.inFlight,
        latencyMs: info.latencyMs,
        waitUntil,
        waitMs: waitUntil > timestamp ? waitUntil - timestamp : 0,
      });
    }
    if (!fasterPeers.length) return false;
    const activeOrScheduled = fasterPeers.some((peer) => peer.inFlight > 0 || peer.waitUntil > timestamp);
    if (!activeOrScheduled) return false;

    let eligiblePendingCount = 0;
    for (const item of pending) {
      if (fasterPeers.some((peer) => eligible(peer.other, item))) eligiblePendingCount += 1;
    }
    const fastInFlight = fasterPeers.reduce((sum, peer) => sum + peer.inFlight, 0);
    const throughput = fasterPeers.reduce((sum, peer) => sum + peer.quota / Math.max(1, peer.latencyMs), 0);
    const minWait = fasterPeers.some((peer) => peer.inFlight > 0 || peer.waitMs === 0)
      ? 0
      : Math.min(...fasterPeers.map((peer) => peer.waitMs));
    const etaMs = minWait + (eligiblePendingCount + fastInFlight) / Math.max(1e-9, throughput);
    const slowExpectedMs = genLat ?? tp.coldStartFailoverMs;
    if (etaMs >= slowExpectedMs * tp.tailGuardRatio) return false;

    if (fasterPeers.every((peer) => peer.waitUntil > timestamp)) {
      const earliest = Math.min(...fasterPeers.map((peer) => peer.waitUntil));
      scheduleWake(earliest);
    }
    return true;
  }

  function take({ isStageEnabled = () => true } = {}) {
    if (disposed || !pending.length) return null;
    const timestamp = now();
    const generations = [...current.values()];
    const total = generations.length;
    const candidates = [];

    for (let position = 0; position < total; position += 1) {
      const generation = generations[position];
      const state = statsOf(generation);
      if (state.breakerBroken) continue;
      const quota = effectiveQuotaOf(generation, state, timestamp);
      if (state.inFlight >= quota) continue;
      const entry = candidateFor(generation, isStageEnabled, state);
      if (!entry) continue;
      const blockUntil = Math.max(state.retryAt || 0, effectiveTimeoutCooldownUntil(generation, timestamp, entry.stageKey));
      if (blockUntil > timestamp) {
        scheduleWake(blockUntil);
        continue;
      }
      if (state.presets[0]?.breakerState === "half-open" && state.inFlight) continue;
      if (shouldHoldForFasterPeers(generation, entry, timestamp)) continue;
      candidates.push({
        generation,
        position,
        state,
        entry,
        attempts: attemptOf(generation, entry).count,
        latencyMs: effectiveLatencyMs(generation, entry.stageKey, timestamp),
        inFlight: state.inFlight,
        cursorDist: (position - presetCursor + total) % total,
      });
    }

    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      if (a.attempts !== b.attempts) return a.attempts - b.attempts;
      const aTimedOut = a.generation.consecutiveTimeouts > 0 ? 1 : 0;
      const bTimedOut = b.generation.consecutiveTimeouts > 0 ? 1 : 0;
      if (aTimedOut !== bTimedOut) return aTimedOut - bTimedOut;

      const aFreshUntested = a.latencyMs == null && a.inFlight === 0;
      const bFreshUntested = b.latencyMs == null && b.inFlight === 0;
      if (a.latencyMs == null && b.latencyMs == null) return a.cursorDist - b.cursorDist;
      if (aFreshUntested && b.latencyMs != null) return -1;
      if (bFreshUntested && a.latencyMs != null) return 1;
      if (a.latencyMs == null && b.latencyMs != null) return 1;
      if (b.latencyMs == null && a.latencyMs != null) return -1;

      const minLat = Math.max(1, Math.min(a.latencyMs, b.latencyMs));
      if (Math.abs(a.latencyMs - b.latencyMs) / minLat > tp.sameSpeedTolerance) {
        return a.latencyMs - b.latencyMs;
      }
      return a.cursorDist - b.cursorDist;
    });

    for (const chosen of candidates) {
      const { generation, position, entry } = chosen;
      generation.dispatch.enqueue(entry);
      const next = generation.dispatch.take();
      if (!next) {
        generation.dispatch.drainPending();
        continue;
      }
      pending.splice(pending.indexOf(entry), 1);
      entry.item.presetId = generation.preset.presetId;
      entry.item.presetConfig = next.item.presetConfig;
      requests.set(next.request, { generation, entry, startedAt: timestamp, recordedKinds: new Set() });
      stageTurns[entry.stageKey] = ++turn;
      presetCursor = (position + 1) % total;
      return { stageKey: entry.stageKey, item: entry.item, request: next.request };
    }
    return null;
  }

  function feedback(request, options = {}) {
    const record = requests.get(request);
    if (!record || disposed) return { retry: false, events: [] };
    if (options.stopped) record.stopped = true;
    const { generation, entry } = record;
    const kind = options.error ? classifyAiError(options.error) : "";
    const isTimeout = kind === "timeout" || options.error?.code === "REQUEST_TIMEOUT";
    const isAdaptiveFailover = options.kind === "failure" && isTimeout
      && options.error?.adaptiveTimeout === true
      && (options.error?.adaptiveReason === "peer_baseline" || options.error?.adaptiveReason === "cold_start_failover");
    const nextStreak = generation.consecutiveTimeouts + 1;
    const skipBreakerSample = isAdaptiveFailover && !generation.retired && nextStreak < tp.adaptiveBreakerStreak;
    const beforeState = statsOf(generation);

    const dispatchOptions = skipBreakerSample ? { ...options, kind: "not-limited" } : options;
    const result = generation.dispatch.feedback(request, dispatchOptions);
    const returned = generation.dispatch.drainPending();
    for (const retry of returned) {
      if (!pending.includes(retry)) pending.unshift(retry);
    }
    if (generation.retired) result.events = result.events.filter((event) => event.type !== "trip");

    if (!options.stopped && !record.recordedKinds.has(options.kind)) {
      record.recordedKinds.add(options.kind);
      const isRefusal = kind === "refusal" || options.kind === "refusal";
      const failed = options.kind === "failure" || options.kind === "fatal" || isRefusal || (options.kind === "rate-limit" && !result.retry);
      if (failed) {
        const key = keyOf(entry.stageKey, entry.item);
        generation.attempts.set(key, (generation.attempts.get(key) || 0) + 1);
        if (isRefusal) {
          const rows = refusals.get(generation.preset.presetId) || new Set();
          refusals.set(generation.preset.presetId, rows);
          rows.add(key);
        }
      }
      if (!generation.retired) {
        if (isTimeout) generation.profile.timeouts += 1;
        if (options.kind === "rate-limit") generation.profile.rateLimits += 1;
        if (isRefusal) generation.profile.refusals += 1;
        if (failed) generation.profile.failures += 1;
        if (options.kind === "success") {
          generation.profile.successes += 1;
          generation.consecutiveTimeouts = 0;
          generation.timeoutCooldownUntil = 0;
          if (generation.timeoutConcurrencyCap != null) {
            const relaxed = Math.min(beforeState.concurrency, generation.timeoutConcurrencyCap * 2);
            generation.timeoutConcurrencyCap = relaxed >= beforeState.concurrency ? null : relaxed;
          }
        } else if (options.kind === "failure" && isTimeout) {
          generation.consecutiveTimeouts = nextStreak;
          if (hasHealthyAlternative(generation, entry.stageKey)) {
            const nextCap = nextStreak === 1 ? Math.max(1, Math.floor(beforeState.concurrency / 2)) : 1;
            generation.timeoutConcurrencyCap = generation.timeoutConcurrencyCap != null
              ? Math.min(generation.timeoutConcurrencyCap, nextCap)
              : nextCap;
            const cooldownMs = tp.timeoutCooldownsMs[Math.min(nextStreak - 1, tp.timeoutCooldownsMs.length - 1)];
            generation.timeoutCooldownUntil = Math.max(generation.timeoutCooldownUntil, now() + cooldownMs);
            scheduleWake(generation.timeoutCooldownUntil);
            result.events.push({
              type: "log",
              message: `[超时调度] 预设 ${generation.preset.name} 连续超时 ${nextStreak} 次，有效并发收紧至 ${generation.timeoutConcurrencyCap}，冷却 ${formatDuration(cooldownMs)}（存在其他健康预设时优先生效）。`,
            });
          }
        }
      }
    }
    return result;
  }

  function release(request, options = {}) {
    const record = requests.get(request);
    if (!record) return false;
    requests.delete(request);
    activeCalls.delete(request);
    const { generation, entry } = record;
    if (!generation.retired) {
      const elapsed = Math.max(0, now() - record.startedAt);
      generation.profile.latencyMs += elapsed;
      generation.profile.characters += sizeOf(entry.item);
      if (!record.stopped && !options.stopped && [...record.recordedKinds].some((kind) => latencyOutcomes.has(kind))) {
        for (const latency of [generation.latency, generation.stageLatency[entry.stageKey]]) {
          latency.latencyTotalMs += elapsed;
          latency.latencySamples += 1;
        }
        recordLatencySample(generation, entry.stageKey, elapsed);
      }
    }
    const released = generation.dispatch.release(request, options);
    cleanup(generation);
    if (!activeCalls.size) cancelWatchdog();
    else evaluateInFlightTimeouts();
    return released;
  }

  const canRetry = (stageKey, item) => [...current.values()].some((generation) => eligible(generation, { stageKey, item }));

  const hasFreshAlternative = (stageKey, item, excludePresetId = "") => [...current.values()].some((generation) => (
    generation.preset.presetId !== excludePresetId
    && eligible(generation, { stageKey, item })
    && attemptOf(generation, { stageKey, item }).count === 0
  ));

  function snapshot(stageKey = null) {
    const timestamp = now();
    const queue = pending.filter((entry) => !stageKey || entry.stageKey === stageKey);
    const active = [...requests.values()].filter((record) => !stageKey || record.entry.stageKey === stageKey);
    const relevant = [...current.values()].filter((generation) => !stageKey || generation.preset.stages.includes(stageKey));
    const states = new Map(relevant.map((generation) => [generation, statsOf(generation)]));
    const counts = new Map(relevant.map((generation) => [generation, 0]));
    for (const entry of queue) {
      const available = relevant.filter((generation) => eligible(generation, entry, states.get(generation)));
      available.sort((a, b) => counts.get(a) - counts.get(b));
      if (available[0]) counts.set(available[0], counts.get(available[0]) + 1);
    }
    const presetStates = relevant.map((generation) => {
      const state = states.get(generation);
      const value = state.presets[0];
      const latency = stageKey ? generation.stageLatency[stageKey] : generation.latency;
      const running = active.filter((record) => record.generation === generation);
      const waiting = counts.get(generation) > 0;
      const quota = effectiveQuotaOf(generation, state, timestamp);
      const timeoutCooldownUntil = effectiveTimeoutCooldownUntil(generation, timestamp, stageKey);
      const hasTimeoutCooldown = timeoutCooldownUntil > timestamp && (waiting || queue.length === 0);
      const effectiveRetryAt = hasTimeoutCooldown ? Math.max(value.retryAt || 0, timeoutCooldownUntil) : value.retryAt;
      const effectiveWaitReason = hasTimeoutCooldown ? "cooldown" : value.waitReason;
      return {
        ...value, ...latency,
        quota,
        averageLatencyMs: latency.latencySamples ? latency.latencyTotalMs / latency.latencySamples : null,
        recentLatencyMs: observedLatencyMs(generation, stageKey),
        consecutiveTimeouts: generation.consecutiveTimeouts,
        slowThrottled: !value.breakerTripped && quota < state.concurrency,
        stages: [...generation.preset.stages], stagePriorities: { ...generation.preset.stagePriorities },
        pending: counts.get(generation), inFlight: running.length,
        activeRows: running.map((record) => indexOf(record.entry.item)),
        waitReason: waiting || hasTimeoutCooldown ? effectiveWaitReason : "",
        retryAt: waiting || hasTimeoutCooldown ? effectiveRetryAt : 0,
        profile: { ...generation.profile }, initialConcurrency: state.initialConcurrency,
      };
    });
    const healthy = presetStates.filter((preset) => !preset.breakerTripped);
    const blockedPending = queue.filter((entry) => !relevant.some((generation) => eligible(generation, entry, states.get(generation)))).length;
    const waiting = queue.length > 0 && healthy.length > 0 && healthy.every((preset) => preset.waitReason || !preset.pending);
    const next = waiting ? healthy.filter((preset) => preset.retryAt).sort((a, b) => a.retryAt - b.retryAt)[0] : null;
    return {
      pending: queue.length, pendingRows: queue.map((entry) => indexOf(entry.item)),
      inFlight: active.length, activeRows: active.map((record) => indexOf(record.entry.item)),
      concurrency: presetStates.reduce((sum, preset) => sum + preset.quota, 0),
      concurrencyMax: presetStates.reduce((sum, preset) => sum + preset.configuredConcurrency, 0),
      initialConcurrency: presetStates.reduce((sum, preset) => sum + preset.initialConcurrency, 0),
      presetCount: presetStates.length, toppedCount: presetStates.filter((preset) => preset.topped).length,
      breakerTrippedCount: presetStates.filter((preset) => preset.breakerTripped).length,
      breakerBroken: presetStates.length > 0 && healthy.length === 0,
      blockedPending, waitReason: next?.waitReason || "", retryAt: next?.retryAt || 0,
      presets: presetStates,
    };
  }

  function drain(stageKey, blockedOnly = false) {
    const drained = [];
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const entry = pending[index];
      if (entry.stageKey !== stageKey || (blockedOnly && canRetry(stageKey, entry.item))) continue;
      drained.unshift(entry.item);
      pending.splice(index, 1);
    }
    return drained;
  }

  function updatePresets(incomingPresets, options = {}) {
    if (disposed) return { added: [], removed: [], fallback: false, rejected: true };
    if (typeof options.priorityEnabled === "boolean") priorityEnabled = options.priorityEnabled;
    const incoming = [...new Map(normalizePresetPool(incomingPresets).map(normalizePoolPreset)
      .map((preset) => [preset.presetId, preset])).values()];
    const ids = new Set(incoming.map((preset) => preset.presetId));
    const removed = [];
    for (const [id, generation] of current) {
      if (ids.has(id)) continue;
      current.delete(id);
      generation.retired = true;
      generation.dispatch.cancelWakeups();
      removed.push(id);
      cleanup(generation);
    }
    const added = [];
    for (const preset of incoming) {
      const existing = current.get(preset.presetId);
      if (existing) {
        existing.preset = { ...existing.preset, stages: preset.stages, stagePriorities: preset.stagePriorities };
      } else {
        add(preset);
        added.push(preset.presetId);
      }
    }
    evaluateInFlightTimeouts();
    return { added, removed, fallback: false };
  }

  function dispose() {
    disposed = true;
    cancelWakeups();
    for (const generation of owned) generation.dispatch.dispose();
  }

  updatePresets(presets);
  const stages = Object.fromEntries(POOL_STAGES.map((stageKey) => [stageKey, {
    enqueue: (items, options) => enqueue(stageKey, items, options),
    feedback, release, snapshot: () => snapshot(stageKey),
    drainPending: () => drain(stageKey), drainBlocked: () => drain(stageKey, true),
    cancelWakeups, dispose,
  }]));
  return {
    stages,
    take,
    snapshot,
    canRetry,
    hasFreshAlternative,
    computeTimeout,
    attachCall,
    detachCall,
    updatePresets,
    cancelWakeups,
    dispose,
  };
}

module.exports = {
  createPoolDispatch,
  normalizePoolPreset,
  POOL_STAGES,
  MAX_POOL_ROW_ATTEMPTS,
  TIMEOUT_SCHEDULING_POLICY,
  resolveTimeoutPolicy,
};
