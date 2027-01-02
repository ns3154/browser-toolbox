// SPDX-License-Identifier: GPL-3.0-or-later
import { strict as assert } from "node:assert";
import { runInContext } from "node:vm";
import { JSDOM, VirtualConsole } from "jsdom";
import { placement } from "../../../background_scripts/browser_toolbox/page_actions/tool_page_source_capture.js";

const source = (name) =>
  Deno.readTextFileSync(
    new URL(
      "../../../content_scripts/browser_toolbox/page_actions/tool_page_source_" + name + ".js",
      import.meta.url,
    ),
  );
const screen = source("screen");
const plain = (data) => JSON.parse(JSON.stringify(data));

// 只在独立虚拟机读取闭包内的纯函数。会话测试运行原文件，不替换事件来源或授权判断。
function geometry(test) {
  const dom = new JSDOM("", { runScripts: "outside-only" });
  try {
    const helpers = screen.slice(
      screen.indexOf("  const clip"),
      screen.indexOf("  function watchRegion"),
    );
    test(
      runInContext(
        helpers + "\n({pixelSpan, placeBar, rectangle, dragRect, nudge})",
        dom.getInternalVMContext(),
      ),
    );
  } finally {
    dom.window.close();
  }
}
Deno.test("四角热区偏移保持对角，反向拖出视口仍有有效选区", () =>
  geometry(({ dragRect }) => {
    const r = { x: 40, y: 30, width: 60, height: 50 };
    for (const corner of ["nw", "ne", "sw", "se"]) {
      const left = corner.endsWith("w"), top = corner.startsWith("n");
      const px = (left ? 40 : 100) + 3, py = (top ? 30 : 80) - 2;
      const start = { corner, px, py, r };
      assert.deepEqual(plain(dragRect(start, px, py, 120, 90)), r);
      assert.deepEqual(plain(dragRect(start, left ? -50 : 160, top ? -50 : 160, 120, 90)), {
        x: left ? 0 : 40,
        y: top ? 0 : 30,
        width: left ? 100 : 80,
        height: top ? 80 : 60,
      });
      assert.deepEqual(plain(dragRect(start, left ? 160 : -50, top ? 160 : -50, 120, 90)), {
        x: left ? 100 : 0,
        y: top ? 80 : 0,
        width: left ? 20 : 40,
        height: top ? 10 : 30,
      });
    }
  }));
Deno.test("订单样例坐标与后台裁剪换算一致，分数倍率取整，两轴独立限位", () =>
  geometry(({ dragRect, nudge, pixelSpan }) => {
    const draw = dragRect({ px: 159, py: 110 }, 1278, 790, 1440, 900);
    const moved = nudge(draw, 1, 0, false, 1440, 900);
    const region = nudge(moved, 1, 0, true, 1440, 900);
    assert.deepEqual(plain(region), { x: 160, y: 110, width: 1120, height: 680 });
    for (const dpr of [0.8, 1, 1.25, 1.5, 2]) {
      const p = placement(
        { region, width: 1440, height: 900, dpr },
        1440 * dpr,
        900 * dpr,
        "region",
      );
      assert.equal(pixelSpan(region.x, region.width, 1440, dpr), p.w);
      assert.equal(pixelSpan(region.y, region.height, 900, dpr), p.h);
    }
    const edge = { x: 119, y: 89, width: 1, height: 1 };
    for (const shift of [true, false]) {
      assert.deepEqual(plain(nudge(edge, 1, 1, shift, 120, 90)), edge);
    }
    assert.deepEqual(plain(nudge(edge, -1, -1, true, 120, 90)), edge);
  }));
Deno.test("深色条优先右下，再上移、侧放，极窄或高窗仍在可用空间内", () =>
  geometry(({ placeBar }) => {
    assert.deepEqual(
      plain(placeBar({ x: 160, y: 110, width: 1120, height: 680 }, 1440, 900, 260, 34)),
      [1020, 798],
    );
    assert.deepEqual(plain(placeBar({ x: 0, y: 90, width: 90, height: 10 }, 300, 100, 260, 34)), [
      0,
      48,
    ]);
    assert.deepEqual(plain(placeBar({ x: 300, y: 0, width: 20, height: 60 }, 320, 60, 260, 34)), [
      32,
      26,
    ]);
    for (const [w, h] of [[1440, 900], [720, 500], [240, 120], [320, 2000], [80, 34]]) {
      const bw = Math.min(w, 270), bh = Math.min(h, 72);
      for (const x of [0, w - 1]) {
        for (const y of [0, h - 1]) {
          const [left, top] = placeBar({ x, y, width: w - x, height: h - y }, w, h, bw, bh);
          assert(left >= 0 && top >= 0 && left + bw <= w && top + bh <= h);
        }
      }
    }
  }));

async function withPage(test, scope = "region", beforeBegin) {
  const errors = [], console = new VirtualConsole();
  console.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM("<!doctype html><button>原页焦点</button><p>原文</p>", {
    url: "https://example.test/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole: console,
  });
  const w = dom.window, d = w.document, original = d.querySelector("button");
  const attach = w.Element.prototype.attachShadow;
  let shadow;
  w.Element.prototype.attachShadow = function (options) {
    shadow = attach.call(this, options);
    return shadow;
  };
  // jsdom 不布局，给定视口参数，真实位置和焦点环外观交浏览器验证。
  Object.defineProperty(d, "scrollingElement", { value: d.documentElement });
  Object.assign(w, {
    innerWidth: 1440,
    innerHeight: 900,
    visualViewport: { scale: 1, width: 1440, height: 900 },
  });
  original.focus();
  const selection = w.getSelection();
  if (scope !== "outline") selection.selectAllChildren(d.querySelector("p"));
  const messages = {
    studioPageSourceCapture: "截图",
    studioPageSourceRegion: "区域",
    studioPageSourceDrag: "方向键移动",
    studioPageSourceCancel: "取消",
    studioPageSourceConfirm: "允许本次操作",
    studioPageSourceConfirmRegion: "确认截取",
  };
  for (const code of [source("read"), screen, source("session")]) {
    runInContext(code, dom.getInternalVMContext());
  }
  const call = (op) =>
    w.BrowserToolboxPageSourceSession(op, {
      key: "p6",
      scope,
      action: "Capture",
      messages,
      url: w.location.href,
      until: Date.now() + 10000,
    });
  try {
    beforeBegin?.(w);
    assert.deepEqual(plain(await call("begin")), { ok: true, value: true });
    assert.equal(shadow.host.shadowRoot, null);
    await test({ call, w, d, shadow });
    await call("close");
    assert.equal(shadow.host.isConnected, false);
    assert.equal(d.activeElement, original);
    if (scope !== "outline") assert.equal(selection.toString(), "原文");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(errors, []);
  } finally {
    await call("close");
    w.close();
  }
}
Deno.test("闭合选区、提示与取消焦点，合成确认和键盘不能授权，撤销后清理", () =>
  withPage(async ({ call, shadow, w }) => {
    const [no, yes] = shadow.querySelectorAll("button");
    assert.equal(shadow.activeElement, no);
    assert.equal(no.textContent, "取消 (Esc)");
    assert.equal(yes.textContent, "确认截取");
    assert.equal(yes.getAttribute("aria-label"), "允许本次操作");
    assert.equal(shadow.querySelector("strong").textContent, "720 × 450 px");
    assert.equal(shadow.querySelector("section").style.backgroundColor, "rgb(24, 41, 32)");
    assert.deepEqual([...shadow.querySelectorAll("[data-corner]")].map((n) => n.dataset.corner), [
      "nw",
      "ne",
      "sw",
      "se",
    ]);
    yes.click();
    for (const key of ["Tab", "ArrowRight", "Escape", "Enter"]) {
      no.dispatchEvent(new w.KeyboardEvent("keydown", { bubbles: true, composed: true, key }));
    }
    assert.equal(shadow.activeElement, no);
    assert.equal((await call("status")).value.authorized, false);
    assert.equal((await call("measure")).code, "RESTRICTED_PAGE");
    await call("close");
    assert.equal((await call("status")).code, "CANCELLED");
  }));
for (
  const [name, change] of [
    ["分辨率", ({ w }) => w.devicePixelRatio = 2],
    ["窗口", ({ w }) => w.innerWidth--],
    ["滚动", ({ w }) => w.scrollY++],
    ["宿主移除", ({ shadow }) => shadow.host.remove()],
  ]
) {
  Deno.test("区域授权前失效并清理 · " + name, () =>
    withPage(async (page) => {
      change(page);
      assert.equal((await page.call("status")).code, "SOURCE_CHANGED");
    }));
}
Deno.test("区域选择期间普通背景文本变动不中断", () =>
  withPage(async ({ d, call }) => {
    d.querySelector("button").textContent = "网页焦点";
    const status = await call("status");
    assert.equal(status.ok, true);
    assert.equal(status.value.authorized, false);
  }));
for (const scope of ["full", "outline", "visible"]) {
  Deno.test("其他范围仍使用原授权入口 · " + scope, () =>
    withPage(async ({ shadow, call }) => {
      assert.equal(shadow.querySelector("[data-region]"), null);
      assert.equal(shadow.querySelector("button").textContent, "取消");
      assert.equal((await call("status")).value.authorized, false);
    }, scope));
}

Deno.test("缩放不可恢复旧授权，关闭后重选且普通属性变动不中断", () =>
  withPage(async ({ w, call, d }) => {
    w.innerHeight = 640;
    assert.equal((await call("status")).code, "SOURCE_CHANGED");
    w.innerHeight = 900;
    assert.equal((await call("status")).code, "SOURCE_CHANGED");
    await call("close");
    assert.equal((await call("begin")).ok, true);
    d.querySelector("button").setAttribute("hidden", "");
    const hiddenStatus = await call("status");
    assert.equal(hiddenStatus.ok, true);
    assert.equal(hiddenStatus.value.authorized, false);
    d.querySelector("button").removeAttribute("hidden");
    const restoredStatus = await call("status");
    assert.equal(restoredStatus.ok, true);
    assert.equal(restoredStatus.value.authorized, false);
  }));

function captureTrustedEventDispatch(w) {
  const original = w.addEventListener.bind(w);
  const listeners = [];
  w.addEventListener = (type, listener, options) => {
    listeners.push({ type, listener, options });
    return original(type, listener, options);
  };
  return (type, target) => {
    for (const entry of listeners) {
      if (entry.type === type && entry.options?.capture && !entry.options?.signal?.aborted) {
        entry.listener.call(w, { type, target, isTrusted: true });
      }
    }
  };
}

Deno.test("局部容器可信滚动不中断选区，顶层滚动与窗口缩放仍失效", () => {
  let dispatch;
  return withPage(
    async ({ w, d, call }) => {
      const inner = d.createElement("div");
      d.body.append(inner);
      dispatch("scroll", inner);
      const innerStatus = await call("status");
      assert.equal(innerStatus.ok, true);
      assert.equal(innerStatus.value.authorized, false);

      dispatch("scroll", d);
      assert.equal((await call("status")).code, "SOURCE_CHANGED");
      await call("close");

      assert.equal((await call("begin")).ok, true);
      dispatch("scroll", d.scrollingElement);
      assert.equal((await call("status")).code, "SOURCE_CHANGED");
      await call("close");

      assert.equal((await call("begin")).ok, true);
      // 同尺寸空 resize（如切页/合成器同步）不误杀当前选区。
      dispatch("resize", w);
      const sameSizeStatus = await call("status");
      assert.equal(sameSizeStatus.ok, true);
      assert.equal(sameSizeStatus.value.authorized, false);

      // 视口尺寸真实变化触发 resize 后永久失效，即使随后还原原尺寸也不能恢复。
      w.innerWidth = 1200;
      dispatch("resize", w);
      w.innerWidth = 1440;
      assert.equal((await call("status")).code, "SOURCE_CHANGED");
    },
    "region",
    (w) => {
      dispatch = captureTrustedEventDispatch(w);
    },
  );
});
