// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import "../../../pages/tools/tool_runtime.js";

const runtime = globalThis.BrowserToolboxToolRuntime;

function withGlobals(values, run) {
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  try {
    for (const [key, value] of Object.entries(values)) {
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    run();
  } finally {
    for (const key of Object.keys(values)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else delete globalThis[key];
    }
  }
}

Deno.test("工具输入按 UTF-8 限制，旧语言服务缺失、回显键或异常时沿用原报错", () => {
  const check = (value) => runtime.assertInput(value, { maxInputBytes: 7 });
  assert.equal(check("汉😀"), "汉😀");
  const errors = (type, limit) => {
    assert.throws(() => check(null), { message: type });
    assert.throws(() => check("汉😀!"), { message: limit });
  };
  for (const BrowserToolboxI18n of [
    undefined,
    {},
    { message: (key) => key },
    { message: () => "" },
    {
      message() {
        throw new Error("语言未就绪");
      },
    },
  ]) {
    withGlobals({ BrowserToolboxI18n }, () => {
      errors("工具输入必须是文本。", "输入超过此工具的本地大小限制。");
    });
  }
  withGlobals({ BrowserToolboxI18n: { message: (key) => "译文" + key } }, () => {
    errors("译文toolWorkbenchInputTextRequired", "译文toolWorkbenchInputLimit");
  });
});

Deno.test("本地下载正常点击延迟释放，异常立即释放并原样上抛", () => {
  const revoked = [], timers = [];
  const failure = new Error("模拟点击失败");
  let clicks = 0;
  const anchor = {
    click() {
      if (++clicks === 2) throw failure;
    },
  };
  withGlobals({
    document: { createElement: () => anchor },
    URL: {
      createObjectURL: (blob) => "blob:" + blob.size,
      revokeObjectURL: (url) => revoked.push(url),
    },
    setTimeout: (fn, delay) => timers.push({ fn, delay }),
  }, () => {
    runtime.downloadText("汉😀", "local.txt");
    assert.equal(anchor.download, "local.txt");
    assert.equal(anchor.href, "blob:7");
    assert.deepEqual(revoked, []);
    assert.throws(() => runtime.downloadBytes(new Uint8Array(3), "local.bin"), (e) => e === failure);
    assert.equal(clicks, 2);
    assert.deepEqual(revoked, ["blob:3"]);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].delay, 5000);
    timers[0].fn();
    assert.deepEqual(revoked, ["blob:3", "blob:7"]);
  });
});
