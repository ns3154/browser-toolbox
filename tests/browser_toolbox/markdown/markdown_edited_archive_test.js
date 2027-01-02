// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import {
  createEditedDraftTracker,
  markPreviewImages,
  prepareEditedDocument,
} from "../../../pages/tools/markdown/edited_archive.js";
import { renderParts } from "../../../pages/tools/markdown/serialize.js";
import { buildArchive } from "../../../pages/tools/markdown/archive.js";

const asset = (id, href = "https://cdn.example.com/one.png", access = "public") => ({
  type: "asset",
  id,
  kind: "image",
  label: "示意图",
  access,
  href,
  locale: "zh_CN",
});
function documentFor(parts, ids, itemId = 1) {
  const result = { parts, markdown: renderParts(parts), usedAssetIds: ids };
  return {
    itemId,
    snapshot: {
      assets: ids.map((id) => ({ id, kind: "image", access: "public", label: "示意图" })),
    },
    targets: [],
    result,
  };
}
function change(tracker, value, start, end, inputType, insertion = "") {
  tracker.beforeInput({ start, end, inputType, value });
  const next = value.slice(0, start) + insertion + value.slice(end);
  tracker.input(next);
  return next;
}

Deno.test("编辑附件周围文字保留原授权及相对路径，代码和普通链接不被替换", () => {
  const original = asset(1);
  const doc = documentFor([
    "# 文档\n",
    original,
    "\n代码 `https://cdn.example.com/one.png`\n[普通链接](https://cdn.example.com/one.png)\n",
  ], [1]);
  const tracker = createEditedDraftTracker(doc.result, doc.itemId);
  let draft = change(tracker, doc.result.markdown, 0, 0, "insertText", "编辑过的引言\n");
  draft = change(tracker, draft, draft.length, draft.length, "insertText", "补充说明\n");
  const prepared = prepareEditedDocument(
    { ...doc, draft, draftProvenance: tracker.snapshot() },
    "zh_CN",
  );
  assert.deepEqual(prepared.result.usedAssetIds, [1]);
  assert.deepEqual(prepared.editedArchive, { images: 0, html: 0, invalidated: 0 });
  const output = renderParts(prepared.result.parts, {
    1: { status: "saved", path: "./assets/img-0001.png" },
  });
  assert.ok(output.includes("![示意图](./assets/img-0001.png)"));
  assert.ok(output.includes("代码 `https://cdn.example.com/one.png`"));
  assert.ok(output.includes("[普通链接](https://cdn.example.com/one.png)"));
  assert.ok(output.startsWith("编辑过的引言"));
});

Deno.test("相同的手写图片不占用原图位置，预览标记只绑定已验证锚点", () => {
  const original = asset(1);
  const doc = documentFor(["引言\n", original, "\n结束"], [1]);
  const tracker = createEditedDraftTracker(doc.result, doc.itemId);
  const handwritten = renderParts([original]);
  const draft = change(tracker, doc.result.markdown, 0, 0, "insertText", `${handwritten}\n`);
  const prepared = prepareEditedDocument({ ...doc, draft, draftProvenance: tracker.snapshot() });
  const marked = markPreviewImages(prepared, new Map([[1, "blob:https://extension.test/one"]]));
  const matches = [...marked.text.matchAll(/!\[\]\((BTBPREVIEW[0-9a-f]{32}X\d+Z)\)/g)];
  assert.equal(matches.length, 1);
  assert.ok(marked.text.startsWith(`${handwritten}\n引言\n`));
  assert.deepEqual(marked.resolveImage(matches[0][0]), {
    src: "blob:https://extension.test/one",
    alt: "示意图",
  });
  assert.equal(marked.resolveImage(handwritten), null);
  assert.equal(marked.hasMarker(marked.text), true);
  assert.equal(marked.hasMarker(draft), false);
  assert.equal(prepared.draft, draft);
  assert.deepEqual(prepared.result.usedAssetIds, [1]);
  assert.throws(() => markPreviewImages({ ...prepared }, new Map()), /INVALID_PREVIEW_SOURCE/);
});

Deno.test("预览标记保留外链嵌套，不改未加载、失效或代码里的图片", () => {
  const original = asset(1);
  const doc = documentFor([original], [1]);
  const tracker = createEditedDraftTracker(doc.result, doc.itemId);
  let draft = change(tracker, doc.result.markdown, 0, 0, "insertText", "[");
  draft = change(
    tracker,
    draft,
    draft.length,
    draft.length,
    "insertText",
    "](https://example.com)",
  );
  const prepared = prepareEditedDocument({ ...doc, draft, draftProvenance: tracker.snapshot() });
  const marked = markPreviewImages(prepared, new Map([[1, "blob:one"]]));
  assert.match(marked.text, /^\[!\[\]\(BTBPREVIEW[0-9a-f]{32}X0Z\)\]\(https:\/\/example\.com\)$/);
  const token = marked.text.slice(1, marked.text.indexOf(")") + 1);
  assert.equal(marked.resolveImage(token)?.src, "blob:one");
  assert.equal(markPreviewImages(prepared, new Map()).text, draft);
  assert.equal(markPreviewImages(prepared, new Map([[1, "https://example.com/a"]])).text, draft);

  for (const [prefix, suffix] of [["`", "`"], ["\\", ""], ['<span title="', '">']]) {
    const invalidated = createEditedDraftTracker(doc.result, doc.itemId);
    let value = change(invalidated, doc.result.markdown, 0, 0, "insertText", prefix);
    value = change(invalidated, value, value.length, value.length, "insertText", suffix);
    const hidden = prepareEditedDocument({
      ...doc,
      draft: value,
      draftProvenance: invalidated.snapshot(),
    });
    assert.equal(markPreviewImages(hidden, new Map([[1, "blob:one"]])).text, value, value);
  }
});

Deno.test("预览标记避开草稿中已有的前缀", () => {
  const doc = documentFor([`BTBPREVIEW${"0".repeat(32)}X\n`, asset(1)], [1]);
  const tracker = createEditedDraftTracker(doc.result, doc.itemId);
  const prepared = prepareEditedDocument({
    ...doc,
    draft: doc.result.markdown,
    draftProvenance: tracker.snapshot(),
  });
  let calls = 0;
  Object.defineProperty(crypto, "getRandomValues", {
    configurable: true,
    value: (values) => values.fill(calls++),
  });
  try {
    assert.equal(markPreviewImages(prepared, new Map()).text, doc.result.markdown);
    assert.equal(calls, 0);
    const marked = markPreviewImages(prepared, new Map([[1, "blob:one"]]));
    assert.equal(calls, 2);
    assert.ok(marked.text.includes(`![](BTBPREVIEW${"00000001".repeat(4)}X0Z)`));
    assert.equal(marked.hasMarker(doc.result.markdown), false);
  } finally {
    delete crypto.getRandomValues;
  }
});

Deno.test("删除后手写同样的图片、改变目标、撤销或缺失编辑凭据都不能恢复授权", () => {
  const doc = documentFor(["之前\n", asset(1), "\n之后"], [1]);
  const snippet = renderParts([asset(1)]);
  const tracker = createEditedDraftTracker(doc.result, 1);
  const start = doc.result.markdown.indexOf(snippet);
  let draft = change(
    tracker,
    doc.result.markdown,
    start,
    start + snippet.length,
    "deleteContentBackward",
  );
  draft = change(tracker, draft, start, start, "insertText", snippet);
  const prepared = prepareEditedDocument(
    { ...doc, draft, draftProvenance: tracker.snapshot() },
    "zh_CN",
  );
  assert.deepEqual(prepared.result.usedAssetIds, []);
  assert.equal(prepared.editedArchive.images, 1);
  assert.match(renderParts(prepared.result.parts), /图片未归档/);
  assert.ok(renderParts(prepared.result.parts).includes(`\\![示意图](`));

  const changed = createEditedDraftTracker(doc.result, 1);
  const position = doc.result.markdown.indexOf("one.png");
  const changedDraft = change(
    changed,
    doc.result.markdown,
    position,
    position + 7,
    "insertText",
    "two.png",
  );
  assert.deepEqual(
    prepareEditedDocument({ ...doc, draft: changedDraft, draftProvenance: changed.snapshot() })
      .result.usedAssetIds,
    [],
  );
  const unknown = createEditedDraftTracker(doc.result, 1);
  unknown.beforeInput({ start: 0, end: 0, inputType: "historyUndo", value: doc.result.markdown });
  unknown.input(doc.result.markdown + "x");
  assert.deepEqual(
    prepareEditedDocument({
      ...doc,
      draft: doc.result.markdown + "x",
      draftProvenance: unknown.snapshot(),
    }).result.usedAssetIds,
    [],
  );
  assert.deepEqual(
    prepareEditedDocument({ ...doc, draft: doc.result.markdown }).result.usedAssetIds,
    [],
  );
});

Deno.test("相同的临时签名占位只保留未被删除的原始编号，跨页凭据不能复用", () => {
  const first = asset(1, "", "temporary"), second = asset(2, "", "temporary");
  const doc = documentFor([first, "\n", second], [1, 2], 42);
  const tracker = createEditedDraftTracker(doc.result, 42);
  const snippet = renderParts([first]);
  const draft = change(tracker, doc.result.markdown, 0, snippet.length, "deleteContentBackward");
  const provenance = tracker.snapshot();
  assert.deepEqual(
    prepareEditedDocument({ ...doc, draft, draftProvenance: provenance }).result.usedAssetIds,
    [2],
  );
  assert.deepEqual(
    prepareEditedDocument({ ...doc, itemId: 43, draft, draftProvenance: provenance }).result
      .usedAssetIds,
    [],
  );
});

Deno.test("手写图片、引用式图片及 HTML 禁止自动加载；代码、普通链接和空白草稿保留", () => {
  const doc = documentFor([], []);
  const draft =
    '![新图](https://other.example.com/secret.png)\n![引用][photo]\n[photo]: https://other.example.com/photo.png\n普通 [链接](https://other.example.com/page)\n`![代码](https://other.example.com/code)`\n\n```md\n![围栏](https://other.example.com/fenced)\n```\n\n    ![缩进](https://other.example.com/indent)\n\n<img src="https://other.example.com/html.png">\n';
  const prepared = prepareEditedDocument({ ...doc, draft }, "zh_CN");
  const result = renderParts(prepared.result.parts);
  assert.equal(prepared.editedArchive.images, 2);
  assert.equal(prepared.editedArchive.html, 1);
  assert.ok(result.includes("[图片未归档] \\![新图]"));
  assert.ok(result.includes("[图片未归档] \\![引用][photo]"));
  assert.ok(result.includes("[链接](https://other.example.com/page)"));
  assert.ok(result.includes("`![代码](https://other.example.com/code)`"));
  assert.ok(result.includes("```md\n![围栏](https://other.example.com/fenced)\n```"));
  assert.ok(result.includes("    ![缩进](https://other.example.com/indent)"));
  assert.ok(result.includes("&lt;img src="));
  const archive = buildArchive({
    docs: [{
      itemId: 1,
      title: "手写",
      parts: prepared.result.parts,
      usedAssetIds: [],
      editedArchive: prepared.editedArchive,
    }],
    results: [],
  });
  assert.equal(archive.manifest.complete, false);
  assert.equal(archive.manifest.documents[0].unarchivedImages, 2);
  const empty = prepareEditedDocument({ ...doc, draft: "" });
  assert.equal(renderParts(empty.result.parts), "");
  assert.equal(
    buildArchive({
      docs: [{
        itemId: 1,
        title: "空白",
        parts: empty.result.parts,
        usedAssetIds: [],
        editedArchive: empty.editedArchive,
      }],
      results: [],
    }).manifest.complete,
    true,
  );
});

Deno.test("链接目标内的反引号不会把后续真实图片误认成代码", () => {
  const doc = documentFor([], []);
  const draft =
    "[普通](<https://example.com/`unclosed>) ![新图](https://other.example.com/a.png) `";
  const prepared = prepareEditedDocument({ ...doc, draft });
  const output = renderParts(prepared.result.parts);
  assert.equal(prepared.editedArchive.images, 1);
  assert.ok(output.includes("[普通](<https://example.com/`unclosed>)"));
  assert.ok(output.includes("\\![新图](https://other.example.com/a.png)"));
});

Deno.test("原附件被转义或放入 HTML 属性时不再授权", () => {
  const doc = documentFor(["前", asset(1), "后"], [1]);
  const original = renderParts([asset(1)]);
  const start = doc.result.markdown.indexOf(original);
  const escapedTracker = createEditedDraftTracker(doc.result, 1);
  const escapedDraft = change(
    escapedTracker,
    doc.result.markdown,
    start,
    start,
    "insertText",
    "\\",
  );
  const escapedDoc = prepareEditedDocument({
    ...doc,
    draft: escapedDraft,
    draftProvenance: escapedTracker.snapshot(),
  });
  assert.deepEqual(escapedDoc.result.usedAssetIds, []);
  assert.equal(escapedDoc.editedArchive.invalidated, 1);

  const htmlTracker = createEditedDraftTracker(doc.result, 1);
  const prefix = '<span title="';
  let htmlDraft = change(htmlTracker, doc.result.markdown, start, start, "insertText", prefix);
  const end = start + prefix.length + original.length;
  htmlDraft = change(htmlTracker, htmlDraft, end, end, "insertText", '">');
  const htmlDoc = prepareEditedDocument({
    ...doc,
    draft: htmlDraft,
    draftProvenance: htmlTracker.snapshot(),
  });
  assert.deepEqual(htmlDoc.result.usedAssetIds, []);
  assert.equal(htmlDoc.editedArchive.images, 1);
  assert.ok(renderParts(htmlDoc.result.parts).includes("&lt;span"));
});

Deno.test("假的链接目标不会隐藏后续新图片", () => {
  const doc = documentFor([], []);
  const draft = "普通文字 ](伪目标 ![新图](https://other.example.com/a.png))";
  const prepared = prepareEditedDocument({ ...doc, draft });
  assert.equal(prepared.editedArchive.images, 1);
  assert.ok(renderParts(prepared.result.parts).includes("\\![新图]"));
});

Deno.test("普通链接目标里的图片字样保留，失效链接里的真实图片仍阻止", () => {
  const doc = documentFor([], []);
  const draft =
    "[普通](https://example.com/path/![literal])\n[失效](address ![新图](https://other.example.com/a.png))";
  const prepared = prepareEditedDocument({ ...doc, draft });
  const output = renderParts(prepared.result.parts);
  assert.ok(output.includes("[普通](https://example.com/path/![literal])"));
  assert.ok(output.includes("\\![新图]"));
  assert.equal(prepared.editedArchive.images, 1);
});

Deno.test("标题与下一段之间的反引号不能隐藏需要阻止的新图片", () => {
  const doc = documentFor([], []);
  const draft = "# 标题 `\n![新图](https://other.example.com/a.png)\n尾 `";
  const prepared = prepareEditedDocument({ ...doc, draft });
  assert.equal(prepared.editedArchive.images, 1);
  assert.ok(renderParts(prepared.result.parts).includes("\\![新图]"));
});

Deno.test("短 Setext 标题及不同换行符都不会掩盖图片", () => {
  const doc = documentFor([], []);
  for (const newline of ["\n", "\r", "\r\n"]) {
    for (const underline of ["=", "-", "--"]) {
      const draft = [`标题 \``, underline, "![图片](https://example.com/a.png)", "尾 `"].join(
        newline,
      );
      const prepared = prepareEditedDocument({ ...doc, draft });
      assert.equal(prepared.editedArchive.images, 1, JSON.stringify({ newline, underline }));
      assert.ok(renderParts(prepared.result.parts).includes("\\![图片]"));
    }
  }
});

Deno.test("确认属于同一普通段落的跨行行内代码保持原文", () => {
  const doc = documentFor([], []);
  const draft = "代码 `开头\n![示例](https://other.example.com/a.png)\n结尾` 完成";
  const prepared = prepareEditedDocument({ ...doc, draft });
  assert.equal(prepared.editedArchive.images, 0);
  assert.equal(renderParts(prepared.result.parts), draft);
});

Deno.test("表格单元格各自处理反引号，真实图片不会被其他单元格的反引号隐藏", () => {
  const doc = documentFor([], []);
  const draft =
    "name | note\n--- | ---\nfirst ` | ![同一行](https://example.com/a.png) | end `\nfirst ` | foo\n![下一行](https://example.com/b.png) | bar\nlast ` | baz\n`![代码](https://example.com/code)` | text";
  const prepared = prepareEditedDocument({ ...doc, draft });
  const output = renderParts(prepared.result.parts);
  assert.equal(prepared.editedArchive.images, 2);
  assert.ok(output.includes("\\![同一行]"));
  assert.ok(output.includes("\\![下一行]"));
  assert.ok(output.includes("`![代码](https://example.com/code)`"));
});

Deno.test("短表格分隔线仍保守隔离单元格", () => {
  const doc = documentFor([], []);
  const draft = "a | b\n- | -\nfirst ` | ![图片](https://example.com/a.png) | end `";
  const prepared = prepareEditedDocument({ ...doc, draft });
  assert.equal(prepared.editedArchive.images, 1);
  assert.ok(renderParts(prepared.result.parts).includes("\\![图片]"));
});

Deno.test("列表续行的围栏不把退出列表后的图片误认成代码", () => {
  const doc = documentFor([], []);
  const draft = "- 项目\n  ```\n![正文](https://example.com/a.png)\n  ```";
  const prepared = prepareEditedDocument({ ...doc, draft });
  assert.equal(prepared.editedArchive.images, 1);
  assert.ok(renderParts(prepared.result.parts).includes("\\![正文]"));
});

Deno.test("列表与引用里的代码示例保持原文，列表正文里的图片仍被阻止", () => {
  const doc = documentFor([], []);
  const draft =
    "- 项目\n\n      ![缩进代码](https://example.com/code)\n\n  ![列表正文](https://example.com/live)\n\n> ```md\n> ![引用代码](https://example.com/quote)\n> ```\n";
  const prepared = prepareEditedDocument({ ...doc, draft });
  const output = renderParts(prepared.result.parts);
  assert.equal(prepared.editedArchive.images, 1);
  assert.ok(output.includes("      ![缩进代码](https://example.com/code)"));
  assert.ok(output.includes("\\![列表正文](https://example.com/live)"));
  assert.ok(output.includes("> ![引用代码](https://example.com/quote)"));
});

Deno.test("制表符缩进代码保持原文，后续段落图片仍被阻止", () => {
  const doc = documentFor([], []);
  const draft = "\t示例 `\n\n![正文](https://example.com/a.png)\n尾 `";
  const prepared = prepareEditedDocument({ ...doc, draft });
  const output = renderParts(prepared.result.parts);
  assert.ok(output.startsWith("\t示例 `"));
  assert.equal(prepared.editedArchive.images, 1);
  assert.ok(output.includes("\\![正文]"));
});

Deno.test("列表续行中的制表符缩进不会误把正文图片当作代码", () => {
  const doc = documentFor([], []);
  for (const marker of ["- ", "-\t"]) {
    const draft = `${marker}项目\n\n\t![正文](https://example.com/a.png)`;
    const prepared = prepareEditedDocument({ ...doc, draft });
    assert.equal(prepared.editedArchive.images, 1);
    assert.ok(renderParts(prepared.result.parts).includes("\\![正文]"));
  }
});

Deno.test("编辑后的 ZIP 独立解压包含当前草稿与已保存附件，失败项不产生悬空或远程图片", async () => {
  const doc = documentFor(["原稿旧内容\n", asset(1), "\n保留正文\n"], [1]);
  const tracker = createEditedDraftTracker(doc.result, 1);
  const index = doc.result.markdown.indexOf("旧内容");
  const draft = change(tracker, doc.result.markdown, index, index + 3, "insertText", "新内容");
  const prepared = prepareEditedDocument(
    { ...doc, draft, draftProvenance: tracker.snapshot() },
    "zh_CN",
  );
  const bytes = new TextEncoder().encode("synthetic image bytes");
  const sha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const payload = {
    docs: [{
      itemId: 1,
      title: "编辑后",
      parts: prepared.result.parts,
      usedAssetIds: prepared.result.usedAssetIds,
      editedArchive: prepared.editedArchive,
    }],
    results: [{
      itemId: 1,
      id: 1,
      state: "saved",
      bytes,
      sha256,
      mime: "image/png",
      extension: "png",
    }],
  };
  const complete = buildArchive(payload);
  const partial = buildArchive({
    ...payload,
    results: [{ itemId: 1, id: 1, state: "missing", reason: "HTTP_403" }],
  });
  const temp = await Deno.makeTempDir();
  try {
    for (const [name, archive] of [["saved", complete], ["missing", partial]]) {
      await Deno.writeFile(
        `${temp}/${name}.zip`,
        new Uint8Array(await new Blob(archive.chunks).arrayBuffer()),
      );
    }
    const python =
      `import json,pathlib,re,sys,zipfile\nroot=pathlib.Path(sys.argv[1])\nfor name in ('saved','missing'):\n with zipfile.ZipFile(root/(name+'.zip')) as z:\n  assert z.testzip() is None\n  md=z.read('编辑后.md').decode(); manifest=json.loads(z.read('manifest.json'))\n  assert '新内容' in md and '旧内容' not in md\n  assert manifest['complete']==(name=='saved')\n  if name=='saved':\n   match=re.search(r'!\\[[^]]*\\]\\((\\./assets/[^)]+)\\)',md); assert match; assert z.read(match.group(1)[2:])==b'synthetic image bytes'\n  else:\n   assert not re.search(r'!\\[[^]]*\\]\\(',md); assert not any(n.startswith('assets/') for n in z.namelist())`;
    const run = await new Deno.Command("python3", {
      args: ["-c", python, temp],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(run.code, 0, new TextDecoder().decode(run.stderr));
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});
