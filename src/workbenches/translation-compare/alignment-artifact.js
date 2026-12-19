const fs = require("fs");
const path = require("path");
const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { resolveBuildOutputDir } = require("../../core/storage-layout");
const { projectSignature } = require("../../core/project-context");

function readAlignment() {
  const file = path.join(resolveBuildOutputDir(), "jp-align.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

// 只在新构建时校验。历史快照的布局更新使用已发布的行，不重新解释旧对齐数据。
function verifiedAlignment(selection, paragraphs) {
  const dir = resolveBuildOutputDir();
  const data = readAlignment();
  const exported = path.join(dir, "paragraphs.json");
  const selected = path.join(dir, "input-selection.json");
  const invalid = () => { throw new Error("输入或对齐结果已变化、缺失或未覆盖全部段落，请重新运行 npm run align:jp 后再构建。"); };
  if (!data || !fs.existsSync(exported) || !fs.existsSync(selected)) invalid();
  const raw = fs.readFileSync(exported);
  if (data.paragraphsSha256 !== createHash("sha256").update(raw).digest("hex")
    || !isDeepStrictEqual(paragraphs, JSON.parse(raw))
    || projectSignature(selection) !== projectSignature(JSON.parse(fs.readFileSync(selected, "utf8")))) invalid();
  const pivot = data.pivotLang;
  if (data.comparisonMode !== paragraphs.comparisonMode || !["cn", "tw"].includes(pivot)
    || !paragraphs[pivot] || data.counts?.jp !== paragraphs.jp.length
    || data.counts?.[pivot] !== paragraphs[pivot].length || !Array.isArray(data.groups)) invalid();
  let jp = 0;
  let target = 0;
  for (const group of data.groups) {
    if (group?.jpStart !== jp || group.pivotStart !== target
      || !Number.isSafeInteger(group.jpEnd) || !Number.isSafeInteger(group.pivotEnd)
      || group.jpEnd < jp || group.jpEnd > jp + 1 || group.pivotEnd < target
      || (group.jpEnd === jp && group.pivotEnd === target)) invalid();
    jp = group.jpEnd;
    target = group.pivotEnd;
  }
  if (jp !== paragraphs.jp.length || target !== paragraphs[pivot].length) invalid();
  return data;
}

function pivotRangeOf(group) {
  // jp-align.json 现在只写 pivotStart/pivotEnd；旧快照仍带 twStart/twEnd 别名。
  return {
    start: group.pivotStart ?? group.twStart ?? null,
    end: group.pivotEnd ?? group.twEnd ?? null,
  };
}

/** 一张表格行只能包含一段原文；旧快照仍带多段原文组时要求重新对齐，不能猜测配对。 */
function assertSingleJpParagraphGroups(groups) {
  for (const group of groups) {
    const items = Array.isArray(group.items) ? group.items : [];
    if (items.length <= 1) continue;
    throw new Error(
      `原文对齐组 ${group.jpStart}:${group.jpEnd} 包含 ${items.length} 个原文段落；`
      + "工作台要求一张表格行只对应一段原文，请重新运行 npm run align:jp。"
    );
  }
  return groups;
}

function loadJpGroupAlignmentList(jp, data = readAlignment()) {
  if (!data) return [];
  const groups = (data.groups || [])
    .map((group) => ({ group, range: pivotRangeOf(group) }))
    .filter(({ range }) => range.start != null && range.end != null)
    .filter(({ group }) => group.jpStart !== group.jpEnd)
    .map(({ group, range }) => {
      if (!Number.isInteger(group.jpStart) || !Number.isInteger(group.jpEnd)
          || group.jpStart < 0 || group.jpEnd <= group.jpStart || group.jpEnd > jp.length
          || !Number.isInteger(range.start) || !Number.isInteger(range.end)
          || range.start < 0 || range.end < range.start) {
        throw new Error("原文对齐组的段落区间无效，请重新运行 npm run align:jp。");
      }
      return {
        score: group.score,
        relation: group.relation,
        pivotStart: range.start,
        pivotEnd: range.end,
        jpStart: group.jpStart,
        jpEnd: group.jpEnd,
        items: jp.slice(group.jpStart, group.jpEnd),
        pivotItems: Array.from(
          { length: range.end - range.start },
          (_, index) => ({ sourceIndex: range.start + index })
        ),
      };
    });
  assertSingleJpParagraphGroups(groups);
  const usedSourceIndexes = new Set();
  for (const group of groups) {
    if (usedSourceIndexes.has(group.jpStart)) {
      throw new Error(`原文段落 ${group.jpStart} 被多个对齐组重复使用，请重新运行 npm run align:jp。`);
    }
    usedSourceIndexes.add(group.jpStart);
  }
  return groups;
}

function loadJpPivotLang(comparisonMode = "trilingual", data = readAlignment()) {
  if (comparisonMode === "bilingual") return "cn";
  return data?.pivotLang || "tw";
}

module.exports = { loadJpGroupAlignmentList, loadJpPivotLang, assertSingleJpParagraphGroups, verifiedAlignment };
