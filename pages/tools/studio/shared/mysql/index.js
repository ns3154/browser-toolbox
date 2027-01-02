// SPDX-License-Identifier: GPL-3.0-or-later
// MySQL 默认反斜线转义模式。正文问号由同一趟扫描确定，不在字符串或注释内二次搜索。
export function scanMysql(sql) {
  const tokens = [];
  const atom =
    /\s+|0[xX][\da-fA-F]+|0[bB][01]+|(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?|[\p{L}_$][\p{L}\p{M}\d_$]*|<=>|->>|->|:=|!=|<>|<=|>=|&&|\|\||<<|>>|./suy;
  let i = 0;
  while (i < sql.length) {
    const start = i, c = sql[i++], next = sql[i];
    const invalid = () => {
      throw Object.assign(new SyntaxError("SQL"), { offset: start });
    };
    let type;
    if (c === "'" || c === '"' || c === "\x60") {
      type = c === "\x60" ? "identifier" : "string";
      for (;;) {
        if (i >= sql.length) invalid();
        const ch = sql[i++];
        if (ch === "\\" && type === "string") i++;
        else if (ch === c) {
          if (sql[i] !== c) break;
          i++;
        }
      }
    } else if (c === "#" || (c === "-" && next === "-" && sql.charCodeAt(i + 1) <= 32)) {
      type = "comment";
      while (i < sql.length && !/[\r\n]/.test(sql[i])) i++;
    } else if (c === "/" && next === "*") {
      type = "comment";
      i = sql.indexOf("*/", i + 1) + 2;
      if (i === 1) invalid();
    } else {
      atom.lastIndex = start;
      atom.exec(sql);
      i = atom.lastIndex;
      type = c === "?"
        ? "placeholder"
        : /\s/.test(c)
        ? "space"
        : /\d/.test(c) || c === "." && i > start + 1
        ? "number"
        : /[\p{L}_$]/u.test(String.fromCodePoint(sql.codePointAt(start)))
        ? "word"
        : "operator";
    }
    tokens.push({ type, text: sql.slice(start, i), start, end: i });
    if (tokens.length > 600000) throw new RangeError("SQL");
  }
  return tokens;
}

export function placeholderOffsets(sql) {
  return scanMysql(sql).filter((t) => t.type === "placeholder").map((t) => t.start);
}
