// SPDX-License-Identifier: GPL-3.0-or-later
// 所有来源、DOM 和剪贴板均为内存替身；不启动浏览器或触碰系统剪贴板。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createLinkCopy } from "../../../pages/popup/link_copy.js";

const messages = {
  linkCopyCopied: "已复制 {count} 条{format}链接，已去除 {removed} 个跟踪参数。",
  linkCopyManualReady: "来源已核实，全文已选中，可手动复制。",
  linkCopyVerifyFailed: "无法核实原有来源。",
  linkCopyTooLarge: "输出超过 1 MiB。",
  linkCopyFilterAll: "全部 {count}",
  linkCopyFilterSkipped: "复制时跳过 {count}",
  linkCopyCopyValid: "仅复制可用的 {count} 条",
  linkCopyRemovedKeys: "已去除 {keys}",
  linkCopyKeptParts: "保留 {parts}",
  linkCopyCurrentMatch: "当前对应：{number} {detail}",
  linkCopyTextStats: "{count} 条纯文本 {format} · {bytes} B UTF-8 · 栏外序号不进入剪贴板",
  linkCopyChangedBanner: "原选 {selected} 页 · {valid} 页有效 · {changed} 页已变化 — 旧输出已失效",
  linkCopyChangedSummary: "原选 {selected} 页 · {valid} 页有效 · {changed} 页已变化",
  linkCopyStatusClosed: "已关闭",
  linkCopyStatusNavigated: "已跳转",
  linkCopyStatusInvalid: "已失效",
  linkCopyReasonClosed: "原标签页已关闭",
  linkCopyReasonNavigated: "原标签页已跳转，未带入新地址",
  linkCopyManualDescription: "以下 {count} 条{format}链接已准备好，已去除 {removed} 个跟踪参数",
  linkCopyManualSelected: "已全选 {count} 条",
  linkCopyFormatMarkdown: "Markdown",
  linkCopyReturnAdjust: "返回调整",
  linkCopyReturnReselect: "返回重新选择",
  linkCopyClose: "关闭",
  tabManageCurrentWindow: "当前窗口",
  tabManageWindowNumber: "窗口 {number}",
  tabManageGroupCollapsed: "组已折叠",
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(condition) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await tick();
  }
  throw new Error("模拟交互未到达预期状态");
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(
  { clipboard = async () => {}, incognito = false, scope = "batch", storageError = false } = {},
) {
  const dom = new JSDOM("<!doctype html><button id='origin'>origin</button>", {
    url: "https://fixture.invalid/",
    pretendToBeVisual: true,
  });
  const calls = { writes: [], prefs: [], status: [], storageReads: 0, storageWrites: 0 };
  const values = {};
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      async writeText(text) {
        calls.writes.push(text);
        return await clipboard(text);
      },
    },
  });
  const globals = {
    document: dom.window.document,
    window: dom.window,
    navigator: dom.window.navigator,
    chrome: {
      storage: {
        local: {
          async get(keys) {
            calls.storageReads++;
            return Object.fromEntries(
              keys.filter((key) => key in values).map((key) => [key, values[key]]),
            );
          },
          async set(patch) {
            calls.storageWrites++;
            if (storageError) throw new Error("synthetic storage failure");
            Object.assign(values, patch);
          },
        },
      },
    },
    BrowserToolboxI18n: { message: (key) => messages[key] || key },
  };
  const old = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  dom.window.document.querySelector("#origin").focus();
  const component = createLinkCopy({
    scope,
    incognito,
    onStatus: (text) => calls.status.push(text),
    onPreferences: (prefs) => calls.prefs.push(prefs),
  });
  const doc = dom.window.document;
  const click = (action) => doc.querySelector(`[data-action="${action}"]`).click();
  return {
    component,
    doc,
    dom,
    calls,
    values,
    click,
    cleanup() {
      component.destroy();
      dom.window.close();
      for (const [key, value] of old) {
        if (value) Object.defineProperty(globalThis, key, value);
        else delete globalThis[key];
      }
    },
  };
}
const items = [
  { id: 1, title: "甲", url: "https://a.invalid/a?utm_source=sample&x=1" },
  { id: 2, title: "乙", url: "https://b.invalid/b" },
];
const clone = (values) => values.map((value) => ({ ...value }));

Deno.test("安全直拷在写入前再次复核，输出和可见成功提示一致", async () => {
  const f = fixture();
  try {
    let checks = 0;
    const outcome = await f.component.run({
      items,
      format: "title",
      stripTracking: true,
      revalidate: async () => {
        checks++;
        return clone(items);
      },
    });
    assert.equal(outcome.status, "copied");
    assert.equal(checks, 2);
    assert.deepEqual(f.calls.writes, ["甲\nhttps://a.invalid/a?x=1\n\n乙\nhttps://b.invalid/b"]);
    assert.match(f.calls.status[0], /已复制 2 条/);
    assert.match(f.calls.status[0], /去除 1 个跟踪参数/);
    assert.equal(f.doc.querySelector(".bt-link-copy__toast").hidden, false);
    assert.equal(f.doc.querySelector("dialog").open, false);
    f.component.invalidate();
    assert.equal(f.doc.querySelector("dialog").open, false);
  } finally {
    f.cleanup();
  }
});

Deno.test("异步核实时失去焦点不会写入或强行选中文本", async () => {
  const f = fixture();
  try {
    const gate = deferred();
    let checks = 0;
    const pending = f.component.run({
      items,
      format: "url",
      revalidate: () => ++checks === 1 ? Promise.resolve(clone(items)) : gate.promise,
    });
    await until(() => checks === 2);
    const previouslyFocused = f.doc.activeElement;
    f.doc.hasFocus = () => false;
    gate.resolve(clone(items));
    assert.equal((await pending).status, "manual");
    assert.equal(f.calls.writes.length, 0);
    assert.equal(f.doc.activeElement, previouslyFocused);
    f.click("select-all");
    await until(() =>
      f.doc.querySelector(".bt-link-copy__notice").textContent === "linkCopyFocusLost"
    );
    assert.equal(f.doc.activeElement, previouslyFocused);
    assert.equal(f.calls.writes.length, 0);
  } finally {
    f.cleanup();
  }
});

Deno.test("审核筛选不改变完整输出，排除项不回显秘密，栏外序号保留原顺序", async () => {
  const f = fixture();
  try {
    const input = [items[0], {
      id: 3,
      title: "模拟秘密 SENSITIVE_FAKE",
      url: "https://bad.invalid/download?signature=SENSITIVE_FAKE",
    }, items[1]];
    await f.component.run({
      items: input,
      format: "title",
      stripTracking: true,
      revalidate: async () => clone(input),
    });
    const pre = f.doc.querySelector(".bt-link-copy__text");
    const expected = "甲\nhttps://a.invalid/a?x=1\n\n乙\nhttps://b.invalid/b";
    assert.equal(pre.textContent, expected);
    assert.deepEqual([...pre.querySelectorAll("[data-index]")].map((node) => node.dataset.label), [
      "#01",
      "#03",
    ]);
    assert.doesNotMatch(f.doc.querySelector("dialog").textContent, /SENSITIVE_FAKE/);
    assert.deepEqual(
      [...f.doc.querySelectorAll(".bt-link-copy__number")].map((node) => node.textContent),
      ["#01", "#02", "#03"],
    );
    f.doc.querySelector('.bt-link-copy__row[data-index="2"]').click();
    assert.equal(pre.querySelector(".is-current").dataset.index, "2");
    assert.equal(f.doc.querySelector(".bt-link-copy__row.is-current").dataset.index, "2");
    assert.equal(f.doc.activeElement, pre);
    f.click("filter-skipped");
    assert.equal(f.doc.querySelectorAll(".bt-link-copy__row").length, 1);
    assert.equal(pre.textContent, expected);
    assert.equal(f.calls.writes.length, 0);
    f.click("copy");
    await until(() => f.calls.writes.length === 1);
    assert.equal(f.calls.writes[0], expected);
  } finally {
    f.cleanup();
  }
});

Deno.test("敏感值重复时预览、全选、写入失败和手动文本均只包含可分享项", async () => {
  for (const format of ["url", "title", "markdown"]) {
    const f = fixture({
      incognito: true,
      clipboard: () => {
        throw new Error("denied");
      },
    });
    try {
      const input = [
        {
          id: 1,
          title: "模拟秘密 FAKE_PRIVATE_VALUE_12345",
          url:
            "https://bad.test/p?token=FAKE_PRIVATE_VALUE_12345&ref=%46AKE_PRIVATE_VALUE_12345&utm_source=mail",
        },
        { id: 2, title: "安全页面", url: "https://safe.test/p?state=open&x=%2f" },
      ];
      const outcome = await f.component.run({
        items: input,
        format,
        stripTracking: true,
        preview: true,
        revalidate: () => clone(input),
      });
      assert.equal(outcome.status, "preview");
      const dialog = f.doc.querySelector("dialog");
      const preview = dialog.querySelector(".bt-link-copy__text").textContent;
      assert.match(preview, /safe\.test\/p/);
      assert.doesNotMatch(dialog.outerHTML, /FAKE_PRIVATE_VALUE_12345|%46AKE_PRIVATE_VALUE_12345/);
      assert.equal(dialog.querySelectorAll(".bt-link-copy__row--excluded").length, 1);

      f.click("select-all");
      await until(() => !dialog.querySelector(".bt-link-copy__manual").hidden);
      const area = dialog.querySelector("textarea");
      assert.equal(area.value, preview);
      assert.equal(area.selectionStart, 0);
      assert.equal(area.selectionEnd, area.value.length);
      assert.doesNotMatch(area.value, /FAKE_PRIVATE_VALUE_12345|%46AKE_PRIVATE_VALUE_12345/);

      f.click("back");
      f.click("copy");
      await until(() => dialog.classList.contains("is-manual-failure"));
      assert.deepEqual(f.calls.writes, [preview]);
      assert.equal(area.value, preview);
      f.click("select-all");
      await until(() =>
        dialog.querySelector(".bt-link-copy__notice").textContent ===
          messages.linkCopyManualReady
      );
      await tick();
      assert.equal(area.selectionEnd, area.value.length);
      assert.doesNotMatch(
        dialog.outerHTML + area.value,
        /FAKE_PRIVATE_VALUE_12345|%46AKE_PRIVATE_VALUE_12345/,
      );
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("整项排除的嵌套敏感值不会在预览、全选和手动复制中跨项回流", async () => {
  for (const format of ["url", "title", "markdown"]) {
    const f = fixture({ incognito: true, clipboard: () => Promise.reject(new Error("denied")) });
    try {
      const input = [
        { id: 1, title: "来源", url: "https://origin.test/p?data=token%3DFAKE_SECRET_12345" },
        {
          id: 2,
          title: "重复值",
          url: "https://other.test/p?ref=FAKE_SECRET_12345&utm_source=mail",
        },
        { id: 3, title: "安全页面", url: "https://safe.test/p?state=open&x=%2f" },
      ];
      const outcome = await f.component.run({
        items: input,
        format,
        stripTracking: true,
        preview: true,
        revalidate: () => clone(input),
      });
      assert.equal(outcome.status, "preview");
      const dialog = f.doc.querySelector("dialog");
      const preview = dialog.querySelector(".bt-link-copy__text").textContent;
      assert.match(preview, /safe\.test\/p\?state=open/);
      assert.equal(dialog.querySelectorAll(".bt-link-copy__row--excluded").length, 2);
      assert.doesNotMatch(dialog.outerHTML, /FAKE_SECRET_12345/);

      f.click("select-all");
      await until(() => !dialog.querySelector(".bt-link-copy__manual").hidden);
      const area = dialog.querySelector("textarea");
      assert.equal(area.value, preview);
      assert.equal(area.selectionStart, 0);
      assert.equal(area.selectionEnd, area.value.length);
      assert.doesNotMatch(area.value, /FAKE_SECRET_12345/);

      f.click("back");
      f.click("copy");
      await until(() => dialog.classList.contains("is-manual-failure"));
      assert.deepEqual(f.calls.writes, [preview]);
      assert.equal(area.value, preview);
      assert.doesNotMatch(dialog.outerHTML + area.value, /FAKE_SECRET_12345/);
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("复制拒绝后不重试，手动全选前复核，来源失效立即清空旧文本", async () => {
  const f = fixture({
    clipboard: async () => {
      throw new Error("denied");
    },
  });
  try {
    let current = clone(items), checks = 0;
    const revalidate = async () => {
      checks++;
      return clone(current);
    };
    const outcome = await f.component.run({ items, format: "url", revalidate });
    assert.equal(outcome.status, "manual");
    assert.equal(f.calls.writes.length, 1);
    assert.equal(f.doc.querySelector("dialog").classList.contains("is-manual"), true);
    assert.equal(
      f.doc.querySelector('[data-action="select-all"]').parentElement.className,
      "bt-link-copy__manual-bar",
    );
    const area = f.doc.querySelector("textarea");
    assert.equal(area.readOnly, true);
    assert.equal(area.value, items.map((item) => item.url).join("\n"));
    const unauthorized = new f.dom.window.Event("copy", { bubbles: true, cancelable: true });
    assert.equal(area.dispatchEvent(unauthorized), false);
    f.click("select-all");
    await until(() =>
      f.doc.querySelector(".bt-link-copy__notice").textContent.includes("全文已选中")
    );
    assert.ok(checks >= 3);
    assert.equal(area.selectionStart, 0);
    assert.equal(area.selectionEnd, area.value.length);
    assert.equal(f.calls.writes.length, 1);
    current = [{ ...items[0], invalid: true }, { ...items[1] }];
    f.component.invalidate();
    assert.equal(area.value, "");
    assert.equal(f.doc.querySelector(".bt-link-copy__text").textContent, "");
    const staleCopy = new f.dom.window.Event("copy", { bubbles: true, cancelable: true });
    assert.equal(area.dispatchEvent(staleCopy), false);
    assert.equal(f.doc.querySelector('[data-action="copy"]').hidden, true);
    f.click("recheck");
    await until(() => !f.doc.querySelector('[data-action="copy"]').hidden);
    assert.equal(f.doc.querySelector("dialog").classList.contains("is-manual"), false);
    assert.equal(f.doc.querySelector(".bt-link-copy__text").textContent, items[1].url);
    assert.equal(f.calls.writes.length, 1);
  } finally {
    f.cleanup();
  }
});

Deno.test("六条中两条依次失效时保留序号和计数，重核后明确复制四条", async () => {
  const f = fixture();
  try {
    const input = Array.from({ length: 6 }, (_, index) => ({
      id: index + 1,
      title: `假标题${index + 1}`,
      url: `https://site${index + 1}.invalid/path`,
    }));
    await f.component.run({
      items: input,
      format: "url",
      preview: true,
      revalidate: async () => clone(input),
    });
    const dialog = f.doc.querySelector("dialog");
    const selection = f.doc.getSelection(), range = f.doc.createRange();
    range.selectNodeContents(dialog.querySelector(".bt-link-copy__text"));
    selection.addRange(range);
    f.component.invalidate([1]);
    assert.equal(selection.rangeCount, 0);
    f.component.invalidate([4]);
    assert.equal(dialog.open, true);
    assert.match(dialog.textContent, /全部 6/);
    assert.match(dialog.textContent, /复制时跳过 2/);
    assert.deepEqual(
      [...dialog.querySelectorAll(".bt-link-copy__row")].map((row) => row.dataset.index),
      ["1", "4"],
    );
    assert.equal(dialog.querySelector(".bt-link-copy__text").textContent, "");
    assert.equal(dialog.querySelector("textarea").value, "");
    assert.doesNotMatch(dialog.outerHTML, /假标题2|假标题5|site2\.invalid|site5\.invalid/);
    assert.equal(dialog.querySelector('[data-action="copy"]').hidden, true);
    assert.equal(f.calls.writes.length, 0);
    f.click("recheck");
    await until(() => !dialog.querySelector('[data-action="copy"]').hidden);
    const expected = input.filter((_, index) => index !== 1 && index !== 4).map((item) => item.url)
      .join("\n");
    assert.equal(dialog.querySelector(".bt-link-copy__text").textContent, expected);
    assert.equal(dialog.querySelector('[data-action="copy"]').textContent, "仅复制可用的 4 条");
    assert.equal(f.calls.writes.length, 0);
    f.click("copy");
    await until(() => f.calls.writes.length === 1);
    assert.deepEqual(f.calls.writes, [expected]);
  } finally {
    f.cleanup();
  }
});

Deno.test("复核等待期间失效或重复操作均不写入，迟到结果不能复活旧输出", async () => {
  const f = fixture();
  try {
    const gate = deferred();
    const first = f.component.run({ items, format: "url", revalidate: () => gate.promise });
    assert.equal(
      (await f.component.run({ items, revalidate: async () => clone(items) })).status,
      "busy",
    );
    f.component.invalidate();
    gate.resolve(clone(items));
    assert.equal((await first).status, "stale");
    assert.equal(f.calls.writes.length, 0);
    assert.equal(f.doc.querySelector(".bt-link-copy__text").textContent, "");
    assert.equal(f.doc.querySelector('[data-action="copy"]').hidden, true);
  } finally {
    f.cleanup();
  }
});

Deno.test("同一页面里的两个组件不会并发发起复制", async () => {
  const f = fixture();
  const second = createLinkCopy({ scope: "single", incognito: true });
  try {
    const gate = deferred();
    const pending = f.component.run({ items, format: "url", revalidate: () => gate.promise });
    const other = await second.run({ items, format: "url", revalidate: async () => clone(items) });
    assert.equal(other.status, "busy");
    assert.equal(f.calls.writes.length, 0);
    f.component.invalidate();
    gate.resolve(clone(items));
    assert.equal((await pending).status, "stale");
    assert.equal(
      (await second.run({ items, format: "url", revalidate: async () => clone(items) })).status,
      "copied",
    );
    assert.equal(f.calls.writes.length, 1);
  } finally {
    second.destroy();
    f.cleanup();
  }
});

Deno.test("剪贴板调用已发出后失效，不宣称成功也不恢复旧内容", async () => {
  const gate = deferred();
  const f = fixture({ clipboard: () => gate.promise });
  try {
    const pending = f.component.run({ items, format: "url", revalidate: async () => clone(items) });
    await until(() => f.calls.writes.length === 1);
    f.component.invalidate();
    gate.resolve();
    assert.equal((await pending).status, "stale");
    assert.equal(f.calls.status.length, 0);
    assert.equal(f.doc.querySelector(".bt-link-copy__text").textContent, "");
    assert.equal(f.doc.querySelector('[data-action="copy"]').hidden, true);
  } finally {
    f.cleanup();
  }
});

Deno.test("同位置地址、身份或数组长度变化不能偷偷换页或扩大范围", async () => {
  const f = fixture();
  try {
    let latest = [{ ...items[0], url: "https://different.invalid/" }, { ...items[1], id: 99 }];
    await f.component.run({ items, format: "url", revalidate: async () => clone(latest) });
    assert.equal(f.calls.writes.length, 0);
    assert.equal(f.doc.querySelector(".bt-link-copy__text").textContent, "");
    assert.doesNotMatch(f.doc.querySelector("dialog").textContent, /different\.invalid/);
    assert.equal(f.doc.querySelector('[data-action="copy"]').disabled, true);
    latest = [...clone(items), { id: 4, title: "extra", url: "https://extra.invalid/" }];
    await f.component.run({ items, revalidate: async () => clone(latest) });
    assert.equal(f.calls.writes.length, 0);
    assert.match(f.doc.querySelector(".bt-link-copy__notice").textContent, /无法核实/);
  } finally {
    f.cleanup();
  }
});

Deno.test("复核回调只返回约定的标题和网址时仍可使用，身份校验由宿主负责", async () => {
  const f = fixture();
  try {
    const outcome = await f.component.run({
      items,
      format: "url",
      revalidate: async () => items.map(({ title, url }) => ({ title, url })),
    });
    assert.equal(outcome.status, "copied");
    assert.deepEqual(f.calls.writes, [items.map((item) => item.url).join("\n")]);
  } finally {
    f.cleanup();
  }
});

Deno.test("50 项审核时筛选、合并和手动全选均保持完整实际输出", async () => {
  const f = fixture();
  try {
    const excluded = new Set([4, 11, 22, 36, 48]);
    let cleaned = 0;
    const input = Array.from({ length: 50 }, (_, index) => {
      if (excluded.has(index)) {
        return {
          title: "秘密 FAKE_SIGNATURE",
          url: `https://file.invalid/${index}?signature=FAKE_SIGNATURE`,
        };
      }
      const tracking = cleaned++ < 12 ? "?utm_source=synthetic" : "";
      const session = index === 0 ? "?session=FAKE_SESSION&utm_source=synthetic" : tracking;
      return { title: `第 ${index + 1} 页`, url: `https://site.invalid/${index}${session}` };
    });
    await f.component.run({
      items: input,
      format: "url",
      stripTracking: true,
      preview: true,
      revalidate: async () => clone(input),
    });
    const pre = f.doc.querySelector(".bt-link-copy__text");
    const initial = pre.textContent;
    assert.equal(initial.split("\n").length, 45);
    assert.doesNotMatch(f.doc.querySelector("dialog").textContent, /FAKE_SIGNATURE|FAKE_SESSION/);
    f.click("filter-cleaned");
    assert.equal(f.doc.querySelectorAll(".bt-link-copy__row").length, 12);
    assert.equal(pre.textContent, initial);
    f.click("filter-skipped");
    assert.equal(f.doc.querySelectorAll(".bt-link-copy__row").length, 5);
    assert.equal(pre.textContent, initial);
    assert.equal(pre.querySelector('[data-index="4"]'), null);
    f.click("select-all");
    await until(() => !f.doc.querySelector(".bt-link-copy__manual").hidden);
    assert.equal(f.doc.querySelector("textarea").value, initial);
    assert.equal(f.calls.writes.length, 0);

    const duplicates = [items[0], { ...items[0], id: 55, title: "另一个标题" }, items[1]];
    await f.component.run({
      items: duplicates,
      format: "url",
      preview: true,
      revalidate: async () => clone(duplicates),
    });
    const merge = f.doc.querySelectorAll('.bt-link-copy__check input[type="checkbox"]')[1];
    merge.checked = true;
    merge.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    assert.equal(f.doc.querySelector(".bt-link-copy__text").textContent.split("\n").length, 2);
    assert.deepEqual(
      [...f.doc.querySelectorAll(".bt-link-copy__text [data-index]")].map((node) =>
        node.dataset.label
      ),
      ["#01", "#03"],
    );
  } finally {
    f.cleanup();
  }
});

Deno.test("预览后的标题变化必须再次确认，之后才写入新的安全结果", async () => {
  const f = fixture();
  try {
    let latest = clone(items);
    await f.component.run({
      items,
      format: "title",
      preview: true,
      revalidate: async () => clone(latest),
    });
    latest = [{ ...items[0], title: "甲的新标题" }, { ...items[1] }];
    f.click("copy");
    await until(() =>
      f.doc.querySelector(".bt-link-copy__text").textContent.includes("甲的新标题")
    );
    assert.equal(f.calls.writes.length, 0);
    f.click("copy");
    await until(() => f.calls.writes.length === 1);
    assert.match(f.calls.writes[0], /^甲的新标题/);
  } finally {
    f.cleanup();
  }
});

Deno.test("超过 1 MiB 时阻止自动复制和手动全选", async () => {
  const f = fixture();
  try {
    const large = [{ title: "long", url: `https://large.invalid/${"a".repeat(1024 * 1024)}` }];
    await f.component.run({ items: large, format: "url", revalidate: async () => clone(large) });
    assert.equal(f.calls.writes.length, 0);
    assert.match(f.doc.querySelector(".bt-link-copy__summary").textContent, /1 MiB/);
    assert.equal(f.doc.querySelector('[data-action="copy"]').disabled, true);
    assert.equal(f.doc.querySelector('[data-action="select-all"]').disabled, true);
    assert.equal(f.doc.querySelector(".bt-link-copy__text").textContent, "");
  } finally {
    f.cleanup();
  }
});

Deno.test("偏好经宿主回调同步，普通环境顺序保存，无痕和未知环境不访问存储", async () => {
  for (const incognito of [false, true, undefined]) {
    // 显式传入 undefined 时避免夹具默认值将未知环境变成普通环境。
    const f = fixture({ incognito: incognito === undefined ? null : incognito });
    try {
      await f.component.run({
        items,
        format: "title",
        preview: true,
        revalidate: async () => clone(items),
      });
      const format = f.doc.querySelector('.bt-link-copy__format [data-format="markdown"]');
      format.click();
      assert.equal(format.getAttribute("aria-pressed"), "true");
      assert.equal(
        f.doc.querySelector('.bt-link-copy__format [data-format="title"]').getAttribute(
          "aria-pressed",
        ),
        "false",
      );
      assert.match(f.doc.querySelector(".bt-link-copy__text").textContent, /^- \[甲\]\(/);
      const strip = f.doc.querySelector('.bt-link-copy__check input[type="checkbox"]');
      strip.checked = true;
      strip.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      assert.deepEqual(f.calls.prefs.at(-1), { format: "markdown", stripTracking: true });
      if (incognito === false) {
        await until(() => f.calls.storageWrites === 2);
        assert.equal(f.values.browserToolboxLinkCopyBatchFormat, "markdown");
        assert.equal(f.values.browserToolboxLinkCopyStripTracking, true);
      } else {
        await tick();
        assert.equal(f.calls.storageReads, 0);
        assert.equal(f.calls.storageWrites, 0);
      }
      f.click("reset");
      assert.deepEqual(f.calls.prefs.at(-1), { format: "title", stripTracking: false });
      if (incognito === false) await until(() => f.calls.storageWrites === 3);
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("本地偏好保存失败时给出可见提示", async () => {
  const f = fixture({ storageError: true });
  try {
    await f.component.run({
      items,
      format: "title",
      preview: true,
      revalidate: async () => clone(items),
    });
    f.doc.querySelector('.bt-link-copy__format [data-format="markdown"]').click();
    await until(() => f.calls.status.includes("linkCopyPreferenceSaveFailed"));
    assert.equal(f.doc.querySelector(".bt-link-copy__toast").hidden, false);
  } finally {
    f.cleanup();
  }
});

Deno.test("逐行显示安全去留、对应与 UTF-8 字节数，强调内容不污染复制", async () => {
  const f = fixture();
  try {
    const input = [{
      id: 1,
      title: "接口说明",
      url: "https://example.invalid/p?utm_source=FAKE_TRACKING&state=open&x=%2b#part",
      contextLabel: "窗口 2 · 组已折叠",
    }, { id: 2, title: "参考", url: "https://example.invalid/other", contextLabel: "当前窗口" }];
    await f.component.run({
      items: input,
      format: "markdown",
      stripTracking: true,
      preview: true,
      revalidate: () => Promise.resolve(clone(input)),
    });
    const dialog = f.doc.querySelector("dialog");
    const first = dialog.querySelector('.bt-link-copy__row[data-index="0"]');
    assert.match(first.textContent, /已去除 utm_source/);
    assert.match(first.textContent, /保留 state=open, x=%2b, #part/);
    assert.match(first.textContent, /窗口 2 · 组已折叠/);
    const pre = dialog.querySelector(".bt-link-copy__text");
    assert.deepEqual(
      [...pre.querySelectorAll(".bt-link-copy__kept-part")].map((node) => node.textContent),
      [
        "state=open",
        "x=%2b",
        "#part",
      ],
    );
    const expected = pre.textContent;
    assert.doesNotMatch(dialog.textContent, /FAKE_TRACKING/);
    assert.match(
      dialog.querySelector(".bt-link-copy__stats").textContent,
      new RegExp(`${new TextEncoder().encode(expected).length} B UTF-8`),
    );
    first.click();
    assert.match(dialog.querySelector(".bt-link-copy__current").textContent, /#01.*state=open/);
    f.click("copy");
    await until(() => f.calls.writes.length === 1);
    assert.equal(f.calls.writes[0], expected);
    assert.doesNotMatch(f.calls.writes[0], /#01|FAKE_TRACKING/);
  } finally {
    f.cleanup();
  }
});

Deno.test("窗口上下文只接受固定本地文案，失效后清除且区分跳转与关闭", async () => {
  const f = fixture();
  try {
    const input = Array.from({ length: 6 }, (_, index) => ({
      id: index + 1,
      title: `旧标题${index + 1}`,
      url: `https://old${index + 1}.invalid/path`,
      contextLabel: index === 2 ? "窗口 2 · 敏感自定义名" : "当前窗口 · 组已折叠",
    }));
    let latest = clone(input);
    await f.component.run({
      items: input,
      format: "url",
      preview: true,
      revalidate: () => Promise.resolve(clone(latest)),
    });
    const dialog = f.doc.querySelector("dialog");
    assert.match(
      dialog.querySelector('.bt-link-copy__row[data-index="0"]').textContent,
      /当前窗口 · 组已折叠/,
    );
    assert.doesNotMatch(dialog.textContent, /敏感自定义名/);
    latest[1] = { invalid: true, invalidReason: "navigated" };
    latest[3] = { invalid: true, invalidReason: "closed" };
    f.component.invalidate([1, 3]);
    assert.equal(dialog.querySelector(".bt-link-copy__text").textContent, "");
    assert.doesNotMatch(dialog.outerHTML, /旧标题2|旧标题4|old2\.invalid|old4\.invalid|当前窗口/);
    f.click("recheck");
    await until(() => !dialog.querySelector('[data-action="copy"]').hidden);
    assert.match(
      dialog.querySelector(".bt-link-copy__notice").textContent,
      /原选 6 页 · 4 页有效 · 2 页已变化/,
    );
    assert.match(dialog.querySelector('.bt-link-copy__row[data-index="1"]').textContent, /已跳转/);
    assert.match(dialog.querySelector('.bt-link-copy__row[data-index="3"]').textContent, /已关闭/);
    assert.equal(
      dialog.querySelector('.bt-link-copy__row[data-index="1"]').classList.contains(
        "bt-link-copy__row--invalid",
      ),
      true,
    );
    assert.doesNotMatch(dialog.outerHTML, /旧标题2|旧标题4|old2\.invalid|old4\.invalid/);
    latest = clone(input);
    f.click("copy");
    await until(() => f.calls.writes.length === 1);
    assert.equal(
      f.calls.writes[0],
      input.filter((_, index) => index !== 1 && index !== 3).map((item) => item.url).join("\n"),
    );
  } finally {
    f.cleanup();
  }
});

Deno.test("五种语言的窗口编号和折叠文案都可安全显示", async () => {
  for (const locale of ["zh_CN", "zh_TW", "en", "es", "ja"]) {
    const catalog = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
    const f = fixture();
    try {
      globalThis.BrowserToolboxI18n.message = (key) => catalog[key]?.message || key;
      const label = `${
        catalog.tabManageWindowNumber.message.replace("{number}", "2")
      } · ${catalog.tabManageGroupCollapsed.message}`;
      const input = [{ title: "安全资料", url: "https://example.invalid/", contextLabel: label }];
      await f.component.run({
        items: input,
        format: "url",
        preview: true,
        revalidate: () => Promise.resolve(clone(input)),
      });
      assert.ok(f.doc.querySelector(".bt-link-copy__row-detail").textContent.includes(label));
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("手动复制说明数量和格式，全选后显示键帽并可返回调整", async () => {
  const f = fixture({
    clipboard: () => Promise.reject(new Error("denied")),
  });
  try {
    await f.component.run({
      items,
      format: "markdown",
      stripTracking: true,
      revalidate: () => Promise.resolve(clone(items)),
    });
    const dialog = f.doc.querySelector("dialog");
    assert.match(
      dialog.querySelector(".bt-link-copy__manual-description").textContent,
      /2 条Markdown.*去除 1 个跟踪参数/,
    );
    assert.equal(dialog.querySelectorAll(".bt-link-copy__manual-shortcut kbd").length, 2);
    assert.equal(dialog.querySelector('[data-action="close-footer"]').textContent, "关闭");
    f.click("select-all");
    await until(() => !dialog.querySelector(".bt-link-copy__manual-selected").hidden);
    assert.equal(dialog.querySelector(".bt-link-copy__manual-selected").textContent, "已全选 2 条");
    f.click("back");
    assert.equal(dialog.classList.contains("is-manual"), false);
    assert.equal(dialog.querySelector('[data-action="close-footer"]').textContent, "返回调整");
    assert.equal(f.calls.writes.length, 1);
  } finally {
    f.cleanup();
  }
});

async function prepareManual(f, revalidate, format = "url") {
  await f.component.run({ items, format, preview: true, revalidate });
  f.click("select-all");
  await until(() => !f.doc.querySelector(".bt-link-copy__manual-selected").hidden);
  return f.doc.querySelector("textarea");
}

function requestManualCopy(f, area) {
  const event = new f.dom.window.Event("copy", { bubbles: true, cancelable: true });
  area.dispatchEvent(event);
  return event;
}

Deno.test("手动复制时重新核实未通知的来源变化，不放行旧选区", async () => {
  for (const change of ["title", "context", "navigation", "closed", "failure"]) {
    const f = fixture();
    try {
      let latest = clone(items);
      const area = await prepareManual(f, async () => latest && clone(latest));
      if (change === "title") latest[0].title = "更新后的标题";
      if (change === "context") latest[0].contextLabel = "当前窗口";
      if (change === "navigation") latest[0].url = "https://new.invalid/";
      if (change === "closed") latest[0] = { invalid: true, invalidReason: "closed" };
      if (change === "failure") latest = null;
      const event = requestManualCopy(f, area);
      assert.equal(event.defaultPrevented, true, change);
      await until(() => f.doc.querySelector(".bt-link-copy__manual").hidden);
      assert.deepEqual(f.calls.writes, [], change);
      assert.equal(f.doc.querySelector(".bt-link-copy__manual").hidden, true, change);
      if (change === "title") {
        assert.match(f.doc.querySelector("dialog").textContent, /更新后的标题/);
      } else if (change === "context") {
        assert.match(f.doc.querySelector("dialog").textContent, /当前窗口/);
      } else {
        assert.doesNotMatch(f.doc.querySelector(".bt-link-copy__text").textContent, /a\.invalid/);
      }
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("手动复制重新核实后只写入用户选中的实际范围", async () => {
  const f = fixture();
  try {
    let checks = 0;
    const area = await prepareManual(f, async () => {
      checks++;
      return clone(items);
    });
    area.setSelectionRange(5, 24, "backward");
    const expected = area.value.slice(5, 24);
    const previousChecks = checks;
    assert.equal(requestManualCopy(f, area).defaultPrevented, true);
    await until(() => f.calls.writes.length === 1);
    assert.equal(checks, previousChecks + 1);
    assert.deepEqual(f.calls.writes, [expected]);
  } finally {
    f.cleanup();
  }
});

Deno.test("手动复制复核期间选区改变、关闭、失效或重复请求都不写旧值", async () => {
  for (const action of ["selection", "text", "close", "cancel", "invalidate", "repeat"]) {
    const f = fixture();
    try {
      let gate = null;
      const area = await prepareManual(f, () => gate ? gate.promise : Promise.resolve(clone(items)));
      gate = deferred();
      assert.equal(requestManualCopy(f, area).defaultPrevented, true, action);
      if (action === "selection") area.setSelectionRange(1, 4);
      if (action === "text") area.value += "changed";
      if (action === "close") f.click("close");
      if (action === "cancel") {
        f.doc.querySelector("dialog").dispatchEvent(
          new f.dom.window.Event("cancel", { bubbles: false, cancelable: true }),
        );
      }
      if (action === "invalidate") f.component.invalidate();
      if (action === "repeat") assert.equal(requestManualCopy(f, area).defaultPrevented, true);
      gate.resolve(clone(items));
      await tick();
      assert.deepEqual(f.calls.writes, [], action);
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("剪贴板 API 不可用或拒绝时，受控同步回退只放行一次已核实选区", async () => {
  for (const mode of ["unavailable", "denied"]) {
    const f = fixture({ clipboard: () => Promise.reject(new Error("denied")) });
    try {
      let checks = 0;
      const area = await prepareManual(f, async () => {
        checks++;
        return clone(items);
      });
      if (mode === "unavailable") {
        Object.defineProperty(f.dom.window.navigator, "clipboard", { configurable: true, value: undefined });
      }
      area.setSelectionRange(3, 15);
      const expected = area.value.slice(3, 15);
      const copied = [];
      let commands = 0;
      f.doc.execCommand = (command) => {
        assert.equal(command, "copy");
        commands++;
        const permitted = requestManualCopy(f, area);
        if (!permitted.defaultPrevented) {
          copied.push(area.value.slice(area.selectionStart, area.selectionEnd));
        }
        assert.equal(requestManualCopy(f, area).defaultPrevented, true);
        return !permitted.defaultPrevented;
      };
      const previousChecks = checks;
      assert.equal(requestManualCopy(f, area).defaultPrevented, true);
      await until(() => commands === 1);
      assert.deepEqual(copied, [expected], mode);
      assert.equal(checks, previousChecks + (mode === "denied" ? 2 : 1), mode);
      assert.deepEqual(f.calls.writes, mode === "denied" ? [expected] : [], mode);
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("先前写入已拒绝时，手动复制重新核实后直接使用同步回退", async () => {
  const f = fixture({ clipboard: () => Promise.reject(new Error("denied")) });
  try {
    let checks = 0, commands = 0;
    const revalidate = async () => {
      checks++;
      return clone(items);
    };
    assert.equal((await f.component.run({ items, format: "url", revalidate })).status, "manual");
    assert.equal(f.calls.writes.length, 1);
    f.click("select-all");
    await until(() => !f.doc.querySelector(".bt-link-copy__manual-selected").hidden);
    const area = f.doc.querySelector("textarea");
    area.setSelectionRange(2, 13);
    const expected = area.value.slice(2, 13), copied = [];
    f.doc.execCommand = () => {
      commands++;
      const event = requestManualCopy(f, area);
      if (!event.defaultPrevented) copied.push(area.value.slice(area.selectionStart, area.selectionEnd));
      return !event.defaultPrevented;
    };
    const previousChecks = checks;
    assert.equal(requestManualCopy(f, area).defaultPrevented, true);
    await until(() => commands === 1);
    assert.equal(checks, previousChecks + 1);
    assert.deepEqual(copied, [expected]);
    assert.equal(f.calls.writes.length, 1);
  } finally {
    f.cleanup();
  }
});

Deno.test("等待剪贴板拒绝期间来源变化，回退前再次核实且不写旧值", async () => {
  const gate = deferred();
  const f = fixture({
    clipboard: async () => {
      await gate.promise;
      throw new Error("denied");
    },
  });
  try {
    let latest = clone(items), commands = 0;
    const area = await prepareManual(f, async () => clone(latest));
    f.doc.execCommand = () => { commands++; return true; };
    assert.equal(requestManualCopy(f, area).defaultPrevented, true);
    await until(() => f.calls.writes.length === 1);
    latest[0].url = "https://new.invalid/";
    gate.resolve();
    await until(() => f.doc.querySelector(".bt-link-copy__manual").hidden);
    assert.equal(commands, 0);
    assert.doesNotMatch(f.doc.querySelector(".bt-link-copy__text").textContent, /a\.invalid/);
  } finally {
    gate.resolve();
    f.cleanup();
  }
});

Deno.test("等待异步拒绝期间取消、失效或重复时不执行同步回退", async () => {
  for (const action of ["selection", "close", "invalidate", "repeat"]) {
    const gate = deferred();
    const f = fixture({
      clipboard: async () => {
        await gate.promise;
        throw new Error("denied");
      },
    });
    try {
      let commands = 0;
      const area = await prepareManual(f, async () => clone(items));
      f.doc.execCommand = () => { commands++; return true; };
      assert.equal(requestManualCopy(f, area).defaultPrevented, true);
      await until(() => f.calls.writes.length === 1);
      if (action === "selection") area.setSelectionRange(1, 4);
      if (action === "close") f.click("close");
      if (action === "invalidate") f.component.invalidate();
      if (action === "repeat") assert.equal(requestManualCopy(f, area).defaultPrevented, true);
      gate.resolve();
      await tick();
      assert.equal(commands, 0, action);
    } finally {
      gate.resolve();
      f.cleanup();
    }
  }
});

Deno.test("同步回退失败或选区被更改时保持阻止并提示，之后可安全重试", async () => {
  for (const mode of ["missing", "failure", "selection", "no-event"]) {
    const f = fixture();
    try {
      const area = await prepareManual(f, async () => clone(items));
      Object.defineProperty(f.dom.window.navigator, "clipboard", { configurable: true, value: undefined });
      let commands = 0;
      if (mode !== "missing") {
        f.doc.execCommand = () => {
          commands++;
          if (mode === "selection") {
            area.setSelectionRange(2, 8);
            assert.equal(requestManualCopy(f, area).defaultPrevented, true);
          }
          return mode === "no-event";
        };
      }
      assert.equal(requestManualCopy(f, area).defaultPrevented, true);
      await until(() => f.calls.status.includes("linkCopyWriteFailed"));
      assert.equal(commands, mode === "missing" ? 0 : 1);
      assert.deepEqual(f.calls.writes, []);
      area.select();
      f.doc.execCommand = () => {
        commands++;
        return !requestManualCopy(f, area).defaultPrevented;
      };
      assert.equal(requestManualCopy(f, area).defaultPrevented, true);
      await until(() => commands === (mode === "missing" ? 1 : 2));
    } finally {
      f.cleanup();
    }
  }
});
