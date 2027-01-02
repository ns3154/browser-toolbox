// SPDX-License-Identifier: GPL-3.0-or-later
// 使用独立无头 CFT 校验真实 Selection、受保护区域与视觉裁切。
import puppeteer from "npm:puppeteer";

const code = await Deno.readTextFile(
  new URL("../../../content_scripts/browser_toolbox/smart_selection/smart_selection_source.js", import.meta.url),
);
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

Deno.test({
  name: "智能划词来源范围保留原文并拒绝受保护、变化和不可见选区",
  async fn() {
    const profile = await Deno.makeTempDir({ prefix: "bt-selection-source-test-" });
    const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath();
    const browser = await puppeteer.launch({
      executablePath,
      headless: true,
      userDataDir: profile,
      args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
    });
    try {
      const page = await browser.newPage();
      await page.setContent(`<!doctype html><body><p id="a">甲</p><p id="b">乙<br>丙</p></body>`);
      await page.addScriptTag({ content: code });
      const values = await page.evaluate(() => {
        const api = BrowserToolboxSmartSelectionSource;
        function select(first, last) {
          const selection = getSelection(), range = document.createRange();
          range.setStart(first, 0);
          range.setEnd(last, last.length);
          selection.removeAllRanges();
          selection.addRange(range);
          return selection;
        }
        const a = document.querySelector("#a").firstChild,
          b = document.querySelector("#b").lastChild;
        const selection = select(a, b), snapshot = api.current(document);
        const result = {
          raw: snapshot?.text,
          range: snapshot?.rangeText,
          initial: api.valid(snapshot, document),
        };
        b.textContent = "丁";
        result.changed = api.valid(snapshot, document);
        b.textContent = "丙";
        select(a, b);
        const deferred = api.current(document, { deferText: true });
        result.deferred = deferred.text === null && deferred.rangeText === null;
        result.materialized = api.materialize(deferred, document, false) && deferred.text;
        select(a, b);
        const removed = api.current(document, { deferText: true });
        selection.removeAllRanges();
        result.removed = api.materialize(removed, document, false);
        api.release(removed);
        select(a, b);
        const modified = api.current(document, { deferText: true });
        b.textContent = "新";
        result.pendingMutation = api.materialize(modified, document, true);
        api.release(modified);
        return result;
      });
      assert(
        values.raw === "甲\n\n乙\n丙" && values.range === "甲乙丙",
        "应以浏览器选区保留跨段换行",
      );
      assert(
        values.initial && !values.changed && values.deferred && values.materialized === values.raw,
        "正文读取或节点变化检查异常",
      );
      assert(!values.removed && !values.pendingMutation, "失去选区或待处理 DOM 变更不能恢复");
      const protections = await page.evaluate(() => {
        const api = BrowserToolboxSmartSelectionSource;
        const cases = [
          '<input value="secret">',
          '<span contenteditable="true">secret</span>',
          '<span class="monaco-editor">secret</span>',
          "<span hidden>secret</span>",
          '<span style="display:none">secret</span>',
          '<span style="opacity:0">secret</span>',
          '<iframe srcdoc="secret"></iframe>',
        ];
        return cases.map((html) => {
          document.body.innerHTML = `<div id="host">甲${html}乙</div>`;
          const host = document.querySelector("#host"),
            range = document.createRange(),
            selection = getSelection();
          range.setStart(host.firstChild, 0);
          range.setEnd(host.lastChild, 1);
          selection.removeAllRanges();
          selection.addRange(range);
          return api.current(document) === null;
        });
      });
      assert(protections.every(Boolean), `中间保护区未全部拒绝：${protections}`);
      const bounds = await page.evaluate(() => {
        document.body.replaceChildren();
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < 51000; i++) fragment.appendChild(document.createElement("i"));
        const one = document.createElement("span"), two = document.createElement("span");
        one.textContent = "第一";
        two.textContent = "第二";
        fragment.append(one, two);
        document.body.append(fragment);
        const selection = getSelection(), range = document.createRange();
        range.setStart(one.firstChild, 0);
        range.setEnd(two.firstChild, 2);
        selection.removeAllRanges();
        selection.addRange(range);
        return Boolean(BrowserToolboxSmartSelectionSource.current(document));
      });
      assert(bounds, "范围外的大量节点不能消耗受保护扫描预算");
      const geometry = await page.evaluate(() => {
        document.body.innerHTML =
          `<div id="clip" style="width:180px;height:35px;overflow:auto"><div style="height:100px"></div><span id="word">末端文字</span></div>`;
        const span = document.querySelector("#word"),
          range = document.createRange(),
          selection = getSelection();
        range.selectNodeContents(span);
        selection.removeAllRanges();
        selection.addRange(range);
        const snapshot = BrowserToolboxSmartSelectionSource.current(document);
        const hidden = BrowserToolboxSmartSelectionSource.anchor(snapshot, window);
        document.querySelector("#clip").scrollTop = 100;
        const visible = BrowserToolboxSmartSelectionSource.anchor(snapshot, window);
        return { hidden, visible };
      });
      assert(geometry.hidden === null && geometry.visible, "锚点应受滚动容器裁切");
    } finally {
      await browser.close();
      await Deno.remove(profile, { recursive: true });
    }
  },
});

Deno.test({
  name: "智能划词在选区改变、面板失效或关闭时撤销待处理动作",
  async fn() {
    const profile = await Deno.makeTempDir({ prefix: "bt-selection-session-test-" });
    const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath();
    const browser = await puppeteer.launch({
      executablePath,
      headless: true,
      userDataDir: profile,
      args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
    });
    try {
      const page = await browser.newPage();
      await page.setRequestInterception(true);
      page.on(
        "request",
        (request) =>
          request.respond({
            status: 200,
            contentType: "text/html; charset=utf-8",
            body: "<!doctype html><body><p id='text'>前半原文 后半原文</p></body>",
          }),
      );
      await page.goto("http://selection.test/");
      const values = await Deno.readTextFile(
        new URL("../../../lib/browser_toolbox/shared/value_utils.js", import.meta.url),
      );
      const invocation = await Deno.readTextFile(
        new URL("../../../lib/browser_toolbox/protocol/command_invocation.js", import.meta.url),
      );
      const authorization = await Deno.readTextFile(
        new URL("../../../lib/browser_toolbox/runtime/ui_authorization.js", import.meta.url),
      );
      const surface = await Deno.readTextFile(
        new URL(
          "../../../content_scripts/browser_toolbox/smart_selection/smart_selection_surface.js",
          import.meta.url,
        ),
      );
      await page.evaluate(() => {
        globalThis.testSettings = {
          general: { enabled: true },
          tools: {
            enabled: true,
            smartSelection: { enabled: true, contextMenu: true },
            contextMenu: { enabled: true },
          },
          effectiveModules: { enabled: true, smartSelection: true },
        };
        globalThis.BrowserToolboxSettingsRuntimeClientInstance = {
          settings: testSettings,
          getSettings: () => testSettings,
          ensureLoaded: async () => testSettings,
          addEventListener() {},
        };
        globalThis.BrowserToolboxRuntimeHostInstance = {
          state: "active",
          runtimeEpoch: 1,
          context: { documentId: "document-1", incognito: false },
        };
        globalThis.BrowserToolboxI18n = { message: (key) => key };
        globalThis.HUD = { show() {} };
        globalThis.testPorts = [];
        globalThis.chrome = {
          runtime: {
            id: "extension-id",
            onMessage: { addListener() {} },
            connect() {
              const listeners = [], disconnect = [];
              const port = {
                messages: [],
                deferred: [],
                delay: globalThis.testDelayInitial === true,
                disconnected: false,
                onMessage: {
                  addListener(fn) {
                    listeners.push(fn);
                  },
                },
                onDisconnect: {
                  addListener(fn) {
                    disconnect.push(fn);
                  },
                },
                postMessage(message) {
                  port.messages.push(message);
                  if (port.delay) {
                    port.deferred.push(message);
                    return;
                  }
                  if (message.action === "openTool" && globalThis.testEmbedded) {
                    queueMicrotask(() =>
                      listeners.forEach((fn) =>
                        fn({
                          id: message.id,
                          ok: true,
                          embedded: true,
                          toolId: message.toolId,
                          receiptId: "receipt-1",
                        })
                      )
                    );
                    return;
                  }
                  queueMicrotask(() =>
                    listeners.forEach((fn) =>
                      fn({
                        id: message.id,
                        ok: true,
                        title: "Example",
                        url: "http://selection.test/",
                        searchAvailable: true,
                      })
                    )
                  );
                },
                deliver() {
                  for (const message of port.deferred.splice(0)) {
                    listeners.forEach((fn) =>
                      fn({
                        id: message.id,
                        ok: true,
                        title: "Example",
                        url: "http://selection.test/",
                        searchAvailable: true,
                      })
                    );
                  }
                },
                disconnect() {
                  if (!port.disconnected) {
                    port.disconnected = true;
                    disconnect.forEach((fn) => fn());
                  }
                },
              };
              testPorts.push(port);
              return port;
            },
          },
        };
        globalThis.UIComponent = class {
          constructor() {
            const host = document.createElement("div");
            this.iframeElement = document.createElement("iframe");
            this.shadowDOM = host.attachShadow({ mode: "open" });
            const style = document.createElement("style");
            style.textContent =
              "iframe{position:fixed;left:var(--bt-selection-left);top:var(--bt-selection-top);height:var(--bt-selection-height);width:var(--bt-selection-width);border:0}";
            this.shadowDOM.append(style, this.iframeElement);
            document.documentElement.append(host);
            globalThis.testUi = this;
          }
          async load(_url, _className, handler) {
            this.handler = handler;
            if (globalThis.testHangLoad) await new Promise(() => {});
          }
          async show(data) {
            this.data = data;
            this.showing = true;
            return true;
          }
          async hide() {
            this.showing = false;
          }
          async postMessage(data) {
            (this.grants ||= []).push(data);
          }
          destroy() {
            this.disposed = true;
            this.showing = false;
            this.shadowDOM.host.remove();
          }
        };
      });
      await page.addScriptTag({ content: values });
      await page.addScriptTag({ content: invocation });
      await page.addScriptTag({ content: authorization });
      await page.addScriptTag({ content: code });
      await page.addScriptTag({ content: surface });
      const result = await page.evaluate(async () => {
        function select() {
          const text = document.querySelector("#text").firstChild, range = document.createRange();
          range.setStart(text, 0);
          range.setEnd(text, 4);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        }
        const api = BrowserToolboxSmartSelection;
        const componentId = BrowserToolboxUIAuthorization.componentId();
        select();
        const captured = api.capturePanel("panel-interaction-1");
        getSelection().removeAllRanges();
        const removedOpened = await api.open({
          trigger: "panel",
          interactionId: "panel-interaction-1",
        });
        const portsAfterRemoved = testPorts.length;
        select();
        globalThis.testDelayInitial = true;
        const delayedOpen = api.open({ trigger: "keyboard" });
        for (let i = 0; i < 10 && !testPorts.at(-1)?.messages.length; i++) await Promise.resolve();
        const delayedPort = testPorts.at(-1);
        getSelection().removeAllRanges();
        delayedPort.deliver();
        const reopenedAfterRemoval = await delayedOpen;
        globalThis.testDelayInitial = false;
        select();
        globalThis.testUi = null;
        globalThis.testHangLoad = true;
        const hangingOpen = api.open({ trigger: "keyboard" });
        for (let i = 0; i < 20 && !testUi; i++) await Promise.resolve();
        api.close();
        const cancelledOpen = await Promise.race([
          hangingOpen,
          new Promise((resolve) => setTimeout(() => resolve("timeout"), 100)),
        ]);
        globalThis.testHangLoad = false;
        select();
        const opened = await api.open({ trigger: "keyboard" });
        const port = testPorts.at(-1), ui = testUi, raw = ui.data?.raw;
        port.delay = true;
        ui.handler({
          data: {
            name: "smartSelectionAction",
            interactionId: ui.data.interactionId,
            action: "more",
            variant: null,
          },
        });
        await Promise.resolve();
        ui.handler({
          data: {
            name: "smartSelectionAction",
            interactionId: ui.data.interactionId,
            action: "back",
            variant: null,
          },
        });
        await Promise.resolve();
        port.deliver();
        await new Promise((resolve) => setTimeout(resolve, 0));
        const grants = (ui.grants || []).map((grant) => grant.action);
        api.close();
        return {
          captured,
          removedOpened,
          portsAfterRemoved,
          reopenedAfterRemoval,
          cancelledOpen,
          opened,
          raw,
          grants,
          disconnected: port.disconnected,
          componentId,
          insecureContext: !globalThis.isSecureContext,
        };
      });
      assert(
        result.captured && !result.removedOpened && result.portsAfterRemoved === 0,
        "面板失去选区后不得恢复或建立后台通道",
      );
      assert(!result.reopenedAfterRemoval, "组件创建前的未定义焦点不能使已移除的范围继续打开");
      assert(result.cancelledOpen === false, "组件授权无响应时关闭必须结束等待");
      assert(
        result.opened && result.raw === "前半原文",
        `键盘打开应使用真实来源范围：${JSON.stringify(result)}`,
      );
      assert(
        result.grants.includes("back") && !result.grants.includes("more"),
        "取消后迟到回执不得显示旧结果",
      );
      assert(result.disconnected, "关闭时必须断开端口并释放待回执");
      assert(
        result.insecureContext &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(result.componentId),
        "普通 HTTP 页面应通过安全随机数生成授权编号",
      );
      const embedded = await page.evaluate(async () => {
        const api = BrowserToolboxSmartSelection;
        const text = document.querySelector("#text").firstChild, range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, 4);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        globalThis.testEmbedded = true;
        await api.open({ trigger: "keyboard" });
        const normal = testUi;
        normal.handler({
          data: {
            name: "smartSelectionAction",
            interactionId: normal.data.interactionId,
            action: "openTool",
            variant: "time.convert",
          },
        });
        for (let i = 0; i < 20 && !normal.grants?.length; i++) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        const normalRejected = normal.grants?.some((item) =>
          item.action === "openTool" && item.ok === false
        ) &&
          !normal.grants?.some((item) => item.embedded);
        api.close();
        selection.removeAllRanges();
        selection.addRange(range);
        BrowserToolboxRuntimeHostInstance.context.incognito = true;
        const opened = await api.open({ trigger: "keyboard" });
        const ui = testUi, id = ui.data.interactionId;
        ui.handler({
          data: {
            name: "smartSelectionAction",
            interactionId: id,
            action: "openTool",
            variant: "time.convert",
          },
        });
        for (let i = 0; i < 20 && !ui.grants?.some((item) => item.embedded); i++) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        const grant = ui.grants?.find((item) => item.embedded);
        const size = {
          left: parseFloat(ui.iframeElement.style.getPropertyValue("--bt-selection-left")),
          top: parseFloat(ui.iframeElement.style.getPropertyValue("--bt-selection-top")),
          width: parseFloat(ui.iframeElement.style.getPropertyValue("--bt-selection-width")),
          height: parseFloat(ui.iframeElement.style.getPropertyValue("--bt-selection-height")),
        };
        ui.handler({
          data: {
            name: "smartSelectionWorkbenchReady",
            interactionId: id,
            receiptId: "wrong-receipt",
            toolId: "time.convert",
          },
        });
        await Promise.resolve();
        const wrongAccepted = ui.grants?.some((item) =>
          item.name === "smartSelectionWorkbenchAccepted"
        );
        ui.handler({
          data: {
            name: "smartSelectionWorkbenchReady",
            interactionId: id,
            receiptId: "receipt-1",
            toolId: "time.convert",
          },
        });
        await Promise.resolve();
        const accepted = ui.grants?.some((item) => item.name === "smartSelectionWorkbenchAccepted");
        ui.handler({
          data: {
            name: "smartSelectionWorkbenchReady",
            interactionId: id,
            receiptId: "receipt-1",
            toolId: "time.convert",
          },
        });
        await Promise.resolve();
        const receiptCount = ui.grants?.filter((item) =>
          item.name === "smartSelectionWorkbenchAccepted"
        ).length;
        const within = size.left >= 0 && size.top >= 0 &&
          size.left + size.width <= document.documentElement.clientWidth &&
          size.top + size.height <= document.documentElement.clientHeight;
        const hasFocus = document.hasFocus.bind(document);
        ui.handler({ data: { name: "smartSelectionFocusLost", interactionId: id } });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const internalFocusKept = !ui.disposed;
        document.hasFocus = () => false;
        ui.handler({ data: { name: "smartSelectionFocusLost", interactionId: id } });
        await new Promise((resolve) => setTimeout(resolve, 0));
        document.hasFocus = hasFocus;
        BrowserToolboxRuntimeHostInstance.context.incognito = false;
        globalThis.testEmbedded = false;
        return {
          opened,
          grant: Boolean(grant),
          wrongAccepted,
          accepted,
          normalRejected,
          receiptCount,
          within,
          internalFocusKept,
          closed: ui.disposed,
          incognito: ui.data.incognito,
        };
      });
      assert(
        embedded.opened && embedded.grant && !embedded.wrongAccepted && embedded.accepted &&
          embedded.normalRejected && embedded.receiptCount === 1 &&
          embedded.within && embedded.internalFocusKept && embedded.closed && embedded.incognito,
        `无痕工具只接受绑定的回执并保持视口内：${JSON.stringify(embedded)}`,
      );
      const point = await page.evaluate(() => {
        const text = document.querySelector("#text");
        text.style.marginTop = "140px";
        const node = text.firstChild, range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, 4);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        globalThis.testUi = null;
        globalThis.testDrag = { events: [] };
        document.addEventListener("selectionchange", () => {
          const s = getSelection();
          testDrag.events.push({
            type: "selection",
            count: s.rangeCount,
            collapsed: s.isCollapsed,
            offset: s.anchorOffset,
            node: s.anchorNode?.nodeName,
          });
        });
        document.addEventListener("pointerdown", (event) => {
          testDrag.captured = BrowserToolboxSmartSelection.captureDrag(event);
        }, { capture: true, once: true });
        document.addEventListener("mousedown", (event) => event.preventDefault(), {
          capture: true,
          once: true,
        });
        document.addEventListener("pointerup", (event) => {
          const current = getSelection(),
            caret = document.caretPositionFromPoint(event.clientX, event.clientY);
          testDrag.events.push({
            type: "up",
            collapsed: current.isCollapsed,
            count: current.rangeCount,
            offset: current.anchorOffset,
            node: current.anchorNode?.nodeName,
            caret: caret?.offset,
            caretNode: caret?.offsetNode?.nodeName,
          });
          testDrag.finished = BrowserToolboxSmartSelection.finishDrag(event);
          if (testDrag.finished) {
            BrowserToolboxSmartSelection.open({ trigger: "drag" })
              .then((opened) => testDrag.opened = opened);
          }
        }, { capture: true, once: true });
        document.addEventListener("pointermove", (event) => {
          const current = getSelection(),
            caret = document.caretPositionFromPoint(event.clientX, event.clientY);
          testDrag.events.push({
            type: "move",
            collapsed: current.isCollapsed,
            count: current.rangeCount,
            offset: current.anchorOffset,
            node: current.anchorNode?.nodeName,
            caret: caret?.offset,
            caretNode: caret?.offsetNode?.nodeName,
            buttons: event.buttons,
          });
          if (event.buttons & 1) {
            BrowserToolboxSmartSelection.moveDrag(event);
            event.preventDefault();
          }
        }, { capture: true, passive: false });
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.move(point.x, point.y - 65, { steps: 8 });
      await page.mouse.up();
      await page.waitForFunction(() => testDrag.opened != null || testDrag.finished === false, {
        timeout: 5000,
      });
      const dragResult = await page.evaluate(() => ({ ...testDrag, raw: testUi?.data?.raw }));
      assert(
        dragResult.captured && dragResult.finished && dragResult.opened &&
          dragResult.raw === "前半原文",
        `真实上拖未恢复原选区：${JSON.stringify(dragResult)}`,
      );
      const popupCenter = await page.evaluate(() => {
        const rect = testUi.iframeElement.getBoundingClientRect();
        globalThis.outsideClicks = 0;
        document.addEventListener("click", () => outsideClicks++);
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await page.mouse.click(popupCenter.x, popupCenter.y);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert(await page.evaluate(() => !testUi.disposed), "点击本组件不能误认为网页空白点击");
      await page.mouse.click(1, 1);
      assert(
        await page.evaluate(() => testUi.disposed && outsideClicks > 0),
        "网页空白点击应关闭且继续传播",
      );
      const longResult = await page.evaluate(async () => {
        BrowserToolboxSmartSelection.close();
        document.body.innerHTML = "<div id='long'></div>";
        const text = document.querySelector("#long");
        text.style.cssText = "width: 300px; overflow-wrap:anywhere; font: 18px/1.5 sans-serif";
        text.textContent = "x".repeat(24000);
        const range = document.createRange();
        range.selectNodeContents(text);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.scrollTo(0, 1000);
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const opened = await BrowserToolboxSmartSelection.open({ trigger: "keyboard" });
        const height = parseFloat(
          testUi?.iframeElement.style.getPropertyValue("--bt-selection-height"),
        );
        const left = parseFloat(
          testUi?.iframeElement.style.getPropertyValue("--bt-selection-left"),
        );
        const width = parseFloat(
          testUi?.iframeElement.style.getPropertyValue("--bt-selection-width"),
        );
        const usableWidth = document.documentElement.clientWidth;
        const fallback = BrowserToolboxSmartSelectionSource.viewport({
          innerWidth: 190,
          innerHeight: 422,
          document: { documentElement: { clientWidth: 0, clientHeight: Infinity } },
        });
        BrowserToolboxSmartSelection.close();
        return { opened, height, left, width, usableWidth, fallback };
      });
      assert(
        longResult.opened && longResult.height >= 80 &&
          longResult.left + longResult.width <= longResult.usableWidth &&
          longResult.fallback.width === 190 && longResult.fallback.height === 422,
        `铺满视口的长选区仍需可操作浮窗：${JSON.stringify(longResult)}`,
      );
      const lookalike = await browser.newPage();
      await lookalike.setRequestInterception(true);
      lookalike.on(
        "request",
        (request) =>
          request.respond({
            status: 200,
            contentType: "text/html",
            body: "<!doctype html><title>local</title>",
          }),
      );
      await lookalike.goto("http://selection.test/pages/smart_selection_page.html");
      await lookalike.addScriptTag({ content: authorization });
      const ready = await lookalike.evaluate(() =>
        Promise.race([
          BrowserToolboxUIAuthorization.ready.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 100)),
        ])
      );
      assert(ready, "普通网页的同名路径不应被误认为扩展授权页");
      await lookalike.close();
    } finally {
      await browser.close();
      await Deno.remove(profile, { recursive: true });
    }
  },
});

Deno.test({
  name: "浮窗短内容不产生多余滚动，长内容可滚动且可用键盘和鼠标操作",
  async fn() {
    const profile = await Deno.makeTempDir({ prefix: "bt-selection-layout-test-" });
    const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath();
    const browser = await puppeteer.launch({
      executablePath,
      headless: true,
      userDataDir: profile,
      args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
    });
    try {
      const css = await Deno.readTextFile(
        new URL("../../../pages/smart_selection/smart_selection_page.css", import.meta.url),
      );
      const page = await browser.newPage();
      await page.setViewport({ width: 190, height: 500, deviceScaleFactor: 1 });
      await page.setContent(
        `<style>:root{--bt-surface-subtle:rgb(240,240,240);--bt-accent-soft:rgb(180,220,190);--bt-text:#111;--bt-border:#aaa}${css}</style><main id="selection"><header><h1>可能是时间戳</h1></header>
        <section class="result"><div class="label">UTC</div><pre class="preview summary">2026-01-01</pre></section>
        <div class="actions"><button>复制原文</button><button>更多</button></div></main>`,
      );
      const desired = await page.evaluate(() =>
        Math.ceil(document.querySelector("main").scrollHeight + 2)
      );
      await page.setViewport({ width: 190, height: desired, deviceScaleFactor: 1 });
      const short = await page.evaluate(() => {
        const main = document.querySelector("main");
        return {
          scroll: main.scrollHeight,
          client: main.clientHeight,
          pageScroll: document.documentElement.scrollHeight,
          pageClient: document.documentElement.clientHeight,
        };
      });
      assert(
        short.scroll <= short.client && short.pageScroll <= short.pageClient,
        `短内容不应出现竖向滚动：${JSON.stringify(short)}`,
      );
      const wrapped = await page.evaluate(() => {
        const preview = document.querySelector(".preview.summary");
        preview.textContent = "x".repeat(1000);
        return { scroll: preview.scrollHeight, client: preview.clientHeight };
      });
      assert(wrapped.scroll > wrapped.client, "单行文字自动换行超过六行时应能检测折叠");
      await page.setViewport({ width: 190, height: 160, deviceScaleFactor: 1 });
      await page.evaluate(() => {
        const main = document.querySelector("main");
        const content = document.createElement("pre");
        content.textContent = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
        main.prepend(content);
      });
      await page.keyboard.press("Tab");
      const long = await page.evaluate(() => {
        const main = document.querySelector("main"), button = document.activeElement;
        const bounds = button.getBoundingClientRect(), outer = main.getBoundingClientRect();
        return {
          scroll: main.scrollHeight,
          client: main.clientHeight,
          top: main.scrollTop,
          focused: button.tagName === "BUTTON",
          inView: bounds.bottom <= outer.bottom && bounds.top >= outer.top,
        };
      });
      assert(
        long.scroll > long.client && long.top > 0 && long.focused && long.inView,
        `长内容需可滚动且键盘能抵达按钮：${JSON.stringify(long)}`,
      );
      const box = await page.$eval("button", (button) => {
        const rect = button.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      await page.evaluate(() => {
        document.addEventListener("pointermove", (event) => {
          globalThis.lastPointer = {
            trusted: event.isTrusted,
            matches: event.target === document.querySelector("button"),
          };
        }, true);
        document.querySelector("button").addEventListener("click", (event) => {
          globalThis.receivedClick = event.isTrusted;
        });
      });
      await page.mouse.move(2, 2);
      const before = await page.$eval(
        "button",
        (button) => getComputedStyle(button).backgroundColor,
      );
      await page.mouse.move(box.x, box.y);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const hit = await page.evaluate(() => globalThis.lastPointer);
      assert(hit?.trusted && hit.matches, "滚动后按钮应收到真实鼠标移动");
      await page.mouse.click(box.x, box.y);
      assert(
        await page.evaluate(() => globalThis.receivedClick === true),
        "滚动后按钮应收到真实点击",
      );
      const after = await page.$eval(
        "button",
        (button) => getComputedStyle(button).backgroundColor,
      );
      assert(before !== after, `悬停样式应生效：${before} -> ${after}`);
    } finally {
      await browser.close();
      await Deno.remove(profile, { recursive: true });
    }
  },
});

Deno.test({
  name: "命令面板在五语超窄视口保持搜索与结果可用，桌面布局不变",
  async fn() {
    const profile = await Deno.makeTempDir({ prefix: "bt-command-narrow-test-" });
    const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath();
    const browser = await puppeteer.launch({
      executablePath,
      headless: true,
      userDataDir: profile,
      args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
    });
    try {
      const shared = await Deno.readTextFile(
        new URL("../../../pages/vomnibar_page.css", import.meta.url),
      );
      const command = await Deno.readTextFile(
        new URL("../../../pages/command_center/command_center.css", import.meta.url),
      );
      const messages = {};
      for (const locale of ["en", "zh_CN", "zh_TW", "ja", "es"]) {
        messages[locale] = JSON.parse(
          await Deno.readTextFile(
            new URL(`../../../_locales/${locale}/messages.json`, import.meta.url),
          ),
        );
      }
      const page = await browser.newPage();
      await page.setViewport({ width: 148, height: 353 });
      await page.setContent(`<style>${shared}\n${command}</style>
        <main class="bt-palette browser-toolbox-command-shell"><label class="bt-palette-search">
        <span id="command-center-mode" class="bt-palette-mode"></span>
        <input id="command-center-search" type="text"></label>
        <ul id="command-center-results" class="bt-palette-results has-query"><li role="option">
        <span class="source">Command</span><span class="title"></span><span class="bottom-half">Detail</span></li></ul>
        <footer class="bt-palette-footer"><div class="vomnibar-hints"><span><kbd>↑↓</kbd> Select</span>
        <span><kbd>Enter</kbd> Run</span></div><button id="command-center-close">Esc</button></footer></main>`);
      for (const [locale, catalog] of Object.entries(messages)) {
        await page.evaluate(({ mode, title }) => {
          document.querySelector("#command-center-mode").textContent = mode;
          document.querySelector("#command-center-results .title").textContent = title;
          const input = document.querySelector("#command-center-search");
          input.value = "";
          document.body.tabIndex = -1;
          document.body.focus();
        }, {
          mode: catalog.commandCenterSearchMode.message,
          title: catalog.command_BrowserToolbox_openSmartSelection.message,
        });
        await page.keyboard.press("Tab");
        await page.keyboard.type("sel");
        const layout = await page.evaluate(() => {
          const input = document.querySelector("#command-center-search");
          const title = document.querySelector("#command-center-results .title");
          const result = document.querySelector("#command-center-results li")
            .getBoundingClientRect();
          return {
            focused: document.activeElement === input,
            value: input.value,
            inputWidth: input.getBoundingClientRect().width,
            titleWidth: title.clientWidth,
            titleScroll: title.scrollWidth,
            resultBottom: result.bottom,
            viewportHeight: innerHeight,
            viewportWidth: innerWidth,
            documentWidth: document.documentElement.scrollWidth,
          };
        });
        assert(
          layout.focused && layout.value === "sel" && layout.inputWidth >= 80 &&
            layout.titleWidth > 0 && layout.titleScroll <= layout.titleWidth &&
            layout.resultBottom <= layout.viewportHeight &&
            layout.documentWidth <= layout.viewportWidth,
          `${locale} 窄屏命令面板不可用：${JSON.stringify(layout)}`,
        );
      }
      await page.setViewport({ width: 720, height: 500 });
      const desktop = await page.evaluate(() => ({
        direction: getComputedStyle(document.querySelector(".bt-palette-search")).flexDirection,
        title:
          getComputedStyle(document.querySelector("#command-center-results .title")).whiteSpace,
      }));
      assert(desktop.direction === "row" && desktop.title === "nowrap", "桌面排版不应改变");
    } finally {
      await browser.close();
      await Deno.remove(profile, { recursive: true });
    }
  },
});
