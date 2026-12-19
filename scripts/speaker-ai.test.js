const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("node:os");
const path = require("path");

const {
  validateSpeakerOutput,
  normalizeStatus,
  makeCacheKey,
  inferSpeakerBatch,
} = require("../src/workbenches/speaker-attribution/ai/speaker-inference");
const { build, clientRowsFor, writeModel } = require("../src/workbenches/speaker-attribution/build-workbench");
const { selectionFromArgs } = require("../src/workbenches/speaker-attribution/speaker-selection");
const { buildSpeakerPromptMessages } = require("../src/workbenches/speaker-attribution/ai/speaker-contract");

function mockSpeakerModel(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "betweenlines-speaker-ai-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { messages } = JSON.parse(options.body);
    requests.push({ messages, auth: new Headers(options.headers).get("authorization") });
    const speaker = messages.at(-1).content.includes("Bob") ? "Bob" : "Alice";
    const content = JSON.stringify({ status: "confirmed", speaker, evidence: "邻近叙述", confidence: 0.9 });
    return Response.json({ choices: [{ message: { content } }] });
  });
  return { dir, requests };
}

test("说话人 CLI 参数及环境变量中的连接密钥只用于请求，不写入产物", async (t) => {
  const { dir, requests } = mockSpeakerModel(t);
  const source = path.join(dir, "source.txt");
  fs.writeFileSync(source, "「はい。」");
  const previous = process.env.BETWEENLINES_AI_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.BETWEENLINES_AI_API_KEY;
    else process.env.BETWEENLINES_AI_API_KEY = previous;
  });
  process.env.BETWEENLINES_AI_API_KEY = "mock-env-secret";
  for (const key of ["mock-arg-secret", "mock-env-secret"]) {
    const args = ["--source", source, "--ai", "--protocol", "compatible", "--base-url", "http://127.0.0.1:4317/v1", "--model", "mock"];
    if (key === "mock-arg-secret") args.push("--api-key", key);
    const model = await build(selectionFromArgs(args));
    assert.equal(requests.at(-1)?.auth, "Bearer " + key);
    const { jsonFile, htmlFile } = writeModel(model, dir);
    for (const file of [jsonFile, htmlFile]) assert.doesNotMatch(fs.readFileSync(file, "utf8"), /mock-(arg|env)-secret/);
    assert.equal(Object.hasOwn(model.selection, "ai"), false);
  }
});

test("说话人批量缓存只复用相同模型及实际提示，邻近叙述变化后重新判断", async (t) => {
  const { dir, requests } = mockSpeakerModel(t);
  const cacheFile = path.join(dir, "cache.json");
  const config = { protocol: "compatible", baseUrl: "http://127.0.0.1:4317/v1", model: "mock", apiKey: "mock-key" };
  const run = (who, overrides = {}) => inferSpeakerBatch([{
    index: 1, sourceText: "「はい。」",
    context: [{ id: "n", relation: "before", text: who + " said." }, { id: "t", relation: "target", text: "「はい。」" }],
  }], { ...config, ...overrides }, { cacheFile });
  assert.equal((await run("Alice")).stats.inferred, 1);
  assert.equal((await run("Alice", { apiKey: "rotated-key" })).stats.cached, 1);
  const changed = await run("Bob");
  assert.equal(changed.stats.inferred, 1);
  assert.equal(changed.rows[0].prediction.speaker, "Bob");
  assert.equal((await run("Bob", { baseUrl: "http://127.0.0.1:4318/v1" })).stats.inferred, 1);
  assert.equal(requests.length, 3);
});

test("说话人客户端 AI 停止/重启使用运行号隔离旧任务", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "public", "speaker-workbench-client.js"),
    "utf8",
  );
  assert.match(source, /let aiActiveRunId = 0/);
  assert.match(source, /const isCurrentRun = \(\) => aiActiveRunId === runId/);
  assert.doesNotMatch(source, /signal: aiAbortController\?\.signal/);
  assert.match(source, /if \(!isCurrentRun\(\)\) return;/);
});

test("说话人推断：validateSpeakerOutput 规范化校验与容错", () => {
  const valid = validateSpeakerOutput({
    speaker: "艾莉丝",
    status: "confirmed",
    confidence: 0.88,
    evidence: "说了「一郎」",
    needsContext: false,
  });
  assert.equal(valid.speaker, "艾莉丝");
  assert.equal(valid.status, "confirmed");
  assert.equal(valid.confidence, 0.88);
  assert.equal(valid.needsContext, false);

  // 缺少字段与非法状态
  const fallback = validateSpeakerOutput({
    speaker: "",
    status: "invalid-status",
    needsContext: true,
  });
  assert.equal(fallback.speaker, "");
  assert.equal(fallback.status, "needs-review");
  assert.equal(fallback.needsContext, true);

  // 非对象输入
  const errorFallback = validateSpeakerOutput(null);
  assert.equal(errorFallback.status, "needs-review");
  assert.equal(errorFallback.needsContext, true);
});

test("说话人推断：缓存键稳定性与批量推断挂载", async () => {
  const row = {
    index: 1,
    sourceText: "「ふん」",
    parallelText: "“哼。”",
    attention: {
      version: "evidence-attention-v2",
      score: 0.8,
      level: "high",
      candidates: [{ name: "佐藤花子", score: 0.9 }],
      focus: [],
      needsMoreContext: false,
    },
  };

  const key1 = makeCacheKey(row, { version: "v1" }, "gpt-4");
  const key2 = makeCacheKey(row, { version: "v1" }, "gpt-4");
  assert.equal(key1, key2);

  const key3 = makeCacheKey(row, { version: "v1" }, "claude-3");
  assert.notEqual(key1, key3);

  // clientRowsFor 透传 prediction
  row.prediction = {
    speaker: "佐藤花子",
    status: "confirmed",
    confidence: 0.9,
    evidence: "「ふん」傲娇语气与邻近动作",
    needsContext: false,
  };

  const clientRows = clientRowsFor({ rows: [row] });
  assert.equal(clientRows.length, 1);
  assert.equal(clientRows[0].prediction.speaker, "佐藤花子");
  assert.equal(clientRows[0].prediction.confidence, 0.9);
});

test("说话人归属 Prompt 契约：单语与双语模式模块化适配与输出校验", () => {
  const {
    speakerPromptFor,
    buildSpeakerSystemPrompt,
    speakerOutputSchema,
    validateSpeakerOutput,
  } = require("../src/workbenches/speaker-attribution/ai/speaker-contract");
  const { buildSpeakerPrompt } = require("../src/workbenches/speaker-attribution/attention");

  const monolingualPrompt = speakerPromptFor("monolingual");
  const bilingualPrompt = speakerPromptFor("bilingual");

  assert.notEqual(monolingualPrompt.system, bilingualPrompt.system);
  assert.match(monolingualPrompt.system, /当前是单语发话推断/);
  assert.doesNotMatch(monolingualPrompt.system, /双语输入/);
  assert.match(bilingualPrompt.system, /当前是双语对照推断/);
  assert.match(bilingualPrompt.system, /双语输入中，原文与主文本只是同一发话的两种表达/);

  // 默认根据 parallelText 自动判别模式
  const monoRow = { index: 1, sourceText: "「……」" };
  const monoBuilt = buildSpeakerPrompt(monoRow);
  assert.equal(monoBuilt.mode, "monolingual");
  assert.match(monoBuilt.system, /当前是单语发话推断/);
  const monoUser = JSON.parse(monoBuilt.user);
  assert.equal(monoUser.target.parallelText, undefined);
  assert.equal(monoUser.alignment, undefined);

  const biRow = { index: 2, sourceText: "「待ちなさい」", parallelText: "“等等”" };
  const biBuilt = buildSpeakerPrompt(biRow);
  assert.equal(biBuilt.mode, "bilingual");
  assert.match(biBuilt.system, /当前是双语对照推断/);
  const biUser = JSON.parse(biBuilt.user);
  assert.equal(biUser.target.parallelText, "“等等”");
  assert.ok(biUser.alignment);

  // 自定义系统提示词注入
  const custom = buildSpeakerSystemPrompt({ mode: "monolingual", customSystem: "自定义规则" });
  assert.match(custom, /自定义规则/);
  assert.match(custom, /当前是单语发话推断/);
  assert.match(custom, /只返回一个 JSON 对象/);

  // 输出契约校验：非 confirmed 强制清空 speaker，并补充默认 evidence
  const unconfirmed = validateSpeakerOutput({
    speaker: "佐藤花子",
    status: "unknown",
  });
  assert.equal(unconfirmed.speaker, "");
  assert.equal(unconfirmed.status, "unknown");
  assert.ok(unconfirmed.evidence.length > 0);
});
