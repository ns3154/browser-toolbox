// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../pages/tools/tool_runtime.js";
import "../../../pages/tools/json_tool.js";
import "../../../pages/tools/tool_loader.js";

const { mountJson } = await import("../../../pages/tools/json_workspace.js");
const tool = globalThis.BrowserToolboxJsonTool;
const treeStatistics = [
  "nodes",
  "strings",
  "numbers",
  "booleans",
  "nulls",
  "unsafeNumbers",
  "stringCharacters",
  "objects",
  "arrays",
  "keys",
  "duplicateKeys",
  "maxDepth",
  "rootType",
];

function assertTreeStatistics(actual, expected) {
  for (const name of treeStatistics) {
    assert.equal(actual[name], expected[name], `展开后 ${name} 应与直接输入一致`);
  }
}

function assertOriginalInputMetadata(actual, original, input) {
  assert.equal(actual.bytes, new TextEncoder().encode(input).length);
  assert.equal(actual.characters, Array.from(input).length);
  assert.equal(actual.normalizedInput, original.normalizedInput);
  // 原始位置属于输入文本，展开后不能冒充展开结果中的字符偏移。
  assert.deepEqual(actual.duplicateKeyPositions, original.duplicateKeyPositions);
}

Deno.test("JSON 顶层转义展开后，树统计与直接输入一致", () => {
  const inner = '{"id":9007199254740993,"\\u0069d":2,"info":{"ok":true,"item":[null,"汉😀"]}}';
  const input = JSON.stringify(inner);
  const original = tool.run(input);
  const expanded = tool.run(input, { expandEscaped: true });
  const direct = tool.run(expanded.output, { operation: "validate" });

  assert.equal(expanded.root.kind, "object");
  assert.equal(expanded.metadata.duplicateKeys, 1);
  assert.equal(expanded.metadata.maxDepth, 3);
  assert.equal(expanded.metadata.unsafeNumbers, 1);
  assert.ok(expanded.output.includes("9007199254740993"));
  assert.equal(direct.metadata.valid, true);
  assertTreeStatistics(expanded.metadata, direct.metadata);
  assertOriginalInputMetadata(expanded.metadata, original.metadata, input);
});

Deno.test("JSON 多层和数组中的转义展开会合并重复键统计并保留原文属性", () => {
  const nested = '[{"same":1,"same":2},{"child":"{\\"x\\":3,\\"x\\":4}"}]';
  const input = `{outer:1,outer:2,payload:${
    JSON.stringify(nested)
  },note:'汉😀',bad:'{"broken":}',}`;
  const original = tool.run(input);
  const expanded = tool.run(input, { expandEscaped: true });
  const direct = tool.run(expanded.output, { operation: "validate" });

  assert.equal(expanded.metadata.normalizedInput, true);
  assert.equal(expanded.metadata.duplicateKeys, 3);
  assert.equal(expanded.metadata.rootType, "object");
  assert.equal(expanded.metadata.maxDepth, 4);
  assert.equal(JSON.parse(expanded.output).bad, '{"broken":}');
  assert.equal(direct.metadata.valid, true);
  assertTreeStatistics(expanded.metadata, direct.metadata);
  assertOriginalInputMetadata(expanded.metadata, original.metadata, input);
});

Deno.test("JSON 展开统计不依赖排序、压缩或折叠后的显示文本", () => {
  const input = JSON.stringify('{"b":{"x":1,"x":2},"a":[true,null]}');
  const normal = tool.run(input, { expandEscaped: true });
  const sorted = tool.run(input, {
    expandEscaped: true,
    operation: "sort",
    sortOrder: "descending",
  });
  const compact = tool.run(input, { expandEscaped: true, operation: "compact" });
  const collapsed = tool.run(input, { expandEscaped: true, collapseDepth: 1 });
  const direct = tool.run(normal.output, { operation: "validate" });

  assert.equal(collapsed.output.includes("…"), true);
  for (const result of [normal, sorted, compact, collapsed]) {
    assertTreeStatistics(result.metadata, direct.metadata);
    assertOriginalInputMetadata(result.metadata, tool.run(input).metadata, input);
  }
});

Deno.test("JSON 展开空容器和深层数组时统计仍与完整结果一致", () => {
  for (
    const inner of [
      "[]",
      "{}",
      '[false,null,"x",{"a":1,"a":2}]',
      `${"[".repeat(80)}"汉😀"${"]".repeat(80)}`,
    ]
  ) {
    const input = JSON.stringify({ data: inner });
    const expanded = tool.run(input, { expandEscaped: true });
    const direct = tool.run(expanded.output, { operation: "validate" });
    assertTreeStatistics(expanded.metadata, direct.metadata);
    assertOriginalInputMetadata(expanded.metadata, tool.run(input).metadata, input);
  }
});

Deno.test("JSON 校验保持严格，无法展开的字符串仍按有效字符串处理", () => {
  const input = JSON.stringify('{"broken":}');
  const expanded = tool.run(input, { expandEscaped: true });
  const validated = tool.run(input, { operation: "validate", expandEscaped: true });

  assert.equal(expanded.root.kind, "string");
  assert.equal(expanded.metadata.duplicateKeys, 0);
  assert.equal(expanded.output, input);
  assertTreeStatistics(expanded.metadata, validated.metadata);
  assert.equal(validated.metadata.valid, true);
  assert.equal(validated.output, input);
  assert.equal(validated.root.kind, "string");
  assert.throws(() => tool.run('{"broken":}', { expandEscaped: true }));
  assert.throws(() => tool.run("{unquoted:1}", { operation: "validate", expandEscaped: true }));
});

Deno.test("JSON 工作台展开后显示重复键、树类型和深度，并保留输入及错误提示", async () => {
  const dom = new JSDOM(
    '<!doctype html><main><div class="workbench-header-actions"></div><div id="toolbar"></div>' +
      '<div id="board"><footer></footer></div></main>',
    { url: "https://extension.example/", pretendToBeVisual: true },
  );
  const saved = new Map();
  const replace = (name, value) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const labels = {
    toolJsonValid: "JSON 有效",
    toolJsonValidDuplicates: "JSON 有效 · {count} 个重复键",
    toolJsonConvertedDuplicates: "已转换 · {count} 个重复键",
    toolJsonErrorPosition: "JSON 无效",
    toolJsonObject: "对象",
    toolJsonStringType: "字符串",
    toolJsonDepth: "深度",
    toolJsonCharacterCount: "{count} 字符",
  };
  replace("document", dom.window.document);
  replace("Event", dom.window.Event);
  replace("BrowserToolboxI18n", { message: (key) => labels[key] || key });
  replace("BrowserToolboxToolIcons", { createIcon: () => document.createElement("span") });
  let status;
  let stats;
  const ctx = {
    descriptor: globalThis.BrowserToolboxToolRegistry.get("json.format"),
    implementation: globalThis.BrowserToolboxToolLoader.load("json.format"),
    toolbar: document.querySelector("#toolbar"),
    footer: document.querySelector("footer"),
    status: (text, options) => status = { text, options },
    stats: (...parts) => stats = parts,
    copy() {},
    toast() {},
  };

  try {
    const view = mountJson(ctx);
    const source = JSON.stringify('{"id":1,"id":2}');
    const enter = async (value) => {
      view.input.input.value = value;
      view.input.input.dispatchEvent(new Event("input", { bubbles: true }));
      await view.refresh();
    };
    await enter(source);
    assert.equal(status.text, "JSON 有效");
    assert.equal(stats[3], "字符串 · 深度 1");

    document.querySelector("#json-expand-escaped").click();
    await view.refresh();
    assert.equal(status.text, "JSON 有效 · 1 个重复键");
    assert.equal(status.options.ok, true);
    assert.equal(stats[3], "对象 · 深度 2");
    assert.equal(stats[1], `${Array.from(source).length} 字符`);
    assert.equal(stats[2], `${new TextEncoder().encode(source).length} B`);
    assert.equal(view.input.input.value, source);

    document.querySelector("#json-expand-escaped").click();
    await view.refresh();
    assert.equal(status.text, "JSON 有效");
    assert.equal(stats[3], "字符串 · 深度 1");
    document.querySelector("#json-expand-escaped").click();
    await view.refresh();
    assert.equal(status.text, "JSON 有效 · 1 个重复键");

    const nested = `{"data":${JSON.stringify('{"id":1,"id":2}')}}`;
    await enter(nested);
    assert.equal(status.text, "JSON 有效 · 1 个重复键");
    assert.equal(stats[3], "对象 · 深度 3");
    assert.equal(view.input.input.value, nested);

    const relaxed = `{data:${JSON.stringify('{"id":1,"id":2}')}}`;
    await enter(relaxed);
    assert.equal(status.text, "已转换 · 1 个重复键");
    assert.equal(view.input.input.value, relaxed);

    await enter('{"bad":}');
    assert.equal(status.text, "JSON 无效");
    assert.equal(status.options.error, true);
    assert.equal(view.input.input.value, '{"bad":}');
  } finally {
    dom.window.close();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});
