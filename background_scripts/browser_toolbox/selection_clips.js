// SPDX-License-Identifier: GPL-3.0-or-later
// 每个已授权结果页拥有一份摘录。它独立于搜索代次，不引用来源文档、扫描端口或原始网址。
const MAX_PIECES = 100;
const MAX_NOTE_LENGTH = 2000;
const encoder = new TextEncoder();
const fail = (code) => Object.assign(new Error(code), { code });

export class SelectionClips {
  constructor() {
    this.id = crypto.randomUUID();
    this.version = 0;
    this.groups = [];
    this.preview = null;
  }

  // 只允许从已复核的选区、完整段落生成快照。来源和 Markdown 都不接受结果页自报。
  static piece(text, tab, fromSelection = false) {
    const quote = globalThis.BrowserToolboxSelectionQuote;
    if (
      typeof text !== "string" || !text.trim() || tab?.incognito !== false ||
      !Number.isInteger(tab.id)
    ) throw fail("INVALID_OPTIONS");
    const source = quote.cleanSource(tab.title, tab.url);
    if (!source.host) throw fail("SOURCE_CHANGED");
    const rendered = quote.create(text, source);
    if (!rendered.text) throw fail("LIMIT");
    return {
      id: crypto.randomUUID(),
      text,
      title: source.title,
      url: source.url,
      markdown: rendered.text,
      policyUrl: source.url || new URL(tab.url).origin + "/",
      redacted: source.url !== tab.url,
      tabId: tab.id,
      fromSelection,
    };
  }

  snapshot() {
    return {
      version: this.version,
      groups: this.groups.map((group) =>
        group.map(({ id, text, title, url }) => ({ id, text, title, url }))
      ),
    };
  }

  replace(groups) {
    if (this.preview?.inFlight) throw fail("BUSY");
    if (groups.flat().length > MAX_PIECES) throw fail("LIMIT");
    // 整批检查后才替换，超限或并发操作不会偷偷丢段落。
    this.render(groups);
    this.groups = groups;
    this.version++;
    this.preview = null;
    return this.snapshot();
  }

  add(pieces) {
    if (!pieces.length) throw fail("INVALID_OPTIONS");
    return this.replace([...this.groups, ...pieces.map((piece) => [piece])]);
  }

  edit({ version, clipId, command }) {
    if (version !== this.version) throw fail("SOURCE_CHANGED");
    const groups = [...this.groups];
    const index = groups.findIndex(([first]) => first.id === clipId);
    if (index < 0) throw fail("NOT_FOUND");
    if (command === "delete") groups.splice(index, 1);
    else if (command === "merge" && groups[index + 1]) {
      groups.splice(index, 2, [...groups[index], ...groups[index + 1]]);
    } else if (command === "split" && groups[index].length > 1) {
      groups.splice(index, 1, ...groups[index].map((piece) => [piece]));
    } else if (command === "up" || command === "down") {
      const target = index + (command === "up" ? -1 : 1);
      if (!groups[target]) throw fail("INVALID_OPTIONS");
      [groups[index], groups[target]] = [groups[target], groups[index]];
    } else throw fail("INVALID_OPTIONS");
    return this.replace(groups);
  }

  render(groups, notes = []) {
    const quote = globalThis.BrowserToolboxSelectionQuote;
    let index = 0, total = 0;
    const blocks = groups.map((group) => {
      const parts = [];
      let separator = "";
      for (const piece of group) {
        const note = notes[index++] ?? "";
        if (typeof note !== "string") throw fail("INVALID_OPTIONS");
        if (note.length > MAX_NOTE_LENGTH) throw fail("LIMIT");
        parts.push(separator, piece.markdown);
        // 无备注时合为一块引文。备注在原出处之后单独成段，不能算作网站说的话。
        if (note.trim()) {
          parts.push("\n\n", quote.escapeMarkdown(note).replace(/\r\n?|\n/g, "  \n"));
          separator = "\n\n";
        } else separator = "\n>\n";
      }
      const block = parts.join("");
      total += encoder.encode(block).byteLength;
      if (total > quote.MAX_OUTPUT_BYTES) throw fail("LIMIT");
      return block;
    });
    const markdown = blocks.join("\n\n---\n\n");
    if (encoder.encode(markdown).byteLength > quote.MAX_OUTPUT_BYTES) throw fail("LIMIT");
    return markdown;
  }

  prepare({ version, notes }) {
    if (this.preview?.inFlight) throw fail("BUSY");
    if (version !== this.version) throw fail("SOURCE_CHANGED");
    const parts = this.groups.flat();
    if (
      !parts.length || !Array.isArray(notes) || notes.length !== parts.length ||
      notes.some((note) => typeof note !== "string")
    ) throw fail("INVALID_OPTIONS");
    const markdown = this.render(this.groups, notes);
    this.preview = {
      id: crypto.randomUUID(),
      markdown,
      sourceOmitted: parts.some((piece) => !piece.url),
      inFlight: false,
      unknown: false,
    };
    return { previewId: this.preview.id, ...this.confirm({ version, previewId: this.preview.id }) };
  }

  confirm({ version, previewId }) {
    if (!this.preview || this.version !== version || this.preview.id !== previewId) {
      throw fail("SOURCE_CHANGED");
    }
    return { markdown: this.preview.markdown, sourceOmitted: this.preview.sourceOmitted };
  }

  dispose() {
    this.preview = null;
    this.groups = [];
    this.version++;
  }
}
