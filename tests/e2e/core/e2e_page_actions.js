#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 通过原生工具栏打开面板，用独立无头浏览器的真实按键和点击操作闭合 Shadow DOM。
import {
  assert,
  bounded,
  startIsolatedBrowser,
  waitFor,
  waitForSourceReady,
} from "../helpers/tab_full_text_test_helpers.js";
import * as path from "@std/path";

let imageData, imageRequests = 0;
const serveImage = () => {
  imageRequests++;
  return new Response(imageData, {
    headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
  });
};
const other = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, serveImage);
const cross = "http://127.0.0.1:" + other.addr.port;
const fixture = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>本地网页工具</title>
<style>
 body{margin:24px; font:16px/1.6 sans-serif; max-width:720px}
 table{border-collapse:collapse} td,th{padding:6px;border:1px solid #aaa}
 .off{display:none}
</style>
<body><h1>资料页</h1><section id="text">Alpha 同步 beta。<strong>AL</strong>PHA，下一处。<b>beta</b></section>
<label>草稿 <input id="draft" value="alpha beta"></label>
<p contenteditable="true">alpha beta</p>
<table id="product"><caption>商品</caption>
<thead><tr><th>项目</th><th>明细</th><th>数量</th></tr></thead>
<tbody><tr><td rowspan="2">东区</td><td>苹果<br>新品</td><td>17</td></tr>
<tr><td>橙子</td><td>23</td></tr>
<tr class="off"><td colspan="3">不可导出</td></tr>
<tr><td>西区</td><td colspan="2">合并列</td></tr></tbody></table>
<table id="formula"><tr><th>输入</th><th>价格</th></tr><tr><td><a href="/unexpected">公式</a></td><td>=1+1</td></tr></table>
<div id="pictures"><img src="/sample.png"><img src="/sample.png">
<img src="/sample.png?local=sample"><img src="${cross}/cross.png"></div>
<script>
for (const [width,height,color] of [[128,96,"#15803d"],[240,160,"#315bc8"]]) {
  const canvas = document.createElement("canvas");
  canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext("2d");
  ctx.fillStyle=color;ctx.fillRect(0,0,width,height);
  const img=new Image();
  img.alt="样本"+width;
  img.src=canvas.toDataURL("image/png");
  document.getElementById("pictures").append(img);
}
</script><div style="height: 120vh"></div><p>beta 末尾</p></body></html>`;
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
  if (new URL(request.url).pathname === "/sample.png") return serveImage();
  if (new URL(request.url).pathname === "/favicon.ico") return new Response(null, { status: 204 });
  return new Response(fixture, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
});
const origin = "http://127.0.0.1:" + server.addr.port;
const downloads = await Deno.makeTempDir({ prefix: "browser-toolbox-page-export-" });
let started, browser, worker, source, base, client;
const blocked = [], errors = [];
async function popup(action, { expectedFailure = "", paused = false } = {}) {
  await source.bringToFront();
  await source.waitForFunction(() => !document.hidden && document.hasFocus(), { timeout: 8000 });
  const opening = browser.waitForTarget((target) => target.url() === base + "/pages/action.html", {
    timeout: 12000,
  });
  await bounded(worker.evaluate(() => chrome.action.openPopup()), 12000, "工具栏弹窗没有打开");
  const target = await opening;
  const session = await target.createCDPSession();
  const read = async (expression) => {
    const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error("弹窗检查失败");
    return result.value;
  };
  const selector = JSON.stringify('[data-page-action="' + action + '"]');
  try {
    await waitFor(
      () =>
        read(`document.readyState === "complete" &&
      Boolean(document.querySelector(".bt-popup-surface button[data-tool-id]")) &&
      Boolean(document.querySelector("#bt-popup-drawer-toggle"))`),
      "工具栏找不到网页工具",
    );
    // V6 默认开发者布局将页面动作放在抽屉内，若当前未展开则先点击展开。
    await read(`(() => {
      const btn = document.querySelector(${selector});
      if (btn && btn.closest("#bt-popup-drawer")?.hidden) {
        document.querySelector("#bt-popup-drawer-toggle")?.click();
      }
      return true;
    })()`);
    await waitFor(() => read(`Boolean(document.querySelector(${selector})) && !document.querySelector(${selector}).closest("[hidden]")`),
      "网页工具按钮未展开可见");
    assert(
      await read(`chrome.runtime.getContexts({contextTypes:["POPUP"]}).then(list=>
      list.some(item=>item.documentUrl===location.href && !item.incognito))`),
      "扩展弹窗上下文不正确",
    );
    // 暂停时三个原生按钮都应禁用，恢复后也要逐个核对，再用真实指针点击。
    await waitFor(
      () => read(`(() => {
        const buttons = [...document.querySelectorAll("button[data-page-action]")];
        return buttons.length === 3 && ["tables", "images", "highlight"].every(name =>
          buttons.some(b => b.dataset.pageAction === name && b.disabled === ${paused} &&
            !b.closest("[hidden]") && b.getClientRects().length > 0 &&
            (!${paused} || b.title.includes(BrowserToolboxI18n.message("pageActionPaused"))))
        ) && (!${paused} || document.querySelector(".bt-popup-banner-text")?.textContent ===
          BrowserToolboxI18n.message("popupAllSitesPaused"));
      })()`),
      paused ? "暂停后应禁用三种页面动作并说明原因" : "三种页面动作应全部可用",
    );
    if (paused) {
      // 只在本次原生弹窗中计数，所有消息原样转发。即使后台拒绝，也不能掩盖前端误发请求。
      const watching = await read(`(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        globalThis.__pageActionRequests = 0;
        const watched = (...args) => {
          if (args[0]?.handler === "browserToolbox.pageAction") globalThis.__pageActionRequests++;
          return send(...args);
        };
        chrome.runtime.sendMessage = watched;
        return chrome.runtime.sendMessage === watched;
      })()`);
      assert(watching, "未能监听原生弹窗发出的页面动作请求");
    }
    await read(`document.fonts.ready.then(()=>{
      document.querySelector(${selector}).scrollIntoView({block:"nearest"});
      document.addEventListener("pointermove",e=>{if(e.isTrusted)globalThis.__pageHit=
        e.target.closest('button')?.dataset.pageAction},true);
      return true;
    })`);
    const geometry = `new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const b=document.querySelector(${selector}), r=b.getBoundingClientRect();
      const x=r.x+r.width/2, y=r.y+r.height/2;
      resolve(b.disabled === ${paused} && b.contains(document.elementFromPoint(x,y)) ? {x,y} : null);
    })))`;
    const point = await waitFor(
      async () => {
        const p = await read(geometry);
        if (!p) return;
        await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
        await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p });
        const again = await read(geometry);
        return again && Math.abs(again.x - p.x) < 0.5 && Math.abs(again.y - p.y) < 0.5 &&
            await read("globalThis.__pageHit") === action
          ? p
          : null;
      },
      "真实指针无法命中弹窗按钮 " + action,
      10000,
    );
    for (const type of ["mousePressed", "mouseReleased"]) {
      await session.send("Input.dispatchMouseEvent", {
        type,
        button: "left",
        clickCount: 1,
        ...point,
      })
        .catch((error) => {
          if (type !== "mouseReleased" || browser.targets().includes(target)) throw error;
        });
    }
    if (paused) {
      const inactive = await read(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() =>
        resolve(globalThis.__pageActionRequests === 0 &&
          document.querySelector(${selector})?.disabled === true &&
          !document.querySelector(".bt-popup-inline-error"))
      )))`);
      assert(inactive, "点击暂停中的按钮发出了请求或显示了可重试错误");
    } else if (expectedFailure) {
      await waitFor(
        () =>
          read(`(() => {
            const err = document.querySelector('.bt-popup-inline-error[data-error-for="page:' + ${JSON.stringify(action)} + '"]');
            return Boolean(err && err.textContent === BrowserToolboxI18n.message(${JSON.stringify(expectedFailure)})) &&
              !document.querySelector(${selector}).disabled;
          })()`),
        "工具不可用时没有给出正确原因 " + expectedFailure,
        6000,
      );
    }
    if (paused || expectedFailure) {
      assert(!await panel(), "被拒绝时仍向网页挂载了面板");
      await session.send("Runtime.evaluate", { expression: "globalThis.close()" }).catch(() => {});
      await waitFor(() => !browser.targets().includes(target), "拒绝后无法关闭弹窗");
      await focusAfterPopup(action, false);
      return;
    }
    await waitFor(
      async () => {
        if (!browser.targets().includes(target)) return true;
        const status = await read(`document.querySelector('.bt-popup-inline-error[data-error-for="page:' + ${JSON.stringify(action)} + '"]')?.textContent || ""`)
          .catch(() => "");
        if (status) throw new Error(action + " 打开失败：" + status);
        return false;
      },
      "面板打开后弹窗应关闭",
      10000,
    );
  } finally {
    await session.detach().catch(() => {});
  }
}

// 通过 DOM 协议访问闭合根，不向产品注入公开的穿透入口。
async function panel() {
  const { root } = await client.send("DOM.getDocument", { depth: 3, pierce: true });
  const html = root.children.find((n) => n.nodeName === "HTML");
  const hosts = html.children.filter((n) =>
    n.nodeName === "DIV" &&
    n.attributes.some((v) => v.includes("--bt-panel-width")) &&
    n.shadowRoots?.[0]?.shadowRootType === "closed"
  );
  assert(hosts.length <= 1, "重复创建网页面板");
  // 卸载期间节点可在两条协议命令之间消失。存在性检查只看同一份树，
  // 真正操作面板时才解析节点，解析失败仍须报错。
  return hosts.length ? hosts[0].shadowRoots[0] : null;
}

async function inside(fn, ...args) {
  const shadow = await panel();
  assert(shadow, "网页工具面板未挂载");
  const { object } = await client.send("DOM.resolveNode", { nodeId: shadow.nodeId });
  const objectId = object.objectId;
  assert(objectId, "未能解析网页工具面板");
  try {
    const { result, exceptionDetails } = await client.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: "function(...args){return (" + String(fn) + ")(this,...args)}",
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error("检查网页工具失败：" + exceptionDetails.text);
    return result.value;
  } finally {
    await client.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

async function click(selector) {
  const point = await waitFor(
    () =>
      inside(async (root, selector) => {
        const node = root.querySelector(selector);
        if (!node || node.disabled) return;
        node.scrollIntoView({ block: "nearest" });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const box = node.getBoundingClientRect(),
          x = box.left + box.width / 2,
          y = box.top + box.height / 2;
        if (node.contains(root.elementFromPoint(x, y))) return { x, y };
      }, selector),
    "无法点击面板控件 " + selector,
    6000,
  );
  await source.mouse.click(point.x, point.y);
}

// 无头 Chrome 关闭原生弹窗后，活动标签仍可见，但键盘焦点可能停在工具栏。
// 只在原合成页确实仍是活动标签时用真实点击接回焦点，不能切回被替换的标签。
async function focusAfterPopup(action, hasPanel) {
  const deadline = performance.now() + 8000;
  const remaining = () => Math.max(1, deadline - performance.now());
  const restore = async () => {
    const state = await source.evaluate(() => ({
      visible: !document.hidden,
      focused: document.hasFocus(),
    }));
    assert(state.visible, action + " 弹窗关闭后来源页被隐藏");
    if (!state.focused) {
      const active = await worker.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        return tab?.url === url;
      }, source.url());
      assert(active, action + " 弹窗关闭后活动标签已改变");
      await source.bringToFront();
      // 标题没有业务动作。拒绝打开时没有面板，点击合成页预留的空白边距。
      if (hasPanel) await click("#bt-heading");
      else await source.mouse.click(1, 1);
      console.log(action + " 弹窗关闭后已点击原页面，等待焦点确认");
    }
    await source.waitForFunction(() => document.hasFocus() && !document.hidden, {
      timeout: remaining(),
      polling: 50,
    });
  };
  await bounded(restore(), 8000, action + " 弹窗关闭后来源页未恢复原生焦点");
}

async function open(action) {
  await popup(action);
  await waitFor(panel, "弹窗关闭后未出现工具面板 " + action, 8000);
  await focusAfterPopup(action, true);
  const state = await inside((root) => {
    const shell = root.querySelector(".bt-shell"), main = root.querySelector("main");
    const box = shell.getBoundingClientRect(), viewport = root.ownerDocument.documentElement;
    return {
      title: root.getElementById("bt-heading").textContent,
      fits: box.left >= 11 && box.top >= 11 && box.right <= viewport.clientWidth - 11 &&
        box.bottom <= viewport.clientHeight - 11,
      visible: shell.offsetHeight > 0 && main.childElementCount > 0,
      closed: root.host.shadowRoot === null,
      overflow: main.scrollWidth - main.clientWidth,
      theme: shell.style.colorScheme,
    };
  });
  assert(
    state.fits && state.closed && state.visible && state.title &&
      !state.title.startsWith("pageAction") &&
      state.overflow <= 2,
    "面板内容、隔离、翻译或宽度异常 " + JSON.stringify(state),
  );
  return state;
}

async function escape() {
  await source.keyboard.press("Escape");
  await waitFor(async () => !await panel(), "按 Esc 没有卸载面板", 4000);
}

async function clipboard() {
  return await worker.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({ active: true })).find((tab) => tab.url === url);
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => globalThis.__pageCopy.slice(),
    });
    return result;
  }, source.url());
}

async function downloaded(filename) {
  return await waitFor(
    async () => {
      const data = await Deno.readFile(path.join(downloads, filename)).catch(() => null);
      return data?.length > 0 && data;
    },
    "未收到下载文件 " + filename,
    8000,
  );
}

async function checkTables() {
  console.log("验证选表、合并与隐藏单元格、复制、五种格式与公式防护");
  await open("tables");
  await waitFor(
    () => inside((root) => root.querySelectorAll("#bt-tables-source option").length === 2),
    "标准表格未加载",
  );
  const preview = await inside((root) => root.querySelector("#bt-tables-preview").textContent);
  assert(
    preview.includes("东区") && preview.includes("新品") && preview.includes("合并列") &&
      !preview.includes("不可导出"),
    "单元格预览出现丢失或带入隐藏行",
  );
  await click("#bt-tables-copy");
  const copied = await waitFor(async () => (await clipboard())[0], "没有写入测试剪贴板");
  assert(
    copied.includes("项目\t明细\t数量") && copied.includes("橙子") &&
      copied.includes("苹果") && !copied.includes("不可导出"),
    "电子表格内容异常",
  );
  await click("#bt-tables-output summary");
  const format = async (value) => {
    // 复用 Puppeteer select 的事件顺序，避开各系统原生下拉菜单的按键差异。
    const selected = await inside((root, value) => {
      const select = root.querySelector("#bt-tables-format");
      if (!select?.isConnected || select.disabled || !select.getClientRects().length) return false;
      const option = [...select.options].find((item) => item.value === value && !item.disabled);
      if (!option) return false;
      select.focus();
      option.selected = true;
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return root.activeElement === select && select.value === value;
    }, value);
    assert(selected, "无法选择输出格式 " + value);
    return await inside((root) => root.querySelector("#bt-tables-output textarea").value);
  };
  const md = await format("markdown");
  assert(md.includes("|") && md.includes("西区") && md.includes("新品"), "Markdown 预览异常");
  const json = await format("json");
  assert(Array.isArray(JSON.parse(json)) && json.includes("橙子"), "JSON 预览异常");
  await click("#bt-tables-download");
  assert(new TextDecoder().decode(await downloaded("table.json")) === json, "下载文件与预览不一致");
  const sql = await format("sql");
  assert(/INSERT INTO/i.test(sql) && sql.includes("橙子"), "SQL 预览异常");
  await format("csv");
  await click("#bt-tables-pick");
  await source.click("#formula a");
  await waitFor(
    () => inside((root) => root.querySelector("#bt-tables-source").value === "1"),
    "点选未切换到第二个表格",
  );
  const csv = await inside((root) => root.querySelector("#bt-tables-output textarea").value);
  assert(
    csv.includes("'=1+1") && csv.includes("公式") && source.url() === origin + "/fixtures",
    "公式未转义或在选择时发生导航",
  );
  await click(".bt-heading button");
  await waitFor(async () => !await panel(), "表格工具未关闭");
}

async function checkHighlight() {
  console.log("验证多关键词匹配、跨节点定位、键盘隔离和清除");
  const before = await source.$eval("#text", (node) => node.innerHTML);
  const editorUrl = base + "/pages/highlight_input.html";
  // 公开资源可以被普通网页嵌入，只有工具栏发起并验证过原文档的实例才提供可用输入框。
  await source.evaluate((url) => {
    const frame = document.createElement("iframe");
    frame.id = "unbound-editor";
    frame.src = url;
    document.body.append(frame);
  }, editorUrl);
  const inactive = await source.waitForFrame((frame) => frame.url() === editorUrl);
  // 这个跨域框位于首屏之外，浏览器可能不发送动画帧。主动读取真实载入状态。
  await waitFor(
    () => inactive.evaluate(() => document.readyState === "complete"),
    "未绑定的嵌入页没有加载完成",
  );
  assert(
    await inactive.$eval("#keywords", (node) => node.disabled && node.hidden),
    "未绑定的嵌入页启用了关键词输入",
  );
  await source.$eval("#unbound-editor", (frame) => frame.remove());
  await waitFor(() => !source.frames().includes(inactive), "未绑定的输入框没有释放");
  await source.evaluate(() => {
    globalThis.__outerInputEvents = [];
    for (
      const type of [
        "keydown",
        "keyup",
        "keypress",
        "input",
        "beforeinput",
        "paste",
        "compositionstart",
        "compositionupdate",
        "compositionend",
      ]
    ) {
      addEventListener(type, (event) => globalThis.__outerInputEvents.push(event.type), true);
    }
  });
  await open("highlight");
  const inputFrame = await source.waitForFrame((frame) => frame.url() === editorUrl);
  await inputFrame.waitForSelector("#keywords:enabled", { visible: true, timeout: 5000 });
  await click("#bt-highlight-input");
  await source.keyboard.type("alpha,beta,ALPHA");
  await inputFrame.waitForFunction(() =>
    document.activeElement?.id === "keywords" && document.activeElement.value === "alpha,beta,ALPHA"
  );
  await source.keyboard.press("Enter");
  await inputFrame.waitForFunction(() => document.activeElement.value === "alpha,beta,ALPHA\n");
  assert(await inside((root) => root.querySelector("#bt-highlight-status").dataset.state === "idle"),
    "输入框 Enter 只能换行");
  await inputFrame.evaluate(() => {
    const init = { bubbles: true, composed: true, cancelable: true };
    document.activeElement.dispatchEvent(new ClipboardEvent("paste", init));
    document.activeElement.dispatchEvent(new CompositionEvent("compositionupdate", init));
  });
  assert(
    await source.evaluate(() => globalThis.__outerInputEvents.length === 0),
    "高亮输入事件泄漏给网页捕获监听器",
  );
  await click("#bt-highlight-apply");
  const current = async (number) =>
    await waitFor(() =>
      inside((root, number) => {
        const status = root.querySelector("#bt-highlight-status");
        return status?.dataset.state === "ready" && Number(status.dataset.current) === number;
      }, number), "高亮定位错误 " + number);
  await current(1);
  const counts = await inside((root) =>
    [...root.querySelectorAll(".bt-highlight-term")]
      .map((node) => Number(node.dataset.count))
  );
  assert(counts.join() === "2,3", "匹配数错误，输入或编辑区可能被扫描 " + counts.join());
  await click("#bt-highlight-next");
  await current(2);
  await click("#bt-highlight-prev");
  await current(1);
  await click("#bt-highlight-prev");
  await current(5);
  await waitFor(() => source.evaluate(() => scrollY > 0), "定位末项后网页没有滚动");
  const originalLabel = await inside((root) => root.querySelector("#bt-highlight-apply").textContent);
  const originalText = await source.$eval("#text", (node) => {
    const old = node.firstChild.data;
    node.firstChild.data += " alpha";
    return old;
  });
  await waitFor(() => inside((root, label) =>
    root.querySelector("#bt-highlight-status").dataset.state === "changed" &&
    root.querySelector("#bt-highlight-apply").textContent !== label &&
    !root.querySelector(".bt-highlight-term"), originalLabel), "命中失效后未提示重新高亮");
  await click("#bt-highlight-apply");
  await current(1);
  assert(await inside((root) => root.querySelector("#bt-highlight-status").dataset.total === "6"),
    "父面板重新高亮没有读取更新后的正文");
  await click("#bt-highlight-clear");
  await source.$eval("#text", (node, text) => node.firstChild.data = text, originalText);
  await inputFrame.waitForFunction(() =>
    document.activeElement?.id === "keywords" && document.activeElement.value === ""
  );
  await waitFor(() =>
    inside((root) =>
      root.querySelector("#bt-highlight-apply").disabled &&
      !root.querySelector(".bt-highlight-mark") &&
      root.querySelector("#bt-highlight-status").dataset.state === "idle"
    ), "清除后仍有高亮或输入");
  await escape();
  await source.waitForFunction(() => document.hasFocus() && !document.hidden, { timeout: 5000 });
  assert(
    await source.$eval("#text", (node) => node.innerHTML) === before &&
      await source.$eval("#draft", (node) => node.value) === "alpha beta",
    "网页内容被改写",
  );
  await source.evaluate(() => scrollTo(0, 0));
}

// 检查共用 ZIP 写入器的本地文件头与 PNG 签名，不解包外部文件。
function countPictures(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0, count = 0;
  while (offset + 30 <= bytes.length && data.getUint32(offset, true) === 0x04034b50) {
    const len = data.getUint32(offset + 18, true), n = data.getUint16(offset + 26, true);
    const name = new TextDecoder().decode(bytes.slice(offset + 30, offset + 30 + n));
    const start = offset + 30 + n + data.getUint16(offset + 28, true);
    assert(
      !name.includes("..") && /\.png$/i.test(name) && data.getUint32(start) === 0x89504e47,
      "ZIP 文件名或图片内容无效",
    );
    count++;
    offset = start + len;
  }
  assert(data.getUint32(offset, true) === 0x02014b50, "缺少中央目录");
  return count;
}

async function checkImages() {
  console.log("验证图片去重、筛选、链接保护和选择导出");
  await client.send("Emulation.setDeviceMetricsOverride", {
    width: 316, height: 820, mobile: false, deviceScaleFactor: 1,
  });
  await open("images");
  const items = (root) => root.querySelectorAll("#page-images-grid input[type=checkbox]").length;
  await waitFor(async () => await inside(items) === 5, "图片识别、去重或跨域处理异常");
  assert(await inside((root) =>
    root.querySelector("#page-images-filters").getClientRects().length === 0 &&
    root.querySelector("#page-images-toggle").getAttribute("aria-expanded") === "false"
  ), "窄屏筛选未折叠");
  await click("#page-images-toggle");
  await click("#page-images-width");
  await source.keyboard.press("Home");
  await source.keyboard.down("Shift");
  await source.keyboard.press("End");
  await source.keyboard.up("Shift");
  await source.keyboard.type("220");
  await waitFor(async () => await inside(items) === 4, "最小宽度筛选未生效");
  await click("#page-images-toggle");
  await client.send("Emulation.clearDeviceMetricsOverride");
  await waitFor(() => inside((root) =>
    root.querySelector("#page-images-toggle").hidden &&
    !root.querySelector("#page-images-filters").hidden &&
    root.querySelector("#page-images-width").value === "220"
  ), "加宽后应展开筛选并保留已设宽度");
  await click("#page-images-reset");
  await waitFor(async () => await inside(items) === 5, "图片重置未生效");
  await click("#page-images-grid input:enabled");
  assert(await inside((root) => !root.querySelector("#page-images-zip").disabled &&
    !root.querySelector("#page-images-png").disabled), "单选应同时保留 PNG 和 ZIP");
  await click("#page-images-png");
  const png = await downloaded("image-001.png");
  const header = new DataView(png.buffer, png.byteOffset, png.byteLength);
  assert(header.getUint32(0) === 0x89504e47 && header.getUint32(16) === 280 &&
    header.getUint32(20) === 180, "单图文件不是预期尺寸的 PNG");
  await click("#page-images-all");
  const n = await inside((root) => root.querySelectorAll("#page-images-grid input:checked").length);
  assert(n === 4, "全选范围有误，跨域不可读项不应被勾选");
  assert(await inside((root) => root.querySelector("#page-images-png").disabled), "多选不能直接存单图");
  await click("#page-images-zip");
  assert(countPictures(await downloaded("images.zip")) === n, "压缩包未按勾选数量导出");
  await click("#page-images-copy");
  const addresses = await waitFor(async () => (await clipboard())[1], "未取得图片链接");
  assert(addresses === origin + "/sample.png", "图片链接带入参数、重复或跨域地址");
  await click("#page-images-refresh");
  await waitFor(
    () => inside((root) => !root.querySelector("#page-images-grid input:checked")),
    "刷新后未清除选择",
  );
  await click(".bt-heading button");
}

async function checkFeatures() {
  await checkTables();
  await checkImages();
  await checkHighlight();
  await source.setViewport({ width: 360, height: 640 });
  await source.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  for (const name of ["tables", "images", "highlight"]) {
    const state = await open(name);
    assert(state.theme === "dark", "暗色面板未生效");
    await click(".bt-heading button");
    await waitFor(async () => !await panel(), "关闭按钮未卸载面板");
  }
  await open("highlight");
  console.log("验证会话暂停卸载、暂停期间拒绝注入、恢复以及同页导航");
  await worker.evaluate(async () =>
    await BrowserToolboxSettingsRepositoryInstance.setSessionOverrides({ enabled: false })
  );
  await waitFor(async () => !await panel(), "暂停会话后面板没有卸载");
  for (const name of ["tables", "images", "highlight"]) await popup(name, { paused: true });
  await worker.evaluate(async () =>
    await BrowserToolboxSettingsRepositoryInstance.clearSessionOverrides()
  );
  await waitForSourceReady(worker, source);
  await open("highlight");
  await source.evaluate(() => history.pushState(null, "", "#changed"));
  await waitFor(async () => !await panel(), "单页导航后面板仍然存在");
  // 模拟早于当前扩展版本打开的旧文档。仅在合成页的隔离上下文临时移除组件能力。
  const component = (enabled) =>
    worker.evaluate(
      async (url, enabled) => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (tab.url !== url) throw new Error("旧文档测试来源已变");
        const [result] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (enable) => {
            if (enable) {
              globalThis.BrowserToolboxUIAuthorization = globalThis.__originalComponent;
              delete globalThis.__originalComponent;
            } else {
              globalThis.__originalComponent = globalThis.BrowserToolboxUIAuthorization;
              delete globalThis.BrowserToolboxUIAuthorization;
            }
            return Boolean(globalThis.BrowserToolboxUIAuthorization?.componentId);
          },
          args: [enabled],
        });
        return result.result;
      },
      source.url(),
      enabled,
    );
  assert(await component(false) === false, "旧文档模拟失败");
  try {
    await popup("highlight", { expectedFailure: "pageActionReload" });
    assert(
      await source.$eval("#draft", (node) => node.value) === "alpha beta",
      "未经确认刷新或修改了草稿",
    );
  } finally {
    assert(await component(true) === true, "未恢复合成页的组件能力");
  }
}

try {
  started = await startIsolatedBrowser(server.addr.port);
  browser = started.browser;
  const target = browser.targets().find((t) =>
    t.type() === "service_worker" && t.url().endsWith("/background_scripts/main.js")
  );
  worker = await target.worker();
  base = "chrome-extension://" + new URL(target.url()).hostname;
  source = await browser.newPage();
  await source.setViewport({ width: 1360, height: 940 });
  const sample = await source.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 280;
    canvas.height = 180;
    const context = canvas.getContext("2d");
    context.fillStyle = "#d2853f";
    context.fillRect(0, 0, 280, 180);
    return canvas.toDataURL().split(",")[1];
  });
  imageData = Uint8Array.from(atob(sample), (c) => c.charCodeAt(0));
  source.on("request", (req) => {
    const url = req.url();
    if (
      url.startsWith(origin + "/") || url === cross + "/cross.png" ||
      /^(blob:|data:|chrome-extension:)/.test(url)
    ) {
      void req.continue().catch(() => {});
    } else {
      blocked.push(true);
      void req.abort().catch(() => {});
    }
  });
  await source.setRequestInterception(true);
  source.on("pageerror", (err) => errors.push(err.message));
  source.on("console", (entry) => {
    if (entry.type() === "error") errors.push(entry.text());
  });
  client = await source.createCDPSession();
  await client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await source.goto(origin + "/fixtures");
  await source.waitForFunction(() =>
    document.images.length === 6 &&
    [...document.images].every((img) => img.complete && img.naturalWidth)
  );
  await waitForSourceReady(worker, source);
  const status = await worker.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({ active: true })).find((tab) => tab.url === url);
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const lazy = typeof globalThis.BrowserToolboxPageActions === "undefined";
        globalThis.__pageCopy = [];
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: (text) => {
              globalThis.__pageCopy.push(text);
              return Promise.resolve();
            },
          },
        });
        Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
        return { lazy, safe: Array.isArray(globalThis.__pageCopy) };
      },
    });
    return result;
  }, source.url());
  assert(status.lazy && status.safe, "页面脚本提前加载或剪贴板防护失败");
  const before = imageRequests;
  await checkFeatures();
  assert(imageRequests === before, "操作面板重复访问了原图");
  assert(
    !errors.length && !blocked.length,
    "脚本错误或试图访问其他页面：" + errors.slice(0, 2).join(" / "),
  );
  console.log("网页工具按需加载、内容处理、卸载和窄屏检查通过");
} finally {
  await started?.close();
  await server.shutdown();
  await other.shutdown();
  await Deno.remove(downloads, { recursive: true });
}
