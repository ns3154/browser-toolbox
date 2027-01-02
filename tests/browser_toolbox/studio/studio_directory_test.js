// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/tool_catalog.js";
import "../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../lib/browser_toolbox/shared/popup_blocks.js";
import "../../../pages/tools/tool_loader.js";
import { factories, styles } from "../../../pages/tools/studio/shared/modules.js";
import { INPUT_BYTES } from "../../../pages/tools/studio/shared/limits.js";

const registry = BrowserToolboxToolRegistry;
const catalog = BrowserToolboxToolCatalog;
// 独立抄录 00 画面列序，禁止从注册表或组件反推预期。
const expected = [
  ["markdown.edit", "code.format", "text.batch", "regex.test", "cron.expression"],
  [
    "link.extract",
    "page.read",
    "page.outline",
    "page.markdown",
    "page:tables",
    "page:images",
    "page:highlight",
  ],
  ["json.format", "json.diff", "json.extract", "json.entity", "table.compare", "table.convert"],
  ["page.capture", "color.pick", "image.compress", "image.ocr", "qr.code"],
  ["url.parse", "curl.convert", "log.view", "sql.restore", "data.mask"],
  [
    "codec.transform",
    "config.convert",
    "text.diff",
    "time.convert",
    "id.generate",
    "password.generate",
  ],
];
const toolIds = expected.flat().filter((id) => !id.startsWith("page:"));

Deno.test("00 目录六组逐项有序，31 个工具、34 个入口和 40 个积木严格对齐", () => {
  assert.deepEqual(catalog.entries.map((group) => group.ids), expected);
  assert.deepEqual(catalog.entries.map((group) => group.ids.length), [5, 7, 6, 5, 5, 6]);
  assert.equal(new Set(expected.flat()).size, 34);
  assert.equal(registry.TOOL_IDS.length, 31);
  assert.equal(BrowserToolboxPopupBlocks.CATALOG.length, 40);
  const blocks = BrowserToolboxPopupBlocks.CATALOG.filter((block) => block.kind === "tool");
  for (
    const ids of [
      registry.TOOL_IDS,
      Object.keys(BrowserToolboxToolLoader.LOADERS),
      blocks.map((b) => b.toolId),
    ]
  ) {
    assert.deepEqual([...ids].sort(), [...toolIds].sort());
  }
  assert.deepEqual(Object.keys(factories), registry.STUDIO_IDS);
  assert.deepEqual(Object.keys(styles), registry.STUDIO_IDS);
  const source = Deno.readTextFileSync("pages/tools/studio/shared/modules.js");
  for (const [n, id] of registry.STUDIO_IDS.entries()) {
    const folder = String(n + 1).padStart(2, "0");
    assert.equal(styles[id], "studio/" + folder + "/style.css");
    assert.ok(
      source.split("\n").some((line) =>
        line.includes('"' + id + '"') &&
        line.includes('import("../' + folder + '/index.js")')
      ),
    );
    const tool = registry.get(id);
    assert.equal(tool.maxInputBytes, INPUT_BYTES[id] ?? 0);
    assert.equal(typeof BrowserToolboxToolLoader.load(id).mount, "function");
    if (!registry.isActive(id)) continue;
    const path = "pages/tools/studio/" + String(n + 1).padStart(2, "0");
    assert.match(
      Deno.readTextFileSync(path + "/index.js"),
      /export\s+(?:async\s+)?function\s+mount\s*\(/,
    );
    assert.ok(Deno.readTextFileSync(path + "/style.css").trim().length);
  }
});

Deno.test("工作台只显示可用工具与三种动作，筛选与 SQL 相关项不派发，销毁后释放目录", () => {
  const { window } = new JSDOM("<main></main>");
  const controller = new AbortController();
  const root = window.document.querySelector("main");
  const opened = [];
  const ids = () =>
    [...root.querySelectorAll("[data-catalog-id]")].map((node) => node.dataset.catalogId);
  const enabled = (id) => id.startsWith("page:") || registry.isActive(id);
  try {
    const mounted = catalog.mount(root, {
      onOpen: (id) => opened.push(id),
      signal: controller.signal,
      localize: (key) => key,
      mode: "workbench",
    });
    assert.deepEqual(ids(), expected.flat().filter(enabled));
    root.querySelector('[data-filter="catalogActions"]').click();
    assert.deepEqual(ids(), ["page:tables", "page:images", "page:highlight"]);
    for (const button of root.querySelectorAll(".bt-catalog-open")) button.click();
    assert.deepEqual(opened, ["page:tables", "page:images", "page:highlight"]);
    root.querySelector('[data-filter="catalogNew"]').click();
    assert.deepEqual(
      ids(),
      expected.flat().filter((id) => enabled(id) && registry.STUDIO_IDS.includes(id)),
    );
    root.querySelector('[data-filter="catalogAll"]').click();
    const input = root.querySelector("input");
    for (
      const [key, count] of [["catalogAll", ids().length], [
        "catalogNew",
        registry.STUDIO_IDS.filter(enabled).length,
      ], ["catalogActions", 3]]
    ) {
      assert.equal(
        root.querySelector('[data-filter="' + key + '"]').textContent,
        key + " " + count,
      );
    }
    input.value = "not-a-tool-8654";
    input.dispatchEvent(new window.Event("input"));
    assert.deepEqual(ids(), []);
    assert.equal(root.querySelector(".bt-catalog-summary").textContent, "toolCatalogNoResults");
    input.value = "";
    mounted.refresh();
    assert.deepEqual(ids(), expected.flat().filter(enabled));
    input.value = "  SQL ";
    input.dispatchEvent(new window.Event("input"));
    assert.deepEqual(ids(), [
      ...["sql.restore", "code.format", "text.batch"].filter(enabled),
      "table.convert",
    ]);
    const extra = root.querySelector("details");
    assert.ok(!extra.open);
    extra.querySelector("summary").click();
    assert.ok(extra.open);
    extra.querySelector(".bt-catalog-open").click();
    assert.equal(opened.at(-1), "table.convert");
    controller.abort();
    assert.equal(root.childElementCount, 0);
  } finally {
    window.close();
  }
});
