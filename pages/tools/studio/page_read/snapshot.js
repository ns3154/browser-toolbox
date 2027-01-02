// SPDX-License-Identifier: GPL-3.0-or-later
import { fail, indexSnapshot, selectScope } from "../../markdown/scope.js";

export const plain = (b) => (b.run ?? []).map((p) => p.text).join("").trim();
const publicUrl = (value) =>
  globalThis.BrowserToolboxMarkdownContract.publicUrl(value) &&
  /^https?:\/\//i.test(value) && !/[\s\\]/u.test(value);

function section(blocks, id) {
  const start = blocks.findIndex((b) => b.id === id && b.kind === "heading");
  if (start < 0) fail("SOURCE_CHANGED");
  let end = start + 1;
  while (
    end < blocks.length &&
    !(blocks[end].kind === "heading" && blocks[end].level <= blocks[start].level)
  ) end++;
  return blocks.slice(start, end);
}

// 重新建立父子关系和附件集合。不得把范围外的父段、其他图片或警告详情附在快照中。
function limited(blocks, assets) {
  const parents = new Set(), used = new Set();
  const collect = (run) =>
    run?.forEach((part) => {
      if (part.assetId) used.add(part.assetId);
    });
  const result = blocks.map((b) => {
    collect(b.run);
    b.rows?.forEach((row) => row.forEach((cell) => collect(cell.run)));
    const parent = parents.has(b.parent) ? b.parent : null;
    parents.add(b.id);
    return { ...b, parent };
  });
  return {
    version: 1,
    scope: "selection",
    blocks: result,
    assets: assets.filter((a) => used.has(a.id)).map((a) => ({
      id: a.id,
      kind: a.kind,
      label: a.label,
      access: "blocked",
      ...(publicUrl(a.publicHref) ? { publicHref: a.publicHref } : {}),
    })),
    warnings: [],
  };
}

export function readDocument(input, scope, binding = {}) {
  const snapshot = structuredClone(input);
  const index = indexSnapshot(snapshot);
  if (
    !["page", "chapter", "selection"].includes(scope) ||
    (scope === "page") !== (snapshot.scope === "page")
  ) fail("INVALID_SCOPE");
  const whole = scope === "page", chapter = scope === "chapter";
  let blocks = index.blocks;
  const reading = scope === "selection" ? {} : binding.reading ?? {};
  let uncertain = !!reading.folded || snapshot.warnings.length > 0 || binding.complete === false;
  if (chapter) {
    if (!blocks.length || !plain(blocks[0])) fail("INVALID_SCOPE");
    blocks = section(blocks, blocks[0].id);
  } else if (whole) {
    const article = selectScope(snapshot, index, { kind: "article" });
    uncertain ||= article.warnings.length > 0;
    const ignored = new Set();
    blocks = article.blocks.filter((b) => {
      if (ignored.has(b.parent) || ["nav", "aside", "footer"].includes(b.attrs?.role)) {
        ignored.add(b.id);
        return false;
      }
      return true;
    });
  }
  if (
    !blocks.some((b) =>
      b.text?.trim() || plain(b) || b.rows?.length || b.run?.some((p) => p.kind === "image")
    )
  ) fail("EMPTY_INPUT");
  const data = limited(blocks, snapshot.assets);
  const label = whole ? snapshot.title : chapter ? binding.chapterTitle : "";
  const title = typeof label === "string"
    ? label.slice(0, 4096).replace(/[\r\n\u2028\u2029]+/gu, " ")
    : "";
  const href = whole ? snapshot.source : chapter ? binding.chapterUrl : null;
  const url = publicUrl(href) ? href : "";
  const headings = data.blocks.filter((b) => b.kind === "heading" && plain(b));
  const metadata = new Set();
  const byline = [reading.author, reading.date].filter((v) =>
    typeof v === "string" && v.trim() && v.length <= 256
  );
  const anchors = new Map();
  if (whole && url) {
    for (const b of headings) {
      const link = reading.anchors?.[b.id];
      if (
        publicUrl(link) && new URL(link).hash && link.split("#")[0] === url.split("#")[0]
      ) anchors.set(b.id, link);
    }
  }
  if (whole) {
    for (const b of data.blocks) {
      if (b.kind === "group" || b.kind === "heading" && b.level === 1) continue;
      if (
        b.kind !== "paragraph" ||
        !/^((作者|署名|著者|作者名|author|autor)\s*[:：]|by\s|更新于|更新於|更新日|发布于|發佈於|updated\b|published\b|actualizado\b|\d{4}[-年/]\d{1,2}[-月/]\d{1,2}$)/iu
          .test(plain(b)) ||
        plain(b).length > 150 || b.run.some((p) => p.assetId)
      ) break;
      metadata.add(b.id);
    }
  }
  return {
    data,
    title,
    url,
    byline,
    anchors,
    metadata,
    headings,
    scope,
    uncertain,
    sourceId: binding.sourceId,
    full: whole && binding.fullPage === true && binding.complete === true && !uncertain,
  };
}

export function crop(doc, mode, { id, text, sourceLabel }) {
  if (mode === "selected") {
    if (!text?.trim()) fail("SELECTION_LOST");
    const data = limited([{
      id: 1,
      parent: null,
      kind: "paragraph",
      run: [{ kind: "text", text }],
    }], []);
    indexSnapshot(data);
    return data;
  }
  if (mode === "full" && !doc.full) fail("RESTRICTED_PAGE");
  if (mode !== "chapter" && mode !== "full") fail("INVALID_SCOPE");
  if (mode === "chapter" && doc.scope === "selection") fail("RESTRICTED_PAGE");
  const { blocks, assets } = doc.data;
  const part = mode === "chapter" ? section(blocks, id) : blocks;
  const result = limited(part, assets);
  // public 只描述可直接写入正文的公开地址，受限工作台不创建下载目标。
  // 仅对已核验同源 HTTPS 图文引用放行；跨站仍由原转换器筛选。
  if (doc.url) {
    for (const asset of result.assets) {
      if (asset.kind !== "image" || !asset.publicHref) continue;
      const u = new URL(asset.publicHref);
      if (
        u.protocol === "https:" && u.origin === new URL(doc.url).origin &&
        u.hostname.includes(".") &&
        !/(?:^|\.)(?:localhost|local|internal|lan|home|invalid|example|\d+)$/i.test(u.hostname) &&
        !u.port && !u.hash
      ) asset.access = "public";
    }
  }
  const additions = [];
  const ids = new Set(part.map((b) => b.id));
  let next = 1;
  function add(kind, run) {
    while (ids.has(next)) next++;
    additions.push({
      kind,
      run,
      id: next++,
      parent: null,
      ...(kind === "heading" ? { level: 1 } : {}),
    });
  }
  const first = part.find((b) => b.kind !== "group");
  const hasTitle = first?.kind === "heading" && (mode === "chapter" || plain(first) === doc.title);
  if (mode === "full" && doc.title && !hasTitle) {
    add("heading", [{ kind: "text", text: doc.title }]);
  }
  // 章节授权的锚点只属于根标题。禁止将它用于子标题，禁止推导新锚点。
  if (doc.url && (doc.scope === "page" || id === blocks[0].id)) {
    const href = doc.scope === "page"
      ? ((mode === "chapter" ? doc.anchors.get(id) : null) ?? doc.url.split("#")[0])
      : doc.url;
    add("paragraph", [{ kind: "text", text: sourceLabel }, {
      kind: "link",
      text: doc.title || href,
      href,
    }]);
  }
  if (mode === "full") {
    for (const label of doc.byline) {
      if (!blocks.some((b) => doc.metadata.has(b.id) && plain(b).includes(label))) {
        add("paragraph", [{ kind: "text", text: label }]);
      }
    }
  }
  const position = hasTitle ? part.indexOf(first) + 1 : 0;
  if (hasTitle) {
    for (const addition of additions) addition.parent = result.blocks[position - 1].parent;
  }
  result.blocks.splice(position, 0, ...additions);
  indexSnapshot(result);
  return structuredClone(result);
}
