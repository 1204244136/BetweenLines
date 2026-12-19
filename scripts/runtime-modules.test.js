const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const { createRequestSecurity } = require("../src/runtime/request-security");
const { readJson } = require("../src/runtime/http-json");
const { createSpeakerRuntime } = require("../src/runtime/speaker-runtime");
const { createInputRoutes } = require("../src/runtime/routes/inputs");
const { createWritebackRoutes } = require("../src/runtime/routes/writeback");

function request(headers = {}, method = "POST") {
  return { method, headers: { host: "localhost:8123", ...headers }, socket: { localPort: 8123 } };
}

test("安全模块按实际监听端口验证来源，并隔离不同实例的令牌", () => {
  const options = { host: "127.0.0.1", defaultPort: 4317 };
  const security = createRequestSecurity(options);
  const other = createRequestSecurity(options);
  const html = security.injectSessionToken('<meta name="transcomparator-session-token" content="">');
  const token = html.match(/content="([^"]+)"/)[1];
  const authorized = request({ "x-transcomparator-token": token });
  assert.equal(security.hasValidApiSessionToken(authorized), true);
  assert.equal(other.hasValidApiSessionToken(authorized), false);
  assert.equal(security.hasValidApiSessionToken(request()), false);
  assert.equal(security.isAllowedRequestSource(request()), true);
  assert.equal(security.isAllowedRequestSource(request({ origin: "http://localhost:8123" })), true);
  assert.equal(security.isAllowedRequestSource(request({ host: "localhost:4317" })), false);
  assert.equal(security.isAllowedRequestSource(request({ origin: "https://example.test" })), false);
  assert.equal(security.isAllowedRequestSource(request({ "sec-fetch-site": "cross-site" })), false);
  assert.equal(security.requiresApiSessionToken(request({}, "GET")), false);
  assert.equal(security.requiresApiSessionToken(request({}, "DELETE")), true);
});

function jsonStream(contentType = "application/json; charset=utf-8") {
  const stream = new PassThrough();
  stream.headers = { "content-type": contentType };
  return stream;
}

test("HTTP JSON 解析保留分块 UTF-8、空请求与格式错误语义", async () => {
  const stream = jsonStream();
  const pending = readJson(stream);
  const bytes = Buffer.from('{"text":"原文"}');
  stream.write(bytes.subarray(0, 11));
  stream.end(bytes.subarray(11));
  assert.deepEqual(await pending, { text: "原文" });
  const empty = jsonStream();
  const emptyResult = readJson(empty);
  empty.end();
  assert.deepEqual(await emptyResult, {});
  const malformed = jsonStream();
  const rejected = assert.rejects(readJson(malformed), /not valid JSON/);
  malformed.end("{");
  await rejected;
  await assert.rejects(readJson(jsonStream("text/plain")), { statusCode: 415 });
});

test("HTTP JSON 超过字节上限时拒绝并销毁请求", async () => {
  const stream = jsonStream();
  const rejected = assert.rejects(readJson(stream, 2), /too large/);
  stream.end("123");
  await rejected;
  assert.equal(stream.destroyed, true);
});

function speakerFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "betweenlines-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source.txt");
  fs.writeFileSync(source, "「测试。」");
  const runtime = createSpeakerRuntime({ runtimeDir: path.join(root, "runtime"), ...options });
  return { root, source, runtime };
}

async function exportSpeaker(speaker, payload) {
  const route = createWritebackRoutes({ speaker });
  const req = jsonStream();
  req.method = "POST";
  let status, result;
  const res = { writeHead(code) { status = code; }, end(body) { result = JSON.parse(body); } };
  const pending = route(req, res, "/api/speaker-export");
  req.end(JSON.stringify(payload));
  assert.equal(await pending, true);
  return { status, result };
}

function speakerWritebackFixture(t) {
  const { root, runtime } = speakerFixture(t);
  const source = path.join(root, "book");
  const original = "<html><body><p>「测试。」</p><p>「第二句。」</p></body></html>";
  fs.mkdirSync(path.join(source, "META-INF"), { recursive: true });
  fs.writeFileSync(path.join(source, "META-INF", "container.xml"), '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>');
  fs.writeFileSync(path.join(source, "content.opf"), '<package><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ch" href="S1_01-01Chapter2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch"/></spine></package>');
  fs.writeFileSync(path.join(source, "nav.xhtml"), '<html><body><nav epub:type="toc"><ol><li><a href="S1_01-01Chapter2.xhtml">第1章</a></li></ol></nav></body></html>');
  fs.writeFileSync(path.join(source, "S1_01-01Chapter2.xhtml"), original);
  const body = (book) => fs.readFileSync(path.join(book, "S1_01-01Chapter2.xhtml"), "utf8");
  return { root, runtime, source, original, body };
}

test("命令行在默认运行目录生成的说话人页面可由控制台验证并写回", async (t) => {
  const { root, source, body } = speakerWritebackFixture(t);
  const runtime = createSpeakerRuntime({ runtimeDir: path.join(root, "runtime", "speaker-attribution") });
  const result = require("node:child_process").spawnSync(process.execPath,
    [require.resolve("../src/workbenches/speaker-attribution/build-workbench"), "--source", source], {
      encoding: "utf8", env: { ...process.env, TRANSCOMPARATOR_DATA_DIR: root,
        BETWEENLINES_SPEAKER_OUTPUT_DIR: "", BETWEENLINES_SPEAKER_PARALLEL: "" },
    });
  assert.equal(result.status, 0, result.stderr);
  const { generationId, analysisKey } = JSON.parse(fs.readFileSync(path.join(runtime.outputDir, "speaker-attribution.json")));
  const res = await exportSpeaker(runtime, { generationId, analysisKey, row: { index: 1, source: "「测试。」", speaker: "甲" } });
  assert.equal(res.status, 200);
  assert.match(body(source), /Speaker:甲/);
});

test("说话人写回只接受与当前选择、已生成行集和成功生成批次一致的页面", async (t) => {
  const { root, source, runtime, original, body } = speakerWritebackFixture(t);
  const other = path.join(root, "other");
  fs.cpSync(source, other, { recursive: true });
  const generated = () => JSON.parse(fs.readFileSync(path.join(runtime.outputDir, "speaker-attribution.json"), "utf8"));
  const row = { index: 1, source: "「测试。」", speaker: "甲" };
  const page = (model) => ({ generationId: model.generationId, analysisKey: model.analysisKey });
  runtime.saveSelection({ files: { source } });
  await runtime.run();
  assert.equal(generated().rows[0]?.sourceText, row.source);
  const a = page(generated());
  runtime.saveSelection({ files: { source: other } });
  assert.equal((await exportSpeaker(runtime, { ...a, row })).status, 409);
  await runtime.run();
  const b = page(generated());
  assert.equal((await exportSpeaker(runtime, { ...a, rows: [row] })).status, 409);
  assert.equal((await exportSpeaker(runtime, { row })).status, 409);
  assert.equal((await exportSpeaker(runtime, { ...b, analysisKey: a.analysisKey, row })).status, 409);
  assert.equal((await exportSpeaker(runtime, { ...b, row: { ...row, index: 2 } })).status, 409);
  await runtime.run();
  assert.equal((await exportSpeaker(runtime, { ...b, row })).status, 409);
  const current = page(generated());
  const restarted = createSpeakerRuntime({ runtimeDir: runtime.outputDir });
  assert.equal(body(other), original);
  assert.equal((await exportSpeaker(restarted, { ...current, rows: [row] })).result.updated, 1);
  assert.match(body(other), /Speaker:甲/);
  assert.equal(body(source), original);
});

test("说话人重新生成失败后旧页面不能写回，重启也不能解除保护", async (t) => {
  const { runtime, source, original, body } = speakerWritebackFixture(t);
  runtime.saveSelection({ files: { source } });
  await runtime.run();
  const { generationId, analysisKey } = JSON.parse(fs.readFileSync(path.join(runtime.outputDir, "speaker-attribution.json"), "utf8"));
  const payload = { generationId, analysisKey, row: { index: 1, source: "「测试。」", speaker: "甲" } };
  const failing = createSpeakerRuntime({ runtimeDir: runtime.outputDir, build: async () => { throw new Error("模拟失败"); } });
  await failing.run();
  assert.equal(failing.status().step, "failed");
  for (const instance of [failing, createSpeakerRuntime({ runtimeDir: runtime.outputDir })]) {
    assert.equal((await exportSpeaker(instance, payload)).status, 409);
  }
  assert.equal(body(source), original);
});

test("双语说话人单行写回核实已生成目标及内容，只标注当前对照文件", async (t) => {
  const { root, source, runtime, original, body } = speakerWritebackFixture(t);
  const parallel = path.join(root, "parallel");
  fs.cpSync(source, parallel, { recursive: true });
  runtime.saveSelection({ files: { source, parallel } });
  await runtime.run();
  const file = path.join(runtime.outputDir, "speaker-attribution.json");
  const model = JSON.parse(fs.readFileSync(file, "utf8"));
  const { generationId, analysisKey } = model;
  const row = { index: 1, source: "「测试。」", parallel: "「测试。」", speaker: "甲" };
  assert.equal(model.rows[0]?.parallelText, row.parallel);
  assert.equal((await exportSpeaker(runtime, { generationId, analysisKey, row: { ...row, parallel: "「第二句。」" } })).status, 409);
  fs.writeFileSync(file, JSON.stringify({ ...model, selection: { files: { source } } }));
  assert.equal((await exportSpeaker(runtime, { generationId, analysisKey, row })).status, 409);
  assert.equal(body(parallel), original);
  fs.writeFileSync(file, JSON.stringify(model));
  assert.equal((await exportSpeaker(runtime, { generationId, analysisKey, row })).result.updated, 1);
  assert.match(body(parallel), /Speaker:甲/);
  assert.equal(body(source), original);
});

test("双语批量写回不把未配对的原文当成目标文本，仍写入同批其他匹配行", async (t) => {
  const { root, source, runtime, original, body } = speakerWritebackFixture(t);
  const parallel = path.join(root, "parallel");
  fs.cpSync(source, parallel, { recursive: true });
  const file = path.join(parallel, "S1_01-01Chapter2.xhtml");
  fs.writeFileSync(file, original.replace("<p>「第二句。」</p>", ""));
  runtime.saveSelection({ files: { source, parallel } });
  await runtime.run();
  const { generationId, analysisKey, rows } = JSON.parse(fs.readFileSync(path.join(runtime.outputDir, "speaker-attribution.json"), "utf8"));
  assert.equal(rows.length, 2);
  const payload = rows.map((row) => ({ index: row.index, source: row.sourceText, parallel: row.parallelText, speaker: "甲" }));
  const { status, result } = await exportSpeaker(runtime, { generationId, analysisKey, rows: payload });
  assert.equal(status, 200);
  assert.equal(result.updated, 1);
  assert.deepEqual(result.missed.map((row) => row.index), [2]);
  assert.equal(body(source), original);
});

test("生成期间切换说话人输入不会发布先前的结果或覆盖新选择", async (t) => {
  let finish;
  const { root, source, runtime } = speakerFixture(t, {
    build: () => new Promise((resolve) => { finish = resolve; }),
    write: () => assert.fail("切换输入后不能发布旧页面"),
  });
  const other = path.join(root, "other.txt");
  fs.copyFileSync(source, other);
  runtime.saveSelection({ files: { source } });
  const pending = runtime.run();
  await Promise.resolve();
  runtime.saveSelection({ files: { source: other } });
  finish({ rows: [] });
  await pending;
  assert.equal(runtime.status().step, "failed");
  assert.match(runtime.status().error, /输入已切换/);
  assert.equal(runtime.readSelection().files.source, other);
});

test("说话人任务可独立生成、阻止重入且不影响另一实例", async (t) => {
  let finish;
  let builds = 0;
  const { runtime, source, root } = speakerFixture(t, {
    build: () => { builds += 1; return new Promise((resolve) => { finish = resolve; }); },
    write: (model, dir) => fs.writeFileSync(path.join(dir, "speaker-attribution.html"), String(model.rows.length)),
  });
  const other = createSpeakerRuntime({ runtimeDir: path.join(root, "other") });
  assert.equal(runtime.readSelection(), null);
  runtime.saveSelection({ files: { jp: source } });
  assert.equal(runtime.readSelection().files.source, source);
  const pending = runtime.run();
  assert.equal(runtime.running, true);
  assert.equal(runtime.run(), undefined);
  assert.equal(other.running, false);
  await Promise.resolve();
  assert.equal(builds, 1);
  finish({ rows: [] });
  await pending;
  assert.equal(runtime.running, false);
  assert.equal(runtime.status().step, "done");
  assert.equal(runtime.status().code, 0);
  assert.equal(runtime.status().progress.percent, 100);
  assert.equal(runtime.status().outputUrl, "/output/speaker-attribution.html");
  assert.ok(runtime.status().finishedAt);
  assert.equal(other.status().step, "idle");
});

test("说话人任务失败后释放运行状态并允许重试", async (t) => {
  let fail = true;
  let writes = 0;
  const { runtime, source } = speakerFixture(t, {
    build: async () => { if (fail) throw new Error("build failed"); return { rows: [] }; },
    write: () => { writes += 1; },
  });
  runtime.saveSelection({ files: { source } });
  await runtime.run();
  assert.equal(runtime.running, false);
  assert.equal(runtime.status().step, "failed");
  assert.equal(runtime.status().error, "build failed");
  assert.equal(writes, 0);
  fail = false;
  await runtime.run();
  assert.equal(runtime.status().step, "done");
  assert.equal(runtime.status().error, "");
  assert.equal(writes, 1);
});

test("路由只处理匹配的方法和路径，未命中不消费请求", async () => {
  let saved;
  const route = createInputRoutes({ speaker: { saveSelection(payload) { saved = payload; return { selection: payload }; } } });
  assert.equal(await route({ method: "GET" }, null, "/api/speaker-selection"), false);
  assert.equal(await route({ method: "POST" }, null, "/api/unknown"), false);
  const req = jsonStream();
  req.method = "POST";
  let response;
  const res = { writeHead(code) { assert.equal(code, 200); }, end(text) { response = JSON.parse(text); } };
  const pending = route(req, res, "/api/speaker-selection");
  req.end('{"files":{"source":"sample.txt"}}');
  assert.equal(await pending, true);
  assert.deepEqual(saved, { files: { source: "sample.txt" } });
  assert.deepEqual(response, { ok: true, selection: saved });
});

test("选择窗口按导入入口分别取起始目录，并把落点记回该入口", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "between-lines-pick-route-"));
  const previousDataDir = process.env.TRANSCOMPARATOR_DATA_DIR;
  const previousSelectionFile = process.env.TRANSCOMPARATOR_SELECTION_FILE;
  process.env.TRANSCOMPARATOR_DATA_DIR = dataDir;
  // 起始目录会参考已登记选择：指到临时目录的空文件上，测试才不受本机真实选择影响。
  process.env.TRANSCOMPARATOR_SELECTION_FILE = path.join(dataDir, "input-selection.json");
  t.after(() => {
    if (previousDataDir === undefined) delete process.env.TRANSCOMPARATOR_DATA_DIR;
    else process.env.TRANSCOMPARATOR_DATA_DIR = previousDataDir;
    if (previousSelectionFile === undefined) delete process.env.TRANSCOMPARATOR_SELECTION_FILE;
    else process.env.TRANSCOMPARATOR_SELECTION_FILE = previousSelectionFile;
  });

  const jpFolder = path.join(dataDir, "原文");
  fs.mkdirSync(jpFolder);
  const pickedFile = path.join(jpFolder, "original.txt");
  fs.writeFileSync(pickedFile, "正文");

  const calls = [];
  let nextPick = pickedFile;
  const route = createInputRoutes({
    speaker: { saveSelection: () => ({}) },
    pickPath: async (mode, options) => { calls.push({ mode, options }); return nextPick; },
  });
  const post = async (payload) => {
    const req = jsonStream();
    req.method = "POST";
    let response;
    const res = { writeHead(code) { assert.equal(code, 200); }, end(text) { response = JSON.parse(text); } };
    const pending = route(req, res, "/api/pick-path");
    req.end(JSON.stringify(payload));
    assert.equal(await pending, true);
    return response;
  };

  // 首次没有默认目录：起始位置交给系统记忆，落点目录记回该入口。
  const first = await post({ mode: "file", role: "jp", currentPath: "" });
  assert.equal(first.file.path, pickedFile);
  assert.deepEqual(calls[0], { mode: "file", options: { role: "jp", initialDir: "" } });
  const memoryFile = path.join(dataDir, "runtime", "picker-paths.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(memoryFile, "utf8")), { jp: jpFolder });

  // 另一个入口带自己的卡片路径来：用它的目录，不受 jp 记忆影响。
  const cnFolder = path.join(dataDir, "主文本");
  fs.mkdirSync(cnFolder);
  const cnFile = path.join(cnFolder, "cn.txt");
  fs.writeFileSync(cnFile, "正文");
  nextPick = cnFile;
  await post({ mode: "file", role: "cn", currentPath: path.join(cnFolder, "cn.epub") });
  assert.deepEqual(calls[1], { mode: "file", options: { role: "cn", initialDir: cnFolder } });
  assert.deepEqual(JSON.parse(fs.readFileSync(memoryFile, "utf8")), { jp: jpFolder, cn: cnFolder });

  // 取消不写记忆：这次没选中任何东西，默认目录保持原样。
  nextPick = "";
  const canceled = await post({ mode: "file", role: "jp", currentPath: "" });
  assert.equal(canceled.canceled, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(memoryFile, "utf8")), { jp: jpFolder, cn: cnFolder });
});
