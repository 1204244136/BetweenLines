const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeHtml } = require("./build-compare");
const { createWorkbench, createClientFixture, storageFixture, toastMessages, addPoolPreset } = require("./workbench-fixture");
const { createStageMetrics, createStagePipelines } = require("../src/workbenches/translation-compare/ai/stage-results");

test("阶段流水线状态归一：全部预设熔断时允许保留 concurrency 为 0", () => {
  const normalized = createStagePipelines({
    stage1: { inFlight: 0, pending: 10, concurrency: 0, concurrencyMax: 6, presetCount: 2, breakerBroken: true },
  });
  assert.equal(normalized.stage1.concurrency, 0);
  assert.equal(normalized.stage1.concurrencyMax, 6);
  assert.equal(normalized.stage1.breakerBroken, true);
});

function configureStageModels(ui, stages = []) {
  ui.storage.setItem("translation-compare-ai-presets-v2", JSON.stringify([
    { id: "preset-s1", name: "初审", protocol: "compatible", baseUrl: "https://example.invalid/v1", model: "initial-model" },
    { id: "preset-s2", name: "复审", protocol: "compatible", baseUrl: "https://example.invalid/v1", model: "review-model" },
    { id: "preset-s3", name: "仲裁", protocol: "compatible", baseUrl: "https://example.invalid/v1", model: "arbiter-model" },
  ]));
  ui.run('aiIds.model.value = "initial-model"; saveAiConfig(); restoreAiConfig();');
  for (const stage of ["stage1", ...stages]) addPoolPreset(ui, `preset-s${stage.slice(-1)}`, [stage]);
}

test("阶段统计预备判定保留自动备注准入，完整历史与最新块判定一致", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  const cases = [
    "人工备注\n是否需要修改：待终审\nStylist复审[调整]：人工引用\nArbiter仲裁[结合方案]：人工引用",
    "是否需要修改：是\nGatekeeper初审：人工引用\nStylist复审[调整]：人工引用",
    "[AI校对]\n是否需要修改：是\nGatekeeper初审：建议修改。\nStylist复审[调整]：提交仲裁。",
    "人工前缀\r\n\r\n[AI校对]\r\n是否需要修改：待终审\r\nStylist复审[调整]：提交仲裁。\r\n\r\n人工后缀",
    "[AI校对]\n是否需要修改：是\nStylist复审[调整]：旧轮次\nArbiter仲裁[结合方案]：旧裁决\n\n[AI校对]\n是否需要修改：否\n分析：新的初审结果。",
    "[AI校对]\n是否需要修改：否\n分析：旧通过结果。\n\n[AI校对]\n调用失败：HTTP 500",
    "[规则预筛]\n是否需要修改：否\n分析：规则通过。",
    "[AI校对]\n是否需要修改：待人工确认\n分析：旧版存疑。\n\n人工附言\n\n[AI校对]\n是否需要修改：是\nGatekeeper初审：建议修改。\nStylist复审调用失败：HTTP 429",
  ];
  for (const note of cases) {
    for (const manualDone of [false, true]) {
      ui.run(`globalThis.projectionItem = ${JSON.stringify({ note, manualDone })};`);
      assert.equal(ui.run("JSON.stringify(projectStageMetricsNote(projectionItem).stage3)"),
        ui.run("JSON.stringify(getStage3RowStatus(projectionItem))"));
      assert.equal(ui.run("JSON.stringify(projectStageMetricsNote(projectionItem).stage2)"),
        ui.run("JSON.stringify(getStage2RowStatus(projectionItem))"));
      assert.equal(ui.run("JSON.stringify(projectStageMetricsNote(projectionItem).state)"),
        ui.run("JSON.stringify(stageNoteState(projectionItem.note))"));
    }
  }
  for (const note of cases.slice(0, 2)) {
    ui.run(`globalThis.projectionItem = ${JSON.stringify({ note, manualDone: false })};`);
    assert.equal(ui.run("projectStageMetricsNote(projectionItem).parsed"), null);
    assert.equal(ui.run("projectStageMetricsNote(projectionItem).stage3.isRelevant"), false);
  }
});

test("阶段统计缓存失效时只重新判定发生变化的备注", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  ui.run(`
    for (let index = 1; index <= 100; index += 1) notes[String(index)] = {
      note: "[AI校对]\\n语义是否相同：相同\\n是否需要修改：否\\n分析：合成备注 " + index,
      manualDone: false,
    };
    markNotesDirtyForMetrics();
    computeStageMetricsFromNotes();
    globalThis.metricsRowChecks = 0;
    const originalStage3RowStatus = getStage3RowStatus;
    getStage3RowStatus = (...args) => { metricsRowChecks += 1; return originalStage3RowStatus(...args); };
    notes["50"].note = "[AI校对]\\n语义是否相同：不同\\n是否需要修改：是\\nGatekeeper初审：建议修改。\\n分析：新的合成备注";
    markNotesDirtyForMetrics();
  `);
  const metrics = ui.run("computeStageMetricsFromNotes()");
  assert.equal(metrics.stage1Passed, 99);
  assert.equal(metrics.stage1NeedsEdit, 1);
  assert.equal(metrics.stage2Pending, 1);
  assert.equal(ui.run("metricsRowChecks"), 1, "单条结果使聚合缓存失效时，不重新解析其余 99 条备注");
  ui.run("metricsRowChecks = 0; markNotesDirtyForMetrics(); computeStageMetricsFromNotes();");
  assert.equal(ui.run("metricsRowChecks"), 0, "仅使聚合缓存失效，不变备注仍复用既有判定");
});

test("阶段统计的逐行缓存与即时判据保持一致，覆盖确认、历史、失败与删除重加", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  const initial = {
    1: { note: "[AI校对]\n是否需要修改：是\nGatekeeper初审：建议修改。\n分析：初审结果", manualDone: false },
    2: { note: "[AI校对]\n是否需要修改：待终审\nGatekeeper初审：建议修改。\nStylist复审[调整]：提交仲裁。\n分析：复审结果", manualDone: false },
    3: { note: "[AI校对]\n调用失败：HTTP 500", manualDone: false },
    4: { note: "人工备注", recoveredUnverified: true, manualDone: false },
  };
  ui.run(`Object.assign(notes, ${JSON.stringify(initial)}); markNotesDirtyForMetrics();`);
  const snapshot = (expression) => JSON.parse(ui.run(`JSON.stringify(${expression}, (_key, value) => value instanceof Set ? [...value] : value)`));
  const compare = () => assert.deepEqual(snapshot("computeStageMetricsFromNotes()"),
    snapshot("computeStageMetricsFromNotes(JSON.parse(JSON.stringify(notes)))"));
  compare();
  for (const change of [
    'notes["1"].manualDone = true;',
    'notes["2"].manualDone = true;',
    'notes["2"].manualDone = false; notes["2"].recoveredUnverified = true;',
    `notes["1"].note += ${JSON.stringify("\n\n[AI校对]\n是否需要修改：否\n分析：最新一轮无需修改。")};`,
    `notes["3"].note = ${JSON.stringify("[AI校对]\n是否需要修改：是\nGatekeeper初审：建议修改。\nStylist复审调用失败：HTTP 429\n分析：保留初审结果")};`,
    'delete notes["2"];',
    `notes["2"] = ${JSON.stringify({ note: "[AI校对]\n是否需要修改：否\n分析：重加后的结果", manualDone: false })};`,
    'for (const key of Object.keys(notes)) delete notes[key];',
    `notes["1"] = ${JSON.stringify(initial[1])};`,
  ]) {
    ui.run(change + " markNotesDirtyForMetrics();");
    compare();
  }
});

test("工作台构建：渲染可见的 AI 阶段指标看板", () => {
  const rows = [{ index: 1, relation: "原文-译文 1:1", jp: "テスト原文", cn: "测试译文", score: 0.9, signature: "sig1" }];
  const selection = {
    comparisonMode: "bilingual",
    inputMode: "txt",
    files: { jp: "A.txt", cn: "B.txt", tw: "" },
    labels: { jp: "A 原文", cn: "B 译文", tw: "C 版本" },
  };
  const html = makeHtml(rows, selection, {
    generatedAt: "2026-01-01T00:00:00.000Z",
    projectKey: "project",
    rowsSignature: "rows",
    notesStorage: { key: "notes" },
  }, "");

  assert.match(html, /<div id="aiStageDashboard" class="ai-stage-dashboard"/);
  assert.match(html, /id="aiStageSummaryNeedsEdit"/);
  assert.match(html, /id="metricFinalNeedsEdit"/);
  assert.match(html, /id="aiStageSummaryUnchanged"/);
  assert.match(html, /id="metricFinalUnchanged"/);
  assert.match(html, /id="aiStageSummaryNeedsCheck"/);
  assert.match(html, /id="metricFinalNeedsCheck"/);
  assert.match(html, /id="metricStage1Passed"/);
  assert.match(html, /id="metricStage1NeedsEdit"/);
  assert.match(html, /id="metricStage1Total"/);
  assert.match(html, /id="metricFastPassHits"/);
  assert.match(html, /id="metricStage2Reviewed"/);
  assert.match(html, /id="metricStage2Diverged"/);
  assert.match(html, /id="metricCritiqueAccept"/);
  assert.match(html, /id="metricCritiqueModify"/);
  assert.match(html, /id="metricCritiqueReject"/);
  for (const [metric, label] of [
    ["metricStage1Passed", "通过"], ["metricStage1NeedsEdit", "建议修改"], ["metricStage1Unclear", "存疑"],
    ["metricCritiqueAccept", "采纳初审"], ["metricCritiqueModify", "调整方案"],
    ["metricCritiqueReject", "驳回初审"], ["metricCritiqueEscalate", "提请仲裁"],
    ["metricArbGatekeeper", "采用初审"], ["metricArbStylist", "采用复审"],
    ["metricArbSynthesis", "综合方案"], ["metricArbOriginal", "保留原译"],
    ["metricFastPassHits", "快速直通"], ["metricStage2Diverged", "有分歧"],
  ]) assert.match(html, new RegExp(label + '\\s+<span id="' + metric + '">'));
  assert.match(html, /id="metricStage3Arbitrated"/);
  assert.doesNotMatch(html, /id="metricStage3Settled"/, "不重复显示与已仲裁同步累计的定案数字");
  const dashboardMarkup = html.slice(html.indexOf('<div id="aiStageDashboard"'), html.indexOf('<div class="ai-log', html.indexOf('<div id="aiStageDashboard"')));
  const dashboardHeaderMarkup = dashboardMarkup.slice(0, dashboardMarkup.indexOf('<div class="ai-stage-cards">'));
  assert.match(dashboardHeaderMarkup, /id="aiStageSummaryNeedsCheck"[^>]*hidden>未定案记录:/, "兼容旧结果的入口默认隐藏，不预留人工检查类别");
  assert.match(dashboardHeaderMarkup, /兼容旧版存疑结果与预筛冲突/);
  assert.doesNotMatch(dashboardHeaderMarkup, /待人工确认|待人工检查/);
  assert.doesNotMatch(dashboardMarkup, /class="ai-stage-flow-arrow"/, "阶段结果分类不用箭头暗示先后关系");
  for (const [item, metric, label] of [["stage1TotalItem", "metricStage1Total", "已初审"], ["stage2ReviewedItem", "metricStage2Reviewed", "已复审"], ["stage3ArbitratedItem", "metricStage3Arbitrated", "已仲裁"]]) {
    assert.match(html, new RegExp('id="' + item + '"[^>]*class="ai-stage-card-value ai-stage-metric"[^>]*>\\s*<strong id="' + metric + '">0</strong><span class="ai-stage-unit">' + label));
  }
  assert.match(html, /id="metricArbGatekeeper"/);
  assert.match(html, /id="metricArbStylist"/);
  assert.match(html, /id="metricArbSynthesis"/);
  assert.match(html, /id="metricArbOriginal"/);
  assert.match(html, /id="metricStage1Errors"/);
  assert.match(html, /id="metricStage2Errors"/);
  assert.match(html, /id="metricStage3Errors"/);
  assert.equal(/调:<span id="metricCritiqueModify">/.test(html), false, "不使用单字缩写「调:」");
  assert.equal(/驳:<span id="metricCritiqueReject">/.test(html), false, "不使用单字缩写「驳:」");
  assert.equal(html.includes('id="metricTotalTokens"'), false, "资源统计卡片已被移除");
  assert.equal(html.includes('id="aiPromptVisible"'), false, "内置提示词复选框已被移除");
  assert.equal(html.includes('id="clearAiLog"'), false, "清除AI记录按钮已被移除");
  assert.match(html, /id="aiPoolStart"/);
  assert.match(html, /id="aiPoolStop"/);
  assert.doesNotMatch(html, /id="stage[123](?:Start|Stop)"/);
  assert.equal(html.includes("stageCascadeToggle"), false, "不再有「级联下游」模式开关");
  assert.match(html, /id="aiStageFastPassRate"/);
  assert.match(html, /id="stage1StatusPill"/);
  assert.match(html, /id="stage2StatusPill"/);
  assert.match(html, /id="stage3StatusPill"/);
  assert.doesNotMatch(html, /id="stage[123](?:ActiveInfo|ActiveRowsText)"/);
  assert.doesNotMatch(html, /aiPresetRuntimePanel/, "不再在阶段卡片外渲染重复的全局预设运行模块");
  assert.match(html, /id="aiPoolPresets"/);
  assert.doesNotMatch(html, /id="stage[123]PresetTags"/);
});

test("初审直通占比：归属通过行子集，空分母不显示百分比且不保留旧提示", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  const markup = ui.html.split("<script>")[0];
  const ratePosition = markup.indexOf('id="aiStageFastPassRate"');
  assert.ok(ratePosition > markup.indexOf('id="stage1Card"') && ratePosition < markup.indexOf('id="stage2Card"'));
  ui.run("renderStageMetricsDashboard({ stage1Passed: 228, stage1NeedsEdit: 214, fastPassHits: 114 });");
  assert.equal(ui.element("aiStageFastPassRate").textContent, "占通过行 50%", "分母是 228 行初审通过，不能用全部 442 行初审结果");
  assert.match(ui.element("aiStageFastPassRate").title, /114\s*行快速直通/);
  assert.match(ui.element("aiStageFastPassRate").title, /总直通占比 26%/);
  ui.run("renderStageMetricsDashboard({});");
  assert.equal(ui.element("aiStageFastPassRate").textContent, "占通过行 —");
  assert.doesNotMatch(ui.element("aiStageFastPassRate").title, /114|228|442|50%/);
});

test("阶段卡片分组：标题行显示运行与进度，待办紧随指标且进度条保留底部轨道", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  const markup = ui.html.split("<script>")[0];
  for (let stage = 1; stage <= 3; stage++) {
    const start = markup.indexOf('id="stage' + stage + 'Card"');
    const end = stage < 3 ? markup.indexOf('id="stage' + (stage + 1) + 'Card"', start) : markup.indexOf('id="aiLog"', start);
    const card = markup.slice(start, end);
    const mainPosition = card.indexOf('class="ai-stage-card-main"');
    const summaryPosition = card.indexOf('class="ai-stage-runtime-summary');
    const runtimePosition = card.indexOf('class="ai-stage-runtime"');
    const head = card.slice(card.indexOf('class="ai-stage-card-head"'), card.indexOf('class="ai-stage-card-body"'));
    assert.match(head, new RegExp('id="stage' + stage + 'RuntimeInfo"'));
    assert.match(head, new RegExp('id="stage' + stage + 'ProgressText"'));
    const resultsPosition = card.indexOf('class="ai-stage-card-sub');
    assert.ok(mainPosition < resultsPosition);
    assert.ok(summaryPosition > resultsPosition);
    assert.ok(summaryPosition < runtimePosition, "待办与异常不再单独占运行区的一行");
    const summary = card.slice(summaryPosition, runtimePosition);
    assert.match(summary, new RegExp('id="stage' + stage + 'ErrorItem"'));
    if (stage > 1) assert.match(summary, new RegExp('id="stage' + stage + 'PendingItem"'));
    const groups = [...card.matchAll(/<div class="(?:ai-stage-card-sub|ai-stage-efficiency|ai-stage-routing|ai-stage-runtime-summary)\b[^>]*>/g)].map(([group]) => group);
    assert.equal(groups.length, stage < 3 ? 3 : 2, "结果分布、流转信息与待办异常保留各自语义分组");
    for (const group of groups) {
      assert.match(group, /\bai-stage-metric-group\b/);
      assert.match(group, /role="group"/);
      assert.match(group, /aria-label="[^"]+"/);
      assert.doesNotMatch(group, /tabindex=/, "分组本身不增加键盘停靠点");
    }
    assert.match(summary, new RegExp('调用异常\\s+<span id="metricStage' + stage + 'Errors">'));
    assert.match(card, new RegExp('class="ai-stage-runtime-line"[^>]*>\\s*<div id="stage' + stage + 'RuntimeInfo"[^>]*>\\s*</div>\\s*<div id="stage' + stage + 'ProgressText"'));
    const runtime = card.slice(runtimePosition);
    assert.ok(runtime.indexOf('id="stage' + stage + 'ProgressWrap"') >= 0);
    assert.doesNotMatch(runtime, /id="stage[123](?:RuntimeInfo|ProgressText)"/);
    assert.doesNotMatch(runtime, /id="stage[123](?:ActiveInfo|ActiveRowsText)"/);
    assert.match(runtime, new RegExp('id="stage' + stage + 'ProgressWrap"[^>]*><span id="stage' + stage + 'Progress"></span></div>\\s*</div>\\s*</div>\\s*</div>'));
  }
});

test("待仲裁入口：只渲染一次，移到指标行后仍按当前轮次筛选待办", async () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  const markup = ui.html.split("<script>")[0];
  assert.equal([...markup.matchAll(/id="stage3PendingItem"/g)].length, 1);
  assert.equal([...markup.matchAll(/id="metricStage3Pending"/g)].length, 1);
  assert.equal([...markup.matchAll(/待仲裁\s+<span/g)].length, 1);
  const dispute = "[AI校对]\n语义是否相同：相同\n是否需要修改：待终审\nGatekeeper初审：建议修改\n初审改案：初审案\nStylist复审[调整]：存在分歧\n复审改案：复审案";
  const arbitrated = dispute.replace("是否需要修改：待终审", "是否需要修改：是") + "\nArbiter仲裁[初审方案]：采纳初审\n仲裁改案：初审案\n修改结果：初审案";
  ui.run(`Object.assign(notes, ${JSON.stringify({
    1: { note: dispute },
    2: { note: arbitrated },
    3: { note: dispute, manualDone: true },
  })}); markNotesDirtyForMetrics(); updateStageMetricsDashboard();`);
  const pending = ui.element("stage3PendingItem");
  assert.equal(pending.hidden, false);
  assert.equal(Number(ui.element("metricStage3Pending").textContent), 1);
  ui.run("updateStageMetricsDashboard(null, { stage3: { inFlight: 1, pending: 0, activeRows: [1] } }, true);");
  assert.equal(Number(ui.element("metricStage3Pending").textContent), 1, "正在处理的候选仍属于待仲裁，不能误用待派发队列替代待办");
  assert.match(pending.title, /(?:包括|包含|含)正在仲裁的行/);
  await pending.dispatch("click");
  assert.deepEqual([...ui.run("filteredRows.map(row => row.index)")], [1]);
  assert.equal(pending.getAttribute("aria-pressed"), "true");
  await pending.dispatch("click");
  assert.deepEqual([...ui.run("filteredRows.map(row => row.index)")], [1, 2, 3]);
  assert.equal(pending.getAttribute("aria-pressed"), "false");
});

test("运行信息：无活跃行号也显示队列与容量，停止后清理运行数字", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  ui.run("renderStageMetricsDashboard({}, { stage1: { inFlight: 0, pending: 12, concurrency: 10, concurrencyMax: 48, activeRows: [] } }, true);");
  assert.equal(ui.element("stage1StatusPill").textContent, "排队中");
  assert.equal(ui.element("stage1RuntimeInfo").hidden, false);
  assert.equal(ui.element("stage1RuntimeInfo").textContent, "运行 0 行 · 排队 12 行 · 当前配额 10 · 配置上限 48");
  assert.doesNotMatch(ui.element("stage1ProgressWrap").title, /当前行/);
  ui.run("renderStageMetricsDashboard({});");
  assert.equal(ui.element("stage1RuntimeInfo").hidden, true);
  assert.equal(ui.element("stage1RuntimeInfo").textContent, "");
  assert.equal(ui.element("stage1RuntimeInfo").title || "", "");
});

function renderWaitingStage(ui, stage, pipeline, overrides = {}) {
  ui.run(`renderAiStatus(${JSON.stringify({
    kind: "ai", runId: "waiting-run", running: true,
    poolEnabled: true, poolSupported: true,
    poolRuntime: { mode: "normal", state: "running", round: 1, presets: Object.values(overrides.presetPipelines || {}).flat() },
    projectKey: "project", rowsSignature: "rows", results: [],
    stageControls: { [stage]: { running: true, stopRequested: false } },
    stagePipelines: { [stage]: pipeline },
    ...overrides,
  })});`);
}

test("等待原因：三阶段区分限流退避与冷却，倒计时到期只等待重新派发", async () => {
  for (const stage of ["stage1", "stage2", "stage3"]) {
    for (const [waitReason, label] of [["rate_limit", "限流退避"], ["cooldown", "冷却中"]]) {
      const ui = createWorkbench(undefined, { strictIds: true });
      await ui.settle();
      ui.run("let waitingNow = 100000; Date.now = () => waitingNow;");
      const pipeline = { inFlight: 0, pending: 12, concurrency: 2, concurrencyMax: 128, waitReason, retryAt: 115000 };
      const pill = ui.element(stage + "StatusPill");
      const info = ui.element(stage + "RuntimeInfo");

      renderWaitingStage(ui, stage, pipeline);
      assert.equal(pill.textContent, label);
      assert.equal(pill.dataset.state, "queued");
      assert.match(info.textContent, new RegExp(label + " · 15 秒后尝试重新派发"));
      assert.match(pill.title, /15 秒后尝试重新派发/);
      ui.run("waitingNow += 1500;");
      renderWaitingStage(ui, stage, pipeline);
      assert.match(info.textContent, /14 秒后尝试重新派发/);
      ui.run("waitingNow = 116000;");
      renderWaitingStage(ui, stage, pipeline);
      assert.match(info.textContent, /等待重新派发/);
      assert.doesNotMatch(info.textContent, /-\d|已恢复|0 秒后/);

      renderWaitingStage(ui, stage, { ...pipeline, inFlight: 1 });
      assert.equal(pill.textContent, "处理中", "已有请求继续处理时不把整个阶段显示为暂停");
      renderWaitingStage(ui, stage, { inFlight: 0, pending: 12, concurrency: 2, concurrencyMax: 128 });
      assert.equal(pill.textContent, "排队中", "旧服务或普通队列不推测等待原因");
      assert.doesNotMatch(info.textContent + (info.title || ""), /限流退避|冷却中|重新派发/);
    }
  }
});

test("等待原因：单个预设的退避只显示在自身详情，健康预设不受牵连", async () => {
  const storage = storageFixture({
    "translation-compare-ai-presets-v2": JSON.stringify([
      { id: "waiting", name: "等待预设", protocol: "compatible", model: "m1", concurrency: 4 },
      { id: "healthy", name: "健康预设", protocol: "compatible", model: "m2", concurrency: 4 },
    ]),
  });
  const ui = createWorkbench(storage, { strictIds: true });
  await ui.settle();
  addPoolPreset(ui, "waiting");
  addPoolPreset(ui, "healthy");
  ui.run('Date.now = () => 100000;');
  for (const stage of ["stage1", "stage2", "stage3"]) {
    const pipeline = { inFlight: 1, pending: 12, concurrency: 4, concurrencyMax: 8 };
    const presets = [
      { presetId: "waiting", inFlight: 0, pending: 6, quota: 1, configuredConcurrency: 4, waitReason: "rate_limit", retryAt: 115000 },
      { presetId: "healthy", inFlight: 1, pending: 6, quota: 3, configuredConcurrency: 4, waitReason: "", retryAt: 0 },
    ];
    renderWaitingStage(ui, stage, pipeline, { presetPipelines: { [stage]: presets } });
    const tags = ui.element("aiPoolPresets");
    assert.equal(tags.children[0]._poolControls.runtime.textContent, "总并发 0/4");
    assert.match(tags.children[0]._poolControls.runtime.title, /限流退避 · 15 秒后尝试重新派发/);
    assert.equal(tags.children[1]._poolControls.runtime.textContent, "总并发 1/4");
    assert.doesNotMatch(tags.children[1]._poolControls.runtime.title, /限流退避|冷却中/);
    assert.equal(ui.element(stage + "StatusPill").textContent, "处理中");
    assert.doesNotMatch(ui.element(stage + "RuntimeInfo").textContent, /限流退避|冷却中/);
    renderWaitingStage(ui, stage, { ...pipeline, inFlight: 0 }, { presetPipelines: { [stage]: presets } });
    assert.equal(ui.element(stage + "StatusPill").textContent, "排队中", "不从单个预设推断整个阶段都受阻");
  }
});

test("等待原因：轮询更新可见倒计时，悬停稳定且停止与完成立即清理", async () => {
  const storage = storageFixture({
    "translation-compare-ai-presets-v2": JSON.stringify([
      { id: "waiting", name: "等待预设", protocol: "compatible", model: "m1", concurrency: 4 },
    ]),
  });
  for (const stage of ["stage1", "stage2", "stage3"]) {
    const ui = createWorkbench(storage, { strictIds: true });
    await ui.settle();
    addPoolPreset(ui, "waiting");
    ui.run(`let waitingNow = 100000; Date.now = () => waitingNow;`);
    const pipeline = { inFlight: 0, pending: 12, concurrency: 1, concurrencyMax: 4, waitReason: "cooldown", retryAt: 115000 };
    const presetPipelines = { [stage]: [{ ...pipeline, presetId: "waiting", quota: 1, configuredConcurrency: 4 }] };
    const render = (overrides) => renderWaitingStage(ui, stage, pipeline, { presetPipelines, ...overrides });
    render();
    const pill = ui.element(stage + "StatusPill");
    const info = ui.element(stage + "RuntimeInfo");
    const runtime = ui.element("aiPoolPresets").children[0]._poolControls.runtime;
    const nodes = [pill, info, runtime];
    const titles = nodes.map((node) => node.title);
    for (const node of nodes) await node.dispatch("mouseenter");
    const timerCount = ui.timeouts.length;
    ui.run("waitingNow += 5000;");
    render();
    assert.equal(ui.timeouts.length, timerCount, "倒计时复用状态刷新，不新增定时器");
    assert.match(info.textContent, /10 秒后尝试重新派发/);
    assert.equal(runtime.textContent, "总并发 0/4");
    assert.equal(ui.element("aiPoolPresets").children[0]._poolControls.runtime, runtime, "倒计时不得重建悬停锚点");
    assert.deepEqual(nodes.map((node) => node.title), titles);
    for (const node of nodes) await node.dispatch("mouseleave");
    for (const node of nodes) assert.match(node.title, /10 秒后尝试重新派发/);
    for (const node of nodes) await node.dispatch("mouseenter");

    for (const stopped of [
      { stopRequested: true },
      { running: false, finishedAt: "2026-10-27T00:00:00.000Z" },
    ]) {
      render(stopped);
      for (const node of nodes) assert.doesNotMatch((node.textContent || "") + (node.title || ""), /限流退避|冷却中|重新派发/);
      for (const node of nodes) await node.dispatch("mouseleave");
      for (const node of nodes) assert.doesNotMatch(node.title || "", /限流退避|冷却中|重新派发/);
      render();
      for (const node of nodes) await node.dispatch("mouseenter");
    }
    for (const cancel of ["pendingStopAll = true;"]) {
      ui.run(cancel);
      render();
      for (const node of nodes) assert.doesNotMatch((node.textContent || "") + (node.title || ""), /限流退避|冷却中|重新派发/);
      ui.run("pendingStageStops.clear(); pendingStopAll = false;");
      render();
      for (const node of nodes) await node.dispatch("mouseenter");
    }
  }
});

test("紧凑看板：零异常不占位，失败与待办出现后保留筛选入口", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  ui.run("renderStageMetricsDashboard({});");
  for (let stage = 1; stage <= 3; stage++) assert.equal(ui.element("stage" + stage + "ErrorItem").hidden, true);
  ui.run("renderStageMetricsDashboard({ stage1Errors: 2, stage2Reviewed: 1, stage2Errors: 1, stage3Arbitrated: 1, stage3Pending: 3 });");
  assert.equal(ui.element("stage1ErrorItem").hidden, false);
  assert.equal(ui.element("stage2ErrorItem").hidden, false);
  assert.equal(ui.element("stage3ErrorItem").hidden, true);
  assert.equal(ui.element("stage3PendingItem").hidden, false);
  assert.equal(ui.element("stage3StatusPill").textContent, "待处理");
  assert.doesNotMatch(ui.html.split("<script>")[0], /class="ai-stage-group-label"|class="ai-stage-summary-label"/);
});

test("单阶段运行：空闲阶段只保留配额时不显示运行行，有排队或正在处理的行时仍显示", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  ui.run(`currentStageCascade.toArbiter = true;
    renderStageMetricsDashboard({ stage1Passed: 3, stage2Reviewed: 2, stage3Arbitrated: 1 }, {
      stage1: { inFlight: 0, pending: 0, concurrency: 3, concurrencyMax: 32, activeRows: [] },
      stage2: { inFlight: 0, pending: 0, concurrency: 6, concurrencyMax: 52, activeRows: [] },
      stage3: { inFlight: 1, pending: 0, concurrency: 6, concurrencyMax: 52, activeRows: [3] }
    }, true);`);
  for (const stage of [1, 2]) {
    assert.equal(ui.element("stage" + stage + "RuntimeInfo").hidden, true);
    assert.equal(ui.element("stage" + stage + "RuntimeInfo").textContent, "");
    assert.doesNotMatch(ui.element("stage" + stage + "ProgressWrap").title, /当前行/);
  }
  assert.equal(ui.element("stage3RuntimeInfo").hidden, false);
  assert.match(ui.element("stage3ProgressWrap").title, /\n当前行：3$/);
  ui.run("renderStageMetricsDashboard({ stage1Passed: 3 }, { stage2: { inFlight: 0, pending: 2, concurrency: 6, concurrencyMax: 52, activeRows: [] } }, true);");
  assert.equal(ui.element("stage2RuntimeInfo").hidden, false);
  assert.match(ui.element("stage2RuntimeInfo").textContent, /排队 2 行/);
  assert.equal(ui.element("stage3RuntimeInfo").hidden, true);
  assert.equal(ui.element("stage3ProgressWrap").getAttribute("title"), null);
  assert.equal(ui.element("stage3ProgressWrap").getAttribute("aria-valuetext"), null);
});

test("可见阶段进度：初审覆盖全页，下游当前候选增加时更新分母与无障碍值", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  ui.run("renderStageMetricsDashboard({ stage1Passed: 1, stage2Reviewed: 10, stage3Arbitrated: 5 });");
  assert.equal(ui.element("stage1ProgressText").textContent, "全页覆盖 33%");
  assert.equal(ui.element("stage2ProgressText").textContent, "候选完成 100%");
  assert.equal(ui.element("stage3ProgressText").textContent, "候选完成 100%");
  ui.run("renderStageMetricsDashboard({ stage2Reviewed: 10, stage2Pending: 2 }, { stage2: { inFlight: 1, pending: 1, concurrency: 2, concurrencyMax: 4, activeRows: [11] } }, true);");
  assert.equal(ui.element("stage2ProgressText").textContent, "候选完成 83%", "新增候选后，完成数不变也必须降低百分比");
  const progress = ui.element("stage2ProgressWrap");
  assert.equal(progress.getAttribute("role"), "progressbar");
  assert.equal(progress.getAttribute("aria-valuenow"), "10");
  assert.equal(progress.getAttribute("aria-valuemax"), "12");
  assert.match(progress.getAttribute("aria-valuetext"), /^已复审 10 \/ 当前候选 12 行 · 83%/);
  assert.match(progress.getAttribute("aria-valuetext"), /(?:增加|新增|增长)候选|候选.*(?:增加|新增|增长)/);
  assert.match(progress.getAttribute("aria-valuetext"), /(?:降低|下降|回落)/);
  assert.match(progress.getAttribute("aria-valuetext"), /\n当前行：11$/);
  assert.match(progress.title, /当前候选/);
  assert.match(progress.title, /\n当前行：11$/);
  assert.equal(ui.element("stage2ProgressText").title, progress.getAttribute("aria-valuetext").split("\n")[0]);
  assert.match(ui.element("stage2PendingItem").title, /(?:包括|包含|含)正在复审的行/);
  assert.match(ui.element("stage2RuntimeInfo").title, /队列待派发 1 行/);
  assert.match(ui.element("stage2RuntimeInfo").title, /不含正在处理的行/);
  ui.run("resetStageProgressBars();");
  assert.equal(ui.element("stage2ProgressText").hidden, true);
  assert.equal(ui.element("stage2ProgressText").textContent, "");
  assert.equal(ui.element("stage2ProgressText").title, "");
  assert.equal(progress.getAttribute("aria-valuenow"), null);
});

test("运行停止与进度重置：三阶段清理动态内容，保留已有审核进度直至重置", () => {
  const ui = createWorkbench(undefined, { strictIds: true });
  const activeRows = { 1: [2, 4, 6, 8], 2: [12, 14, 16, 18], 3: [22, 24, 26, 28] };
  const pipelines = Object.fromEntries(Object.entries(activeRows).map(([stage, rows]) => [
    "stage" + stage, { inFlight: 4, pending: 1, concurrency: 4, concurrencyMax: 8, activeRows: rows },
  ]));
  ui.run(`
    sharedPoolSelections = [{ presetId: "preset-s2", stages: ["stage2"], stagePriorities: {} }, { presetId: "preset-s3", stages: ["stage3"], stagePriorities: {} }];
    renderStageMetricsDashboard({ stage1Passed: 1, stage2Reviewed: 1, stage3Arbitrated: 1 }, ${JSON.stringify(pipelines)}, true);
  `);
  for (const stage of [1, 2, 3]) {
    const progress = ui.element("stage" + stage + "ProgressWrap");
    const rowInfo = "当前行：" + activeRows[stage].join(", ");
    assert.equal(ui.element("stage" + stage + "RuntimeInfo").hidden, false);
    assert.equal(progress.hidden, false);
    assert.equal(progress.title.split("\n")[1], rowInfo, "完整保留超过三行的当前行号");
    assert.equal(progress.getAttribute("aria-valuetext").split("\n")[1], rowInfo);
    for (const otherStage of [1, 2, 3].filter((other) => other !== stage)) {
      assert.equal(progress.title.includes("当前行：" + activeRows[otherStage].join(", ")), false, "阶段提示不能串用其它阶段行号");
    }
  }
  // 服务停止响应即便还保留上一轮 activeRows，也不能继续显示实时行号。
  const stoppedPipelines = Object.fromEntries(Object.entries(pipelines).map(([stage, pipeline]) => [stage, { ...pipeline, inFlight: 0, pending: 0 }]));
  ui.run(`renderStageMetricsDashboard({ stage1Passed: 3, stage2Reviewed: 1, stage3Arbitrated: 1 }, ${JSON.stringify(stoppedPipelines)}, false);`);
  for (const stage of [1, 2, 3]) {
    const runtime = ui.element("stage" + stage + "RuntimeInfo");
    const progress = ui.element("stage" + stage + "ProgressWrap");
    assert.equal(runtime.hidden, true);
    assert.equal(runtime.textContent, "");
    assert.equal(runtime.title || "", "");
    assert.equal(progress.hidden, false);
    assert.match(ui.element("stage" + stage + "ProgressText").textContent, /100%$/);
    assert.doesNotMatch(progress.title, /当前行/);
    assert.doesNotMatch(progress.getAttribute("aria-valuetext"), /当前行/);
  }
  ui.run(`renderStageMetricsDashboard({ stage1Passed: 1, stage2Reviewed: 1, stage3Arbitrated: 1 }, ${JSON.stringify(pipelines)}, true);`);
  ui.run("resetStageProgressBars();");
  for (const stage of [1, 2, 3]) {
    const progress = ui.element("stage" + stage + "ProgressWrap");
    const text = ui.element("stage" + stage + "ProgressText");
    assert.equal(progress.hidden, true);
    assert.equal(ui.element("stage" + stage + "Progress").style.width, "0%");
    for (const attribute of ["title", "aria-valuenow", "aria-valuemax", "aria-valuetext"]) assert.equal(progress.getAttribute(attribute), null);
    assert.equal(text.hidden, true);
    assert.equal(text.textContent, "");
    assert.equal(text.title, "");
  }
});

test("共享池预设标签：每个预设显示自己的并发与排队信息", () => {
  const storage = storageFixture({
    "translation-compare-ai-presets-v2": JSON.stringify([
      { id: "p1", name: "快审", protocol: "compatible", model: "m1", concurrency: 4 },
      { id: "p2", name: "严审", protocol: "compatible", model: "m2", concurrency: 9 },
    ]),
  });
  const ui = createWorkbench(storage);

  ui.run(`
    sharedPoolSelections = ["p1", "p2"].map((presetId) => normalizePoolSelection({ presetId }));
    currentAiRunning = true;
    poolRuntimeMatchesPage = true;
    latestPoolRuntime = { presets: [
      { presetId: "p1", inFlight: 1, quota: 3, configuredConcurrency: 4, pending: 8, activeRows: [12] },
      { presetId: "p2", inFlight: 0, quota: 2, configuredConcurrency: 9, pending: 5, activeRows: [] },
    ] };
    renderPoolPresetSelection();
  `);

  const tags = ui.element("aiPoolPresets");
  assert.equal(tags.children.length, 2);
  assert.equal(tags.children[0]._poolControls.runtime.textContent, "总并发 1/4");
  assert.match(tags.children[0]._poolControls.runtime.title, /运行 1 · 共享配额 3 \/ 上限 4 · 排队 8/);
  assert.match(tags.children[0]._poolControls.runtime.title, /当前行：12$/);
  assert.equal(tags.children[1]._poolControls.runtime.textContent, "总并发 0/9");
  assert.match(tags.children[1]._poolControls.runtime.title, /运行 0 · 共享配额 2 \/ 上限 9 · 排队 5/);
});

test("阶段卡片并发后缀：多预设时只有全部预设触顶才标「全部触顶」", () => {
  const ui = createWorkbench();

  // 3 个预设里只有 1 个顶到自己的上限：阶段整体还加得动，不该标触顶。
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: true,
      total: 100,
      queued: 100,
      modelProcessed: 20,
      stagePipelines: {
        stage1: { inFlight: 10, pending: 50, concurrency: 56, concurrencyMax: 96, presetCount: 3, toppedCount: 1, activeRows: [1, 2, 3] },
      },
      results: [],
    });
  `);
  const partialText = ui.element("stage1RuntimeInfo").textContent;
  assert.match(partialText, /运行 10 行.*配置上限 96/, "分母是各预设上限之和");
  assert.equal(partialText.includes("触顶"), false, "部分预设触顶不等于阶段触顶");
  assert.match(ui.element("stage1RuntimeInfo").title, /已触顶 1\/3 个预设/);

  // 3 个预设全部顶到各自上限：阶段真的加不动了，才升级成「全部触顶」。
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: true,
      total: 100,
      queued: 100,
      modelProcessed: 20,
      stagePipelines: {
        stage1: { inFlight: 96, pending: 0, concurrency: 96, concurrencyMax: 96, presetCount: 3, toppedCount: 3, activeRows: [1, 2, 3] },
      },
      results: [],
    });
  `);
  assert.match(ui.element("stage1RuntimeInfo").textContent, /运行 96 行.*配置上限 96 · 全部触顶/);
  assert.match(ui.element("stage1RuntimeInfo").title, /已触顶 3\/3 个预设（全部触顶）/);
});

test("客户端状态渲染：renderAiStatus 实时更新页面内阶段看板指标", () => {
  const ui = createWorkbench();

  // Update through ui.run
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: false,
      finishedAt: "2026-01-01T00:00:00.000Z",
      queued: 10,
      modelProcessed: 10,
      total: 10,
      stageMetrics: {
        stage1Passed: 10,
        fastPassHits: 7,
        stage2Reviewed: 3,
        critiqueAccept: 1,
        critiqueModify: 1,
        critiqueReject: 1,
        critiqueEscalate: 0,
        stage3Arbitrated: 1,
      },
      results: [],
    });
  `);

  const elS1 = ui.element("metricStage1Passed");
  assert.equal(elS1.textContent, 10);

  const elFp = ui.element("metricFastPassHits");
  assert.equal(elFp.textContent, 7);

  const elS2 = ui.element("metricStage2Reviewed");
  assert.equal(elS2.textContent, 3);

  const elCAccept = ui.element("metricCritiqueAccept");
  assert.equal(elCAccept.textContent, 1);

  const elS3 = ui.element("metricStage3Arbitrated");
  assert.equal(elS3.textContent, 1);

  const elRate = ui.element("aiStageFastPassRate");
  assert.equal(elRate.textContent, "占通过行 70%");
});

test("客户端状态渲染：renderAiStatus 展示多阶段流水线状态与激活徽标", () => {
  const ui = createWorkbench();

  // Simulate active multi-stage execution
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: true,
      queued: 273,
      modelProcessed: 69,
      total: 273,
      suggested: 17,
      errors: 1,
      currentConcurrency: 2,
      concurrencyMax: 10,
      stageMetrics: {
        stage1Passed: 51,
        fastPassHits: 51,
        stage2Reviewed: 17,
        critiqueAccept: 0,
        critiqueModify: 17,
        critiqueReject: 0,
        critiqueEscalate: 0,
        stage3Arbitrated: 0,
      },
      stagePipelines: {
        stage1: { inFlight: 2, pending: 150, activeRows: [70, 71], concurrency: 4, concurrencyMax: 32 },
        stage2: { inFlight: 1, pending: 2, activeRows: [68], concurrency: 3, concurrencyMax: 32 },
        stage3: { inFlight: 0, pending: 0, activeRows: [] },
      },
      results: [],
    });
  `);

  // 右上角固定状态行与全局进度条已移除：阶段进度改由每张阶段卡片自己的进度条承载。
  assert.equal(ui.element("aiStatus").textContent, "", "固定状态行已不再被写入");
  assert.equal(ui.element("stage1ProgressWrap").hidden, false, "阶段一进度条可见");
  assert.match(
    ui.element("stage1ProgressWrap").title,
    /^阶段一 事实初审进度：已完成 51 \/ 共 203 行（25%）[^\n]*\n当前行：70, 71$/,
    "阶段一进度 = 已完成 51 /（已完成 51 + 队列 150待审 + 2处理中）"
  );
  assert.equal(ui.element("stage1Progress").style.width, "25%");
  assert.equal(ui.element("stage2ProgressWrap").hidden, false, "阶段二进度条可见");
  assert.match(
    ui.element("stage2ProgressWrap").title,
    /^阶段二 文学复审进度：已完成 17 \/ 共 20 行（85%）[^\n]*\n当前行：68$/,
    "阶段二进度 = 已复审 17 /（已完成 17 + 队列 2排队 + 1处理中）"
  );
  assert.equal(ui.element("stage3ProgressWrap").hidden, true, "阶段三未启用时不显示进度条");

  // Check stage pills
  const pill1 = ui.element("stage1StatusPill");
  assert.equal(pill1.dataset.state, "running");
  assert.match(pill1.textContent, /处理中/);

  const pill2 = ui.element("stage2StatusPill");
  assert.equal(pill2.dataset.state, "running");
  assert.match(pill2.textContent, /处理中/);

  const pill3 = ui.element("stage3StatusPill");
  assert.equal(pill3.dataset.state, "disabled");
  assert.equal(pill3.textContent, "未启用");

  // 检查运行行文字：并发后缀默认只给「正在处理的行数 / 预设上限」。分子是正在处理的行数，
  // 分母是面板上的并发上限；控制器上调后的许可值不计入分子（它不会因为队列空了而回落，
  // 拿它当分子就会出现「1 处理中 · 并发 32/32」这种看着自相矛盾的画面），只在悬停里说明。
  // 这里正是「队列不足、正在处理的行数小于许可值」的场景：2/32 而不是 2/4。
  assert.match(ui.element("stage1ProgressWrap").title, /\n当前行：70, 71$/);
  assert.match(ui.element("stage1RuntimeInfo").title, /正在处理 2 行；当前允许并发 4，并发上限 32；队列待派发 150 行/);
  assert.match(ui.element("stage2ProgressWrap").title, /\n当前行：68$/);

  // 跑完后的流水线汇总同样不在状态行重复：阶段卡片上已经有同一组数字。
  // 放在阶段徽标断言之后，避免这一轮渲染把运行态徽标覆盖成 done。
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: false,
      finishedAt: "2026-01-01T00:00:00.000Z",
      queued: 273,
      modelProcessed: 273,
      total: 273,
      suggested: 17,
      errors: 1,
      stageMetrics: {
        stage1Passed: 51,
        fastPassHits: 51,
        stage1NeedsEdit: 17,
        stage2Reviewed: 17,
        stage3Arbitrated: 0,
      },
      stagePipelines: {
        stage1: { inFlight: 0, pending: 0, activeRows: [] },
        stage2: { inFlight: 0, pending: 0, activeRows: [] },
        stage3: { inFlight: 0, pending: 0, activeRows: [] },
      },
      results: [],
    });
  `);
  // 完成后阶段卡片更新为最终状态：进度条按各阶段最终总量走满，状态行依旧不被写入。
  assert.equal(ui.element("aiStatus").textContent, "", "固定状态行在任何状态下都不再被写入");
  assert.match(ui.element("stage1ProgressWrap").title, /^阶段一 事实初审进度：已完成 68 \/ 共 68 行（100%）/);
  assert.match(ui.element("stage2ProgressWrap").title, /^阶段二 文学复审进度：已完成 17 \/ 共 17 行（100%）/);
});

test("客户端重新载入时直接从备注中恢复阶段指标，无需等待 AI 状态轮询", () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: {
        note: "[规则预筛]\n语义是否相同：相同\n是否需要修改：否\n分析：预筛通过。",
        aiDone: true,
      },
      2: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\n快速直通：是\nGatekeeper初审：无需修改\n分析：原译准确。",
        aiDone: true,
      },
      3: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：是\nGatekeeper初审：建议修改\n初审改案：改案A\nStylist复审[调整]：深化隐喻\n复审改案：改案B\n修改结果：改案B",
        aiDone: true,
      },
      4: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：是\nGatekeeper初审：初审建议\n初审改案：初审案\nStylist复审[提交仲裁]：存在分歧\n复审改案：复审案\nArbiter仲裁[Gatekeeper方案]：采纳初审方案\n仲裁改案：初审案\n修改结果：初审案",
        aiDone: true,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "A1", cn: "B1", relation: "1:1", score: 0.9, signature: "sig-1" },
      { index: 2, jp: "A2", cn: "B2", relation: "1:1", score: 0.9, signature: "sig-2" },
      { index: 3, jp: "A3", cn: "B3", relation: "1:1", score: 0.9, signature: "sig-3" },
      { index: 4, jp: "A4", cn: "B4", relation: "1:1", score: 0.9, signature: "sig-4" },
    ],
  });

  // 页面刚加载完，在未调用任何 renderAiStatus 之前，各指标就已从 notes 恢复
  assert.equal(ui.element("metricFinalNeedsEdit").textContent, 2); // 行3与行4最终需修改
  assert.equal(ui.element("metricFinalUnchanged").textContent, 2); // 行1与行2无需修改
  assert.equal(ui.element("metricStage1Passed").textContent, 2); // 行1预筛通过 + 行2初审通过
  assert.equal(ui.element("metricStage1NeedsEdit").textContent, 2); // 行3与行4初审建议修改
  assert.equal(ui.element("metricStage1Total").textContent, 4); // 2 + 2 = 4
  assert.equal(ui.element("metricFastPassHits").textContent, 2);
  assert.equal(ui.element("aiStageFastPassRate").textContent, "占通过行 100%");
  assert.equal(ui.element("metricStage2Reviewed").textContent, 2); // 行3调整 + 行4提交仲裁
  assert.equal(ui.element("metricStage2Diverged").textContent, 2); // 行3调整与行4提交仲裁都算复审分歧
  assert.equal(ui.element("metricCritiqueModify").textContent, 1);
  assert.equal(ui.element("metricCritiqueEscalate").textContent, 1);
  assert.equal(ui.element("metricStage3Arbitrated").textContent, 1); // 行4仲裁
  assert.equal(ui.element("metricStage3Pending").textContent, 0); // 行3已采用复审成品，不再仲裁
  assert.equal(ui.element("stage3PendingItem").hidden, true, "已定案的复审调整不属于待仲裁");
  assert.equal(ui.element("metricArbGatekeeper").textContent, 1); // 行4仲裁采纳初审方案

  // Status pills reflect ready state
  assert.equal(ui.element("stage1StatusPill").dataset.state, "done");
  assert.equal(ui.element("stage1StatusPill").textContent, "已完成");
  assert.equal(ui.element("stage2StatusPill").dataset.state, "done");
  assert.equal(ui.element("stage2StatusPill").textContent, "已完成");
  assert.equal(ui.element("stage3StatusPill").dataset.state, "done");
  assert.equal(ui.element("stage3StatusPill").textContent, "已完成");
});

test("复审历史分歧与仲裁待办独立：已定案调整仍可筛选但不重复送审", async () => {
  const ui = createWorkbench(storageFixture({}), {
    rows: Array.from({ length: 4 }, (_, index) => ({ index: index + 1, jp: "原文" + index,
      cn: "译文" + index, relation: "1:1", score: 0.9, signature: "sig-" + (index + 1) })),
    apiResponses: {
      "/api/ai-proofread/start": { ok: true, ai: { running: true, runId: "run-arb", results: [] } },
    },
  });
  await ui.settle();
  configureStageModels(ui, ["stage3"]);

  // 两行调整已交付成品，一行显式待终审，一行已仲裁；四行仍保留历史分歧。
  ui.run(`
    notes["1"] = {
      note: "[AI校对]\\n语义是否相同：相同\\n是否需要修改：是\\nGatekeeper初审：建议修改硬伤\\n初审改案：初审案1\\nStylist复审[调整]：深化文学隐喻\\n复审改案：复审案1\\n修改结果：复审案1",
      revisionText: "复审案1",
      manualDone: false,
      done: false,
      aiDone: true,
    };
    notes["2"] = {
      note: "[AI校对]\\n语义是否相同：相同\\n是否需要修改：是\\nGatekeeper初审：建议修改硬伤\\n初审改案：初审案2\\nStylist复审[调整]：调整语序\\n复审改案：复审案2\\n修改结果：复审案2",
      revisionText: "复审案2",
      manualDone: false,
      done: false,
      aiDone: true,
    };
    notes["3"] = {
      note: "[AI校对]\\n语义是否相同：相同\\n是否需要修改：待终审\\nGatekeeper初审：建议修改硬伤\\n初审改案：初审案3\\nStylist复审[提交仲裁]：存在分歧\\n复审改案：复审案3\\n修改结果：初审案3",
      revisionText: "初审案3",
      manualDone: false,
      done: false,
      aiDone: true,
    };
    notes["4"] = {
      note: "[AI校对]\\n语义是否相同：相同\\n是否需要修改：是\\nGatekeeper初审：建议修改硬伤\\n初审改案：初审案4\\nStylist复审[驳回]：原译文意顺畅\\nArbiter仲裁[维持原译]：维持原译\\n修改结果：译文四",
      revisionText: "译文四",
      manualDone: false,
      done: false,
      aiDone: true,
    };
  `);

  ui.run("markNotesDirtyForMetrics(); updateStageMetricsDashboard();");

  assert.equal(ui.element("metricStage2Diverged").textContent, 4, "历史分歧包含两条已复审定案的调整");
  assert.equal(ui.element("metricStage3Arbitrated").textContent, 1);
  assert.equal(ui.element("metricStage3Pending").textContent, 1, "只有显式待终审行属于待仲裁");

  await ui.element("stage2DivergedItem").dispatch("click");
  assert.deepEqual(Array.from(ui.run("filteredRows.map(row => row.index)")), [1, 2, 3, 4]);
  await ui.element("stage2DivergedItem").dispatch("click");
  await ui.element("stage3PendingItem").dispatch("click");
  assert.deepEqual(Array.from(ui.run("filteredRows.map(row => row.index)")), [3]);
  await ui.element("stage3PendingItem").dispatch("click");

  await ui.element("aiPoolStart").dispatch("click");
  const post = ui.posts.find((entry) => entry.url === "/api/ai-proofread/start");
  assert.ok(post, "启动池直接继续卡片中的待仲裁行");
  assert.equal(post.body.continueOnly, true);
  assert.deepEqual(post.body.completedIndexes, [1, 2, 4], "复审已定案和已仲裁的行均跳过，仅保留真实仲裁待办");
});

test("空闲且全为零的 AI 状态不覆盖从备注中恢复的阶段指标", () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\nGatekeeper初审：无需修改",
        aiDone: true,
      },
      2: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：是\nGatekeeper初审：建议修改\nStylist复审[采纳]：同意初审\n修改结果：改案",
        aiDone: true,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "A1", cn: "B1", relation: "1:1", score: 0.9, signature: "sig-1" },
      { index: 2, jp: "A2", cn: "B2", relation: "1:1", score: 0.9, signature: "sig-2" },
    ],
  });

  assert.equal(ui.element("metricStage1Passed").textContent, 1);
  assert.equal(ui.element("metricStage2Reviewed").textContent, 1);
  assert.equal(ui.element("metricCritiqueAccept").textContent, 1);

  // 服务端返回非运行状态且各指标全为 0（如常驻服务刚重启或空闲未跑 AI）
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: false,
      stageMetrics: {
        stage1Passed: 0,
        fastPassHits: 0,
        stage2Reviewed: 0,
        critiqueAccept: 0,
        critiqueModify: 0,
        critiqueReject: 0,
        critiqueEscalate: 0,
        stage3Arbitrated: 0,
      },
      results: [],
    });
  `);

  // 本地已还原的指标不得被服务端的全 0 冲刷掉
  assert.equal(ui.element("metricStage1Passed").textContent, 1);
  assert.equal(ui.element("metricStage2Reviewed").textContent, 1);
  assert.equal(ui.element("metricCritiqueAccept").textContent, 1);
});

test("从历史空间找回备注时同步恢复并更新阶段指标看板", async () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const historicalKey = "translation-compare-notes-v7:project:rowsPrevious";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({}),
    [historicalKey]: JSON.stringify({
      1: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\n快速直通：是\nGatekeeper初审：无误",
        rowSig: "sig-1",
        manualDone: false,
        aiDone: true,
      },
      2: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：是\nGatekeeper初审：需修饰\n初审改案：初审案\nStylist复审[驳回]：无需修改\nArbiter仲裁[维持原译]：维持原译",
        rowSig: "sig-2",
        manualDone: false,
        aiDone: true,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "A1", cn: "B1", relation: "1:1", score: 0.9, signature: "sig-1" },
      { index: 2, jp: "A2", cn: "B2", relation: "1:1", score: 0.9, signature: "sig-2" },
    ],
  });

  // 初始本页空间为空，指标为 0
  assert.equal(ui.element("metricStage1Passed").textContent, 0);
  assert.equal(ui.element("metricStage2Reviewed").textContent, 0);
  assert.equal(ui.element("metricStage3Arbitrated").textContent, 0);

  // 在“备注空间与找回”面板中，从历史空间找回记录
  ui.run(`
    const space = notesSpaceInventory.find((s) => s.key === ${JSON.stringify(historicalKey)});
    previewNotesRecovery(space);
  `);
  // 点击“应用找回”
  await ui.element("applyNotesRecovery").dispatch("click");

  // 找回后，阶段指标立刻更新为找回记录的统计
  assert.equal(ui.element("metricStage1Passed").textContent, 1);
  assert.equal(ui.element("metricFastPassHits").textContent, 1);
  assert.equal(ui.element("metricStage2Reviewed").textContent, 1);
  assert.equal(ui.element("metricCritiqueReject").textContent, 1);
  assert.equal(ui.element("metricStage3Arbitrated").textContent, 1);
});

test("清空当前备注空间时将阶段指标看板归零重置", async () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\nGatekeeper初审：无误",
        aiDone: true,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "A1", cn: "B1", relation: "1:1", score: 0.9, signature: "sig-1" },
    ],
    confirm: () => true, // 确认清空
  });

  assert.equal(ui.element("metricStage1Passed").textContent, 1);

  // 点击清空本页空间
  await ui.element("clearCurrentNotes").dispatch("click");

  // 阶段指标应正确归零
  assert.equal(ui.element("metricStage1Passed").textContent, 0);
  assert.equal(ui.element("metricFastPassHits").textContent, 0);
  assert.equal(ui.element("stage1StatusPill").textContent, "待命");
});

test("阶段一初审通过（无需修改）的内容不计入阶段二文学复审驳回", () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\n快速直通：是\nGatekeeper初审：原译准确无需修改",
        aiDone: true,
      },
      2: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\nGatekeeper初审：原译准确无需修改",
        aiDone: true,
      },
      3: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：是\nGatekeeper初审：建议润色\n初审改案：改案1\nStylist复审[调整]：深化隐喻\n复审改案：改案2\n修改结果：改案2",
        aiDone: true,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "A1", cn: "B1", relation: "1:1", score: 0.9, signature: "sig-1" },
      { index: 2, jp: "A2", cn: "B2", relation: "1:1", score: 0.9, signature: "sig-2" },
      { index: 3, jp: "A3", cn: "B3", relation: "1:1", score: 0.9, signature: "sig-3" },
    ],
  });

  // 阶段一初审通过 2 行，只有显式标记的 1 行算快速直通
  assert.equal(ui.element("metricStage1Passed").textContent, 2);
  assert.equal(ui.element("metricFastPassHits").textContent, 1);
  // 阶段二文学复审只有第 3 行进入复审（调整: 1），驳回必须为 0，严禁将阶段一通过误算为驳回！
  assert.equal(ui.element("metricStage2Reviewed").textContent, 1);
  assert.equal(ui.element("metricCritiqueModify").textContent, 1);
  assert.equal(ui.element("metricCritiqueReject").textContent, 0);
});

test("客户端看板：各阶段调用异常与错误能够对应到对应阶段并渲染", () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: {
        note: "[AI校对]\n调用失败：Stage 1 API 500 Server Error",
        aiDone: false,
      },
      2: {
        note: "[AI校对]\nStylist复审调用异常：超时",
        aiDone: false,
      },
      3: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\nGatekeeper初审：无误",
        aiDone: true,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "A1", cn: "B1", relation: "1:1", score: 0.9, signature: "sig-1" },
      { index: 2, jp: "A2", cn: "B2", relation: "1:1", score: 0.9, signature: "sig-2" },
      { index: 3, jp: "A3", cn: "B3", relation: "1:1", score: 0.9, signature: "sig-3" },
    ],
  });

  // 阶段一有 1 次通过，1 次调用失败
  assert.equal(ui.element("metricStage1Passed").textContent, 1);
  assert.equal(ui.element("metricStage1Errors").textContent, 1);
  assert.equal(ui.element("stage1ErrorItem").classList.contains("has-errors"), true);

  // 阶段二有 1 次复审异常
  assert.equal(ui.element("metricStage2Errors").textContent, 1);
  assert.equal(ui.element("stage2ErrorItem").classList.contains("has-errors"), true);

  // 阶段三无异常
  assert.equal(ui.element("metricStage3Errors").textContent, 0);
  assert.equal(ui.element("stage3ErrorItem").classList.contains("has-errors"), false);
});

test("客户端看板：异常悬停提示只给类别与数量，不列行号", () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: { note: "[AI校对]\n调用失败：请求超时，网络连接超时或模型响应过慢。", aiDone: false },
      2: { note: "[AI校对]\n调用失败：请求超时，网络连接超时或模型响应过慢。", aiDone: false },
      3: { note: "[AI校对]\n调用失败：请求受限或额度不足（HTTP 429）：遭遇并发频控（Rate Limit）。", aiDone: false },
      4: { note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\nGatekeeper初审：无误", aiDone: true },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "A1", cn: "B1", relation: "1:1", score: 0.9, signature: "sig-1" },
      { index: 2, jp: "A2", cn: "B2", relation: "1:1", score: 0.9, signature: "sig-2" },
      { index: 3, jp: "A3", cn: "B3", relation: "1:1", score: 0.9, signature: "sig-3" },
      { index: 4, jp: "A4", cn: "B4", relation: "1:1", score: 0.9, signature: "sig-4" },
    ],
  });

  assert.equal(ui.element("metricStage1Errors").textContent, 3);
  const title = ui.element("stage1ErrorItem").title;
  assert.deepEqual(title.split("\n"), [
    "阶段一 事实初审 · 异常 3 行",
    "· 频控限流：1 行",
    "· 请求超时：2 行",
  ], "同类问题合并计数、按固定展示顺序排列，但不列行号、不带代表性错误消息");
});

test("客户端看板：三阶段旧备注恢复余额额度分类，服务重启后仍保留", () => {
  const failureNotes = [
    "[AI校对]\n调用失败：接口返回 HTTP 402: Insufficient Balance",
    "[AI校对]\n是否需要修改：是\nGatekeeper初审：需要修改\n初审改案：修订稿\nStylist复审调用异常：HTTP 429 insufficient_quota",
    "[AI校对]\n是否需要修改：是\nGatekeeper初审：需要修改\nStylist复审[调整]：调整表述\n复审改案：复审稿\nArbiter仲裁调用异常：billing_hard_limit_reached",
  ];
  const storedNotes = Object.fromEntries(failureNotes.map((note, offset) => [offset + 1, { note, aiDone: false }]));
  const ui = createWorkbench(storageFixture({
    "translation-compare-notes-v7:project:rows": JSON.stringify(storedNotes),
  }), {
    rows: failureNotes.map((_, offset) => ({ index: offset + 1, jp: "A", cn: "B", relation: "1:1", score: 0.9, signature: `sig-${offset + 1}` })),
  });
  const assertBillingTitles = () => {
    for (const stage of [1, 2, 3]) {
      const title = ui.element(`stage${stage}ErrorItem`).title;
      assert.match(title, /余额或额度不足：1 行/);
      assert.doesNotMatch(title, /其他错误|频控限流/);
    }
  };
  assertBillingTitles();
  ui.run(`renderAiStatus({ kind: "ai", running: false, stageMetrics: {}, stageErrors: {} });`);
  assertBillingTitles();
  for (const [index, original] of Object.entries(storedNotes)) {
    assert.equal(ui.run(`notes[${JSON.stringify(index)}].note`), original.note);
  }
});

test("客户端看板：服务端回报的异常分类明细并入悬停提示", () => {
  const ui = createWorkbench(storageFixture({}), {
    rows: [{ index: 7, jp: "A7", cn: "B7", relation: "1:1", score: 0.9, signature: "sig-7" }],
  });

  ui.run(`
    renderAiStatus({
      running: false,
      stageMetrics: { stage3Arbitrated: 1, stage3Errors: 2 },
      stageErrors: {
        stage3: { server_error: { count: 2, rows: [7, 9], sample: "模型服务端异常（HTTP 500）：服务提供方内部发生错误。" } },
      },
      stagePipelines: {},
      results: [],
    });
  `);

  const item = ui.element("stage3ErrorItem");
  assert.equal(ui.element("metricStage3Errors").textContent, 2);
  assert.equal(item.classList.contains("has-errors"), true);
  assert.match(item.title, /^阶段三 终审仲裁 · 异常 2 行/);
  assert.deepEqual(item.title.split("\n"), ["阶段三 终审仲裁 · 异常 2 行", "· 服务端错误：2 行"]);
});

test("客户端看板：异常清零后悬停提示恢复构建器写入的静态说明", () => {
  const ui = createWorkbench(storageFixture({}), {
    rows: [{ index: 1, jp: "A1", cn: "B1", relation: "1:1", score: 0.9, signature: "sig-1" }],
  });

  const item = ui.element("stage1ErrorItem");
  item.title = "阶段一调用失败/异常行数";
  delete item.dataset.defaultTitle; // 夹具已完成空页面初始化；模拟构建器在首次渲染前写入的 title。
  ui.run(`
    renderAiStatus({
      running: false,
      stageMetrics: { stage1Errors: 3 },
      stageErrors: { stage1: { timeout: { count: 3, rows: [1, 2, 3] } } },
      stagePipelines: {},
      results: [],
    });
  `);
  assert.match(item.title, /· 请求超时：3 行/);

  ui.run(`
    renderAiStatus({ running: false, stageMetrics: {}, stageErrors: {}, stagePipelines: {}, results: [] });
  `);
  assert.equal(item.title, "阶段一调用失败/异常行数", "清零后不能残留上一轮的分类明细");
});

test("共享池控制：阶段保留指标，统一开始停止随运行状态更新", async () => {
  const running = { running: true, poolEnabled: true, poolSupported: true, runId: "run-pool", projectKey: "project", rowsSignature: "rows", results: [] };
  const ui = createWorkbench(storageFixture({}), {
    strictIds: true,
    apiResponses: {
      "/api/ai-proofread/start": { ok: true, ai: running },
      "/api/ai-proofread/stop": { ok: true, ai: { ...running, running: false, stopRequested: true } },
    },
    statusResponse: () => ({ ok: true, ai: { ...running, running: false } }),
  });
  await ui.settle();
  configureStageModels(ui, ["stage2", "stage3"]);
  const start = ui.element("aiPoolStart");
  const stop = ui.element("aiPoolStop");
  assert.equal(start.disabled, false);
  assert.equal(stop.disabled, true);
  await start.dispatch("click");
  assert.equal(ui.posts.filter((p) => p.url === "/api/ai-proofread/start").length, 1);
  ui.run(`renderAiStatus(${JSON.stringify(running)})`);
  assert.equal(start.disabled, true);
  assert.equal(stop.disabled, false);
  for (const stage of ["stage1", "stage2", "stage3"]) assert.equal(ui.run(`document.getElementById("${stage}Start")`), null);
  await stop.dispatch("click");
  const post = ui.posts.find((entry) => entry.url === "/api/ai-proofread/stop");
  assert.deepEqual(post.body, { stage: "all" });
});

test("共享池启动：阶段资格放在同一个预设池中，始终传递 all", async () => {
  const ui = createWorkbench(storageFixture({}), {
    apiResponses: {
      "/api/ai-proofread/start": { ok: true, ai: { running: false, poolSupported: true, runId: "run-pool", results: [] } },
    },
  });
  await ui.settle();
  configureStageModels(ui, ["stage2", "stage3"]);
  await ui.element("aiPoolStart").dispatch("click");
  const post = ui.posts.find((entry) => entry.url === "/api/ai-proofread/start");
  assert.ok(post);
  assert.equal(post.body.stage, "all");
  assert.equal(post.body.poolEnabled, true);
  assert.equal(post.body.continueOnly, true);
  assert.deepEqual(post.body.presetPool.map((preset) => [preset.presetId, preset.stages]), [
    ["preset-s1", ["stage1"]], ["preset-s2", ["stage2"]], ["preset-s3", ["stage3"]],
  ]);
});

test("阶段二实时计数：复审完但还在仲裁队列里的行必须计入复审与分歧，不能显示成「阶段三抢跑」", () => {
  const ui = createWorkbench();

  // 服务端此刻：阶段二已复审完 5 行（1 行定案 + 4 行移交仲裁），4 行正在仲裁。
  // stageMetrics 只有定案的那 1 行（仲裁中的行要等仲裁结束才 finalize）。
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: true,
      runId: "run-live",
      queued: 100,
      modelProcessed: 20,
      total: 100,
      stageMetrics: {
        stage1NeedsEdit: 30,
        stage1Total: 100,
        stage2Reviewed: 1,
        critiqueModify: 1,
      },
      stagePipelines: {
        stage1: { inFlight: 10, pending: 50 },
        stage2: { inFlight: 3, pending: 0, reviewed: 5, attitudes: { accept: 0, modify: 5, reject: 0, escalate: 0 } },
        stage3: { inFlight: 4, pending: 0 },
      },
      results: [],
    });
  `);

  assert.equal(ui.element("metricStage2Reviewed").textContent, 5, "复审数取流水线实时计数，不等仲裁定案");
  assert.equal(ui.element("metricCritiqueModify").textContent, 5, "复审立场同样实时");
  assert.equal(ui.element("metricStage2Diverged").textContent, 4, "正在仲裁的 4 行分歧已经成立，必须计入分歧");
  assert.equal(ui.element("metricStage2Pending").textContent, 25, "待复审 = 提改 30 − 已复审 5");
});

test("阶段二实时计数：实时计数未起步时不得把 stageMetrics 已有值拉低，任务结束后回落最终值", () => {
  const ui = createWorkbench();

  // 实时计数还是 0（例如刚启动、或这一轮没走复审），不能把已有的复审数冲成 0。
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: true,
      runId: "run-live-zero",
      queued: 100,
      modelProcessed: 20,
      total: 100,
      stageMetrics: { stage2Reviewed: 8, critiqueAccept: 8 },
      stagePipelines: { stage2: { inFlight: 0, pending: 0, reviewed: 0 } },
      results: [],
    });
  `);
  assert.equal(ui.element("metricStage2Reviewed").textContent, 8);
  assert.equal(ui.element("metricCritiqueAccept").textContent, 8);

  // 任务结束后流水线已重置：必须回落到 stageMetrics 的最终值，不被残留污染。
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: false,
      runId: "run-live-zero",
      queued: 100,
      modelProcessed: 100,
      total: 100,
      stageMetrics: { stage1NeedsEdit: 30, stage1Total: 100, stage2Reviewed: 30, stage2Diverged: 4, stage3Arbitrated: 4 },
      stagePipelines: { stage2: { inFlight: 0, pending: 0 }, stage3: { inFlight: 0, pending: 0 } },
      results: [],
    });
  `);
  assert.equal(ui.element("metricStage2Reviewed").textContent, 30);
  assert.equal(ui.element("metricStage2Diverged").textContent, 4);
});

test("阶段流水线契约：保留复审实时计数与立场分布，缺省归零而不是 undefined", () => {
  const pipelines = createStagePipelines({
    stage2: { inFlight: 3, pending: 1, reviewed: 5, attitudes: { accept: 1, modify: 4 } },
  });
  assert.equal(pipelines.stage2.reviewed, 5);
  assert.equal(pipelines.stage2.attitudes.accept, 1);
  assert.equal(pipelines.stage2.attitudes.modify, 4);
  assert.equal(pipelines.stage2.attitudes.reject, 0);
  assert.equal(pipelines.stage2.attitudes.escalate, 0);

  const empty = createStagePipelines();
  assert.equal(empty.stage2.reviewed, 0);
  assert.deepEqual(empty.stage2.attitudes, { accept: 0, modify: 0, reject: 0, escalate: 0 });
  // 非数字与负数一律归一成 0，客户端不用再防一遍。
  const dirty = createStagePipelines({ stage2: { reviewed: -3, attitudes: { accept: "x", modify: -1 } } });
  assert.equal(dirty.stage2.reviewed, 0);
  assert.equal(dirty.stage2.attitudes.accept, 0);
  assert.equal(dirty.stage2.attitudes.modify, 0);
});

test("旧版常驻服务：没有回报 stageControls 时明确提示重启，未活动阶段保持待命", () => {
  const ui = createWorkbench();

  configureStageModels(ui, ["stage2", "stage3"]);
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: true,
      runId: "run-legacy",
      queued: 10,
      modelProcessed: 1,
      total: 10,
      stageMode: "stage1",
      stagePipelines: {
        stage1: { inFlight: 2, pending: 8 },
        stage2: { inFlight: 0, pending: 0 },
        stage3: { inFlight: 0, pending: 0 },
      },
      results: [],
    });
  `);

  assert.match(toastMessages(ui).join("|"), /控制台服务未更新/, "缺阶段独立启停状态时必须提示重启服务");
  assert.equal(ui.element("stage3StatusPill").textContent, "待命", "配置仲裁模型不代表当前已启动仲裁");
  assert.equal(ui.element("aiPoolStart").disabled, true, "旧服务不能启动共享池");
  assert.equal(ui.element("aiPoolStop").disabled, false, "仍可停止旧服务的运行");
});

test("旧版常驻服务：提示一轮只发一次，不刷屏", () => {
  const ui = createWorkbench();
  const status = `
    renderAiStatus({
      kind: "ai",
      running: true,
      runId: "run-legacy-once",
      queued: 10,
      modelProcessed: 1,
      total: 10,
      stageMode: "stage1",
      stagePipelines: { stage1: { inFlight: 2, pending: 8 } },
      results: [],
    });
  `;
  ui.run(status);
  ui.run(status);
  ui.run(status);

  const hits = toastMessages(ui).filter((text) => /控制台服务未更新/.test(text));
  assert.equal(hits.length, 1, "同一轮里只提示一次");
});

test("多阶段审核轨迹：右侧卡片仅保留评审意见与分析，不重复渲染改案文本", () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：是\nGatekeeper初审：指出事实性硬伤\n初审改案：初审修改文本ABCD\nStylist复审[调整]：深化文学隐喻\n复审改案：复审修改文本EFGH\n修改结果：复审修改文本EFGH",
        revisionText: "复审修改文本EFGH",
        manualDone: false,
        done: false,
        aiDone: true,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "原文A", cn: "译文B", relation: "1:1", score: 0.8, signature: "sig-1" },
    ],
  });

  const summaryHtml = ui.run('renderNoteSummary(notes["1"], "1")');
  // 右侧审核卡片中包含评审分析意见
  assert.match(summaryHtml, /指出事实性硬伤/);
  assert.match(summaryHtml, /深化文学隐喻/);
  // 但绝不重复打印改案标签（改案文本已在左侧分步演进明细中带 diff 呈现）
  assert.doesNotMatch(summaryHtml, /class="stage-proposal-mini/);
  assert.doesNotMatch(summaryHtml, /初审改案:/);
  assert.doesNotMatch(summaryHtml, /复审改案:/);
});

test("当前行悬停提示：空行、隐藏进度和完成时清理旧行号", () => {
  const baseCss = fs.readFileSync(path.resolve(__dirname, "../public/workbench-style.css"), "utf8");
  assert.match(baseCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/, "workbench-style.css 必须包含全局 [hidden] 隐藏规则");

  const ui = createWorkbench(storageFixture({}));
  const progress = ui.element("stage1ProgressWrap");
  assert.doesNotMatch(progress.title || "", /当前行/);

  // 模拟运行中有活跃行
  ui.run(`
    updateStageMetricsDashboard(null, {
      stage1: { inFlight: 1, pending: 0, activeRows: [5, 6] }
    }, true);
  `);
  assert.match(progress.title, /\n当前行：5, 6$/);
  assert.match(progress.getAttribute("aria-valuetext"), /\n当前行：5, 6$/);

  ui.run('renderStageProgress("1", 1, 3, { activeRows: [] });');
  assert.doesNotMatch(progress.title, /当前行/);
  assert.doesNotMatch(progress.getAttribute("aria-valuetext"), /当前行/);
  ui.run('renderStageProgress("1", 1, 3, { activeRows: [5, 6] });');
  ui.run('renderStageProgress("1", 1, 3, { enabled: false, activeRows: [5, 6] });');
  assert.equal(progress.hidden, true);
  assert.equal(progress.getAttribute("title"), null);
  assert.equal(progress.getAttribute("aria-valuetext"), null);
  ui.run('renderStageProgress("1", 1, 3, { activeRows: [5, 6] });');

  // 模拟运行结束
  ui.run(`
    updateStageMetricsDashboard(null, {
      stage1: { inFlight: 0, pending: 0, activeRows: [] }
    }, false);
  `);
  assert.equal(progress.hidden, true);
  assert.equal(progress.getAttribute("title"), null);
  assert.equal(progress.getAttribute("aria-valuetext"), null);
});

test("样式：共享池完整展示预设名称，窄屏阶段选项换行", () => {
  const css = fs.readFileSync(path.resolve(__dirname, "../public/ai-panel.css"), "utf8");
  assert.match(css, /\.ai-pool-preset-name\s*\{[^}]*overflow-wrap:\s*anywhere/, "供应商、预设和模型名称允许换行");
  assert.match(css, /\.ai-pool-preset-identity\s*\{[^}]*min-width:\s*0/, "名称区可压缩而不撑破卡片");
  assert.match(css, /\.ai-pool-stage-choices\s*\{[^}]*flex-wrap:\s*wrap/, "阶段开关和优先级可换行");
  assert.match(css, /@media\s*\(max-width:\s*760px\)[\s\S]*\.ai-pool-stage-choices\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/, "窄屏阶段选项单独占行");
});

test("认知审核流水线指标：数学意义严格闭环与明确流转脉络", () => {
  const ui = createWorkbench();

  // 模拟用户真实场景中的 271 行流转数据
  ui.run(`
    renderAiStatus({
      kind: "ai",
      running: false,
      finishedAt: "2026-01-01T00:00:00.000Z",
      queued: 271,
      total: 271,
      modelProcessed: 64,
      suggested: 62,
      errors: 0,
      stageMetrics: {
        stage1Passed: 208,
        stage1NeedsEdit: 63,
        stage1Total: 271,
        stage1Errors: 0,
        fastPassHits: 207,
        stage2Reviewed: 63,
        stage2Diverged: 42,
        stage2Errors: 0,
        critiqueAccept: 5,
        critiqueModify: 57,
        critiqueReject: 1,
        critiqueEscalate: 0,
        stage3Arbitrated: 42,
        stage3Settled: 42,
        stage3Errors: 0,
        arbitrationGatekeeper: 10,
        arbitrationStylist: 25,
        arbitrationSynthesis: 6,
        arbitrationOriginal: 1,
        finalNeedsEdit: 62,
        finalUnchanged: 209,
        finalNeedsCheck: 0,
        totalAudited: 271,
      },
      results: [],
    });
  `);

  // 1. 全局最终修改结论：明确回答「应该有几条需要改」
  const finalEdit = ui.element("metricFinalNeedsEdit");
  const finalUnchanged = ui.element("metricFinalUnchanged");
  assert.equal(Number(finalEdit.textContent), 62, "明确指出最终建议修改为 62 行");
  assert.equal(Number(finalUnchanged.textContent), 209, "明确指出无需修改为 209 行");
  assert.equal(Number(finalEdit.textContent) + Number(finalUnchanged.textContent), 271, "62 + 209 = 271，总量数学严格闭环");

  // 2. 阶段一事实初审：208 通过 + 63 提改 = 271 总检，63 流入阶段二
  const s1Passed = Number(ui.element("metricStage1Passed").textContent);
  const s1NeedsEdit = Number(ui.element("metricStage1NeedsEdit").textContent);
  const s1Total = Number(ui.element("metricStage1Total").textContent);
  const fpHits = Number(ui.element("metricFastPassHits").textContent);
  assert.equal(s1Passed, 208);
  assert.equal(s1NeedsEdit, 63);
  assert.equal(s1Total, 271);
  assert.equal(fpHits, 207);
  assert.equal(s1Passed + s1NeedsEdit, s1Total, "阶段一：208 通过 + 63 提改 = 271 总检");

  // 3. 阶段二文学复审：承接阶段一的 63 行提改
  const s2Reviewed = Number(ui.element("metricStage2Reviewed").textContent);
  const s2Diverged = Number(ui.element("metricStage2Diverged").textContent);
  const cAccept = Number(ui.element("metricCritiqueAccept").textContent);
  const cModify = Number(ui.element("metricCritiqueModify").textContent);
  const cReject = Number(ui.element("metricCritiqueReject").textContent);
  const cEscalate = Number(ui.element("metricCritiqueEscalate").textContent);
  assert.equal(s2Reviewed, 63, "阶段二复审量精确等于阶段一提改量 (63)");
  assert.equal(cAccept, 5);
  assert.equal(cModify, 57);
  assert.equal(cReject, 1);
  assert.equal(cEscalate, 0);
  assert.equal(cAccept + cModify + cReject + cEscalate, s2Reviewed, "阶段二：5 采纳 + 57 调整 + 1 驳回 + 0 升级 = 63 复审");
  assert.equal(s2Diverged, 42, "阶段二产生 42 行分歧，流入阶段三");

  // 4. 阶段三终审仲裁：承接阶段二的 42 行分歧
  const s3Arbitrated = Number(ui.element("metricStage3Arbitrated").textContent);
  const arbGK = Number(ui.element("metricArbGatekeeper").textContent);
  const arbStylist = Number(ui.element("metricArbStylist").textContent);
  const arbSynth = Number(ui.element("metricArbSynthesis").textContent);
  const arbOrig = Number(ui.element("metricArbOriginal").textContent);
  assert.equal(s3Arbitrated, 42, "阶段三仲裁量精确等于阶段二分歧量 (42)");
  assert.equal(arbGK, 10);
  assert.equal(arbStylist, 25);
  assert.equal(arbSynth, 6);
  assert.equal(arbOrig, 1);
  assert.equal(arbGK + arbStylist + arbSynth + arbOrig, s3Arbitrated, "阶段三：10 初审胜 + 25 复审胜 + 6 结合 + 1 维持原译 = 42 仲裁");

  // 5. 快速直通率与状态提示文字
  const rateText = ui.element("aiStageFastPassRate").textContent;
  assert.match(rateText, /占通过行\s*100%/);
  const rateTitle = ui.element("aiStageFastPassRate").title;
  assert.match(rateTitle, /207\s*行快速直通/);
  assert.match(rateTitle, /271/);
});

test("顶部审核结论指标筛选：点击建议修改/无需修改筛选对应行", async () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: {
        note: "[规则预筛]\n是否需要修改：否\n分析：预筛通过。",
        aiDone: true,
      },
      2: {
        note: "[AI校对]\n是否需要修改：否\nGatekeeper初审：无需修改",
        aiDone: true,
      },
      3: {
        note: "[AI校对]\n是否需要修改：是\nGatekeeper初审：建议修改\n修改结果：改案3",
        aiDone: true,
      },
      4: {
        note: "[AI校对]\n是否需要修改：是\nGatekeeper初审：初审建议\nStylist复审[调整]：深化\n修改结果：改案4",
        aiDone: true,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "A1", cn: "B1", relation: "1:1", score: 0.9, signature: "sig-1" },
      { index: 2, jp: "A2", cn: "B2", relation: "1:1", score: 0.9, signature: "sig-2" },
      { index: 3, jp: "A3", cn: "B3", relation: "1:1", score: 0.9, signature: "sig-3" },
      { index: 4, jp: "A4", cn: "B4", relation: "1:1", score: 0.9, signature: "sig-4" },
    ],
  });

  // 初始加载：全部 4 行
  assert.equal(ui.run("filteredRows.length"), 4);

  // 点击「最终建议修改」徽标：筛选出 2 行（行3、行4）
  await ui.element("aiStageSummaryNeedsEdit").dispatch("click");
  assert.equal(ui.run("activeSummaryFilter"), "needsEdit");
  assert.equal(ui.run("filteredRows.length"), 2);
  const editIndices = Array.from(ui.run("filteredRows.map(r => r.index)"));
  assert.deepEqual(editIndices, [3, 4]);

  // 再次点击「最终建议修改」徽标：取消筛选，恢复 4 行
  await ui.element("aiStageSummaryNeedsEdit").dispatch("click");
  assert.equal(ui.run("activeSummaryFilter"), null);
  assert.equal(ui.run("filteredRows.length"), 4);

  // 点击「无需修改」徽标：筛选出 2 行（行1、行2）
  await ui.element("aiStageSummaryUnchanged").dispatch("click");
  assert.equal(ui.run("activeSummaryFilter"), "unchanged");
  assert.equal(ui.run("filteredRows.length"), 2);
  const unchangedIndices = Array.from(ui.run("filteredRows.map(r => r.index)"));
  assert.deepEqual(unchangedIndices, [1, 2]);

  // 再次点击取消筛选
  await ui.element("aiStageSummaryUnchanged").dispatch("click");
  assert.equal(ui.run("activeSummaryFilter"), null);
  assert.equal(ui.run("filteredRows.length"), 4);
});

test("「待终审」独立成账：没完成终审的行不混进兼容的未定案记录", async () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: {
        // 初审存疑、复审采纳却没给出可用改案：没经过终审，按口径落「待终审」。
        note: "[AI校对]\n语义是否相同：不同\n是否需要修改：待终审\nGatekeeper初审：初审存疑，复审没能给出可用结论\nStylist复审[采纳]：同意初审判断，但手里没有可用改案\n分析：存疑未解除，等待终审定案。",
        aiDone: false,
      },
      2: {
        // 旧版允许终审转人工，恢复后保留原始记录，展示为未定案记录。
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：待人工确认\nGatekeeper初审：存疑待定\nStylist复审[提交仲裁]：依据不足\nArbiter仲裁[存疑待定]：终审也无法定案\n分析：终审定案为待人工确认。",
        aiDone: false,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "JP1", cn: "CN1", tw: "TW1", relation: "1:1", score: 0.9, signature: "sig-1" },
      { index: 2, jp: "JP2", cn: "CN2", tw: "TW2", relation: "1:1", score: 0.85, signature: "sig-2" },
    ],
  });

  assert.equal(ui.element("metricFinalPendingArbiter").textContent, 1, "行1没走到终审，计入待终审");
  assert.equal(ui.element("metricFinalNeedsCheck").textContent, 1, "旧版存疑行2继续保留为未定案记录");
  assert.equal(ui.element("aiStageSummaryPendingArbiter").hidden, false, "待终审徽章在有行时展示");

  // 轨迹：行1显示「待终审」，不能再声称「终审定案为待人工确认」。
  const html1 = ui.run('renderNoteSummary(notes["1"], "1")');
  assert.match(html1, /待终审/);
  assert.doesNotMatch(html1, /待人工确认/);
  const html2 = ui.run('renderNoteSummary(notes["2"], "2")');
  assert.match(html2, /is-final-check"[^>]*>未定案记录<\/span>/);
  assert.doesNotMatch(html2, /终审定案为待人工确认">/);
  assert.match(html2, /<span class="note-summary-key">修改<\/span><span class="note-summary-value">未定案记录<\/span>/);
  assert.doesNotMatch(html2, /待终审/);

  // 两个徽章各筛各的，不互相吞并。
  await ui.element("aiStageSummaryPendingArbiter").dispatch("click");
  assert.equal(ui.run("activeSummaryFilter"), "pendingArbiter");
  assert.equal(ui.run("filteredRows.length"), 1);
  assert.equal(ui.run("filteredRows[0].index"), 1);
  await ui.element("aiStageSummaryPendingArbiter").dispatch("click");

  await ui.element("aiStageSummaryNeedsCheck").dispatch("click");
  assert.equal(ui.run("activeSummaryFilter"), "needsCheck");
  assert.equal(ui.run("filteredRows.length"), 1);
  assert.equal(ui.run("filteredRows[0].index"), 2);
});

for (const comparisonMode of ["bilingual", "trilingual"]) {
  test(`${comparisonMode}：三阶段成功完成后只展示修改或不改，不预留未定案类别`, () => {
    const currentKey = "translation-compare-notes-v7:project:rows";
    const rows = [1, 2].map((index) => ({
      index, jp: "JP" + index, cn: "CN" + index,
      ...(comparisonMode === "trilingual" ? { tw: "TW" + index } : {}),
      relation: "1:1", score: 0.9, signature: "sig-" + index,
    }));
    const html = makeHtml(rows, {
      comparisonMode,
      files: { jp: "A.txt", cn: "B.txt", ...(comparisonMode === "trilingual" ? { tw: "C.txt" } : {}) },
      labels: { jp: "原文", cn: "译文", ...(comparisonMode === "trilingual" ? { tw: "对照文本" } : {}) },
    }, { projectKey: "project", rowsSignature: "rows", notesStorage: { key: currentKey } });
    const ui = createClientFixture(html, storageFixture({
      [currentKey]: JSON.stringify({
        1: {
          note: "[AI校对]\n语义是否相同：不同\n是否需要修改：是\nGatekeeper初审：建议修改\n初审改案：完整修改\nStylist复审[调整]：采用更明确的表达\n复审改案：完整修改\nArbiter仲裁[结合方案]：采用完整修改\n仲裁改案：完整修改\n修改结果：完整修改",
          aiDone: true,
        },
        2: {
          note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\nGatekeeper初审：存疑待定\nStylist复审[提交仲裁]：需要最终判断\nArbiter仲裁[维持原译]：证据不足以证明需要修改，保留原译\n分析：维持原译。",
          aiDone: true,
        },
      }),
    }));

    assert.equal(ui.run("pageMeta.comparisonMode"), comparisonMode);
    assert.equal(ui.element("metricFinalNeedsEdit").textContent, 1);
    assert.equal(ui.element("metricFinalUnchanged").textContent, 1);
    assert.equal(ui.element("metricStage3Arbitrated").textContent, 2);
    assert.equal(ui.element("aiStageSummaryNeedsCheck").hidden, true);
    assert.equal(ui.element("aiStageSummaryPendingArbiter").hidden, true);
    assert.doesNotMatch(ui.run("stageMetricsSummaryCache"), /未定案记录|待人工确认/);
    assert.doesNotMatch(ui.element("modifyRateStat").title, /未定案记录|待人工确认|待终审/);
    assert.equal(ui.element("modifyRate").textContent, "50%");
    assert.equal(ui.element("doneCount").textContent, "0", "自动定案与人工确认仍各自独立");
    for (const index of [1, 2]) {
      assert.doesNotMatch(ui.run(`renderNoteSummary(notes["${index}"], "${index}")`), /is-final-check|待人工确认|未定案记录/);
    }
  });
}

test("未定案记录兼容旧版存疑与新预筛冲突，不改写记录也不分配人工终局", async () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const legacyNote = "[AI校对]\n语义是否相同：相同\n是否需要修改：待人工确认\nGatekeeper初审：存疑\nStylist复审[提交仲裁]：依据不足\nArbiter仲裁[存疑待定]：旧版未定案";
  const conflictNote = "[规则预筛]\n语义是否相同：不同\n是否需要修改：待人工确认\n分析：结构化内容冲突，继续 AI 审核。";
  const ui = createWorkbench(storageFixture({
    [currentKey]: JSON.stringify({
      1: { note: legacyNote, aiDone: false },
      2: { note: conflictNote, aiDone: false },
    }),
  }), {
    rows: [1, 2].map((index) => ({ index, jp: "JP" + index, cn: "CN" + index, relation: "1:1", score: 0.9, signature: "sig-" + index })),
  });

  assert.equal(ui.element("metricFinalNeedsCheck").textContent, 2);
  assert.equal(ui.element("aiStageSummaryNeedsCheck").hidden, false);
  assert.equal(ui.element("metricFinalPendingArbiter").textContent, 0, "预筛冲突不冒充已进入终审");
  assert.equal(ui.run('notes["1"].note'), legacyNote);
  assert.equal(ui.run('notes["2"].note'), conflictNote);
  assert.match(ui.run('renderNoteSummary(notes["2"], "2")'), /<span class="note-summary-key">修改<\/span><span class="note-summary-value">未定案记录<\/span>/);
  await ui.element("aiStageSummaryNeedsCheck").dispatch("click");
  assert.deepEqual(Array.from(ui.run("filteredRows.map((row) => row.index)")), [1, 2]);
  assert.match(toastMessages(ui).at(-1), /未定案记录/);
});

test("三语语境校对：认知审核阶段指标严格闭环且初审存疑行顺利流入复审排队", async () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：否\n快速直通：是\nGatekeeper初审：原译准确无需修改\n分析：目标列与原文贴合。",
        aiDone: true,
      },
      2: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：待人工确认\nGatekeeper初审：存疑转人工\n分析：两份非原文材料各有证据，上下文不足以定论。",
        aiDone: false,
      },
      3: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：是\nGatekeeper初审：建议融入对照列更优片段\n初审改案：融入改案A\nStylist复审[采纳]：同意初审方案\n修改结果：融入改案A",
        aiDone: true,
      },
      4: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：是\nGatekeeper初审：两版本均生硬需调整\n初审改案：初审案B\nStylist复审[调整]：文学润色改案C\n复审改案：复审案C\nArbiter仲裁[结合方案]：融合初审与复审优点\n仲裁改案：定案D\n修改结果：定案D",
        aiDone: true,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 1, jp: "JP1", cn: "CN1", tw: "TW1", relation: "1:1", score: 0.9, signature: "sig-1" },
      { index: 2, jp: "JP2", cn: "CN2", tw: "TW2", relation: "1:1", score: 0.85, signature: "sig-2" },
      { index: 3, jp: "JP3", cn: "CN3", tw: "TW3", relation: "1:1", score: 0.8, signature: "sig-3" },
      { index: 4, jp: "JP4", cn: "CN4", tw: "TW4", relation: "1:1", score: 0.75, signature: "sig-4" },
    ],
  });

  // 1. 全局最终审核结论指标：严格闭环
  assert.equal(ui.element("metricFinalNeedsEdit").textContent, 2, "行3与行4最终需修改");
  assert.equal(ui.element("metricFinalUnchanged").textContent, 1, "行1无需修改");
  assert.equal(ui.element("metricFinalNeedsCheck").textContent, 1, "行2是旧版未定案记录");

  // 2. 阶段一初审指标：存疑独立统计，总检严格闭环
  assert.equal(ui.element("metricStage1Passed").textContent, 1, "行1初审直接通过");
  assert.equal(ui.element("metricFastPassHits").textContent, 1, "行1快速直通");
  assert.equal(ui.element("metricStage1NeedsEdit").textContent, 2, "行3与行4初审建议修改");
  assert.equal(ui.element("metricStage1Unclear").textContent, 1, "行2初审存疑待定");
  assert.equal(ui.element("metricStage1Total").textContent, 4, "初审总检 = 通过1 + 提改2 + 存疑1 = 4");

  // 3. 阶段二文学复审指标：初审存疑行流入待复审排队（提改2 + 存疑1 - 已复审2 = 待复审1）
  assert.equal(ui.element("metricStage2Reviewed").textContent, 2, "行3与行4经历了复审");
  assert.equal(ui.element("metricCritiqueAccept").textContent, 1, "行3采纳");
  assert.equal(ui.element("metricCritiqueModify").textContent, 1, "行4调整");
  assert.equal(ui.element("metricStage2Pending").textContent, 1, "初审存疑行2顺利进入复审排队（待复审1）");
  assert.equal(ui.element("stage2PendingItem").hidden, false, "待复审徽标在有排队时展示");

  // 点击待复审徽标，准确筛选出待复审的行2
  await ui.element("stage2PendingItem").dispatch("click");
  assert.equal(ui.run("activeSummaryFilter"), "stage2Pending");
  assert.equal(ui.run("filteredRows.length"), 1, "准确筛选出待复审行");
  assert.equal(ui.run("filteredRows[0].index"), 2);
  await ui.element("stage2PendingItem").dispatch("click");

  // 4. 阶段三终审仲裁指标
  assert.equal(ui.element("metricStage3Arbitrated").textContent, 1, "行4仲裁");
  assert.equal(ui.element("metricArbSynthesis").textContent, 1, "行4结合方案");

  // 5. 旧版未定案记录在非零时可见，并支持点击筛选
  const checkBadge = ui.element("aiStageSummaryNeedsCheck");
  assert.equal(checkBadge.hidden, false, "存在旧版未定案记录时保留可见入口");
  await checkBadge.dispatch("click");
  assert.equal(ui.run("activeSummaryFilter"), "needsCheck");
  assert.equal(ui.run("filteredRows.length"), 1, "准确筛选出 1 行未定案记录");
  assert.equal(ui.run("filteredRows[0].index"), 2);
});

test("旧版终审存疑恢复：保留阶段经历与未定案记录，不冒充当前终审结论", async () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      2: {
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：待人工确认\nGatekeeper初审：存疑待定\nStylist复审[提交仲裁]：两版本均生硬，语境不足需终审法官裁定\nArbiter仲裁[裁决]：经终审研判依据依然不足，建议转人工确认\n分析：两份非原文材料各有证据，上下文不足以定论。",
        aiDone: false,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 2, jp: "JP2", cn: "CN2", tw: "TW2", relation: "1:1", score: 0.85, signature: "sig-2" },
    ],
  });

  // 全流水线流转完毕：
  assert.equal(ui.element("metricStage1Unclear").textContent, 1, "初审存疑");
  assert.equal(ui.element("metricStage2Reviewed").textContent, 1, "复审已处理该存疑行");
  assert.equal(ui.element("metricCritiqueEscalate").textContent, 1, "复审升级仲裁");
  assert.equal(ui.element("metricStage2Pending").textContent, 0, "复审排队已清零");
  assert.equal(ui.element("metricStage3Arbitrated").textContent, 1, "终审已仲裁");
  assert.equal(ui.element("metricFinalNeedsCheck").textContent, 1, "旧版终审存疑继续保留为未定案记录");
});

test("三语语境校对：Stylist 与 Arbiter 正确接收非原文目标列与带隔离防线的对照列语境", () => {
  const { buildStylistMessages, buildArbiterMessages } = require("../src/workbenches/translation-compare/ai/persona-runtime");

  const row = {
    index: 10,
    jp: "それは仕方のないことだ。",
    cn: "那是没办法的事。",
    tw: "那是莫可奈何的事。",
  };

  // 模拟三语校对，用户指定目标列为 tw（台版），对照列为 cn（简中）
  const gatekeeperDecision = {
    needsEdit: true,
    better: "counterpart",
    summary: "建议融入简中更贴合原文的词汇",
    revisedText: "那是莫可奈何的既定事实。",
    score: 85,
  };

  const stylistMessages = buildStylistMessages(row, gatekeeperDecision, {
    targetLabel: "非原文 C（台版）",
    targetText: row.tw,
    counterpartLabel: "非原文 B（简中）",
    counterpartText: row.cn,
    basePrompt: "通用提示词",
  });

  const stylistUserJson = JSON.parse(stylistMessages[1].content.slice(stylistMessages[1].content.indexOf("：\n", stylistMessages[1].content.indexOf("请审阅第")) + 2));
  assert.equal(stylistUserJson.sourceText, row.jp);
  assert.equal(stylistUserJson.targetText, row.tw, "目标文本必须是台版，绝不能取错为简中");
  assert.ok(stylistUserJson.referenceText, "必须提供对照列参考文本");
  assert.equal(stylistUserJson.referenceText.text, row.cn);
  assert.match(stylistUserJson.referenceText.note, /绝对不是修改目标.*严禁将参考文本.*强行搬入/, "必须包含严格的参考文本防污染隔离提示");

  // Arbiter 阶段验证
  const stylistCritique = {
    attitude: "modify",
    rationale: "微调语感",
    revisedText: "那是无可奈何的既定事实。",
  };

  const arbiterMessages = buildArbiterMessages(row, gatekeeperDecision, stylistCritique, {
    targetLabel: "非原文 C（台版）",
    targetText: row.tw,
    counterpartLabel: "非原文 B（简中）",
    counterpartText: row.cn,
    basePrompt: "通用提示词",
  });

  const arbiterUserJson = JSON.parse(arbiterMessages[1].content.slice(arbiterMessages[1].content.indexOf("：\n", arbiterMessages[1].content.indexOf("请裁决第")) + 2));
  assert.equal(arbiterUserJson.targetText, row.tw, "Arbiter 目标文本必须是台版");
  assert.ok(arbiterUserJson.referenceText, "Arbiter 必须收到对照列参考文本");
  assert.equal(arbiterUserJson.referenceText.text, row.cn);
  assert.match(arbiterUserJson.referenceText.note, /严禁因为参考文本表述不同而强行引入无关改动/, "Arbiter 必须具备参考文本防偏向防线");
});

test("差异辅助：diffSummary 严格限制片段数量并对大范围差异智能平滑收敛", () => {
  const { diffSummary } = require("../src/workbenches/translation-compare/ai/ai-proofread");
  const labels = { cn: "简中版", tw: "台版" };

  // 1. 正常小差异：保留紧凑差异列表
  const normalDiff = diffSummary("那是没办法的事情。", "那是莫可奈何的事情。", labels);
  assert.match(normalDiff, /简中版 -> 台版简体化/);
  assert.match(normalDiff, /- 没办法/);
  assert.match(normalDiff, /\+ 莫可奈何/);

  // 2. 差异过大或句式完全不同：平滑收敛为高层防杂乱提示，避免输出长篇乱码碎词
  const heavyFrom = "在那个寂静无声的深夜里，少年独自一人静静地凝视着窗外繁星点点的夜空。";
  const heavyTo = "万籁俱寂的午夜时分，他默默站在窗前眺望着漫天星宿闪烁的苍穹宇宙。";
  const heavyDiff = diffSummary(heavyFrom, heavyTo, labels);
  assert.match(heavyDiff, /差异较大（行文与句式各有特色）：仅供理解参考，严禁把参考列的风格差异当成错误/);
  assert.equal(heavyDiff.includes("- "), false, "大范围差异时收敛，不输出杂乱碎词列表");
});

test("待判行各阶段审查记录完整保留且卡片默认直接展开", async () => {
  const currentKey = "translation-compare-notes-v7:project:rows";
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      33: {
        note: "[AI校对]\n语义是否相同：不同\n是否需要修改：待人工确认\nGatekeeper初审：译文遗漏句首惊叹反应「ハッ!?」及关键动作「外に出て」，且将强调语气的「这一定是」误译。\nStylist复审[提交仲裁]：两处瑕疵属实，但句尾语气是否需强行重构存疑，建议终审裁定\nArbiter仲裁[存疑待定]：经终审法官全面权衡各方证据，依据依然不足，建议转人工确认\n分析：依据依然不足，转人工确认。",
        aiDone: false,
      },
      36: {
        // 向后兼容存量仅有「分析：需要修改……」的历史待判备注
        note: "[AI校对]\n语义是否相同：相同\n是否需要修改：待人工确认\n分析：需要修改：译文多出原文没有的“源自”，造成语句修饰关系与搭配不当，应做最小删改。",
        aiDone: false,
      },
    }),
  });

  const ui = createWorkbench(storage, {
    rows: [
      { index: 33, jp: "JP33", cn: "CN33", tw: "TW33", relation: "1:1", score: 0.7, signature: "sig-33" },
      { index: 36, jp: "JP36", cn: "CN36", tw: "TW36", relation: "1:1", score: 0.77, signature: "sig-36" },
    ],
  });

  // 行 33: 完整包含初审、复审、终审，且默认展开
  const html33 = ui.run('renderNoteSummary(notes["33"], "33")');
  assert.match(html33, /阶段一：事实初审/);
  assert.match(html33, /译文遗漏句首惊叹反应/);
  assert.match(html33, /阶段二：文学复审/);
  assert.match(html33, /两处瑕疵属实/);
  assert.match(html33, /阶段三：终审仲裁/);
  assert.match(html33, /依据依然不足/);
  assert.doesNotMatch(html33, /id="pipelineDetails_33"\s+hidden/, "待人工确认行审核轨迹默认直接展开呈现，不加 hidden");

  // 行 36: 向后兼容存量初审分析，自动以初审卡片形式展开
  const html36 = ui.run('renderNoteSummary(notes["36"], "36")');
  assert.match(html36, /阶段一：事实初审/);
  assert.match(html36, /译文多出原文没有的“源自”/);
  assert.doesNotMatch(html36, /id="pipelineDetails_36"\s+hidden/, "存量待判行同样默认展开初审审查卡片");
});
