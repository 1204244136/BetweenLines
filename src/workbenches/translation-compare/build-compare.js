const fs = require("fs");
const path = require("path");
const { loadParagraphs } = require("../../ingest/text-utils");
const { resolveBuildOutputDir } = require("../../core/storage-layout");
const { resolveInputSelection, activeLangs } = require("../../ingest/input-selection");
const { LAYER_VERSION: SPEECH_LAYER_VERSION, buildSpeechHabitLayer } = require("./speech-habit-layer");
const { TERM_LAYER_VERSION, buildTermLayer, describeTermLayerEntry } = require("./term-layer");
const { createProjectContext } = require("../../core/project-context");
const { publishProject } = require("../../storage/project-store");
const { reportProgress } = require("../../core/progress");
const { createPresetTools } = require("./ai-presets");
const { resolveModelOptions, restorableModelOptions } = require("./model-options");
const { alignLegacyNotes, alignNotesByIndex } = require("./notes-recovery");
const { assertSingleJpParagraphGroups, verifiedAlignment } = require("./alignment-artifact");
const { alignRows } = require("./row-alignment");
const { rowFieldsFor, exportRows, workbenchClientRows, toCsv } = require("./row-output");
const { makeHtml, readWorkbenchAssets } = require("./render-workbench");

async function main() {
  const outputDir = resolveBuildOutputDir();
  fs.mkdirSync(outputDir, { recursive: true });

  reportProgress(5, "读取段落与对齐结果");
  const selection = await resolveInputSelection({ allowPrompt: false });
  const comparisonMode = selection.comparisonMode === "bilingual" ? "bilingual" : "trilingual";
  const paragraphs = await loadParagraphs(selection);
  reportProgress(28, comparisonMode === "bilingual" ? "整理原文与译文段落" : "合并非原文对齐组");
  const alignment = verifiedAlignment(selection, paragraphs);
  const rows = alignRows(paragraphs.cn, paragraphs.tw || [], paragraphs.jp, comparisonMode, alignment);
  if (rows.length !== paragraphs.jp.length || rows.some((row, index) => row.jp !== paragraphs.jp[index].text)) {
    throw new Error("比较行未按顺序完整覆盖原文段落，请重新运行 npm run align:jp。");
  }
  reportProgress(58, "整理比较行", rows.length, rows.length);
  const scopedSelection = { ...selection, comparisonMode };
  const projectContext = createProjectContext(scopedSelection, rows);
  const counts = Object.fromEntries(activeLangs(comparisonMode).map((lang) => [lang, paragraphs[lang].length]));

  reportProgress(64, "计算说话习惯层");
  const speechHabits = buildSpeechHabitLayer({
    rows: exportRows(rows, comparisonMode),
    projectFiles: scopedSelection.files || {},
    selectedTables: selection.speechTables,
  });
  for (const [profileId, entry] of Object.entries(speechHabits.byProfile || {})) {
    console.log(`说话习惯（构建期）${profileId}：${entry.summary.chapters} 章 / ${entry.summary.activatedChapters} 章命中 ${entry.summary.activatedCharacters.length} 个角色 / ${entry.summary.missRows} 行疑似流失`);
  }
  for (const error of speechHabits.errors) console.warn(`说话习惯表告警：${error}`);

  // 译名表判定与模型无关：构建期算一次，页面在跑任务前就能看到哪些行会被译名表处理。
  reportProgress(67, "计算译名表层");
  const termPrefilter = buildTermLayer({
    rows: exportRows(rows, comparisonMode),
    selectedTables: selection.termTables,
    comparisonMode,
  });
  for (const [profileId, entry] of Object.entries(termPrefilter.byProfile || {})) {
    console.log(`译名表（构建期）${profileId}：${describeTermLayerEntry(entry)}`);
  }
  for (const error of termPrefilter.errors) console.warn(`译名表告警：${error}`);

  reportProgress(70, "渲染工作台页面");
  const html = makeHtml(rows, scopedSelection, projectContext, speechHabits, termPrefilter);
  fs.writeFileSync(path.join(outputDir, "translation-compare.html"), html, "utf8");
  reportProgress(86, "写入导出文件");
  fs.writeFileSync(path.join(outputDir, "translation-compare.csv"), toCsv(rows, comparisonMode), "utf8");
  fs.writeFileSync(path.join(outputDir, "translation-compare.json"), JSON.stringify({
    project: projectContext,
    files: selection.files,
    labels: selection.labels,
    counts,
    rowsSignature: projectContext.rowsSignature,
    // 说话习惯层写在行数据之外（顶层块），不改变任何行字段与 signature。
    speechHabits,
    // 译名表判定同理：只存行号结论（命中/一致/冲突），结果与备注仍由运行期生成。
    termPrefilter,
    rows: exportRows(rows, comparisonMode),
  }, null, 2), "utf8");
  reportProgress(100, "比较工作台构建完成", rows.length, rows.length);

  const published = process.env.TRANSCOMPARATOR_OUTPUT_DIR
    ? null
    : publishProject(outputDir);

  // 只报告该模式实际参与的列：双语模式不会出现 "TW paragraphs: 0"。
  for (const [lang, count] of Object.entries(counts)) {
    console.log(`${lang.toUpperCase()} paragraphs: ${count}`);
  }
  console.log(`Comparison mode: ${comparisonMode === "bilingual" ? "双语（原文 A + 译文 B）" : "三语（原文 A + 非原文 B/C）"}`);
  console.log(`Rows: ${rows.length}`);
  if (published) {
    console.log(`Published project: ${published.id} (${published.outputUrl})`);
  } else {
    console.log(`HTML: ${path.join(outputDir, "translation-compare.html")}`);
    console.log(`CSV: ${path.join(outputDir, "translation-compare.csv")}`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

function snapshotComparisonMode(compareData) {
  const declared = compareData.project?.comparisonMode || compareData.comparisonMode;
  if (declared === "bilingual" || declared === "trilingual") return declared;
  // 旧快照没有声明模式时按数据推断：只有存在非空的第三列才算三语。
  return compareData.counts?.tw || compareData.files?.tw ? "trilingual" : "bilingual";
}

function pickComparisonMode(...candidates) {
  for (const candidate of candidates) {
    if (candidate === "bilingual" || candidate === "trilingual") return candidate;
  }
  return "trilingual";
}

function rebuildCompareHtmlFromSnapshot(snapshotDir, options = {}) {
  const dir = path.resolve(snapshotDir);
  const jsonFile = path.join(dir, "translation-compare.json");
  if (!fs.existsSync(jsonFile)) {
    throw new Error(`快照目录缺少 translation-compare.json：${dir}`);
  }
  const compareData = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
  const selectionFile = path.join(dir, "input-selection.json");
  let selection;
  if (fs.existsSync(selectionFile)) {
    selection = JSON.parse(fs.readFileSync(selectionFile, "utf8"));
  } else {
    selection = {
      comparisonMode: snapshotComparisonMode(compareData),
      files: compareData.files || {},
      labels: compareData.labels || {},
      glossaryFile: compareData.project?.glossaryFile || "",
    };
  }
  const comparisonMode = pickComparisonMode(
    selection.comparisonMode,
    compareData.project?.comparisonMode,
    snapshotComparisonMode(compareData),
  );
  const projectContext = compareData.project
    || createProjectContext({ ...selection, comparisonMode }, compareData.rows || []);
  // 只在重渲染的副本上更新过期表层。显式空选择禁用表，未保存选择的旧项目缺表时保留原层。
  if (Array.isArray(compareData.rows) && compareData.rows.length) {
    const common = { rows: compareData.rows, profiles: options.profiles || null };
    let updated = false;
    if (compareData.termPrefilter?.version !== TERM_LAYER_VERSION) {
      const terms = buildTermLayer({
        ...common, comparisonMode,
        envTables: String(process.env.TRANSCOMPARATOR_TERM_TABLES || "").split(/[;\n]/),
        selectedTables: selection.termTables ?? null,
      });
      if (Object.hasOwn(selection, "termTables") || Object.keys(terms.byProfile).length) {
        compareData.termPrefilter = terms;
        updated = true;
      }
    }
    if (compareData.speechHabits?.version !== SPEECH_LAYER_VERSION) {
      const habits = buildSpeechHabitLayer({
        ...common, projectFiles: selection.files || compareData.files || {},
        envTables: String(process.env.TRANSCOMPARATOR_SPEECH_TABLES || "").split(/[;\n]/),
        selectedTables: selection.speechTables ?? null,
      });
      if (Object.hasOwn(selection, "speechTables") || Object.keys(habits.byProfile).length) {
        compareData.speechHabits = habits;
        updated = true;
      }
    }
    if (updated) fs.writeFileSync(jsonFile, JSON.stringify(compareData, null, 2), "utf8");
  }
  const html = makeHtml(
    compareData.rows || [],
    { ...selection, comparisonMode, labels: selection.labels || compareData.labels || {} },
    projectContext,
    compareData.speechHabits || null,
    compareData.termPrefilter || null,
    options.notesRecovery || null,
  );
  const htmlFile = path.join(dir, "translation-compare.html");
  fs.writeFileSync(htmlFile, html, "utf8");
  return {
    htmlFile,
    rowCount: (compareData.rows || []).length,
    notesKey: projectContext.notesStorage?.key || "",
  };
}

module.exports = {
  alignLegacyNotes,
  alignNotesByIndex,
  alignRows,
  createPresetTools,
  exportRows,
  main,
  makeHtml,
  readWorkbenchAssets,
  rebuildCompareHtmlFromSnapshot,
  restorableModelOptions,
  resolveModelOptions,
  rowFieldsFor,
  assertSingleJpParagraphGroups,
  toCsv,
  workbenchClientRows,
};
