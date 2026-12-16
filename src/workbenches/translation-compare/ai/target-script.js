// 服务端传入当前行的原文基文核对形状。旧备注可能只有改案，页面只检查形状词以外的假名。
function hasSourceKana(value, sourceText = null) {
  const kana = /[\u3041-\u3096\u309d-\u309f\u30a1-\u30f6\u30fc]/u;
  const text = String(value || "");
  if (!kana.test(text)) return false;
  const rest = text
    .replace(/<\/?(?:b|strong)\b[^>]*>/giu, "")
    .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>|く字形|く字状|コ字形/giu, (token) => {
      if (token.startsWith("<")) return token;
      if (sourceText === null) return "";
      const anchor = token === "く字状" ? "くの字状" : token[0] + "の字";
      return sourceText.includes(anchor) ? "" : token;
    });
  return kana.test(rest);
}

module.exports = { hasSourceKana };
