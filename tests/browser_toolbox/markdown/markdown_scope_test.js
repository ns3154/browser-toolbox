// SPDX-License-Identifier: GPL-3.0-or-later
import { indexSnapshot, selectScope } from "../../../pages/tools/markdown/scope.js";

function assert(value, message) {
  if (!value) throw new Error(message);
}

function fixture(scope = "page") {
  return {
    version: 1,
    scope,
    assets: [],
    warnings: [],
    blocks: [
      { id: 1, parent: null, kind: "group", attrs: { role: "article" } },
      { id: 2, parent: 1, kind: "paragraph", run: [{ kind: "text", text: "正文" }] },
      { id: 3, parent: 1, kind: "group", attrs: { role: "group", ruleIds: "excluded" } },
      { id: 4, parent: 3, kind: "heading", level: 2, run: [{ kind: "text", text: "广告" }] },
      { id: 5, parent: 3, kind: "paragraph", run: [{ kind: "text", text: "排除内容" }] },
      { id: 6, parent: 1, kind: "paragraph", run: [{ kind: "text", text: "结尾" }] },
    ],
  };
}

Deno.test("自动范围在整页和正文回退时都应用模板排除", () => {
  const snapshot = fixture(), index = indexSnapshot(snapshot);
  const template = { excludeRuleIds: ["excluded"] };
  for (const kind of ["page", "article"]) {
    const result = selectScope(snapshot, index, { kind }, template);
    assert(
      [...result.selected].sort().join(",") === "1,2,6",
      `${kind} 未正确排除子树：${[...result.selected]}`,
    );
    assert(result.diff.some((item) => item.blockId === 4), `${kind} 未报告被移除的标题`);
    assert(
      kind !== "article" || result.warnings.some((warning) => warning.code === "NO_ARTICLE"),
      "正文不足时应报告回退",
    );
  }
});

Deno.test("模板排除不改变手选范围和选区", () => {
  const snapshot = fixture(), index = indexSnapshot(snapshot);
  const template = { excludeRuleIds: ["excluded"] };
  const region = selectScope(snapshot, index, { kind: "region", includeIds: [3] }, template);
  assert(region.selected.has(4) && region.selected.has(5), "手选区域不应应用模板排除");
  const selectedSnapshot = fixture("selection"), selectedIndex = indexSnapshot(selectedSnapshot);
  const selection = selectScope(selectedSnapshot, selectedIndex, { kind: "selection" }, template);
  assert(selection.selected.has(4) && selection.selected.has(5), "选区不应应用模板排除");
});
