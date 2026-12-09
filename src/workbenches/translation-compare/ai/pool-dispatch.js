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
  consecutiveTimeoutTripStreak: 6,
  recoveryCooldownsMs: Object.freeze([60000, 180000, 360000, 600000]),
  limitRecoveryCooldownsMs: Object.freeze([600000, 600000]),
  maxRowRecoveryAttempts: 6,
  tailGuardRatio: 0.85,
  fastTimeoutRetryDelayMs: 200,
  sameSpeedTolerance: 0.15,
});

function scaleDuration(ms, scale) {
  return Math.max(1, Math.round(ms * scale));
}

function resolveTimeoutPolicy(overrides = {}, scale = 1, recoveryScale = null) {
  const factor = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1;
  const recoveryFactor = Number.isFinite(Number(recoveryScale)) && Number(recoveryScale) > 0
    ? Number(recoveryScale)
    : factor;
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
    recoveryCooldownsMs: Object.freeze(base.recoveryCooldownsMs.map((ms) => scaleDuration(ms, recoveryFactor))),
    limitRecoveryCooldownsMs: Object.freeze(base.limitRecoveryCooldownsMs.map((ms) => scaleDuration(ms, recoveryFactor))),
    fastTimeoutRetryDelayMs: scaleDuration(base.fastTimeoutRetryDelayMs, factor),
    ...overrides,
  };
  return Object.freeze({
    ...merged,
    stageFactors: Object.freeze({ ...base.stageFactors, ...(overrides.stageFactors || {}) }),
    peerLoopFloorMs: Object.freeze({ ...merged.peerLoopFloorMs, ...(overrides.peerLoopFloorMs || {}) }),
    peerLoopTightFloorMs: Object.freeze({ ...merged.peerLoopTightFloorMs, ...(overrides.peerLoopTightFloorMs || {}) }),
    timeoutCooldownsMs: Object.freeze([...(overrides.timeoutCooldownsMs || merged.timeoutCooldownsMs)]),
    recoveryCooldownsMs: Object.freeze([...(overrides.recoveryCooldownsMs || merged.recoveryCooldownsMs)]),
    limitRecoveryCooldownsMs: Object.freeze([...(overrides.limitRecoveryCooldownsMs || merged.limitRecoveryCooldownsMs)]),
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
  timeoutPolicy = {}, timeoutScale = 1, recoveryScale = null,
  now = Date.now, timers = { setTimeout, clearTimeout }, wake = () => {},
} = {}) {
  const effectiveRecoveryScale = Number.isFinite(Number(recoveryScale)) && Number(recoveryScale) > 0
    ? Number(recoveryScale)
    : (Number(process.env.TRANSCOMPARATOR_BREAKER_TIME_SCALE) || timeoutScale || 1);
  const tp = resolveTimeoutPolicy(timeoutPolicy, timeoutScale, effectiveRecoveryScale);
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
  const emptyRecovery = () => ({ state: "none", kind: "", cycle: 0, ladder: [], until: 0, probeInFlight: false });
  const latencyOutcomes = new Set(["success", "failure", "fatal", "not-limited", "rate-limit", "refusal"]);
  const average = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
  const clampTimeout = (value, floor, ceil) => Math.max(floor, Math.min(ceil, value));
  const attemptOf = (generation, entry) => {
    const key = keyOf(entry.stageKey, entry.item);
    return {
      count: generation.attempts.get(key) || 0,
      total: generation.totalAttempts.get(key) || 0,
      refused: refusals.get(generation.preset.presetId)?.has(key) || false,
    };
  };
  const isRecovering = (generation) => generation.recovery.state === "cooling" || generation.recovery.state === "probing";
  const isPermanentlyTripped = (generation, state = statsOf(generation)) => (
    Boolean(generation.permanentTrip) || (generation.recovery.state === "none" && state.breakerBroken)
  );
  const createChannelDispatch = (preset, initialConcurrencyOverride = null, slowStartThresholdOverride = null) => createStageDispatch({
    stageKey: "pool", label: `预设池·${preset.name}`, presets: [preset], fallbackConfig: preset,
    initialConcurrencyOverride, slowStartThresholdOverride,
    policy, now, timers, wake, retryKeyOf: (entry) => keyOf(entry.stageKey, entry.item),
  });
  const activeInFlightCount = (generation) => {
    let count = 0;
    for (const record of requests.values()) {
      if (record.generation === generation) count += 1;
    }
    return count;
  };
  const clearGenerationLatencies = (generation) => {
    generation.recentLatencies = [];
    generation.ewmaLatencyMs = null;
    for (const stage of POOL_STAGES) {
      generation.recentStageLatencies[stage] = [];
      generation.stageEwmaLatencyMs[stage] = null;
    }
  };
  const tripKindLabel = (kind) => (
    kind === "timeout-streak" ? "连续超时"
      : kind === "limit-saturation" ? "持续限流"
        : kind === "fatal-request" ? "认证/额度异常"
          : "错误率熔断"
  );

  function eligible(generation, entry, state = statsOf(generation)) {
    if (generation.retired || !generation.preset.stages.includes(entry.stageKey)) return false;
    const attempt = attemptOf(generation, entry);
    return !isPermanentlyTripped(generation, state)
      && !attempt?.refused
      && (attempt?.count || 0) < MAX_POOL_ROW_ATTEMPTS
      && (attempt?.total || 0) < tp.maxRowRecoveryAttempts;
  }

  function add(preset) {
    const startCap = Math.max(1, Math.min(Number(preset.concurrency) || 3, 3));
    const generation = {
      preset, retired: false, attempts: new Map(), totalAttempts: new Map(),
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
      timeoutRelaxSuccesses: 0,
      timeoutCapUpdatedAt: 0,
      peakConcurrencyObserved: startCap,
      permanentTrip: null,
      recovery: emptyRecovery(),
      dispatch: createChannelDispatch(preset),
      retiredDispatches: new Set(),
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

  function hasOtherActivePreset(generation, stageKey = null, { includeRecovering = false } = {}) {
    for (const other of current.values()) {
      if (other === generation || other.retired) continue;
      if (!includeRecovering && isRecovering(other)) continue;
      const otherState = statsOf(other);
      if (isPermanentlyTripped(other, otherState)) continue;
      if (stageKey) {
        if (other.preset.stages.includes(stageKey)) return true;
      } else if (other.preset.stages.some((stage) => generation.preset.stages.includes(stage))) {
        return true;
      }
    }
    return false;
  }

  const hasOtherNonPermanentPreset = (generation, stageKey = null) => (
    hasOtherActivePreset(generation, stageKey, { includeRecovering: true })
  );

  const hasHealthyAlternative = (generation, stageKey = null) => (
    hasOtherActivePreset(generation, stageKey, { includeRecovering: false })
  );

  function effectiveTimeoutCooldownUntil(generation, timestamp, stageKey = null) {
    if (isPermanentlyTripped(generation) || isRecovering(generation)) return 0;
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
      if (other === excludeGeneration || other.retired || other.consecutiveTimeouts > 0 || isRecovering(other)) continue;
      const otherState = statsOf(other);
      if (isPermanentlyTripped(other, otherState)) continue;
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
    if (isPermanentlyTripped(generation, state)) return 0;
    if (generation.recovery.state === "cooling" && generation.recovery.until > timestamp) return 0;
    if (generation.recovery.state === "probing" || (generation.recovery.state === "cooling" && generation.recovery.until <= timestamp)) return 1;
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

  function retireCurrentDispatch(generation) {
    const oldDispatch = generation.dispatch;
    oldDispatch.cancelWakeups();
    if (oldDispatch.snapshot().inFlight > 0) {
      generation.retiredDispatches.add(oldDispatch);
    } else {
      oldDispatch.dispose();
    }
  }

  function cleanupDispatch(generation, targetDispatch) {
    if (targetDispatch !== generation.dispatch && targetDispatch.snapshot().inFlight === 0) {
      targetDispatch.dispose();
      generation.retiredDispatches.delete(targetDispatch);
    }
  }

  function cleanup(generation) {
    if (!generation.retired || activeInFlightCount(generation) > 0) return;
    generation.dispatch.dispose();
    for (const oldDispatch of generation.retiredDispatches) oldDispatch.dispose();
    generation.retiredDispatches.clear();
    owned.delete(generation);
  }

  function enterRecovery(generation, trip, timestamp, events, knownConcurrency = null) {
    const canRecover = !generation.retired
      && mode === "loop"
      && trip
      && trip.kind !== "fatal-request"
      && (trip.kind !== "limit-saturation" || hasOtherNonPermanentPreset(generation));
    if (!canRecover) {
      generation.permanentTrip = trip;
      generation.recovery = emptyRecovery();
      return false;
    }
    const peak = Math.max(generation.peakConcurrencyObserved, Number(knownConcurrency) || 0, 1);
    generation.peakConcurrencyObserved = peak;
    const ladder = trip.kind === "limit-saturation" ? tp.limitRecoveryCooldownsMs : tp.recoveryCooldownsMs;
    const cooldownMs = ladder[0];
    const threshold = Math.max(2, Math.floor(peak / 2));
    retireCurrentDispatch(generation);
    generation.dispatch = createChannelDispatch(generation.preset, 1, threshold);
    generation.recovery = {
      state: "cooling",
      kind: trip.kind,
      cycle: 1,
      ladder,
      until: timestamp + cooldownMs,
      probeInFlight: false,
    };
    generation.consecutiveTimeouts = 0;
    generation.timeoutCooldownUntil = 0;
    generation.timeoutConcurrencyCap = null;
    generation.timeoutRelaxSuccesses = 0;
    scheduleWake(generation.recovery.until);
    for (let idx = events.length - 1; idx >= 0; idx -= 1) {
      if (events[idx].type === "trip") events.splice(idx, 1);
    }
    events.push({
      type: "log",
      message: `[熔断恢复] 预设 ${generation.preset.name} 触发${tripKindLabel(trip.kind)}，进入第 1/${ladder.length} 档恢复冷却（${formatDuration(cooldownMs)}），冷却后单发探测恢复；其他可用预设继续处理。`,
    });
    return true;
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
    for (const generation of owned) {
      generation.dispatch.cancelWakeups();
      for (const oldDispatch of generation.retiredDispatches) oldDispatch.cancelWakeups();
    }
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
      if (!disposed) evaluateInFlightTimeouts({ fromTimer: true });
    }, Math.max(10, timestamp - now()));
  }

  function computeTimeout(request, timestamp = now(), { claimedFailoverSlots = null } = {}) {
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

    const selfObserved = generation.profile.successes >= tp.minPeerSamples
      ? observedLatencyMs(generation, stageKey)
      : null;

    if (mode === "loop"
      && !peer
      && best.reason === "default"
      && !coldStartFailoverRows.has(rowKey)
      && (selfObserved == null || selfObserved < tp.coldStartFailoverMs)) {
      let idlePeer = null;
      let idlePeerQuota = 0;
      for (const other of current.values()) {
        if (other === generation || other.retired || other.consecutiveTimeouts > 0 || isRecovering(other)) continue;
        const otherState = statsOf(other);
        if (isPermanentlyTripped(other, otherState) || !eligible(other, entry, otherState)) continue;
        if (attemptOf(other, entry).count > 0) continue;
        const otherQuota = effectiveQuotaOf(other, otherState, timestamp);
        // 仅真正完全空闲且无未领待办的健康同行才触发冷启动尾单切换，避免有队列或同行在忙时互相误杀。
        if (otherState.inFlight > 0 || otherQuota <= 0) continue;
        const claimed = claimedFailoverSlots?.get(other.preset.presetId) || 0;
        if (claimed >= otherQuota) continue;
        const waitUntil = Math.max(otherState.retryAt || 0, effectiveTimeoutCooldownUntil(other, timestamp, stageKey));
        if (waitUntil > timestamp) continue;
        const otherObserved = observedLatencyMs(other, stageKey);
        if (otherObserved != null && otherObserved >= tp.coldStartFailoverMs) continue;
        if (pending.some((queued) => eligible(other, queued, otherState))) continue;
        idlePeer = other;
        idlePeerQuota = otherQuota;
        break;
      }
      if (idlePeer && tp.coldStartFailoverMs < best.timeoutMs) {
        best = {
          timeoutMs: tp.coldStartFailoverMs,
          reason: "cold_start_failover",
          referenceMs: null,
          referencePresetId: idlePeer.preset.presetId,
          referencePresetName: idlePeer.preset.name,
          referencePeerQuota: idlePeerQuota,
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

  function evaluateInFlightTimeouts({ fromTimer = false } = {}) {
    if (disposed || !activeCalls.size) {
      cancelWatchdog();
      return;
    }
    const timestamp = now();
    const claimedFailoverSlots = new Map();
    let earliestDeadline = 0;
    for (const [request, call] of [...activeCalls]) {
      if (call.triggered) continue;
      const budget = computeTimeout(request, timestamp, { claimedFailoverSlots });
      if (budget.reason === "default") continue;
      const elapsed = Math.max(0, timestamp - call.startedAt);
      if (elapsed >= budget.timeoutMs) {
        if (budget.reason === "cold_start_failover" && !fromTimer) {
          // 同步释放/热更新窗口里外层可能紧接着补队与派发，推迟到下个定时器 tick 再复核同行是否确实持续空闲。
          const deferred = timestamp + 10;
          if (!earliestDeadline || deferred < earliestDeadline) earliestDeadline = deferred;
          continue;
        }
        call.triggered = true;
        const { generation, entry } = call.record;
        if (budget.reason === "cold_start_failover") {
          coldStartFailoverRows.add(keyOf(entry.stageKey, entry.item));
          if (budget.referencePresetId) {
            claimedFailoverSlots.set(
              budget.referencePresetId,
              (claimedFailoverSlots.get(budget.referencePresetId) || 0) + 1,
            );
          }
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
      if (other === generation || other.retired || other.consecutiveTimeouts > 0 || isRecovering(other)) continue;
      const otherState = statsOf(other);
      if (isPermanentlyTripped(other, otherState) || !eligible(other, entry, otherState)) continue;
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
      generation.peakConcurrencyObserved = Math.max(generation.peakConcurrencyObserved, state.concurrency || 0);
      if (isPermanentlyTripped(generation, state)) continue;
      if (generation.recovery.state === "cooling") {
        if (generation.recovery.until > timestamp) {
          scheduleWake(generation.recovery.until);
          continue;
        }
        generation.recovery.state = "probing";
        generation.recovery.probeInFlight = false;
      }
      if (generation.recovery.state === "probing" && (generation.recovery.probeInFlight || state.inFlight > 0)) continue;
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
      if (generation.recovery.state !== "probing" && shouldHoldForFasterPeers(generation, entry, timestamp)) continue;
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
      const activeDispatch = generation.dispatch;
      activeDispatch.enqueue(entry);
      const next = activeDispatch.take();
      if (!next) {
        activeDispatch.drainPending();
        continue;
      }
      pending.splice(pending.indexOf(entry), 1);
      entry.item.presetId = generation.preset.presetId;
      entry.item.presetConfig = next.item.presetConfig;
      const isRecoveryProbe = generation.recovery.state === "probing";
      if (isRecoveryProbe) generation.recovery.probeInFlight = true;
      requests.set(next.request, {
        generation, dispatch: activeDispatch, entry, startedAt: timestamp,
        recordedKinds: new Set(), isRecoveryProbe,
      });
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
    const { generation, dispatch: targetDispatch, entry } = record;
    const isStaleGeneration = generation.retired || targetDispatch !== generation.dispatch;
    const kind = options.error ? classifyAiError(options.error) : "";
    const isTimeout = kind === "timeout" || options.error?.code === "REQUEST_TIMEOUT";
    const isAdaptiveFailover = options.kind === "failure" && isTimeout
      && options.error?.adaptiveTimeout === true
      && (options.error?.adaptiveReason === "peer_baseline" || options.error?.adaptiveReason === "cold_start_failover");
    const nextStreak = generation.consecutiveTimeouts + 1;
    const skipBreakerSample = !record.isRecoveryProbe
      && isAdaptiveFailover
      && !isStaleGeneration
      && nextStreak < tp.adaptiveBreakerStreak;
    const beforeState = statsOf(generation);
    generation.peakConcurrencyObserved = Math.max(generation.peakConcurrencyObserved, beforeState.concurrency || 0);

    const dispatchOptions = skipBreakerSample ? { ...options, kind: "not-limited" } : options;
    const result = targetDispatch.feedback(request, dispatchOptions);
    const returned = targetDispatch.drainPending();
    for (const retry of returned) {
      if (!pending.includes(retry)) pending.unshift(retry);
    }
    if (isStaleGeneration) {
      if (!options.stopped && !record.recordedKinds.has(options.kind)) {
        record.recordedKinds.add(options.kind);
        if (kind === "refusal" || options.kind === "refusal") {
          const key = keyOf(entry.stageKey, entry.item);
          const rows = refusals.get(generation.preset.presetId) || new Set();
          refusals.set(generation.preset.presetId, rows);
          rows.add(key);
        }
      }
      result.events = result.events.filter((event) => event.type !== "trip");
      return result;
    }

    if (!options.stopped && !record.recordedKinds.has(options.kind)) {
      record.recordedKinds.add(options.kind);
      const isRefusal = kind === "refusal" || options.kind === "refusal";
      const failed = options.kind === "failure" || options.kind === "fatal" || isRefusal || (options.kind === "rate-limit" && !result.retry);
      if (failed) {
        const key = keyOf(entry.stageKey, entry.item);
        generation.attempts.set(key, (generation.attempts.get(key) || 0) + 1);
        generation.totalAttempts.set(key, (generation.totalAttempts.get(key) || 0) + 1);
        if (isRefusal) {
          const rows = refusals.get(generation.preset.presetId) || new Set();
          refusals.set(generation.preset.presetId, rows);
          rows.add(key);
        }
      }
      if (isTimeout) generation.profile.timeouts += 1;
      if (options.kind === "rate-limit") generation.profile.rateLimits += 1;
      if (isRefusal) generation.profile.refusals += 1;
      if (failed) generation.profile.failures += 1;
      if (options.kind === "success") generation.profile.successes += 1;

      if (record.isRecoveryProbe) {
        generation.recovery.probeInFlight = false;
        result.events = result.events.filter((event) => event.type !== "trip");
        if (options.kind === "fatal") {
          generation.recovery = emptyRecovery();
          generation.permanentTrip = { kind: "fatal-request" };
          result.events.push({ type: "trip", trip: generation.permanentTrip, presetId: generation.preset.presetId });
        } else if (options.kind === "success" || isRefusal) {
          generation.recovery = emptyRecovery();
          generation.attempts.clear();
          clearGenerationLatencies(generation);
          generation.consecutiveTimeouts = 0;
          generation.timeoutCooldownUntil = 0;
          generation.timeoutConcurrencyCap = null;
          generation.timeoutRelaxSuccesses = 0;
          result.events.push(
            { type: "log", message: `[熔断恢复] 预设 ${generation.preset.name} 探测成功，重新加入循环派发（从并发 1 起步慢启动）。` },
            { type: "recovered", presetId: generation.preset.presetId },
          );
        } else {
          const nextCycle = generation.recovery.cycle + 1;
          const ladder = generation.recovery.ladder;
          const isRateLimit = options.kind === "rate-limit";
          if (nextCycle <= ladder.length) {
            const cooldownMs = ladder[nextCycle - 1];
            const peak = Math.max(generation.peakConcurrencyObserved, 1);
            const threshold = Math.max(2, Math.floor(peak / 2));
            retireCurrentDispatch(generation);
            generation.dispatch = createChannelDispatch(generation.preset, 1, threshold);
            generation.recovery = {
              ...generation.recovery,
              state: "cooling",
              cycle: nextCycle,
              until: now() + cooldownMs,
              probeInFlight: false,
            };
            generation.consecutiveTimeouts = 0;
            generation.timeoutCooldownUntil = 0;
            scheduleWake(generation.recovery.until);
            if (isRateLimit) {
              if (!pending.includes(entry)) pending.unshift(entry);
              result.retry = true;
            }
            result.events.push({
              type: "log",
              message: `[熔断恢复] 预设 ${generation.preset.name} 第 ${nextCycle - 1}/${ladder.length} 档探测仍${isRateLimit ? "受限" : "失败"}，继续冷却 ${formatDuration(cooldownMs)}（第 ${nextCycle}/${ladder.length} 档）。`,
            });
          } else {
            const finalKind = isRateLimit ? "limit-saturation" : (generation.recovery.kind || "failure-rate");
            generation.permanentTrip = { kind: finalKind, cycles: ladder.length };
            generation.recovery = emptyRecovery();
            if (isRateLimit) {
              for (const retryItem of returned) {
                const pos = pending.indexOf(retryItem);
                if (pos >= 0) pending.splice(pos, 1);
              }
              result.retry = false;
            }
            result.events.push(
              { type: "log", message: `[熔断恢复] 预设 ${generation.preset.name} 连续 ${ladder.length} 档冷却探测均未恢复，已在本轮停用。` },
              { type: "trip", trip: generation.permanentTrip, presetId: generation.preset.presetId },
            );
          }
        }
        return result;
      }

      if (isPermanentlyTripped(generation, beforeState)) {
        result.events = result.events.filter((event) => event.type !== "trip");
        return result;
      }

      const tripEvent = result.events.find((event) => event.type === "trip");
      if (tripEvent) {
        enterRecovery(generation, tripEvent.trip, now(), result.events, beforeState.concurrency);
        return result;
      }

      if (options.kind === "success") {
        generation.consecutiveTimeouts = 0;
        generation.timeoutCooldownUntil = 0;
        if (generation.timeoutConcurrencyCap != null) {
          generation.timeoutRelaxSuccesses += 1;
          const stepInterval = Number(policy?.minStepIntervalMs ?? 3000);
          if (generation.timeoutRelaxSuccesses >= generation.timeoutConcurrencyCap
            && now() - generation.timeoutCapUpdatedAt >= stepInterval) {
            const relaxed = Math.min(beforeState.concurrency, generation.timeoutConcurrencyCap * 2);
            generation.timeoutConcurrencyCap = relaxed >= beforeState.concurrency ? null : relaxed;
            generation.timeoutRelaxSuccesses = 0;
            generation.timeoutCapUpdatedAt = now();
          }
        }
      } else if (options.kind === "failure" && isTimeout) {
        generation.consecutiveTimeouts = nextStreak;
        if (nextStreak >= tp.consecutiveTimeoutTripStreak) {
          const streakTrip = { kind: "timeout-streak", consecutiveTimeouts: nextStreak };
          if (!enterRecovery(generation, streakTrip, now(), result.events, beforeState.concurrency)) {
            result.events.push({ type: "trip", trip: streakTrip, presetId: generation.preset.presetId });
          }
        } else if (hasHealthyAlternative(generation, entry.stageKey)) {
          const nextCap = nextStreak === 1 ? Math.max(1, Math.floor(beforeState.concurrency / 2)) : 1;
          generation.timeoutConcurrencyCap = generation.timeoutConcurrencyCap != null
            ? Math.min(generation.timeoutConcurrencyCap, nextCap)
            : nextCap;
          generation.timeoutRelaxSuccesses = 0;
          generation.timeoutCapUpdatedAt = now();
          const cooldownMs = tp.timeoutCooldownsMs[Math.min(nextStreak - 1, tp.timeoutCooldownsMs.length - 1)];
          generation.timeoutCooldownUntil = Math.max(generation.timeoutCooldownUntil, now() + cooldownMs);
          scheduleWake(generation.timeoutCooldownUntil);
          result.events.push({
            type: "log",
            message: `[超时调度] 预设 ${generation.preset.name} 连续超时 ${nextStreak} 次，有效并发收紧至 ${generation.timeoutConcurrencyCap}，冷却 ${formatDuration(cooldownMs)}（存在其他健康预设时优先生效）。`,
          });
        }
      }
    } else if (record.isRecoveryProbe && options.stopped) {
      generation.recovery.probeInFlight = false;
      result.events = result.events.filter((event) => event.type !== "trip");
    }
    return result;
  }

  function release(request, options = {}) {
    const record = requests.get(request);
    if (!record) return false;
    requests.delete(request);
    activeCalls.delete(request);
    const { generation, dispatch: targetDispatch, entry } = record;
    const isStaleGeneration = generation.retired || targetDispatch !== generation.dispatch;
    if (!isStaleGeneration) {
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
    const released = targetDispatch.release(request, options);
    cleanupDispatch(generation, targetDispatch);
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
      const permTripped = isPermanentlyTripped(generation, state);
      const inRecoveryCooling = !permTripped && generation.recovery.state === "cooling" && generation.recovery.until > timestamp;
      const inRecoveryProbing = !permTripped && (generation.recovery.state === "probing"
        || (generation.recovery.state === "cooling" && generation.recovery.until <= timestamp));
      const breakerState = permTripped ? "tripped"
        : inRecoveryCooling ? "open"
          : inRecoveryProbing ? "half-open"
            : value.breakerState;
      const timeoutCooldownUntil = effectiveTimeoutCooldownUntil(generation, timestamp, stageKey);
      const hasTimeoutCooldown = timeoutCooldownUntil > timestamp && (waiting || queue.length === 0);
      const hasRecoveryCooldown = inRecoveryCooling;
      const effectiveRetryAt = hasRecoveryCooldown
        ? Math.max(value.retryAt || 0, generation.recovery.until)
        : hasTimeoutCooldown ? Math.max(value.retryAt || 0, timeoutCooldownUntil) : value.retryAt;
      const effectiveWaitReason = (hasRecoveryCooldown || hasTimeoutCooldown) ? "cooldown" : value.waitReason;
      const showWait = !permTripped && ((waiting && Boolean(effectiveWaitReason)) || hasTimeoutCooldown || hasRecoveryCooldown);
      return {
        ...value, ...latency,
        quota,
        breakerState,
        breakerTripped: permTripped,
        breakerTripKind: generation.permanentTrip?.kind || value.breakerTripKind || "",
        recoveryCycle: generation.recovery.cycle || 0,
        recoveryCycles: generation.recovery.ladder.length || 0,
        averageLatencyMs: latency.latencySamples ? latency.latencyTotalMs / latency.latencySamples : null,
        recentLatencyMs: observedLatencyMs(generation, stageKey),
        consecutiveTimeouts: generation.consecutiveTimeouts,
        slowThrottled: !permTripped && quota < state.concurrency,
        stages: [...generation.preset.stages], stagePriorities: { ...generation.preset.stagePriorities },
        pending: counts.get(generation), inFlight: running.length,
        activeRows: running.map((record) => indexOf(record.entry.item)),
        waitReason: showWait ? effectiveWaitReason : "",
        retryAt: showWait ? effectiveRetryAt : 0,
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
    if (disposed) return { added: [], removed: [], reset: [], fallback: false, rejected: true };
    if (typeof options.priorityEnabled === "boolean") priorityEnabled = options.priorityEnabled;
    const resetIds = new Set(Array.isArray(options.resetPresetIds) ? options.resetPresetIds.map(String).filter(Boolean) : []);
    const incoming = [...new Map(normalizePresetPool(incomingPresets).map(normalizePoolPreset)
      .map((preset) => [preset.presetId, preset])).values()];
    const ids = new Set(incoming.map((preset) => preset.presetId));
    const removed = [];
    for (const [id, generation] of current) {
      if (ids.has(id)) continue;
      current.delete(id);
      generation.retired = true;
      generation.dispatch.cancelWakeups();
      for (const oldDispatch of generation.retiredDispatches) oldDispatch.cancelWakeups();
      removed.push(id);
      cleanup(generation);
    }
    const added = [];
    const reset = [];
    for (const preset of incoming) {
      const existing = current.get(preset.presetId);
      if (existing && resetIds.has(preset.presetId)) {
        current.delete(preset.presetId);
        existing.retired = true;
        existing.dispatch.cancelWakeups();
        for (const oldDispatch of existing.retiredDispatches) oldDispatch.cancelWakeups();
        cleanup(existing);
        add(preset);
        reset.push(preset.presetId);
      } else if (existing) {
        existing.preset = { ...existing.preset, stages: preset.stages, stagePriorities: preset.stagePriorities };
      } else {
        add(preset);
        added.push(preset.presetId);
      }
    }
    if (reset.length) {
      const ordered = new Map();
      for (const preset of incoming) {
        const entry = current.get(preset.presetId);
        if (entry) ordered.set(preset.presetId, entry);
      }
      current.clear();
      for (const [id, entry] of ordered) current.set(id, entry);
    }
    evaluateInFlightTimeouts();
    return { added, removed, reset, fallback: false };
  }

  function dispose() {
    disposed = true;
    cancelWakeups();
    for (const generation of owned) {
      generation.dispatch.dispose();
      for (const oldDispatch of generation.retiredDispatches) oldDispatch.dispose();
    }
  }

  updatePresets(presets);
  const stages = Object.fromEntries(POOL_STAGES.map((stageKey) => [stageKey, {
    enqueue: (items, options) => enqueue(stageKey, items, options),
    feedback, release, snapshot: () => snapshot(stageKey),
    drainPending: () => drain(stageKey), drainBlocked: () => drain(stageKey, true),
    cancelWakeups, dispose,
  }]));
  return {
    maxTimeoutMs: tp.maxTimeoutMs,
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
