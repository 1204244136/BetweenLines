const test = require("node:test");
const assert = require("node:assert/strict");
const { createWorkbench, storageFixture } = require("./workbench-fixture");

const stages = ["stage1", "stage2", "stage3"];
const plain = (value) => JSON.parse(JSON.stringify(value));

function poolStatus(overrides = {}) {
  const preset = {
    presetId: "p1", name: "共享模型", stages: ["stage1", "stage2"],
    inFlight: 3, pending: 0, quota: 3, configuredConcurrency: 4,
    activeRows: [1, 2, 3], waitReason: "", retryAt: 0,
  };
  const stagePreset = (inFlight, activeRows) => ({ ...preset, inFlight, activeRows });
  return {
    kind: "proofread", projectKey: "project", rowsSignature: "rows", runId: "pool-flow",
    running: true, poolEnabled: true, poolSupported: true, stageMode: "all",
    poolRuntime: { mode: "normal", state: "running", round: 1, presets: [preset] },
    stageControls: Object.fromEntries(stages.map((stage) => [stage, { running: stage !== "stage3", stopRequested: false }])),
    stagePipelines: {
      stage1: { inFlight: 1, pending: 0, activeRows: [1], concurrency: 3, concurrencyMax: 4 },
      stage2: { inFlight: 2, pending: 0, activeRows: [2, 3], concurrency: 3, concurrencyMax: 4 },
      stage3: { inFlight: 0, pending: 0, activeRows: [], concurrency: 0, concurrencyMax: 0 },
    },
    presetPipelines: {
      stage1: [stagePreset(1, [1])], stage2: [stagePreset(2, [2, 3])], stage3: [],
    },
    total: 3, queued: 0, results: [],
    ...overrides,
  };
}

async function workbench() {
  const ui = createWorkbench(storageFixture({
    "translation-compare-ai-config-v2": JSON.stringify({
      poolSelections: [{ presetId: "p1", stages: ["stage1", "stage2"] }],
    }),
    "translation-compare-ai-presets-v2": JSON.stringify([
      { id: "p1", name: "共享模型", protocol: "compatible", baseUrl: "https://example.invalid/v1", model: "model", concurrency: 4 },
    ]),
  }), {
    strictIds: true,
    statusResponse: () => ({ ok: true, ai: poolStatus() }),
    apiResponses: { "/api/ai-proofread/presets": { ok: true } },
  });
  await ui.settle();
  return ui;
}

function connections(ui) {
  return plain(ui.run("poolFlowConnections()"));
}

function counts(ui) {
  return Object.fromEntries(connections(ui).map((connection) => [connection.stage, connection.inFlight]));
}

function runtimeText(ui) {
  const preset = ui.element("aiPoolPresets").children.find((node) => node.dataset.presetId === "p1");
  assert.ok(preset, "池中仍保留本地选择的预设");
  return preset._poolControls.runtime.textContent;
}

test("管道只显示该阶段的实际运行数，预设总量不复制给每条管道", async () => {
  const ui = await workbench();
  assert.deepEqual(counts(ui), { stage1: 1, stage2: 2 });
  assert.equal(connections(ui).length, 2);
  assert.ok(connections(ui).every((connection) => connection.presetId === "p1" && connection.state === "运行中"));
  assert.equal(runtimeText(ui), "总并发 3/4");
});

test("热取消阶段后收尾请求仍占总并发，不得挪给剩余管道", async () => {
  const ui = await workbench();
  ui.run('setPoolPresetStages("p1", ["stage2"])');
  await ui.settle();
  const status = poolStatus();
  status.poolRuntime.presets[0].stages = ["stage2"];
  status.presetPipelines.stage1 = [];
  ui.run(`renderAiStatus(${JSON.stringify(status)})`);
  assert.deepEqual(counts(ui), { stage2: 2 });
  assert.equal(runtimeText(ui), "总并发 3/4", "已发出的阶段一请求仍在收尾，阶段二只运行自己的两条请求");
});

test("其它项目使用同名预设时，不把其运行数画入本页管道", async () => {
  const ui = await workbench();
  ui.run(`renderAiStatus(${JSON.stringify(poolStatus({ projectKey: "other-project" }))})`);
  assert.deepEqual(counts(ui), { stage1: 0, stage2: 0 });
  assert.equal(runtimeText(ui), "总并发 0/4");
});

test("停止后忽略快照残留的运行数，保留预设配置上限", async () => {
  const ui = await workbench();
  ui.run(`renderAiStatus(${JSON.stringify(poolStatus({ running: false }))})`);
  assert.deepEqual(counts(ui), { stage1: 0, stage2: 0 });
  assert.equal(runtimeText(ui), "总并发 0/4");
});

test("阶段明细缺失时标记未知，不从总运行数或阶段汇总猜分流", async () => {
  const ui = await workbench();
  ui.run(`renderAiStatus(${JSON.stringify(poolStatus({ presetPipelines: {} }))})`);
  assert.deepEqual(counts(ui), { stage1: null, stage2: null });
  assert.ok(connections(ui).every((connection) => connection.state === "状态未获取"));
  assert.equal(runtimeText(ui), "总并发 3/4", "预设总运行数已知，不代表各阶段的分流数已知");
});

test("每条管道只接收本阶段延迟样本，缺少样本时不使用共享预设平均值", async () => {
  const ui = await workbench();
  const status = poolStatus();
  Object.assign(status.poolRuntime.presets[0], { averageLatencyMs: 1000, latencySamples: 500, latencyTotalMs: 500000 });
  Object.assign(status.presetPipelines.stage1[0], { averageLatencyMs: 10000, latencySamples: 2, latencyTotalMs: 20000 });
  Object.assign(status.presetPipelines.stage2[0], { averageLatencyMs: 60000, latencySamples: 3, latencyTotalMs: 180000 });
  ui.run(`renderAiStatus(${JSON.stringify(status)})`);
  assert.deepEqual(connections(ui).map(({ latencySamples, latencyTotalMs, averageLatencyMs }) =>
    [latencySamples, latencyTotalMs, averageLatencyMs]), [[2, 20000, 10000], [3, 180000, 60000]]);
  delete status.presetPipelines.stage1[0].latencySamples;
  delete status.presetPipelines.stage1[0].latencyTotalMs;
  ui.run(`renderAiStatus(${JSON.stringify(status)})`);
  assert.equal(connections(ui)[0].latencySamples, 0, "旧接口的预设均值不是已确认的本管道样本");
  assert.equal(connections(ui)[0].latencyTotalMs, null);
  ui.run(`renderAiStatus(${JSON.stringify({ ...status, projectKey: "other-project" })})`);
  assert.ok(connections(ui).every((connection) => connection.latencySamples === 0));
});

test("纯阶段统计刷新不重复通知管道或重写未变的预设控件", async () => {
  const ui = await workbench();
  ui.run(`globalThis.poolFlowUpdates = [];
    poolFlowGraph = { update(next) { poolFlowUpdates.push(next); }, schedule() {} };
    updatePoolFlowGraph(); poolFlowUpdates.length = 0;`);
  const preset = ui.element("aiPoolPresets").children.find((node) => node.dataset.presetId === "p1");
  const writes = [];
  const controls = preset._poolControls;
  for (const [node, properties] of [[controls.name, ["textContent"]], [controls.runtime, ["textContent"]],
    ...controls.stages.flatMap(({ checkbox, priority }) => [[checkbox, ["checked"]], [priority, ["value", "hidden", "disabled"]]])]) {
    for (const property of properties) {
      let value = node[property];
      Object.defineProperty(node, property, {
        get: () => value,
        set(next) { writes.push(property); value = next; },
      });
    }
    const setAttribute = node.setAttribute.bind(node);
    node.setAttribute = (name, value) => { writes.push(name); setAttribute(name, value); };
  }
  for (let done = 1; done <= 4; done++) {
    ui.run(`renderAiStatus(${JSON.stringify(poolStatus({ modelProcessed: done, stageMetrics: { stage1Passed: done } }))})`);
  }
  assert.equal(ui.run("poolFlowUpdates.length"), 0);
  assert.deepEqual(writes, []);
});

test("管道投影有变化时继续更新，并在独立预设布局变化时显式重算", async () => {
  const ui = await workbench();
  ui.run(`globalThis.poolFlowUpdates = []; globalThis.poolFlowLayouts = 0;
    poolFlowGraph = { update(next) { poolFlowUpdates.push(next); }, schedule() { poolFlowLayouts++; } };
    updatePoolFlowGraph(); poolFlowUpdates.length = 0;`);
  const status = poolStatus();
  status.presetPipelines.stage1[0].inFlight = 2;
  ui.run(`renderAiStatus(${JSON.stringify(status)})`);
  assert.equal(ui.run("poolFlowUpdates.length"), 1);
  assert.equal(ui.run("poolFlowUpdates[0][0].inFlight"), 2);
  Object.assign(status.presetPipelines.stage1[0], { latencySamples: 2, latencyTotalMs: 20000 });
  ui.run(`renderAiStatus(${JSON.stringify(status)})`);
  assert.equal(ui.run("poolFlowUpdates.length"), 2);
  ui.run(`aiIds.poolPriority.checked = true; renderPoolPresetSelection()`);
  assert.equal(ui.run("poolFlowUpdates.length"), 2, "优先级输入显示不改变管道状态投影");
  assert.ok(ui.run("poolFlowLayouts") > 0, "控制项展开可能改变源端口位置，必须通知布局层");
});

test("已停用预设显示恢复按钮并发出 resetPresetIds，半开状态展示探测恢复中", async () => {
  const ui = await workbench();
  const presetNode = () => ui.element("aiPoolPresets").children.find((node) => node.dataset.presetId === "p1");
  assert.equal(presetNode()._poolControls.recover.hidden, true, "正常运行时恢复按钮隐藏");

  // 切换至 half-open 探测状态
  const probing = poolStatus();
  probing.poolRuntime.presets[0].breakerState = "half-open";
  probing.poolRuntime.presets[0].inFlight = 0;
  probing.presetPipelines.stage1[0].breakerState = "half-open";
  probing.presetPipelines.stage1[0].inFlight = 0;
  probing.presetPipelines.stage2[0].inFlight = 0;
  ui.run(`renderAiStatus(${JSON.stringify(probing)})`);
  assert.equal(presetNode()._poolControls.recover.hidden, true);
  assert.match(presetNode()._poolControls.runtime.title, /探测恢复中/);
  assert.equal(connections(ui)[0].state, "探测恢复中");

  // 切换至永久停用状态，恢复按钮显示并可点击发送 resetPresetIds
  const tripped = poolStatus();
  tripped.poolRuntime.presets[0].breakerTripped = true;
  tripped.poolRuntime.presets[0].breakerTripKind = "fatal-request";
  tripped.poolRuntime.presets[0].inFlight = 0;
  ui.run(`renderAiStatus(${JSON.stringify(tripped)})`);
  assert.equal(presetNode()._poolControls.recover.hidden, false);
  assert.match(presetNode()._poolControls.runtime.title, /已停用（认证\/额度错误）/);

  await presetNode()._poolControls.recover.dispatch("click");
  await ui.settle();
  const updatePost = ui.posts.find((post) => post.url === "/api/ai-proofread/presets");
  assert.ok(updatePost);
  assert.deepEqual(updatePost.body.resetPresetIds, ["p1"]);
  assert.match(ui.element("aiPoolSyncStatus").textContent, /已恢复选定预设/);
});
