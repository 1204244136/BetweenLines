const assert = require("node:assert/strict");
const test = require("node:test");
const { currentKey, siblingKey, storageFixture, createWorkbench, createClientFixture, toastMessages } = require("./workbench-fixture");
const { makeHtml } = require("./build-compare");

const prefilterNote = "[规则预筛]\n语义是否相同：相同\n是否需要修改：否\n分析：规则预筛判定通过。";
const aiNote = "[AI校对]\n语义是否相同：不同\n是否需要修改：是\n分析：漏译。\n修改结果：改写后的译文内容。";

test("条目相同的历史空间照旧找回（合并改写不改变原行为）", () => {
  const storage = storageFixture({
    [siblingKey]: JSON.stringify({
      1: { note: prefilterNote, done: true, manualDone: true, aiDone: true, revisionText: "", rowSig: "sig-1" },
      2: { note: aiNote, done: true, manualDone: true, aiDone: true, revisionText: "改写后的译文内容。", rowSig: "sig-2" },
    }),
  });
  const ui = createWorkbench(storage);
  assert.equal(ui.run('notes["1"].manualDone'), true);
  assert.equal(ui.run('notes["2"].manualDone'), true);
  assert.equal(ui.run('notes["2"].revisionText'), "改写后的译文内容。");
  assert.equal(JSON.parse(ui.run("notesStorage.getItem(storageKey)"))[1].rowSig, "sig-1");
});

test("同一行在多份历史空间记录不同时逐字段合并，不再把人工确认整条丢掉", () => {
  const storage = storageFixture({
    [siblingKey]: JSON.stringify({
      1: { note: prefilterNote, done: true, manualDone: true, aiDone: true, revisionText: "", rowSig: "sig-1" },
    }),
    "translation-compare-notes-v7:project:rowsOlder": JSON.stringify({
      1: { note: aiNote, done: true, manualDone: true, aiDone: true, revisionText: "改写后的译文内容。", revisionTarget: "cn", rowSig: "sig-1" },
    }),
  });
  const ui = createWorkbench(storage);
  assert.equal(ui.run('Boolean(notes["1"])'), true, "记录不同也必须找回");
  assert.equal(ui.run('notes["1"].manualDone'), true, "人工确认必须保留");
  assert.equal(ui.run('notes["1"].done'), true);
  assert.equal(ui.run('notes["1"].revisionText'), "改写后的译文内容。");
  assert.equal(ui.run('notes["1"].mergedFromSpaces'), true);
  const saved = JSON.parse(ui.run("notesStorage.getItem(storageKey)"));
  assert.equal(saved[1].manualDone, true);
  assert.equal(saved[1].rowSig, "sig-1");
  // 找回回执走浮动提示；右上角那条固定状态行已整体移除，不再承载任何回执。
  assert.match(toastMessages(ui).join("|"), /合并了多个历史版本的记录/);
  assert.equal(ui.element("aiStatus").textContent, "", "固定状态行已移除");
});

test("只在非基准历史空间里出现的确认记录也要找回（候选集取全部历史空间的并集）", () => {
  // 基准空间（verified 更多的那份）里第 1 行的记录与别处不同、因而进不了它的 pairs；
  // 旧的实现只遍历基准空间的 pairs，第 1 行就会被漏掉。
  const storage = storageFixture({
    "translation-compare-notes-v7:project:rowsMost": JSON.stringify({
      2: { note: prefilterNote, done: true, manualDone: true, aiDone: true, revisionText: "", rowSig: "sig-2" },
      3: { note: aiNote, done: true, manualDone: true, aiDone: true, revisionText: "改写后的译文内容。", rowSig: "sig-3" },
    }),
    "translation-compare-notes-v7:project:rowsOnlyOne": JSON.stringify({
      1: { note: prefilterNote, done: true, manualDone: true, aiDone: true, revisionText: "", rowSig: "sig-1" },
    }),
  });
  const ui = createWorkbench(storage);
  for (const index of [1, 2, 3]) {
    assert.equal(ui.run(`notes["${index}"].manualDone`), true, `第 ${index} 行的人工确认必须找回`);
  }
  assert.match(toastMessages(ui).join("|"), /已按行内容找回 3 条记录/);
  assert.equal(ui.run("toasts[toasts.length - 1].tone"), "success");
});

test("没有任何一条能按内容对上时如实告知，并指向按行号核验", () => {
  const storage = storageFixture({
    [siblingKey]: JSON.stringify({ 1: { note: prefilterNote, done: true, manualDone: true, rowSig: "已被重新对齐改掉的签名" } }),
  });
  const ui = createWorkbench(storage);
  assert.equal(ui.run("Object.keys(notes).length"), 0);
  assert.equal(ui.storage.getItem(currentKey), null);
  const notices = toastMessages(ui).join("|");
  assert.match(notices, /没有任何一条能按行内容对上/);
  assert.match(notices, /按行号找回/);
  assert.equal(ui.run("toasts[toasts.length - 1].tone"), "watch", "一条都没对上时要提醒，而不是报成功");
});

test("另一对输入文件的历史备注不参与找回，当前项目历史面板也不可见", () => {
  const unrelated = "translation-compare-notes-v7:another-project:otherRows";
  const storage = storageFixture({
    [unrelated]: JSON.stringify({ 1: { note: "另一项目的记录", done: true, manualDone: true, rowSig: "sig-1" } }),
  });
  const ui = createWorkbench(storage);
  assert.equal(ui.run("Object.keys(notes).length"), 0);
  assert.equal(ui.storage.getItem(currentKey), null);
  assert.equal(ui.run("toasts.some((toast) => /找回|历史备注/.test(toast.message))"), false);
  assert.equal(ui.run("notesSpaceInventory.filter((space) => !space.current).length"), 0, "无关空间不得出现在当前项目历史面板");
  assert.notEqual(storage.getItem(unrelated), null, "隔离不得删除其他项目空间");
});

test("预览找回时本页已有记录的行也按签名合并，不丢历史空间里的人工确认", () => {
  const storage = storageFixture({
    [currentKey]: JSON.stringify({
      1: { note: aiNote, done: false, manualDone: false, aiDone: true, revisionText: "改写后的译文内容。", revisionTarget: "cn", rowSig: "sig-1" },
    }),
    [siblingKey]: JSON.stringify({
      1: { note: prefilterNote, done: true, manualDone: true, aiDone: true, revisionText: "", rowSig: "sig-1" },
      2: { note: prefilterNote, done: true, manualDone: true, aiDone: true, revisionText: "", rowSig: "sig-2" },
    }),
  });
  const ui = createWorkbench(storage);
  assert.equal(ui.run('notes["1"].manualDone'), false, "没有找回动作之前本页记录不该被改动");
  const space = ui.run(`collectNotesSpaces().find((item) => item.key === ${JSON.stringify(siblingKey)}).raw`);
  ui.run(`previewNotesRecovery(collectNotesSpaces().find((item) => item.key === ${JSON.stringify(siblingKey)}))`);
  assert.equal(ui.run('notes["1"].manualDone'), true, "历史空间的人工确认必须合并进本页记录");
  assert.equal(ui.run('notes["1"].mergedFromSpaces'), true);
  assert.equal(ui.run("pendingNotesRecovery.plan.merged"), 1);
  assert.equal(ui.run("pendingNotesRecovery.plan.pairs.map((pair) => pair.to).join(',')"), "2");
  assert.equal(ui.element("applyNotesRecovery").textContent, "找回 1 条");
  assert.equal(ui.run(`localStorage.getItem(${JSON.stringify(siblingKey)})`), space, "来源空间始终保留");
});

// 夹具同时包含重复短行和写回后签名变化的行，用于检查手工找回及既有数据保留。
function healedRowSet() {
  return Array.from({ length: 14 }, (_, offset) => {
    const index = offset + 1;
    const rewritten = index === 3 || index === 5 || index === 7;
    return {
      index, jp: `原文${index}`, relation: "1:1", score: 0.9,
      cn: rewritten ? `第${index}段写回后的正文内容占位文本` : `第${index}段正文内容占位文本足够长`,
      signature: index >= 13 ? "dup" : rewritten ? `sig-${index}-new` : `sig-${index}`,
    };
  });
}

function healedHistorySpace() {
  const space = {};
  for (let index = 1; index <= 14; index += 1) {
    const rewritten = index === 3 || index === 5 || index === 7;
    space[index] = {
      note: rewritten ? aiNote : prefilterNote, done: true, manualDone: true, aiDone: true,
      revisionText: rewritten ? `第${index}段写回后的正文内容占位文本` : "",
      rowSig: index >= 13 ? "dup" : rewritten ? `sig-${index}-old` : `sig-${index}`,
    };
  }
  return space;
}

function damagedCurrentSpace() {
  const space = {};
  for (let index = 1; index <= 12; index += 1) {
    const rewritten = index === 3 || index === 5 || index === 7;
    space[index] = rewritten
      ? { note: aiNote, revisionText: `第${index}段写回后的正文内容占位文本`, recoveredUnverified: true }
      : { note: prefilterNote, done: true, manualDone: true, aiDone: true, rowSig: `sig-${index}` };
  }
  return space;
}

test("载入已有未核验记录时保留原空间，手工找回才能补充内容并恢复有证据的确认", async () => {
  const currentRaw = JSON.stringify(damagedCurrentSpace());
  const historyRaw = JSON.stringify(healedHistorySpace());
  const storage = storageFixture({
    [currentKey]: currentRaw,
    [siblingKey]: historyRaw,
  });
  const ui = createWorkbench(storage, { rows: healedRowSet() });
  assert.equal(storage.getItem(currentKey), currentRaw, "载入不能自动改写现有空间");
  assert.equal(storage.getItem(siblingKey), historyRaw);
  assert.equal(ui.run('notes["13"]'), undefined, "用户操作前不能自动补入历史记录");
  for (const index of [3, 5, 7]) {
    assert.equal(ui.run(`notes["${index}"].manualDone`), false);
    assert.equal(ui.run(`notes["${index}"].recoveredUnverified`), true);
  }
  assert.equal(ui.run("toasts.some((toast) => /已修复/.test(toast.message))"), false);
  ui.run(`previewNotesRecovery(collectNotesSpaces().find((space) => space.key === ${JSON.stringify(siblingKey)}))`);
  for (const index of [3, 5, 7]) {
    assert.equal(ui.run(`notes["${index}"].manualDone`), true, `第 ${index} 行现在的正文就是写回的成品，人工确认必须还回来`);
    assert.equal(ui.run(`notes["${index}"].recoveredUnverified`), undefined, "还回确认的行不再需要逐行核验");
  }
  assert.match(ui.element("notesRecoveryPreview").innerHTML, /恢复确认/);
  await ui.element("applyNotesRecovery").dispatch("click");
  for (const index of [13, 14]) {
    assert.equal(ui.run(`notes["${index}"].manualDone`), true, `第 ${index} 行的记录必须补回`);
  }
  const saved = JSON.parse(ui.run("notesStorage.getItem(storageKey)"));
  assert.equal(saved[3].recoveredUnverified, undefined);
  assert.equal(saved[3].manualDone, true);
  assert.equal(saved[13].manualDone, true, "显式找回结果要保存");
  assert.equal(storage.getItem(siblingKey), historyRaw, "手工找回始终保留来源空间");
});

test("预览再取消不会用另一版本或另一列的历史确认放行未核验修订", async () => {
  const current = damagedCurrentSpace();
  current[3].revisionText = "这是另一份按行号搬来的改稿。";
  current[5].revisionTarget = "tw";
  const history = healedHistorySpace();
  history[7].revisionTarget = "tw";
  current[7].revisionTarget = "tw";
  const rows = healedRowSet().map((row) => ({ ...row, tw: "第三列的其他内容" }));
  const ui = createWorkbench(storageFixture({
    [currentKey]: JSON.stringify(current), [siblingKey]: JSON.stringify(history),
  }), { rows });
  ui.run(`previewNotesRecovery(freshNotesSpace(${JSON.stringify(siblingKey)})); notesPanelIds.dialog.close(); flushNotes()`);
  const saved = JSON.parse(ui.run("notesStorage.getItem(storageKey)"));
  for (const id of [3, 5, 7]) {
    assert.equal(saved[id].recoveredUnverified, true);
    assert.equal(saved[id].manualDone, false);
    assert.equal(saved[id].rowSig, undefined);
    await ui.run(`writebackSingleRevision("${id}", { disabled: false })`);
  }
  assert.equal(ui.run("currentRevisionEntries().length"), 0);
  assert.equal(ui.posts.some((item) => item.url === "/api/translation-export"), false);
});

test("预览同签名历史时不向未核验条目合并改稿或确认", () => {
  const ui = createWorkbench(storageFixture({
    [currentKey]: JSON.stringify({ 1: { note: "未知来源", recoveredUnverified: true } }),
    [siblingKey]: JSON.stringify({ 1: { note: aiNote, revisionText: "其他改稿", manualDone: true, rowSig: "sig-1" } }),
  }));
  ui.run(`previewNotesRecovery(freshNotesSpace(${JSON.stringify(siblingKey)}))`);
  assert.equal(ui.run("notes[1].revisionText"), "");
  assert.equal(ui.run("notes[1].manualDone"), false);
  assert.equal(ui.run("notes[1].recoveredUnverified"), true);
});

test("三语历史预览只补充分析，异列人工稿和阶段稿不能改变本页选稿及其写回列", () => {
  const html = makeHtml([{ index: 1, jp: "原文", cn: "第二列正文。", tw: "第三列正文。", score: 0.9, signature: "sig-1" }], {
    comparisonMode: "trilingual", files: { jp: "A.txt", cn: "B.txt", tw: "C.txt" },
    labels: { jp: "原文", cn: "第二列", tw: "第三列" },
  }, { projectKey: "project", rowsSignature: "rows", notesStorage: { key: currentKey } });
  const pending = ["[AI校对]", "语义是否相同：不同", "是否需要修改：待终审",
    "Gatekeeper初审：需要调整。", "初审改案：第三列初审稿。",
    "Stylist复审[调整]：提交仲裁。", "复审改案：第三列复审稿。"].join("\n");
  const current = { note: pending, revisionTarget: "tw", revisionText: "", revisionEdited: false, rowSig: "sig-1" };
  for (const record of [
    { note: "历史人工备注", revisionText: "第二列人工稿。", revisionTarget: "cn", revisionEdited: true },
    { note: pending.replaceAll("第三列", "第二列").replace("需要调整。", "历史初审分析。"), revisionText: "", revisionTarget: "cn" },
    { note: "同列补充备注", revisionText: "", revisionTarget: "tw" },
  ]) {
    const history = JSON.stringify({ 1: { ...record, rowSig: "sig-1", manualDone: true } });
    const storage = storageFixture({ [currentKey]: JSON.stringify({ 1: current }), [siblingKey]: history });
    const ui = createClientFixture(html, storage);
    ui.run(`previewNotesRecovery(freshNotesSpace(${JSON.stringify(siblingKey)})); notesPanelIds.dialog.close(); flushNotes()`);
    const reopened = createClientFixture(html, storage);
    assert.equal(reopened.run("notes[1].manualDone"), true);
    assert.match(reopened.run("notes[1].note"), /历史人工备注|历史初审分析|同列补充备注/);
    assert.equal(reopened.run("currentRevisionEntries().length"), 0);
    reopened.run('applyStageRevision("1", "2")');
    const entry = reopened.run("currentRevisionEntries()[0]");
    assert.equal(entry.targetKey, "tw");
    assert.equal(entry.searchText, "第三列正文。");
    assert.equal(entry.replaceText, "第三列复审稿。");
    assert.equal(storage.getItem(siblingKey), history);
  }
});

test("同列历史预览不能把旧自动稿恢复成待终审或维持原译行的默认成品", () => {
  for (const conclusion of ["待终审", "否"]) {
    const note = ["[AI校对]", "语义是否相同：不同", "是否需要修改：" + conclusion,
      "Gatekeeper初审：检查措辞。", "初审改案：过程稿。", "Stylist复审[调整]：提交仲裁。", "复审改案：复审稿。"].join("\n");
    const storage = storageFixture({
      [currentKey]: JSON.stringify({ 1: { note, revisionTarget: "cn", revisionText: "", rowSig: "sig-1" } }),
      [siblingKey]: JSON.stringify({ 1: { note: aiNote, revisionTarget: "cn", revisionText: "改写后的译文内容。",
        revisionEdited: false, rowSig: "sig-1" } }),
    });
    const ui = createWorkbench(storage);
    ui.run(`previewNotesRecovery(freshNotesSpace(${JSON.stringify(siblingKey)})); notesPanelIds.dialog.close(); flushNotes()`);
    for (const page of [ui, createWorkbench(storage)]) {
      assert.equal(page.run("currentRevisionEntries().length"), 0);
      assert.equal(page.run("notes[1].revisionText"), "");
      assert.match(page.run("notes[1].note"), /漏译/);
    }
  }
});

test("载入已保存空间不自动追加历史记录或人工确认", () => {
  const healthy = damagedCurrentSpace();
  for (const index of [3, 5, 7]) {
    healthy[index] = { note: aiNote, done: false, manualDone: false, aiDone: true, rowSig: `sig-${index}-new` };
  }
  const storage = storageFixture({
    [currentKey]: JSON.stringify(healthy),
    [siblingKey]: JSON.stringify(healedHistorySpace()),
  });
  const ui = createWorkbench(storage, { rows: healedRowSet() });
  assert.equal(ui.run('notes["13"]'), undefined, "没有损伤证据时不做任何自动搬运");
  assert.equal(ui.run('notes["3"].manualDone'), false, "没有损伤证据时也不替用户确认");
  assert.equal(ui.run("toasts.some((toast) => /已修复/.test(toast.message))"), false);
});

test("别的项目空间不可从当前工作台恢复，且来源仍保留", () => {
  const otherProject = "translation-compare-notes-v7:another-project:otherRows";
  const space = {};
  for (const index of [3, 5, 7]) {
    space[index] = {
      note: aiNote, done: true, manualDone: true, aiDone: true,
      revisionText: `第${index}段写回后的正文内容占位文本`, rowSig: `sig-${index}-old`,
    };
  }
  const ui = createWorkbench(storageFixture({
    [currentKey]: JSON.stringify(damagedCurrentSpace()),
    [otherProject]: JSON.stringify(space),
  }), { rows: healedRowSet() });
  assert.equal(ui.run('notes["3"].manualDone'), false, "自动层只管同一输入项目，别的项目要用户自己预览");
  assert.equal(ui.run(`notesSpaceInventory.some((item) => item.key === ${JSON.stringify(otherProject)})`), false, "其他项目空间不得进入当前项目的恢复入口");
  assert.notEqual(ui.storage.getItem(otherProject), null, "来源空间必须保留");
});
