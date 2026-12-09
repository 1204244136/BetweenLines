const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createPoolDispatch, POOL_STAGES, MAX_POOL_ROW_ATTEMPTS,
  TIMEOUT_SCHEDULING_POLICY, resolveTimeoutPolicy,
} = require("../src/workbenches/translation-compare/ai/pool-dispatch");
const { CONCURRENCY_POLICY } = require("../src/workbenches/translation-compare/ai/concurrency-controller");

function fixture(t, presets, options = {}) {
  let timestamp = 10000;
  const scheduled = new Map();
  let wakes = 0;
  const timers = {
    setTimeout(callback, delay) {
      const id = {};
      scheduled.set(id, { callback, at: timestamp + delay });
      return id;
    },
    clearTimeout(id) { scheduled.delete(id); },
  };
  const pool = createPoolDispatch({
    presets, now: () => timestamp, timers, wake: () => { wakes += 1; },
    policy: { ...CONCURRENCY_POLICY, minStepIntervalMs: 1 }, ...options,
  });
  t.after(() => pool.dispose());
  return {
    pool, scheduled,
    get wakes() { return wakes; },
    advance(ms) {
      timestamp += ms;
      for (const [id, task] of [...scheduled]) {
        if (task.at > timestamp) continue;
        scheduled.delete(id);
        task.callback();
      }
    },
  };
}

const preset = (presetId, extra = {}) => ({ presetId, name: presetId, model: presetId, concurrency: 1, ...extra });
const row = (index, length = 5) => ({ index, jp: "原".repeat(length), cn: "译".repeat(length) });
const stageItem = (index, length = 5) => ({ row: row(index, length) });
const refusal = Object.assign(new Error("模型拒答"), { code: "MODEL_REFUSAL" });
const timeout = Object.assign(new Error("request timeout"), { code: "REQUEST_TIMEOUT" });
const rateLimit = { httpStatus: 429, message: "rate limit", retryAfter: "0.01" };

function finish(pool, next, kind = "success", error = undefined) {
  const feedback = pool.stages[next.stageKey].feedback(next.request, { kind, error });
  pool.stages[next.stageKey].release(next.request, { ok: kind === "success" });
  return feedback;
}

test("管道延迟按预设和阶段隔离，累计耗时与样本数形成加权平均", (t) => {
  const clock = fixture(t, [preset("shared")]);
  const { pool } = clock;
  const complete = (stage, index, milliseconds, kind = "success", error) => {
    pool.stages[stage].enqueue(stage === "stage1" ? row(index) : stageItem(index));
    const next = pool.take();
    assert.equal(next.stageKey, stage);
    clock.advance(milliseconds);
    finish(pool, next, kind, error);
  };
  complete("stage1", 1, 100);
  complete("stage1", 2, 300, "failure", timeout);
  complete("stage3", 3, 1000);
  const first = pool.stages.stage1.snapshot().presets[0];
  const second = pool.stages.stage2.snapshot().presets[0];
  const third = pool.stages.stage3.snapshot().presets[0];
  assert.deepEqual([first.latencyTotalMs, first.latencySamples, first.averageLatencyMs], [400, 2, 200]);
  assert.deepEqual([second.latencyTotalMs, second.latencySamples, second.averageLatencyMs], [0, 0, null]);
  assert.deepEqual([third.latencyTotalMs, third.latencySamples, third.averageLatencyMs], [1000, 1, 1000]);
  const total = pool.snapshot().presets[0];
  assert.equal(total.latencyTotalMs, 1400);
  assert.equal(total.latencySamples, 3);
  assert.equal(total.averageLatencyMs, 1400 / 3, "总平均按请求样本加权，不能平均各阶段均值");
});

test("未完成和取消请求不进入管道延迟样本，释放及多次反馈不重复计权", (t) => {
  for (const cancellation of ["without-feedback", "stopped-feedback", "success-then-stopped", "stopped-release"]) {
    const clock = fixture(t, [preset(cancellation)]);
    const { pool } = clock;
    pool.stages.stage1.enqueue(row(1));
    const next = pool.take();
    clock.advance(500);
    assert.equal(pool.stages.stage1.snapshot().presets[0].latencySamples, 0);
    if (cancellation === "success-then-stopped" || cancellation === "stopped-release") pool.stages.stage1.feedback(next.request, { kind: "success" });
    if (cancellation === "stopped-feedback" || cancellation === "success-then-stopped") pool.stages.stage1.feedback(next.request, { kind: "failure", error: timeout, stopped: true });
    pool.stages.stage1.release(next.request, { ok: false, stopped: cancellation === "stopped-release" });
    assert.deepEqual([
      pool.snapshot().presets[0].latencyTotalMs,
      pool.snapshot().presets[0].latencySamples,
      pool.snapshot().presets[0].averageLatencyMs,
    ], [0, 0, null], cancellation);
  }
  const clock = fixture(t, [preset("double-feedback")]);
  const { pool } = clock;
  pool.stages.stage2.enqueue(stageItem(2));
  const next = pool.take();
  clock.advance(25);
  pool.stages.stage2.feedback(next.request, { kind: "success" });
  pool.stages.stage2.feedback(next.request, { kind: "failure", error: timeout });
  clock.advance(75);
  assert.equal(pool.stages.stage2.release(next.request, { ok: false }), true);
  assert.equal(pool.stages.stage2.release(next.request, { ok: false }), false);
  const state = pool.stages.stage2.snapshot().presets[0];
  assert.deepEqual([state.latencyTotalMs, state.latencySamples, state.averageLatencyMs], [100, 1, 100]);
});

test("同阶段不同预设的管道延迟各自累计", (t) => {
  const clock = fixture(t, [preset("fast"), preset("slow")]);
  const { pool } = clock;
  pool.stages.stage1.enqueue([row(1), row(2)]);
  const fast = pool.take();
  const slow = pool.take();
  assert.equal(fast.item.presetId, "fast");
  assert.equal(slow.item.presetId, "slow");
  clock.advance(100); finish(pool, fast);
  clock.advance(300); finish(pool, slow);
  const values = pool.stages.stage1.snapshot().presets;
  assert.deepEqual(values.map((state) => [state.presetId, state.latencySamples, state.averageLatencyMs]), [["fast", 1, 100], ["slow", 1, 400]]);
});

test("拒答、限流和致命答复的完成尝试也保留各自管道耗时", (t) => {
  for (const [kind, error] of [["not-limited", refusal], ["rate-limit", rateLimit], ["fatal", { httpStatus: 401, message: "unauthorized" }]]) {
    const clock = fixture(t, [preset(kind)]);
    clock.pool.stages.stage3.enqueue(stageItem(1));
    const next = clock.pool.take();
    clock.advance(250);
    finish(clock.pool, next, kind, error);
    const state = clock.pool.stages.stage3.snapshot().presets[0];
    assert.deepEqual([state.latencyTotalMs, state.latencySamples, state.averageLatencyMs], [250, 1, 250], kind);
  }
});

test("移除同 ID 再加入后，旧请求耗时不进入新通道或其阶段样本", (t) => {
  const clock = fixture(t, [preset("same")]);
  const { pool } = clock;
  pool.stages.stage1.enqueue(row(1));
  const old = pool.take();
  clock.advance(10);
  pool.updatePresets([]);
  pool.updatePresets([preset("same")]);
  pool.stages.stage1.enqueue(row(2));
  const fresh = pool.take();
  clock.advance(100);
  finish(pool, fresh);
  clock.advance(500);
  finish(pool, old);
  for (const state of [pool.snapshot().presets[0], pool.stages.stage1.snapshot().presets[0]]) {
    assert.deepEqual([state.latencyTotalMs, state.latencySamples, state.averageLatencyMs], [100, 1, 100]);
  }
});

test("预设默认适用三个阶段，并发额度由三个阶段共享", (t) => {
  const { pool } = fixture(t, [preset("shared", { concurrency: 2 })]);
  pool.stages.stage1.enqueue(row(1));
  pool.stages.stage2.enqueue(stageItem(2));
  pool.stages.stage3.enqueue(stageItem(3));
  const first = pool.take();
  const second = pool.take();
  assert.equal(pool.take(), null);
  assert.equal(pool.snapshot().inFlight, 2);
  assert.equal(pool.snapshot().concurrencyMax, 2);
  assert.deepEqual(pool.snapshot().presets[0].stages, POOL_STAGES);
  assert.equal(first.item.presetConfig.model, "shared");
  finish(pool, first);
  const third = pool.take();
  assert.deepEqual(new Set([first.stageKey, second.stageKey, third.stageKey]), new Set(POOL_STAGES));
  assert.equal(pool.snapshot().inFlight, 2);
});

test("阶段优先级优先派发已就绪工作，高优先级无任务时接低优先级", (t) => {
  const { pool } = fixture(t, [preset("high", { stagePriorities: { stage1: 1, stage2: 2, stage3: 3 } })], { priorityEnabled: true });
  pool.stages.stage1.enqueue([row(1), row(2)]);
  const first = pool.take();
  assert.equal(first.stageKey, "stage1");
  pool.stages.stage3.enqueue(stageItem(3));
  finish(pool, first);
  const second = pool.take();
  assert.equal(second.stageKey, "stage3");
  finish(pool, second);
  assert.equal(pool.take().stageKey, "stage1");
});

test("关闭优先级按阶段轮转，显式空阶段列表不能接任务", (t) => {
  const { pool } = fixture(t, [preset("off", { stages: [] }), preset("all", { stagePriorities: { stage3: 100 } })]);
  pool.stages.stage1.enqueue([row(1), row(2)]);
  pool.stages.stage3.enqueue(stageItem(3));
  const first = pool.take();
  assert.equal(first.stageKey, "stage1");
  assert.equal(first.item.presetId, "all");
  finish(pool, first);
  assert.equal(pool.take().stageKey, "stage3");
});

test("拒答按预设、阶段和行排除，另一个预设可接手且其它行不受限", (t) => {
  const { pool } = fixture(t, [preset("sensitive"), preset("other")]);
  pool.stages.stage1.enqueue(row(1));
  const first = pool.take();
  assert.equal(first.item.presetId, "sensitive");
  finish(pool, first, "not-limited", refusal);
  pool.stages.stage1.enqueue(row(1));
  assert.equal(pool.take().item.presetId, "other");
  pool.stages.stage2.enqueue(stageItem(1));
  assert.equal(pool.take().item.presetId, "sensitive");
});

test("全部预设拒答后明确报告无可行重试而不是空转", (t) => {
  const { pool } = fixture(t, [preset("only")]);
  pool.stages.stage1.enqueue(row(1));
  finish(pool, pool.take(), "not-limited", refusal);
  assert.equal(pool.canRetry("stage1", row(1)), false);
  pool.stages.stage1.enqueue(row(1));
  assert.equal(pool.take(), null);
  assert.equal(pool.stages.stage1.snapshot().blockedPending, 1);
  assert.deepEqual(pool.stages.stage1.drainBlocked().map((item) => item.index), [1]);
  assert.equal(pool.snapshot().pending, 0);
});

test("超时预设偏好短文本，普通失败有有限的单行重试预算", (t) => {
  const { pool } = fixture(t, [preset("slow")]);
  pool.stages.stage1.enqueue(row(1, 100));
  finish(pool, pool.take(), "failure", timeout);
  pool.stages.stage1.enqueue([row(2, 100), row(3, 2)]);
  const short = pool.take();
  assert.equal(short.item.index, 3);
  finish(pool, short);
  pool.stages.stage1.drainPending();
  for (let count = 1; count < MAX_POOL_ROW_ATTEMPTS; count += 1) {
    pool.stages.stage1.enqueue(row(1));
    finish(pool, pool.take(), "failure", timeout);
  }
  assert.equal(pool.canRetry("stage1", row(1)), false);
  assert.equal(pool.canRetry("stage2", stageItem(1)), true);
  assert.equal(pool.snapshot().presets[0].profile.timeouts, MAX_POOL_ROW_ATTEMPTS);
});

test("同一预设限流阻挡所有阶段，健康预设可接收回队行", (t) => {
  const { pool } = fixture(t, [preset("limited"), preset("healthy")]);
  pool.stages.stage1.enqueue(row(1));
  const first = pool.take();
  assert.equal(finish(pool, first, "rate-limit", rateLimit).retry, true);
  pool.stages.stage3.enqueue(stageItem(2));
  const retry = pool.take();
  assert.equal(retry.item.presetId, "healthy");
  assert.equal(pool.take(), null);
  assert.equal(pool.snapshot().presets.find((item) => item.presetId === "limited").profile.rateLimits, 1);
});

test("限流通道唤醒后仍能从池中取工作，取消定时器后可重设", (t) => {
  const clock = fixture(t, [preset("limited")]);
  clock.pool.stages.stage1.enqueue(row(1));
  finish(clock.pool, clock.pool.take(), "rate-limit", rateLimit);
  clock.pool.cancelWakeups();
  assert.equal(clock.scheduled.size, 0);
  assert.equal(clock.pool.take(), null);
  assert.ok(clock.scheduled.size > 0);
  assert.equal(clock.pool.snapshot().waitReason, "rate_limit");
  clock.advance(1000);
  assert.ok(clock.wakes > 0);
  assert.ok(clock.pool.take());
});

test("致命错误停用共享通道，另一预设继续全部阶段", (t) => {
  const { pool } = fixture(t, [preset("broken"), preset("healthy")]);
  pool.stages.stage1.enqueue(row(1));
  finish(pool, pool.take(), "fatal", { httpStatus: 401, message: "unauthorized" });
  pool.stages.stage3.enqueue(stageItem(2));
  const next = pool.take();
  assert.equal(next.item.presetId, "healthy");
  assert.equal(pool.snapshot().presets.find((item) => item.presetId === "broken").breakerTripped, true);
  assert.equal(pool.stages.stage3.snapshot().breakerBroken, false);
});

test("共享池预设熔断后，该预设及阶段/池当前并发立即剔除其残留配额", (t) => {
  const { pool } = fixture(t, [preset("broken", { concurrency: 3 }), preset("healthy", { concurrency: 3 })]);
  const initialPool = pool.snapshot();
  assert.equal(initialPool.concurrency, 6);
  assert.equal(initialPool.concurrencyMax, 6);

  pool.stages.stage1.enqueue(row(1));
  finish(pool, pool.take(), "fatal", { httpStatus: 401, message: "unauthorized" });

  let afterFirstTrip = pool.snapshot();
  const broken = afterFirstTrip.presets.find((item) => item.presetId === "broken");
  const healthy = afterFirstTrip.presets.find((item) => item.presetId === "healthy");
  assert.equal(broken.breakerTripped, true);
  assert.equal(broken.quota, 0);
  assert.equal(afterFirstTrip.concurrency, healthy.quota);
  assert.equal(pool.stages.stage1.snapshot().concurrency, healthy.quota);
  assert.equal(afterFirstTrip.concurrencyMax, 6);

  pool.stages.stage3.enqueue(stageItem(2));
  finish(pool, pool.take(), "fatal", { httpStatus: 401, message: "unauthorized" });

  const afterAllTripped = pool.snapshot();
  assert.equal(afterAllTripped.breakerTrippedCount, 2);
  assert.equal(afterAllTripped.concurrency, 0, "全部预设熔断后共享池当前并发应为 0");
  assert.equal(pool.stages.stage1.snapshot().concurrency, 0);
  assert.equal(pool.stages.stage3.snapshot().concurrency, 0);
  assert.equal(afterAllTripped.concurrencyMax, 6);
});

test("限流后的收尾偏好不越过显式优先级", (t) => {
  const clock = fixture(t, [preset("limited", { stagePriorities: { stage1: 5, stage3: 1 } })], { priorityEnabled: true });
  const { pool } = clock;
  pool.stages.stage1.enqueue(row(1));
  finish(pool, pool.take(), "rate-limit", rateLimit);
  pool.stages.stage1.drainPending();
  pool.stages.stage1.enqueue([row(2), row(3)]);
  pool.stages.stage3.enqueue(stageItem(4));
  clock.advance(1000);
  assert.equal(pool.take().stageKey, "stage1");
});

test("移除再加入相同 ID 的迟到失败不污染新通道，迟到限流重新回池", (t) => {
  const { pool } = fixture(t, [preset("same", { concurrency: 2 })]);
  pool.stages.stage1.enqueue([row(1), row(2)]);
  const fatal = pool.take();
  const rate = pool.take();
  pool.updatePresets([]);
  assert.equal(pool.snapshot().presets.length, 0);
  assert.equal(pool.snapshot().inFlight, 2);
  pool.updatePresets([preset("same")]);
  const result = finish(pool, fatal, "fatal", { httpStatus: 401, message: "unauthorized" });
  assert.equal(result.events.some((event) => event.type === "trip"), false);
  assert.equal(finish(pool, rate, "rate-limit", rateLimit).retry, true);
  const state = pool.snapshot().presets[0];
  assert.equal(state.breakerTripped, false);
  assert.equal(state.completed, 0);
  assert.equal(state.profile.rateLimits, 0);
  const retry = pool.take();
  assert.equal(retry.item.index, 2);
  assert.equal(retry.item.presetId, "same");
});

test("热更新阶段资格即时生效，旧请求仍释放原通道且不会清掉其它阶段队列", (t) => {
  const { pool } = fixture(t, [preset("shared", { concurrency: 2 })]);
  pool.stages.stage1.enqueue([row(1), row(2)]);
  const first = pool.take();
  pool.stages.stage2.enqueue(stageItem(3));
  pool.updatePresets([preset("shared", { stages: ["stage2"] })]);
  assert.equal(pool.take().stageKey, "stage2");
  assert.equal(pool.stages.stage1.snapshot().blockedPending, 1);
  assert.deepEqual(pool.stages.stage1.drainPending().map((item) => item.index), [2]);
  finish(pool, first);
  assert.equal(pool.snapshot().inFlight, 1);
});

test("同一行的限流重试计数不跨阶段串用", (t) => {
  const clock = fixture(t, [preset("limited")]);
  const { pool } = clock;
  pool.stages.stage1.enqueue(row(1));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const next = pool.take();
    assert.ok(next);
    assert.equal(finish(pool, next, "rate-limit", rateLimit).retry, attempt < 3);
    clock.advance(1000);
  }
  pool.stages.stage2.enqueue(stageItem(1));
  assert.equal(finish(pool, pool.take(), "rate-limit", rateLimit).retry, true);
});

test("有过限流的预设在同优先级时先处理较小尾队列", (t) => {
  const clock = fixture(t, [preset("limited")]);
  const { pool } = clock;
  pool.stages.stage1.enqueue(row(1));
  finish(pool, pool.take(), "rate-limit", rateLimit);
  pool.stages.stage1.drainPending();
  pool.stages.stage1.enqueue([row(2), row(3), row(4)]);
  pool.stages.stage3.enqueue(stageItem(5));
  clock.advance(1000);
  assert.equal(pool.take().stageKey, "stage3");
});

test("重复预设 ID 只有一条通道，重加后的普通失败预算与旧请求隔离", (t) => {
  const { pool } = fixture(t, [preset("same"), preset("same")]);
  assert.equal(pool.snapshot().presetCount, 1);
  pool.stages.stage1.enqueue(row(1));
  const old = pool.take();
  pool.updatePresets([]);
  pool.updatePresets([preset("same")]);
  finish(pool, old, "failure", timeout);
  for (let attempt = 0; attempt < MAX_POOL_ROW_ATTEMPTS; attempt += 1) {
    assert.equal(pool.canRetry("stage1", row(1)), true);
    pool.stages.stage1.enqueue(row(1));
    finish(pool, pool.take(), "failure", timeout);
  }
  assert.equal(pool.canRetry("stage1", row(1)), false);
});

test("移除重加不清除本次池运行已观察到的拒答", (t) => {
  const { pool } = fixture(t, [preset("same")]);
  pool.stages.stage1.enqueue(row(1));
  const old = pool.take();
  pool.updatePresets([]);
  pool.updatePresets([preset("same")]);
  finish(pool, old, "not-limited", refusal);
  assert.equal(pool.canRetry("stage1", row(1)), false);
  assert.equal(pool.canRetry("stage2", stageItem(1)), true);
  assert.equal(pool.snapshot().presets[0].profile.refusals, 0);
});

test("速度感知选型：快慢预设形成样本后优先喂满快预设，相近速度保持均衡轮转", (t) => {
  const clock = fixture(t, [preset("slow", { concurrency: 2 }), preset("fast", { concurrency: 2 })]);
  const { pool } = clock;
  pool.stages.stage1.enqueue([row(1), row(2), row(3), row(4)]);
  const s1 = pool.take();
  const f1 = pool.take();
  assert.equal(s1.item.presetId, "slow");
  assert.equal(f1.item.presetId, "fast");
  clock.advance(200);
  finish(pool, f1);
  const f2 = pool.take();
  assert.equal(f2.item.presetId, "fast");
  clock.advance(200);
  finish(pool, f2);
  clock.advance(25000);
  finish(pool, s1);

  pool.stages.stage1.enqueue([row(5), row(6)]);
  const nextA = pool.take();
  const nextB = pool.take();
  assert.equal(nextA.item.presetId, "fast");
  assert.equal(nextB.item.presetId, "fast", "快预设未满配额前应优先承接");
  finish(pool, nextA);
  finish(pool, nextB);

  const balancedClock = fixture(t, [preset("p1", { concurrency: 2 }), preset("p2", { concurrency: 2 })]);
  balancedClock.pool.stages.stage1.enqueue([row(1), row(2), row(3), row(4)]);
  const p1 = balancedClock.pool.take();
  const p2 = balancedClock.pool.take();
  balancedClock.advance(1000);
  finish(balancedClock.pool, p1);
  balancedClock.advance(80);
  finish(balancedClock.pool, p2);
  const b1 = balancedClock.pool.take();
  const b2 = balancedClock.pool.take();
  assert.notEqual(b1.item.presetId, b2.item.presetId, "相近延迟应继续轮转均衡");
});

test("近期延迟突变感知：EWMA 与窗口及时抬升近期延迟并让位给健康快预设", (t) => {
  const clock = fixture(t, [preset("degraded", { concurrency: 2 }), preset("steady", { concurrency: 2 })]);
  const { pool } = clock;
  for (let i = 1; i <= 4; i += 1) {
    pool.stages.stage1.enqueue([row(i * 10 + 1), row(i * 10 + 2)]);
    const a = pool.take();
    const b = pool.take();
    clock.advance(500);
    finish(pool, a);
    finish(pool, b);
  }
  pool.stages.stage1.enqueue([row(101), row(102), row(103), row(104)]);
  const d1 = pool.take();
  const s1 = pool.take();
  const degradedReq = d1.item.presetId === "degraded" ? d1 : s1;
  const steadyReq = d1.item.presetId === "steady" ? d1 : s1;
  clock.advance(500);
  finish(pool, steadyReq);
  clock.advance(30000);
  finish(pool, degradedReq);
  const degradedSnap = pool.snapshot().presets.find((item) => item.presetId === "degraded");
  const steadySnap = pool.snapshot().presets.find((item) => item.presetId === "steady");
  assert.ok(degradedSnap.recentLatencyMs > steadySnap.recentLatencyMs * 2);
  const picked = pool.take();
  assert.equal(picked.item.presetId, "steady");
});

test("重试优先换预设：同阶段同行失败后优先改派未尝试过的健康预设", (t) => {
  const clock = fixture(t, [preset("a"), preset("b")]);
  const { pool } = clock;
  pool.stages.stage1.enqueue(row(1));
  const first = pool.take();
  assert.equal(first.item.presetId, "a");
  clock.advance(200);
  finish(pool, first, "failure", timeout);
  pool.stages.stage1.enqueue(row(1));
  const retry = pool.take();
  assert.equal(retry.item.presetId, "b", "同一行超时后应优先派给未尝试过的预设 b");
});

test("尾单保护：快预设即将排空时不把最后待办交给慢预设，快预设全停用时慢预设兜底", (t) => {
  const clock = fixture(t, [preset("fast", { concurrency: 2 }), preset("slow", { concurrency: 2 })]);
  const { pool } = clock;
  pool.stages.stage1.enqueue([row(1), row(2), row(3)]);
  const f1 = pool.take();
  const s1 = pool.take();
  clock.advance(100);
  finish(pool, f1);
  const f2 = pool.take();
  assert.equal(f2.item.presetId, "fast");
  clock.advance(100);
  finish(pool, f2);
  clock.advance(30000);
  finish(pool, s1);

  pool.stages.stage1.enqueue([row(4), row(5)]);
  const busyFast = pool.take();
  assert.equal(busyFast.item.presetId, "fast");
  assert.equal(pool.take().item.presetId, "fast");
  pool.stages.stage1.enqueue(row(6));
  assert.equal(pool.take(), null, "快预设在途且预计很快排空时，慢预设不得抢走尾单");

  finish(pool, busyFast, "fatal", { httpStatus: 401, message: "unauthorized" });
  const fallback = pool.take();
  assert.equal(fallback.item.presetId, "slow", "快预设停用后慢预设必须立即接管兜底");
});

test("多预设超时冷却阶梯与并发软压制：存在替代预设时收紧配额与冷却，独苗立即兜底", (t) => {
  const clock = fixture(t, [preset("slow", { concurrency: 4 }), preset("healthy", { concurrency: 4 })]);
  const { pool } = clock;
  pool.stages.stage1.enqueue([row(1), row(2), row(3), row(4)]);
  const picks = [pool.take(), pool.take()];
  const slowReq = picks.find((item) => item.item.presetId === "slow");
  const healthyReq = picks.find((item) => item.item.presetId === "healthy");
  finish(pool, healthyReq);

  const fb1 = finish(pool, slowReq, "failure", Object.assign(new Error("timeout"), {
    code: "REQUEST_TIMEOUT", adaptiveTimeout: true, adaptiveReason: "peer_baseline",
  }));
  assert.ok(fb1.events.some((event) => event.type === "log" && /\[超时调度\]/.test(event.message)));

  let state = pool.snapshot().presets.find((item) => item.presetId === "slow");
  assert.equal(state.waitReason, "cooldown");
  assert.equal(state.retryAt, 10000 + TIMEOUT_SCHEDULING_POLICY.timeoutCooldownsMs[0]);
  assert.equal(state.quota, 1, "起步 3 减半后为 1");

  clock.advance(TIMEOUT_SCHEDULING_POLICY.timeoutCooldownsMs[0]);
  // 占满 healthy 的当前配额，让已解除冷却的 slow 承接探测
  pool.stages.stage1.enqueue([row(5), row(6), row(7), row(8), row(9)]);
  const healthyBusy = [];
  for (let i = 0; i < 3; i += 1) healthyBusy.push(pool.take());
  assert.ok(healthyBusy.every((item) => item.item.presetId === "healthy"));
  const slowProbe = pool.take();
  assert.equal(slowProbe.item.presetId, "slow");
  finish(pool, slowProbe, "failure", Object.assign(new Error("timeout"), {
    code: "REQUEST_TIMEOUT", adaptiveTimeout: true, adaptiveReason: "peer_baseline",
  }));
  state = pool.snapshot().presets.find((item) => item.presetId === "slow");
  assert.equal(state.retryAt, 10000 + TIMEOUT_SCHEDULING_POLICY.timeoutCooldownsMs[0] + TIMEOUT_SCHEDULING_POLICY.timeoutCooldownsMs[1]);

  // 停用 healthy 后，slow 成为唯一健康预设，冷却必须立即失效以便兜底
  finish(pool, healthyBusy[0], "fatal", { httpStatus: 401, message: "unauthorized" });
  finish(pool, healthyBusy[1]);
  finish(pool, healthyBusy[2]);
  pool.stages.stage1.enqueue(row(10));
  const fallback = pool.take();
  assert.equal(fallback.item.presetId, "slow", "池中无替代预设时冷却自动失效");
  finish(pool, fallback, "success");
  assert.equal(pool.snapshot().presets.find((item) => item.presetId === "slow").consecutiveTimeouts, 0);
});

test("自适应超时与在途看门狗：同行快基线触发中止、冷启动轮换与二次放宽、自身基线及熔断隔离", (t) => {
  // 1. 循环模式：T=0 时无快样本，看门狗在快同行完成并建立 2 个样本后按 peer_baseline 中止在途慢请求
  const clock = fixture(t, [preset("slow"), preset("fast")], { mode: "loop" });
  const { pool } = clock;
  pool.stages.stage1.enqueue([row(1), row(2), row(3)]);
  const s1 = pool.take();
  const f1 = pool.take();
  assert.equal(s1.item.presetId, "slow");
  assert.equal(f1.item.presetId, "fast");
  let abortedMeta = null;
  pool.attachCall(s1.request, { startedAt: 10000, abort: (meta) => { abortedMeta = meta; } });
  clock.advance(2000);
  finish(pool, f1);
  pool.stages.stage1.enqueue(row(4));
  const f2 = pool.take();
  clock.advance(2000);
  finish(pool, f2);
  assert.equal(abortedMeta, null, "尚未达到 peer_baseline 下限 45s，不提前误杀");
  clock.advance(41000);
  assert.ok(abortedMeta, "达到动态超时上限 45s 后看门狗应触发中止");
  assert.equal(abortedMeta.reason, "peer_baseline");
  assert.equal(abortedMeta.presetId, "slow");
  pool.detachCall(s1.request);
  finish(pool, s1, "failure", Object.assign(new Error("timeout"), {
    code: "REQUEST_TIMEOUT", adaptiveTimeout: true, adaptiveReason: "peer_baseline",
  }));

  // 前 4 次主动切换超时不喂入永久错误率熔断，第 5 次仍无成功则进入失败窗口
  pool.stages.stage1.enqueue(row(5));
  const fastBusy = pool.take();
  assert.equal(fastBusy.item.presetId, "fast");
  for (let streak = 2; streak <= 5; streak += 1) {
    clock.advance(200000);
    pool.stages.stage1.enqueue(row(10 + streak));
    const retrySlow = pool.take();
    assert.equal(retrySlow.item.presetId, "slow");
    finish(pool, retrySlow, "failure", Object.assign(new Error("timeout"), {
      code: "REQUEST_TIMEOUT", adaptiveTimeout: true, adaptiveReason: "peer_baseline",
    }));
  }
  assert.equal(pool.snapshot().presets.find((item) => item.presetId === "slow").consecutiveTimeouts, 5);
  finish(pool, fastBusy);

  // 2. 冷启动单行尾单：90s 切给第 2 个空闲预设，第 2 个预设放宽至 300s 不误杀
  const coldClock = fixture(t, [preset("p1"), preset("p2")], { mode: "loop" });
  coldClock.pool.stages.stage3.enqueue(stageItem(1344));
  const c1 = coldClock.pool.take();
  assert.equal(c1.item.presetId, "p1");
  let coldAbort = null;
  coldClock.pool.attachCall(c1.request, { startedAt: 10000, abort: (meta) => { coldAbort = meta; } });
  coldClock.advance(TIMEOUT_SCHEDULING_POLICY.coldStartFailoverMs);
  assert.ok(coldAbort);
  assert.equal(coldAbort.reason, "cold_start_failover");
  coldClock.pool.detachCall(c1.request);
  finish(coldClock.pool, c1, "failure", Object.assign(new Error("timeout"), {
    code: "REQUEST_TIMEOUT", adaptiveTimeout: true, adaptiveReason: "cold_start_failover",
  }));
  coldClock.pool.stages.stage3.enqueue(stageItem(1344));
  const c2 = coldClock.pool.take();
  assert.equal(c2.item.presetId, "p2");
  assert.equal(coldClock.pool.computeTimeout(c2.request).reason, "default");
  assert.equal(coldClock.pool.computeTimeout(c2.request).timeoutMs, TIMEOUT_SCHEDULING_POLICY.maxTimeoutMs);

  // 3. 常规模式与单预设自身基线：常规模式不启用冷启动切换；单预设 < 8 成功保持 300s，>= 8 成功按 5x 保底 90s
  const normalClock = fixture(t, [preset("single"), preset("other")], { mode: "normal" });
  normalClock.pool.stages.stage1.enqueue(row(1));
  const n1 = normalClock.pool.take();
  assert.equal(normalClock.pool.computeTimeout(n1.request).reason, "default");

  const soloClock = fixture(t, [preset("solo")], { mode: "loop" });
  for (let i = 1; i <= 7; i += 1) {
    soloClock.pool.stages.stage1.enqueue(row(i));
    const req = soloClock.pool.take();
    assert.equal(soloClock.pool.computeTimeout(req.request).reason, "default");
    soloClock.advance(20000);
    finish(soloClock.pool, req);
  }
  soloClock.pool.stages.stage1.enqueue(row(8));
  const req8 = soloClock.pool.take();
  assert.equal(soloClock.pool.computeTimeout(req8.request).reason, "default");
  soloClock.advance(20000);
  finish(soloClock.pool, req8);
  soloClock.pool.stages.stage1.enqueue(row(9));
  const req9 = soloClock.pool.take();
  const selfBudget = soloClock.pool.computeTimeout(req9.request);
  assert.equal(selfBudget.reason, "self_baseline");
  assert.equal(selfBudget.timeoutMs, 100000);

  // 4. cancelWakeups / dispose 清空看门狗
  const scaled = resolveTimeoutPolicy({}, 0.01);
  assert.equal(scaled.maxTimeoutMs, 3000);
  const disposeClock = fixture(t, [preset("d1"), preset("d2")], { mode: "loop" });
  disposeClock.pool.stages.stage1.enqueue(row(1));
  const dr = disposeClock.pool.take();
  disposeClock.pool.attachCall(dr.request, { startedAt: 10000, abort: () => {} });
  assert.ok(disposeClock.scheduled.size > 0);
  disposeClock.pool.cancelWakeups();
  assert.equal(disposeClock.scheduled.size, 0);
});

test("循环模式错误率熔断进入冷却阶梯后单发探测复活，旧在途迟到不污染新通道", (t) => {
  const clock = fixture(t, [preset("unstable", { concurrency: 6 }), preset("healthy", { concurrency: 2 })], {
    mode: "loop", recoveryScale: 0.001,
  });
  const { pool } = clock;
  const rows = Array.from({ length: 16 }, (_, index) => row(index + 1));
  pool.stages.stage1.enqueue(rows);

  // 取满 3 个 unstable 与 2 个 healthy（healthy 占满后后续补取全部走 unstable）。
  const takenUnstable = [];
  const takenHealthy = [];
  for (let i = 0; i < 5; i += 1) {
    const req = pool.take();
    assert.ok(req);
    if (req.item.presetId === "unstable") takenUnstable.push(req);
    else takenHealthy.push(req);
  }
  assert.equal(takenUnstable.length, 3);
  assert.equal(takenHealthy.length, 2);
  const lateFromOldGen = takenUnstable.pop();

  let coolingLog = null;
  for (let i = 0; i < 10; i += 1) {
    const target = i < takenUnstable.length ? takenUnstable[i] : (() => {
      const next = pool.take();
      assert.equal(next.item.presetId, "unstable");
      return next;
    })();
    const fb = finish(pool, target, "failure", { httpStatus: 500, message: "upstream 500" });
    const log = fb.events.find((event) => event.type === "log" && /\[熔断恢复\]/.test(event.message));
    if (log) coolingLog = log.message;
  }
  assert.ok(coolingLog, "循环模式下非致命错误率熔断应进入恢复冷却日志而非永久停用");

  let snap = pool.snapshot();
  const coolingPreset = snap.presets.find((item) => item.presetId === "unstable");
  assert.equal(coolingPreset.breakerTripped, false, "冷却恢复中的预设不得标记为永久停用");
  assert.equal(coolingPreset.breakerState, "open");
  assert.equal(coolingPreset.waitReason, "cooldown");
  assert.equal(coolingPreset.quota, 0);
  assert.equal(coolingPreset.recoveryCycle, 1);
  assert.equal(coolingPreset.inFlight, 1, "旧代次尚未 release 的在途请求仍应如实显示");

  // 推进第一档冷却后应进入 half-open 并只放行 1 个探测请求（此时 healthy 仍占满 2/2）
  clock.advance(Math.max(1, Math.round(TIMEOUT_SCHEDULING_POLICY.recoveryCooldownsMs[0] * 0.001)));
  snap = pool.snapshot();
  assert.equal(snap.presets.find((item) => item.presetId === "unstable").breakerState, "half-open");
  assert.equal(snap.presets.find((item) => item.presetId === "unstable").quota, 1);

  const probe = pool.take();
  assert.equal(probe.item.presetId, "unstable");
  assert.equal(pool.take(), null, "半开探测期间严格单发，不能发第二个请求");
  for (const h of takenHealthy) finish(pool, h);

  // 旧代次迟到失败在探测途中回来，不得污染或打断探测中的新代次通道
  const staleFb = finish(pool, lateFromOldGen, "failure", { httpStatus: 500, message: "stale failure" });
  assert.equal(staleFb.events.some((event) => event.type === "trip"), false);
  assert.equal(pool.snapshot().presets.find((item) => item.presetId === "unstable").breakerState, "half-open");

  // 探测成功复活，并发从 1 起步并清零当前代次 attempts
  const okFb = finish(pool, probe, "success");
  assert.ok(okFb.events.some((event) => event.type === "recovered" && event.presetId === "unstable"));
  snap = pool.snapshot().presets.find((item) => item.presetId === "unstable");
  assert.equal(snap.breakerState, "closed");
  assert.equal(snap.breakerTripped, false);
  assert.equal(snap.recoveryCycle, 0);
});

test("循环模式探测遇 429 推进下一档冷却、不卡死，耗尽全部档位后永久停用；常规模式直接停用", (t) => {
  const loopClock = fixture(t, [preset("flaky")], { mode: "loop", recoveryScale: 0.001 });
  const lp = loopClock.pool;
  lp.stages.stage1.enqueue(Array.from({ length: 15 }, (_, index) => row(index + 1)));
  for (let i = 0; i < 10; i += 1) {
    finish(lp, lp.take(), "failure", { httpStatus: 500, message: "500" });
  }
  const ladder = TIMEOUT_SCHEDULING_POLICY.recoveryCooldownsMs.map((ms) => Math.max(1, Math.round(ms * 0.001)));
  // 第 1 档探测遇 429
  loopClock.advance(ladder[0]);
  const probeLimit = lp.take();
  assert.ok(probeLimit);
  const limitFb = finish(lp, probeLimit, "rate-limit", rateLimit);
  assert.equal(limitFb.retry, true, "探测遇 429 应放回队列并进入下一档冷却");
  assert.equal(lp.snapshot().presets[0].recoveryCycle, 2);

  // 后续第 2/3/4 档探测均失败，耗尽后永久停用
  for (let cycle = 2; cycle <= ladder.length; cycle += 1) {
    loopClock.advance(ladder[cycle - 1]);
    const p = lp.take();
    assert.ok(p, `第 ${cycle} 档冷却到期后应放出探测请求`);
    const fb = finish(lp, p, "failure", { httpStatus: 500, message: "500" });
    if (cycle < ladder.length) {
      assert.equal(lp.snapshot().presets[0].breakerTripped, false);
      assert.equal(lp.snapshot().presets[0].recoveryCycle, cycle + 1);
    } else {
      assert.ok(fb.events.some((event) => event.type === "trip"));
      assert.equal(lp.snapshot().presets[0].breakerTripped, true);
      assert.equal(lp.snapshot().presets[0].quota, 0);
    }
  }

  // 常规模式仍直接永久停用
  const normalClock = fixture(t, [preset("normal")], { mode: "normal" });
  normalClock.pool.stages.stage1.enqueue(Array.from({ length: 12 }, (_, index) => row(index + 1)));
  for (let i = 0; i < 10; i += 1) {
    const fb = finish(normalClock.pool, normalClock.pool.take(), "failure", { httpStatus: 500, message: "500" });
    if (i === 9) assert.ok(fb.events.some((event) => event.type === "trip"));
  }
  assert.equal(normalClock.pool.snapshot().presets[0].breakerTripped, true);
});

test("0 成功连续 6 次超时触发 timeout-streak 熔断，超时降额按整轮成功受控放宽，支持 resetPresetIds 热恢复", (t) => {
  const clock = fixture(t, [preset("zombie", { concurrency: 4 }), preset("backup", { concurrency: 1 })], {
    mode: "normal",
  });
  const { pool } = clock;
  pool.stages.stage1.enqueue(Array.from({ length: 12 }, (_, index) => row(index + 1)));
  // 占满 backup（1/1），让 zombie 连续承受 6 次超时触发 timeout-streak
  const firstA = pool.take();
  const firstB = pool.take();
  const backupHold = firstA.item.presetId === "backup" ? firstA : firstB;
  let zombieFirst = firstA.item.presetId === "zombie" ? firstA : firstB;
  assert.equal(backupHold.item.presetId, "backup");
  assert.equal(zombieFirst.item.presetId, "zombie");

  for (let streak = 1; streak <= 6; streak += 1) {
    const chosen = streak === 1 ? zombieFirst : (() => {
      clock.advance(200000);
      const next = pool.take();
      assert.equal(next.item.presetId, "zombie");
      return next;
    })();
    const fb = finish(pool, chosen, "failure", Object.assign(new Error("timeout"), {
      code: "REQUEST_TIMEOUT", adaptiveTimeout: true, adaptiveReason: "peer_baseline",
    }));
    if (streak < 6) {
      assert.equal(fb.events.some((event) => event.type === "trip"), false);
    } else {
      const trip = fb.events.find((event) => event.type === "trip");
      assert.ok(trip);
      assert.equal(trip.trip.kind, "timeout-streak");
    }
  }
  finish(pool, backupHold);
  assert.equal(pool.snapshot().presets.find((item) => item.presetId === "zombie").breakerTripped, true);
  assert.equal(pool.snapshot().presets.find((item) => item.presetId === "zombie").breakerTripKind, "timeout-streak");

  // 触发一次拒答验证热恢复后拒答记忆仍保留，但预设可立即重新接活
  const rowRefused = row(99);
  pool.stages.stage1.enqueue(rowRefused);
  const rReq = pool.take();
  assert.equal(rReq.item.presetId, "backup");
  finish(pool, rReq, "not-limited", refusal);
  const resetRes = pool.updatePresets([preset("zombie", { concurrency: 4 }), preset("backup", { concurrency: 1 })], {
    resetPresetIds: ["zombie"],
  });
  assert.deepEqual(resetRes.reset, ["zombie"]);
  assert.equal(pool.snapshot().presets[0].presetId, "zombie", "原地恢复须保持预设顺序");
  assert.equal(pool.snapshot().presets[0].breakerTripped, false);
  assert.equal(pool.snapshot().presets[0].quota, 3);
});

test("冷启动切换边界：慢同行封顶基线不跌回、有待办或同行在忙不误杀、同步过渡期推迟复核并按空闲配额切走", (t) => {
  // 1. 慢同行基线封顶 maxTimeoutMs (300s) 时，peer 已建立样本，computeTimeout 为 default，不得跌回 90s cold_start_failover
  const cappedClock = fixture(t, [preset("p1"), preset("p2")], { mode: "loop" });
  cappedClock.pool.stages.stage1.enqueue([row(1), row(2), row(3)]);
  const b1 = cappedClock.pool.take();
  const b2 = cappedClock.pool.take();
  const p2First = b1.item.presetId === "p2" ? b1 : b2;
  const p1Held = b1.item.presetId === "p1" ? b1 : b2;
  let p1CappedAbort = null;
  cappedClock.pool.attachCall(p1Held.request, { startedAt: 10000, abort: (meta) => { p1CappedAbort = meta; } });
  cappedClock.advance(85000);
  finish(cappedClock.pool, p2First); // p2 样本 1: 85s
  const p2Second = cappedClock.pool.take();
  assert.equal(p2Second.item.presetId, "p2");
  cappedClock.advance(85000);
  finish(cappedClock.pool, p2Second); // p2 样本 2: 85s (85s * 4 = 340s -> 封顶 300s)
  assert.equal(cappedClock.pool.snapshot().pending, 0, "p2 空闲且 pending 已空");
  const cappedBudget = cappedClock.pool.computeTimeout(p1Held.request);
  assert.equal(cappedBudget.reason, "default");
  assert.equal(cappedBudget.timeoutMs, TIMEOUT_SCHEDULING_POLICY.maxTimeoutMs);
  assert.equal(p1CappedAbort, null, "p1 已达 170s 仍不应被 90s cold_start_failover 误杀");
  cappedClock.pool.detachCall(p1Held.request);
  finish(cappedClock.pool, p1Held);

  // 2. pending 非空（有待派发任务）时，即使 p2 当前 inFlight=0 也不触发 cold_start_failover
  const queuedClock = fixture(t, [preset("p1"), preset("p2")], { mode: "loop" });
  queuedClock.pool.stages.stage1.enqueue([row(1), row(2)]);
  const q1 = queuedClock.pool.take();
  assert.equal(queuedClock.pool.snapshot().pending, 1);
  assert.equal(queuedClock.pool.computeTimeout(q1.request).reason, "default");
  finish(queuedClock.pool, q1);

  // 3. 同行都在忙（inFlight > 0，即使未打满 quota=3）且 pending 为空，推进 90s 双方均不被中止
  const busyPeersClock = fixture(t, [preset("p1", { concurrency: 3 }), preset("p2", { concurrency: 3 })], { mode: "loop" });
  busyPeersClock.pool.stages.stage1.enqueue([row(1), row(2)]);
  const bp1 = busyPeersClock.pool.take();
  const bp2 = busyPeersClock.pool.take();
  let abortA = null;
  let abortB = null;
  busyPeersClock.pool.attachCall(bp1.request, { startedAt: 10000, abort: (meta) => { abortA = meta; } });
  busyPeersClock.pool.attachCall(bp2.request, { startedAt: 10000, abort: (meta) => { abortB = meta; } });
  busyPeersClock.advance(TIMEOUT_SCHEDULING_POLICY.coldStartFailoverMs + 10000);
  assert.equal(abortA, null);
  assert.equal(abortB, null);
  busyPeersClock.pool.detachCall(bp1.request);
  busyPeersClock.pool.detachCall(bp2.request);
  finish(busyPeersClock.pool, bp1);
  finish(busyPeersClock.pool, bp2);

  // 4. 自身已有 >=2 次 >=90s 慢样本，或空闲同行仅有 1 次 >=90s 慢样本，均不触发 90s cold_start_failover
  const selfSlowClock = fixture(t, [preset("p1"), preset("p2", { stages: ["stage3"] })], { mode: "loop" });
  for (let i = 1; i <= 2; i += 1) {
    selfSlowClock.pool.stages.stage1.enqueue(row(i));
    const req = selfSlowClock.pool.take();
    selfSlowClock.advance(100000);
    finish(selfSlowClock.pool, req);
  }
  selfSlowClock.pool.stages.stage3.enqueue([stageItem(3), stageItem(4)]);
  const takeA = selfSlowClock.pool.take();
  const takeB = selfSlowClock.pool.take();
  const slowSelf3 = takeA.item.presetId === "p1" ? takeA : takeB;
  const holdP2 = takeA.item.presetId === "p2" ? takeA : takeB;
  assert.equal(slowSelf3.item.presetId, "p1");
  selfSlowClock.pool.stages.stage3.feedback(holdP2.request, { kind: "success", stopped: true });
  selfSlowClock.pool.stages.stage3.release(holdP2.request, { stopped: true });
  assert.equal(selfSlowClock.pool.computeTimeout(slowSelf3.request).reason, "default");
  finish(selfSlowClock.pool, slowSelf3);

  const peerOneSlowClock = fixture(t, [preset("p1"), preset("p2")], { mode: "loop" });
  peerOneSlowClock.pool.stages.stage1.enqueue([row(1), row(2)]);
  const pa = peerOneSlowClock.pool.take();
  const pb = peerOneSlowClock.pool.take();
  const oneP2 = pa.item.presetId === "p2" ? pa : pb;
  const oneP1 = pa.item.presetId === "p1" ? pa : pb;
  peerOneSlowClock.advance(95000);
  finish(peerOneSlowClock.pool, oneP2); // p2 只有 1 次样本但 >= 90s
  assert.equal(peerOneSlowClock.pool.computeTimeout(oneP1.request).reason, "default");
  finish(peerOneSlowClock.pool, oneP1);

  // 5. 同步过渡期推迟复核：updatePresets 新加空闲 p2 时已有 p1 请求满 100s，同步调用期间不立即抢杀；
  //    10ms 内 p2 若领走新任务则不中止，若仍空闲则定时器 tick 触发 cold_start_failover
  const deferBusyClock = fixture(t, [preset("p1")], { mode: "loop" });
  deferBusyClock.pool.stages.stage1.enqueue(row(1));
  const dr1 = deferBusyClock.pool.take();
  let deferredAbort1 = null;
  deferBusyClock.pool.attachCall(dr1.request, { startedAt: 10000, abort: (meta) => { deferredAbort1 = meta; } });
  deferBusyClock.advance(100000);
  deferBusyClock.pool.updatePresets([preset("p1"), preset("p2")]);
  assert.equal(deferredAbort1, null, "同步状态更新期间不得立即抢杀");
  deferBusyClock.pool.stages.stage1.enqueue(row(2));
  const dr2 = deferBusyClock.pool.take();
  assert.equal(dr2.item.presetId, "p2");
  deferBusyClock.advance(15);
  assert.equal(deferredAbort1, null, "p2 在 10ms 窗口内已接活，推迟复核后不应误杀 p1");
  deferBusyClock.pool.detachCall(dr1.request);
  finish(deferBusyClock.pool, dr1);
  finish(deferBusyClock.pool, dr2);

  const deferIdleClock = fixture(t, [preset("p1")], { mode: "loop" });
  deferIdleClock.pool.stages.stage1.enqueue(row(1));
  const ir1 = deferIdleClock.pool.take();
  let deferredAbort2 = null;
  deferIdleClock.pool.attachCall(ir1.request, { startedAt: 10000, abort: (meta) => { deferredAbort2 = meta; } });
  deferIdleClock.advance(100000);
  deferIdleClock.pool.updatePresets([preset("p1"), preset("p2")]);
  assert.equal(deferredAbort2, null, "同步 updatePresets 当下不立即中止");
  deferIdleClock.advance(10);
  assert.ok(deferredAbort2, "10ms 复核时 p2 仍完全空闲无待办，应触发冷启动切换");
  assert.equal(deferredAbort2.reason, "cold_start_failover");
  deferIdleClock.pool.detachCall(ir1.request);
  finish(deferIdleClock.pool, ir1);

  // 6. 按空闲同行配额受控切换：p1 有 3 条请求同时满 90s，空闲同行 p2 配额为 1，单次看门狗仅切走 1 条
  const quotaCap2 = fixture(t, [preset("p1", { concurrency: 3 }), preset("p2", { concurrency: 1 })], { mode: "loop" });
  quotaCap2.pool.stages.stage1.enqueue([row(1), row(2), row(3), row(4)]);
  const firstFour = [quotaCap2.pool.take(), quotaCap2.pool.take(), quotaCap2.pool.take(), quotaCap2.pool.take()];
  const p2Hold = firstFour.find((r) => r.item.presetId === "p2");
  const p1Three = firstFour.filter((r) => r.item.presetId === "p1");
  assert.equal(p1Three.length, 3);
  assert.ok(p2Hold);
  const abortedRows = [];
  for (const r of p1Three) {
    quotaCap2.pool.attachCall(r.request, {
      startedAt: 10000,
      abort: (meta) => { abortedRows.push(meta.rowIndex); },
    });
  }
  quotaCap2.pool.detachCall(p2Hold.request);
  quotaCap2.pool.stages.stage1.feedback(p2Hold.request, { kind: "success", stopped: true });
  quotaCap2.pool.stages.stage1.release(p2Hold.request, { stopped: true });
  // 此时 p2 完全空闲且 quota=1、0 样本，pending 为空，p1 上有 3 条请求等待
  quotaCap2.advance(TIMEOUT_SCHEDULING_POLICY.coldStartFailoverMs);
  assert.equal(abortedRows.length, 1, "空闲同行配额仅 1，单次看门狗只应切走 1 条在途请求");
  for (const r of p1Three) {
    quotaCap2.pool.detachCall(r.request);
    finish(quotaCap2.pool, r);
  }
});
