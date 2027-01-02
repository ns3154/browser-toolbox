// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../../lib/browser_toolbox/tools/document_formatters.js";
import { scanMysql } from "../shared/mysql/index.js";
export const adapters = globalThis.BrowserToolboxDocumentFormatters;
const keyword =
  /^(?:if|else|switch|return|from|where|in|and|select|insert|values|update|into|delete|limit|order|by|group|join|set|as|on|or|not|null|new|function|const|let|var|async|await|export|import|class|interface|public|private|final|static|void|int|double|long|boolean|true|false|for|while|throw|try|catch|this|extends)$/i;

export function scan(text, language) {
  if (language === "sql") return scanMysql(text);
  const budget = adapters.createBudget();
  const raw = language === "xml"
    ? adapters.scanMarkup(text, budget, true)
    : adapters.scanCodeStructure(text, language, budget, true).tokenList;
  let end = 0;
  return raw.map((t) => {
    const start = end, value = t.raw ?? t.value;
    end += value.length;
    return { type: t.type === "whitespace" ? "space" : t.type, text: value, start, end };
  });
}
export function highlight(text, language) {
  const plain = [{ type: "plain", text, start: 0, end: text.length }];
  if (text.length > 524288) return plain;
  try {
    language = language?.toLowerCase();
    if (language === "js") language = "javascript";
    if (language === "mysql") language = "sql";
    if (!["javascript", "java", "sql", "css", "xml"].includes(language)) return plain;
    const result = scan(text, language);
    for (let i = 0; i < result.length; i++) {
      const t = result[i];
      if (t.type === "word") {
        t.type = keyword.test(t.text)
          ? "keyword"
          : /^\d/.test(t.text)
          ? "number"
          : result[i + 1]?.text === "("
          ? "function"
          : /^[A-Z]/.test(t.text)
          ? "class"
          : "plain";
      }
      if (["open", "close", "directive"].includes(t.type)) t.type = "keyword";
      if (["cdata", "regex", "template", "textblock", "url"].includes(t.type)) t.type = "string";
    }
    return result;
  } catch {
    return plain;
  }
}
