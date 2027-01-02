// SPDX-License-Identifier: GPL-3.0-or-later
// 使用网页内容脚本的加载顺序验证启动网址校验，不启动浏览器。
import assert from "node:assert/strict";
import vm from "node:vm";
import JSON5 from "json5";

const root = new URL("../../../", import.meta.url);
const startup = "lib/browser_toolbox/runtime/browser_startup.js";
const validator = "lib/browser_toolbox/settings/settings_validator.js";
const read = (file) => Deno.readTextFile(new URL(file, root));

Deno.test("网页不注入启动导航器，后台和设置页仍加载", async () => {
  const manifest = JSON5.parse(await read("manifest.json"));
  for (const entry of manifest.content_scripts) {
    assert.ok(!(entry.js || []).includes(startup));
  }
  assert.ok(manifest.content_scripts[0].js.includes(validator));

  const background = await read("background_scripts/main.js");
  assert.match(
    background,
    /^\s*import\s+["']\.\.\/lib\/browser_toolbox\/runtime\/browser_startup\.js["'];?/m,
  );
  const page = await read("pages/mouse_options.html");
  const scripts = [...page.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/g)].map((match) =>
    match[1]
  );
  assert.ok(scripts.includes(`../${startup}`));
  assert.ok(scripts.indexOf(`../${startup}`) < scripts.indexOf(`../${validator}`));
});

Deno.test("网页后备校验与启动导航器校验保持一致", async () => {
  const manifest = JSON5.parse(await read("manifest.json"));
  const files = manifest.content_scripts[0].js;
  const last = files.indexOf(validator);
  assert.ok(last >= 0);
  const sources = new Map(
    await Promise.all(
      [...files.slice(0, last + 1), startup].map(async (file) => [file, await read(file)]),
    ),
  );

  function load(withStartup) {
    const context = vm.createContext({
      URL,
      structuredClone,
      navigator: { language: "en" },
      location: { protocol: "https:", href: "https://example.invalid/" },
      chrome: { runtime: { id: "synthetic-test" } },
    });
    let calls = 0;
    for (const file of files.slice(0, last + 1)) {
      if (file === startup) continue;
      if (file === validator && withStartup) {
        vm.runInContext(sources.get(startup), context, { filename: startup });
        const api = context.BrowserToolboxBrowserStartup;
        context.BrowserToolboxBrowserStartup = {
          ...api,
          validateUrl(value) {
            calls++;
            return api.validateUrl(value);
          },
        };
      }
      vm.runInContext(sources.get(file), context, { filename: file });
    }
    return { context, calls: () => calls };
  }

  const without = load(false);
  const withStartup = load(true);
  assert.equal(without.context.BrowserToolboxBrowserStartup, undefined);
  const prefix = "https://example.invalid/";
  const boundary = prefix + "a".repeat(2048 - prefix.length);
  const values = [
    ["", null],
    ["https://example.invalid/path", true],
    ["http://localhost:3000/", true],
    ["https://例子.测试/", true],
    [boundary, true],
    [boundary + "a", false],
    ["javascript:alert(1)", false],
    ["file:///tmp/example", false],
    [" https://example.invalid/", false],
    ["https://example.invalid/ ", false],
    ["https://", false],
    [null, false],
    [42, false],
  ];
  const validate = (target, input) => {
    target.context.testInput = JSON.stringify(input);
    return JSON.parse(vm.runInContext(
      "JSON.stringify(BrowserToolboxSettingsValidator.validate(JSON.parse(testInput)))",
      target.context,
    ));
  };
  for (const [url, valid] of values) {
    for (const enabled of [false, true]) {
      for (const newTabEnabled of [false, true]) {
        const input = { browserStartup: { url, enabled, newTabEnabled } };
        const actual = validate(without, input);
        assert.deepEqual(actual, validate(withStartup, input));
        assert.equal(actual.ok, url === "" ? !enabled && !newTabEnabled : valid);
      }
    }
  }
  assert.equal(withStartup.calls(), values.length * 4);
});
