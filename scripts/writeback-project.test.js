const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "writeback-project-test-"));
process.env.TRANSCOMPARATOR_DATA_DIR = dataDir;
const store = require("../src/storage/project-store");
const { createServer, host } = require("../src/runtime/input-server");
const { createWorkbench, createClientFixture, toastMessages } = require("./workbench-fixture");
const { makeHtml } = require("./build-compare");
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function publish(name, rowsSignature = name) {
  const target = path.join(dataDir, name + ".html");
  if (!fs.existsSync(target)) fs.writeFileSync(target, "<p>共同段落。</p>");
  const selection = { comparisonMode: "bilingual", inputMode: "document", files: { jp: target, cn: target }, labels: { jp: "原文", cn: "译文" } };
  const staging = store.createProjectStaging(selection);
  fs.writeFileSync(path.join(staging.dir, "translation-compare.json"), JSON.stringify({
    project: { projectKey: staging.projectKey, rowsSignature, generatedAt: new Date().toISOString() },
    rows: [{ index: 1, jp: "原文", cn: "共同段落。" }],
  }));
  for (const name of store.projectArtifacts) {
    const file = path.join(staging.dir, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, "{}");
  }
  return { target, project: store.publishProject(staging.dir) };
}

test("三语批量写回在所有目标校验通过前不落盘，缺列时不猜写", async (t) => {
  const source = path.join(dataDir, "first.txt");
  const second = path.join(dataDir, "second.md");
  fs.writeFileSync(source, "译文。");
  fs.writeFileSync(second, "譯文。");
  const staging = store.createProjectStaging({ comparisonMode: "trilingual", inputMode: "document",
    files: { jp: path.join(dataDir, "jp.txt"), cn: source, tw: second } });
  fs.writeFileSync(path.join(staging.dir, "translation-compare.json"), JSON.stringify({
    project: { projectKey: staging.projectKey, rowsSignature: "multi" }, rows: [],
  }));
  for (const name of store.projectArtifacts) {
    const file = path.join(staging.dir, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, "{}");
  }
  const project = store.publishProject(staging.dir);
  const server = createServer();
  await new Promise(resolve => server.listen(0, host, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://" + host + ":" + server.address().port;
  const token = (await (await fetch(base + "/")).text()).split('name="transcomparator-session-token" content="')[1].split('"')[0];
  const first = { id: 1, targetKey: "cn", searchText: "译文。", replaceText: "新译文。" };
  const other = { id: 2, targetKey: "tw", searchText: "譯文。", replaceText: "新譯文。" };
  for (const entries of [[first, other], [{ ...first, targetKey: "" }]]) {
    const response = await fetch(base + "/api/translation-export", { method: "POST",
      headers: { "Content-Type": "application/json", "X-TransComparator-Token": token },
      body: JSON.stringify({ projectKey: project.id, rowsSignature: project.rowsSignature, entries, writebackBackup: true }) });
    assert.equal((await response.json()).ok, false);
    assert.equal(fs.readFileSync(source, "utf8"), "译文。");
    assert.equal(fs.existsSync(source + ".bak"), false);
  }
});

test("多目标落盘中断后按实际回执确认，成功文件与失败文件都能辨认", async (t) => {
  const cn = path.join(dataDir, "done.txt");
  const tw = path.join(dataDir, "failed.txt");
  fs.writeFileSync(cn, "第一行。\n\n第二行。");
  fs.writeFileSync(tw, "首行。\n\n末行。");
  const selection = { comparisonMode: "trilingual", inputMode: "txt", labels: { jp: "A", cn: "B", tw: "C" },
    files: { jp: path.join(dataDir, "jp.txt"), cn, tw } };
  const staging = store.createProjectStaging(selection);
  const project = { projectKey: staging.projectKey, rowsSignature: "two", notesStorage: { key: "translation-compare-notes-v7:two:two" } };
  const rows = [
    { index: 1, jp: "一", cn: "第一行。", tw: "首行。", signature: "sig-1" },
    { index: 2, jp: "二", cn: "第二行。", tw: "末行。", signature: "sig-2" },
  ];
  const html = makeHtml(rows, selection, project);
  fs.writeFileSync(path.join(staging.dir, "translation-compare.html"), html);
  fs.writeFileSync(path.join(staging.dir, "translation-compare.json"), JSON.stringify({ project, rows }));
  for (const name of store.projectArtifacts) {
    const file = path.join(staging.dir, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, "{}");
  }
  const published = store.publishProject(staging.dir);
  const server = createServer();
  await new Promise(resolve => server.listen(0, host, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://" + host + ":" + server.address().port;
  store.updateProjectSelection(published.id, { writebackBackup: true });
  const served = await (await fetch(base + published.outputUrl)).text();
  assert.match(served, /id="projectWritebackBackup" content="true"/);
  assert.equal(fs.readFileSync(store.resolveProjectArtifact(published.id, "translation-compare.html"), "utf8"), html);
  const token = served.split('name="transcomparator-session-token" content="')[1].split('"')[0];
  const writeFile = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (String(file).startsWith(tw + ".")) throw new Error("模拟写入中断");
    return writeFile(file, ...args);
  });
  let response;
  const ui = createClientFixture(html, undefined, { apiResponses: {
    "/api/translation-export": async request => {
      const res = await fetch(base + "/api/translation-export", { method: "POST", body: request.body,
        headers: { "Content-Type": "application/json", "X-TransComparator-Token": token } });
      response = await res.json();
      return response;
    },
  } });
  ui.run('notes["1"] = { revisionText: "已完成。", revisionTarget: "cn" }; notes["2"] = { revisionText: "未完成。", revisionTarget: "tw" };');
  await ui.element("exportNotes").dispatch("click");
  assert.deepEqual(response.targetResults.map(item => item.writtenIds), [["1"], []]);
  assert.equal(fs.readFileSync(cn, "utf8"), "已完成。\n\n第二行。");
  assert.equal(fs.readFileSync(tw, "utf8"), "首行。\n\n末行。");
  assert.equal(store.readProjectSelection(published.id).writebackBackup, true, "旧页面的本次备份参数不得覆盖已保存偏好");
  assert.equal(ui.run('notes["1"].manualDone'), true);
  assert.equal(ui.run('Boolean(notes["2"].manualDone)'), false);
  assert.match(toastMessages(ui).at(-1), /failed\.txt.*模拟写入中断.*done\.txt/);
});

test("翻译写回拒绝缺少身份、跨项目和过期内容，允许布局更新后的同内容页面", async () => {
  const a = publish("a");
  const b = publish("b");
  const server = createServer();
  await new Promise(resolve => server.listen(0, host, resolve));
  try {
    const base = "http://" + host + ":" + server.address().port;
    const html = await (await fetch(base + "/")).text();
    const token = html.split('name="transcomparator-session-token" content="')[1].split('"')[0];
    const payload = { entries: [{ id: 1, targetKey: "cn", searchText: "共同段落。", replaceText: "修订段落。" }], rowTexts: { cn: ["共同段落。"] } };
    const write = identity => fetch(base + "/api/translation-export", { method: "POST",
      headers: { "Content-Type": "application/json", "X-TransComparator-Token": token },
      body: JSON.stringify({ ...payload, ...identity }),
    });
    for (const identity of [{}, { projectKey: a.project.id, rowsSignature: a.project.rowsSignature },
      { projectKey: b.project.id, rowsSignature: "old-content" }]) {
      const response = await write(identity);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).ok, false);
      assert.equal(fs.readFileSync(a.target, "utf8"), "<p>共同段落。</p>");
      assert.equal(fs.readFileSync(b.target, "utf8"), "<p>共同段落。</p>");
    }
    const next = publish("b");
    assert.notEqual(next.project.snapshotId, b.project.snapshotId);
    const response = await write({ projectKey: b.project.id, rowsSignature: b.project.rowsSignature });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).updated, 1);
    assert.equal(fs.readFileSync(b.target, "utf8"), "<p>修订段落。</p>");
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("单行与批量写回均携带页面项目和内容签名，并默认关闭备份", async () => {
  const ui = createWorkbench(undefined, { apiResponses: { "/api/translation-export": { ok: true, updated: 1, missed: [], ambiguous: [] } } });
  ui.run('notes["1"] = { note: "", revisionText: "修订一", revisionTarget: "cn" };');
  await ui.run('writebackSingleRevision("1", document.getElementById("testWriteButton"))');
  await ui.element("exportNotes").dispatch("click");
  const requests = ui.posts.filter(request => request.url === "/api/translation-export");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.body.projectKey, "project");
    assert.equal(request.body.rowsSignature, "rows");
    assert.equal(request.body.writebackBackup, false);
  }

  // 开启 writebackBackupToggle 开关后，写回请求携带 writebackBackup: true
  ui.element("writebackBackupToggle").checked = true;
  await ui.element("writebackBackupToggle").dispatch("change");
  await ui.element("exportNotes").dispatch("click");
  const latestRequest = ui.posts[ui.posts.length - 1];
  assert.equal(latestRequest.body.writebackBackup, true);
});

test("写回自动备份按项目绑定与设置生效：默认不生成备份，开启后生成 .bak 备份", async () => {
  const p = publish("backup-test");
  const server = createServer();
  await new Promise(resolve => server.listen(0, host, resolve));
  try {
    const base = "http://" + host + ":" + server.address().port;
    const html = await (await fetch(base + "/")).text();
    const token = html.split('name="transcomparator-session-token" content="')[1].split('"')[0];
    const write = (entries, extra = {}) => fetch(base + "/api/translation-export", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-TransComparator-Token": token },
      body: JSON.stringify({
        projectKey: p.project.id,
        rowsSignature: p.project.rowsSignature,
        entries,
        rowTexts: { cn: ["共同段落。"] },
        ...extra,
      }),
    });

    // 1. 默认写回（不指定 writebackBackup）：不生成 .bak 文件
    const res1 = await write([{ id: 1, targetKey: "cn", searchText: "共同段落。", replaceText: "改动1。" }]);
    assert.equal(res1.status, 200);
    const data1 = await res1.json();
    assert.equal(data1.backup, false);
    assert.equal(fs.existsSync(p.target + ".bak"), false);

    // 2. 通过项目设置接口开启 writebackBackup
    const settingsRes = await fetch(base + `/api/projects/${encodeURIComponent(p.project.id)}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-TransComparator-Token": token },
      body: JSON.stringify({ writebackBackup: true }),
    });
    assert.equal(settingsRes.status, 200);
    const settingsData = await settingsRes.json();
    assert.equal(settingsData.ok, true);
    assert.equal(settingsData.writebackBackup, true);

    // 3. 再次写回（未显式传参）：从项目配置中读取到了已开启的设置，生成了 .bak 备份
    const res2 = await write([{ id: 1, targetKey: "cn", searchText: "改动1。", replaceText: "改动2。" }]);
    assert.equal(res2.status, 200);
    const data2 = await res2.json();
    assert.equal(data2.backup, true);
    assert.equal(fs.existsSync(p.target + ".bak"), true);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
