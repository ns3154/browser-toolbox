// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { selectE2e } from "../../scripts/ci_scope.js";
import {
  checkResult,
  figures,
  groups,
  options,
  suitePath,
  toolId,
} from "../../scripts/studio_tests/shared/plan.js";
import { filename, isolatedClipboard } from "../../scripts/studio_tests/shared/io.js";

Deno.test("工作台队列按归属逐图验证，缺组不能缩减全量", () => {
  assert.equal(groups.length, 41);
  assert.equal(new Set(groups.flatMap(figures)).size, 54);
  assert.equal(groups.flatMap(figures).length, 54);
  assert.deepEqual(options([]).selected, groups);
  assert.deepEqual(options(["--groups", "02,G1", "--output", "out"]), {
    selected: ["02", "G1"],
    output: "out",
  });
  for (const bad of ["", "2", "01,", "01,01", "../", "G6", "A1"]) {
    assert.throws(() => options(["--groups", bad]));
  }
  assert.throws(() => options(["--skip"]));
  assert.deepEqual(figures("00"), ["00", "00a", "00c"]);
  assert.deepEqual(figures("01"), ["00b", "01", "01a", "01b"]);
  assert.deepEqual(figures("14"), ["14", "14a", "14b"]);
  assert.deepEqual(figures("adaptation"), ["A1", "A2", "A3", "A4", "A5", "A6"]);
});
Deno.test("只接受设计约定的工具 ID 与临时文件名", () => {
  assert.equal(toolId("02"), "code.format");
  assert.equal(toolId("code.format"), "code.format");
  assert.equal(toolId("21"), "image.ocr");
  assert.equal(new Set(groups.slice(1, 22).map(toolId)).size, 21);
  for (const key of ["00", "22", "unknown.tool", "G5"]) assert.throws(() => toolId(key));
  for (const name of ["..", "../a", "a/b", "a\\b", "C:x", ""]) assert.throws(() => filename(name));
  assert.equal(filename("合成订单.csv"), "合成订单.csv");
});
Deno.test("漏图、断言失败、空断言或外部请求必须失败", () => {
  const report = {
    shots: [{ id: "02" }, { id: "02a" }],
    assertions: [{ passed: true }],
    external: [],
  };
  checkResult("02", report);
  for (
    const patch of [{ shots: [{ id: "02" }] }, { assertions: [] }, {
      assertions: [{ passed: false }],
    }, { external: ["fetch"] }]
  ) {
    assert.throws(() => checkResult("02", { ...report, ...patch }));
  }
});
Deno.test("21 个工具及上下游选测包含完整工作台，公共入口维持全量", () => {
  const read = (file) => Deno.readTextFileSync(new URL("../../scripts/" + file, import.meta.url));
  const verify = read("verify.js");
  const preflight = read("ci_preflight.js");
  const script = "scripts/e2e_studio.js";
  assert(verify.includes('["工作台与跨工具联动 E2E", "' + script + '"]'));
  assert(preflight.includes('"工作台与跨工具联动 E2E",'));
  for (
    const file of [
      ...groups.slice(1, 22).map((n) => "pages/tools/studio/" + n + "/index.js"),
      "scripts/studio_tests/G5/index.js",
      "pages/tools/markdown/editor.js",
      "content_scripts/browser_toolbox/page_actions.js",
      script,
    ]
  ) {
    const selected = selectE2e([file]);
    assert(selected.has(script));
    for (const item of selected) assert(verify.includes('"' + item + '"'), item);
  }
  for (
    const file of ["pages/tools/studio/shared/ui.js", "pages/tools/tool_loader.js", "manifest.json"]
  ) assert.equal(selectE2e([file]), null);
});

Deno.test("旧工具入口仍与注册表匹配，剪贴板拒绝宿主桌面", () => {
  const source = Deno.readTextFileSync(
    new URL("../../lib/browser_toolbox/tools/tool_registry.js", import.meta.url),
  );
  for (
    const id of [
      "json.format",
      "config.convert",
      "text.diff",
      "codec.transform",
      "time.convert",
      "id.generate",
      "password.generate",
      "table.convert",
      "page.markdown",
      "qr.code",
    ]
  ) {
    assert.equal(toolId(id), id);
    assert(source.includes('id: "' + id + '"'));
  }
  isolatedClipboard("linux", true, false, false);
  assert.throws(() => isolatedClipboard("darwin", false, false, false));
  assert.throws(() => isolatedClipboard("linux", false, false, false));
  assert.throws(() => isolatedClipboard("linux", true, false, true));
});

import { docsRoutes, orders } from "../../scripts/studio_tests/shared/docs.js";
Deno.test("合成来源只回答已声明的顶层文档与图片一次", () => {
  const image = "https://docs.example.test/images/cursor.png";
  const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const routes = docsRoutes("<p>合成页</p>", png);
  for (
    const url of [
      orders + "?x",
      orders + "/",
      orders.replace("https:", "http:"),
      orders.replace(".test", ".test.evil"),
      image,
    ]
  ) {
    assert.equal(routes.take(url, "GET", "document", true), null);
  }
  assert.equal(routes.take(orders, "POST", "document", true), null);
  assert.equal(routes.take(orders, "GET", "document", false), null);
  assert.equal(routes.take(orders, "GET", "document", true).body, "<p>合成页</p>");
  assert.equal(routes.take(orders, "GET", "document", true), null);
  assert.equal(routes.take(image, "GET", "fetch", true), null);
  assert.equal(routes.take(image, "GET", "image", true).body, png);
  assert.equal(routes.take(image, "GET", "image", true), null);
  routes.finish();
  assert.deepEqual(routes.served, [orders, image]);
  const missing = docsRoutes("示例", png);
  assert.throws(() => missing.finish());
  assert.equal(missing.take(orders, "GET", "document", true), null);
  const anchored = docsRoutes("示例", undefined, true);
  assert.equal(anchored.take(orders + "#pagination", "GET", "document", true).status, 200);
  anchored.finish();
  const plain = docsRoutes("示例");
  const chapter = orders + "#pagination";
  assert.equal(plain.take(chapter, "GET", "document", true), null);
  assert.equal(plain.take(orders, "GET", "document", true).status, 200);
  plain.finish();
  for (const type of ["other", "document", "prefetch"]) {
    assert.equal(plain.take(chapter, "GET", type, true), null);
    assert.equal(plain.take(orders, "GET", type, true), null);
  }
  assert.deepEqual(plain.served, [orders]);
  assert.equal(plain.take(image, "GET", "image", true), null);
});

import { failure, incident } from "../../scripts/studio_tests/shared/observe.js";
Deno.test("双标签和真图像帧必须入队，异常不输出页面正文或查询参数", () => {
  for (const name of ["imageTabs", "imageFrames"]) assert(options([]).selected.includes(name));
  const item = incident("页面未处理异常", "扩展页面", {
    url: "chrome-extension://abc/pages/tools/markdown/client.js?text=PRIVATE",
    lineNumber: 93,
  }, "negative");
  assert.equal(item.line, 94);
  assert.equal(item.file, "pages/tools/markdown/client.js");
  assert.equal(item.injection, "negative");
  const error = failure({
    name: "AssertionError",
    stack: "PRIVATE\n    at fn (file:///snapshot/scripts/e2e_studio.js:20:3)",
  });
  assert.deepEqual(error.locations, ["scripts/e2e_studio.js:20:3"]);
  assert(!JSON.stringify([item, error]).includes("PRIVATE"));
});

import { checkJourney, frames } from "../../scripts/studio_tests/flows/coverage.js";
Deno.test("矩阵七组共用入口，分组可单选且不重复登记主图", () => {
  const matrix = Array.from({ length: 7 }, (_, i) => "matrix" + (i + 1));
  assert.deepEqual(groups.slice(-7), matrix);
  assert.deepEqual(options(["--groups", matrix.join(",")]).selected, matrix);
  for (const group of matrix) {
    assert.equal(suitePath(group), "matrix/index.js");
    assert.deepEqual(figures(group), []);
  }
  for (const bad of ["matrix", "matrix0", "matrix8", "matrix01", "../matrix"]) {
    assert.throws(() => suitePath(bad));
    assert.throws(() => options(["--groups", bad]));
  }
});
Deno.test("全量默认清单与显式参数一致，各组实际模块可加载", async () => {
  assert.deepEqual(options(["--groups", groups.join(",")]).selected, groups);
  const root = new URL("../../scripts/studio_tests/", import.meta.url);
  for (const group of groups) {
    const file = suitePath(group);
    assert.equal(typeof (await import(new URL(file, root).href)).run, "function", file);
  }
  assert.deepEqual(groups.filter((g) => /^G/.test(g)), Object.keys(frames));
  for (
    const path of [
      "pages/tools/json_workspace.js",
      "pages/tools/table_workspace.js",
      "scripts/studio_tests/flows/ui.js",
      ...groups.map((g) => "scripts/studio_tests/" + suitePath(g)),
    ]
  ) {
    assert(selectE2e([path]).has("scripts/e2e_studio.js"), path);
  }
});
Deno.test("联动分镜必须按序，漏任一帧、错组或缺文件都不能通过", () => {
  for (const [id, states] of Object.entries(frames)) {
    const shots = states.map((state) => ({ id, state, file: id + "-" + state + ".png" }));
    checkJourney(id, shots);
    for (let i = 0; i < shots.length; i++) {
      assert.throws(() => checkJourney(id, shots.toSpliced(i, 1)));
      assert.throws(() => checkJourney(id, shots.with(i, { ...shots[i], file: "" })));
      assert.throws(() => checkJourney(id, shots.with(i, { ...shots[i], id: "00" })));
    }
    assert.throws(() => checkJourney(id, shots.toReversed()));
  }
});

Deno.test("来源诊断仅保留固定分类，重复和封口后的请求仍拒绝", async () => {
  const { docsDiagnostic, docsRoutes, orders } = await import(
    "../../scripts/studio_tests/shared/docs.js"
  );
  const request = { initiator: () => ({ type: "script", stack: "不输出" }) };
  assert.deepEqual(docsDiagnostic(new URL(orders + "?private=hidden"), request), {
    category: "未声明地址",
    initiator: "script",
  });
  assert.equal(docsDiagnostic(new URL("https://outside.test"), request), null);
  assert.deepEqual(
    docsDiagnostic(new URL("/images/cursor.png", orders), {
      initiator: () => ({ type: "敏感值" }),
    }),
    { category: "游标图", initiator: "未知" },
  );
  const routes = docsRoutes("<p>测试</p>");
  assert.equal(routes.finished, false);
  assert.ok(routes.take(orders, "GET", "document", true));
  assert.equal(routes.take(orders, "GET", "document", true), null);
  routes.finish();
  assert.equal(routes.finished, true);
  assert.equal(routes.take(orders, "GET", "other", true), null);
});

import { metrics, prepareDocsMetrics } from "../../scripts/studio_tests/shared/observe.js";

Deno.test("G4 仅在空白页启用检查器，原页逐帧实查字体且拒绝文档重读", async () => {
  let url = "about:blank";
  const calls = [];
  const session = {
    send(method, params) {
      calls.push([url, method]);
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelectorAll") return { nodeIds: [2] };
      if (method === "CSS.getPlatformFontsForNode") {
        assert.equal(params.nodeId, 2);
        return { fonts: [{ familyName: "原页字体", glyphCount: 3 }] };
      }
      assert.equal(url, "about:blank");
      return {};
    },
    detach() {
      calls.push([url, "detach"]);
    },
  };
  const page = {
    url: () => url,
    createCDPSession: () => session,
    evaluate() {
      assert.equal(url, orders);
      return { codeLayers: [] };
    },
  };
  await prepareDocsMetrics(page);
  url = orders;
  for (let i = 0; i < 2; i++) assert.deepEqual((await metrics(page)).platformFonts, ["原页字体"]);
  assert.deepEqual(calls, [
    ["about:blank", "DOM.enable"],
    ["about:blank", "CSS.enable"],
    [orders, "DOM.getDocument"],
    [orders, "DOM.querySelectorAll"],
    [orders, "CSS.getPlatformFontsForNode"],
    [orders, "DOM.getDocument"],
    [orders, "DOM.querySelectorAll"],
    [orders, "CSS.getPlatformFontsForNode"],
  ]);
  await assert.rejects(prepareDocsMetrics(page), /导航前/);
  const routes = docsRoutes("<p>来源</p>");
  assert.ok(routes.take(orders, "GET", "document", true));
  routes.finish();
  assert.equal(routes.take(orders, "GET", "other", true), null);
});
