const { sendJson, sendError, readJson } = require("../http-json");
const { getActiveProject, readProjectSelection } = require("../../storage/project-store");
const { applySpeakerAnnotations, applyTextReplacementBatch } = require("../../ingest/writeback");
// 写回的行序清单（第 i 行对应下标 i-1）只做形状校验：它是定位线索而不是可信输入，
// 对不上就按 missed/ambiguous 上报，不参与任何文本决策。
function sanitizeRowTexts(value) {
  return Array.isArray(value) ? value.map((text) => String(text ?? "")) : [];
}


function createWritebackRoutes({ speaker, importedInputsDir }) {
  return async function handle(req, res, pathname, searchParams) {
    if (req.method === "POST" && pathname === "/api/translation-export") {
      const payload = await readJson(req);
      const project = getActiveProject();
      if (!payload.projectKey || !payload.rowsSignature
        || payload.projectKey !== project?.id || payload.rowsSignature !== project?.rowsSignature) {
        sendError(res, 409, new Error("写回请求与当前项目内容不一致，请切回对应项目并重新打开工作台；旧页面请先应用新布局。"));
        return true;
      }
      const selection = readProjectSelection(project.id, { snapshotId: project.snapshotId });
      if (!selection?.files) throw new Error("没有可写回的输入选择，请先生成工作台。");
      const shouldBackup = typeof payload.writebackBackup === "boolean"
        ? payload.writebackBackup
        : (typeof payload.backup === "boolean" ? payload.backup : Boolean(selection.writebackBackup));
      // 确认框锁定的是本次写入的备份选项。保存长期偏好由项目设置接口负责。
      // 按写回目标列（targetKey）分组：cn 写回主文本，tw 写回参考文本，互不混写。
      const groups = new Map();
      // 行序清单按同一列分组，未改动的行也要按行序占住锚点。
      const rowTextsByKey = payload.rowTexts && typeof payload.rowTexts === "object" ? payload.rowTexts : {};
      for (const entry of (Array.isArray(payload.entries) ? payload.entries : [])) {
        const searchText = String(entry?.searchText || "");
        const replaceText = String(entry?.replaceText || "");
        if (!searchText || !replaceText || searchText === replaceText) continue;
        const key = entry?.targetKey || (project.comparisonMode === "bilingual" ? "cn" : "");
        if (key !== "cn" && key !== "tw") throw new Error("无法确定修改目标，请先在工作台选择目标列。");
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ id: entry?.id, searchText, replaceText });
      }
      if (!groups.size) throw new Error("没有可写回的修改结果。");
      const batch = Array.from(groups, ([key, entries]) => {
        const target = selection.files[key];
        if (!target) throw new Error(`没有已选择的${key === "tw" ? "参考文本" : "主文本"}文件，无法写回。`);
        return { key, target, entries, rowTexts: sanitizeRowTexts(rowTextsByKey[key]) };
      });
      const results = await applyTextReplacementBatch(batch, { backup: shouldBackup });
      const targetResults = results.map(({ updated, writtenIds, error, partial }, index) => ({
        key: batch[index].key, target: batch[index].target, updated, writtenIds,
        error: partial ? "部分段落已保存，请核对原文件。" + error : error || "",
      }));
      const updated = results.reduce((total, result) => total + result.updated, 0);
      const missed = results.flatMap(result => result.missed);
      const ambiguous = results.flatMap(result => result.ambiguous);
      const targets = targetResults.filter(item => item.updated).map(item => item.target);
      const importedCopy = targets.some((target) => target.startsWith(importedInputsDir));
      const failed = targetResults.find(item => item.error);
      const ok = !failed || updated > 0;
      sendJson(res, ok ? 200 : 500, { ok, target: targets[0] || "", targets, targetResults, updated, missed,
        ambiguous, importedCopy, backup: shouldBackup, ...(!ok ? { error: failed.error } : {}) });
      return true;
    }
    if (req.method === "POST" && pathname === "/api/speaker-export") {
      const payload = await readJson(req);
      const rows = Array.isArray(payload.rows) ? payload.rows : (payload.row ? [payload.row] : []);
      const snapshot = speaker.resolveWriteback(payload, rows);
      if (!snapshot) {
        sendError(res, 409, new Error("说话人页面与当前输入或生成结果不一致，请重新生成并打开说话人工作台。"));
        return true;
      }
      const { target, entries, unmatched, rowTexts } = snapshot;
      if (!entries.length && !unmatched.length) throw new Error("没有可写回的说话人。");
      const shouldBackup = typeof payload.writebackBackup === "boolean"
        ? payload.writebackBackup
        : payload.backup === true;
      const result = entries.length
        ? await applySpeakerAnnotations(target, entries, { rowTexts, backup: shouldBackup })
        : { updated: 0, skipped: 0, missed: [], ambiguous: [] };
      result.missed.push(...unmatched);
      // ambiguous 也要如实返回：没写回的行走客户端会当成已写回，把没标注的行从复核视野里抹掉。
      sendJson(res, 200, { ok: true, target, updated: result.updated, skipped: result.skipped, missed: result.missed, ambiguous: result.ambiguous, backup: shouldBackup });
      return true;
    }
    return false;
  };
}

module.exports = { createWritebackRoutes };
