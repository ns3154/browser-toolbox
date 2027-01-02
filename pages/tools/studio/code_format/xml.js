// SPDX-License-Identifier: GPL-3.0-or-later
// 不使用 DOMParser，不解析 DTD。结构闭合、混合正文与 xml:space 由原适配器处理。
export function validateXml(tokens) {
  const name = /[\p{L}_:][\p{L}\p{N}\p{M}_.:-]*/uy;
  const attr = /\s+([\p{L}_:][\p{L}\p{N}\p{M}_.:-]*)\s*=\s*("[^"<]*"|'[^'<]*')/uy;
  const unknown = /&(?!(?:amp|quot|apos|lt|gt|#\d+|#x[\da-fA-F]+);)/;
  for (const { type, text, start } of tokens) {
    const fail = (i = 0) => {
      throw Object.assign(new SyntaxError("XML"), { offset: start + i });
    };
    if (type === "directive") {
      if (!/^<\?[\s\S]*\?>$/.test(text)) fail();
      continue;
    }
    if (type === "comment") {
      if (text.slice(4, -3).includes("--")) fail();
      continue;
    }
    if (type === "cdata") continue;
    const entity = text.search(unknown);
    if (entity >= 0) fail(entity);
    if (type === "text") {
      if (text.includes("]]>")) fail(text.indexOf("]]>"));
      continue;
    }
    name.lastIndex = type === "close" ? 2 : 1;
    if (!name.test(text)) fail();
    let i = name.lastIndex;
    const seen = new Set();
    if (type === "open") {
      attr.lastIndex = i;
      let match;
      while ((match = attr.exec(text))) {
        if (seen.has(match[1])) fail(i);
        seen.add(match[1]);
        i = attr.lastIndex;
      }
    }
    if (!(type === "open" ? /^\s*\/?>$/ : /^\s*>$/).test(text.slice(i))) fail(i);
  }
}
