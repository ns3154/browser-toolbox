// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
import { ToolHandoff } from "../../../background_scripts/browser_toolbox/tools/tool_handoff.js";
import {
  createHandoff,
  prepareTransfer,
  selectionSlot,
  validateLaunch,
} from "../../../pages/tools/studio/shared/handoff/index.js";
import { PORT_NAME, validateFrame } from "../../../pages/tools/studio/shared/handoff/protocol.js";

// 只在独立单测的注册表夹具中开启待接入路线，不改变正式激活清单。
const registry = globalThis.BrowserToolboxToolRegistry;
const active = { ...registry, isActive: registry.has };
globalThis.BrowserToolboxToolRegistry = active;
Deno.test("正式注册表拒绝未激活工具直接进入和交接", () => {
  globalThis.BrowserToolboxToolRegistry = registry;
  try {
    for (const id of registry.TOOL_IDS.filter((id) => !registry.isActive(id))) {
      assert.equal(validateLaunch(new URLSearchParams({ tool: id })).ok, false);
      assert.throws(() => prepareTransfer("page.markdown", id, markdown));
    }
  } finally {
    globalThis.BrowserToolboxToolRegistry = active;
  }
});

const base = { sourceRevision: 1, selectionRevision: 0 };
const markdown = { ...base, kind: "markdown", text: "甲\r\n乙" };
const source = "page.markdown", target = "markdown.edit";
Deno.test("来源和栏位白名单，拒绝错配、重复和未知参数", () => {
  const valid = (search) => validateLaunch(new URLSearchParams(search)).ok;
  assert(valid(""));
  assert(valid("tool=page.markdown&source=fullTextDraft"));
  assert(valid("tool=codec.transform&source=selection&inputToken=example"));
  assert(valid("tool=codec.transform&source=selection&notice=empty-selection"));
  assert(valid("tool=codec.transform&source=selection&notice=empty-selection&inputToken=example"));
  assert(!valid("tool=codec.transform&source=selection&notice=unknown&inputToken=example"));
  assert(!valid("tool=codec.transform&source=command&notice=empty-selection&inputToken=example"));
  assert(!valid("tool=markdown.edit&source=selection&notice=empty-selection&inputToken=example"));
  assert(
    !valid(
      "tool=json.format&source=selection&notice=selection-too-large&inputToken=" + "a".repeat(32),
    ),
  );
  for (
    const search of [
      "tool=unknown",
      "tool=json.format&source=unknown",
      "source=selection",
      "tool=json.format&tool=unknown",
      "tool=page.markdown&source=selection&inputToken=a",
      "tool=page.markdown&source=fullTextDraft&inputToken=a",
      "tool=json.format&source=settings&inputToken=a",
    ]
  ) {
    assert.equal(valid(search), false, search);
  }
  assert.deepEqual(
    ["text.batch", "json.diff", "table.compare", "regex.test", "json.entity", "code.format"].map(
      selectionSlot,
    ),
    ["A", "A", "A", "sample", "sample", "input"],
  );
});

Deno.test("选中日志、无损长整数、重复键和敏感请求", () => {
  const lines = {
    ...base,
    kind: "logLines",
    text: "1\n2\n3\n4\n5\n6",
    range: [[12, 12], [18, 22]],
    count: 6,
  };
  const result = prepareTransfer("log.view", "data.mask", lines);
  lines.range[0][0] = 18;
  assert.equal(result.range[0][0], 12);
  assert.throws(() => prepareTransfer("log.view", "data.mask", lines));
  assert.throws(() => prepareTransfer("log.view", "data.mask", { ...result, text: "1\n2" }));
  assert.throws(() => prepareTransfer("log.view", "data.mask", { ...result, history: [] }));
  assert.throws(() => prepareTransfer("log.view", "code.format", result));
  const json = (text) =>
    prepareTransfer("json.format", "json.extract", { ...base, kind: "json", text });
  assert.equal(json('{"id":99999999999999999991}').text, '{"id":99999999999999999991}');
  assert.throws(() => json('{"id":1,"id":2}'));
  assert.throws(() => json("0".repeat(2097153)), { code: "LIMIT_EXCEEDED" });
  const column = (data) =>
    prepareTransfer("json.extract", "text.batch", {
      ...base,
      kind: "column",
      data,
      text: data.join("\n"),
    });
  assert.deepEqual(column(["99999999999999999991", "", "null"]).data, [
    "99999999999999999991",
    "",
    "null",
  ]);
  assert.throws(() => column([Number.MAX_SAFE_INTEGER + 1]));
  const request = {
    method: "POST",
    url: "https://example.test/",
    params: [["limit", "2"], ["limit", "20"]],
    headers: [["Authorization", "Bearer <REDACTED>"]],
    json: { token: "<REDACTED>" },
  };
  const python = (req) =>
    prepareTransfer("curl.convert", "code.format", {
      ...base,
      kind: "code",
      language: "python",
      text: 'requests.post("https://example.test/")',
      redacted: true,
      request: req,
    });
  assert.deepEqual(python(request).request, request);
  for (
    const extra of [{ raw: "curl" }, { json: { token: "<abc>" } }, { cookies: [["key", "abc"]] }, {
      url: "https://example.test/?api_key=abc",
    }, { data: [["secret", "abc"]] }]
  ) assert.throws(() => python({ ...request, ...extra }));
  assert.throws(() => validateFrame({ type: "register", toolId: source, extra: 1 }));
  assert.throws(() =>
    validateFrame({
      type: "chunk",
      transferId: crypto.randomUUID(),
      index: 0,
      data: "x".repeat(262144),
    })
  );
});

// 只替换浏览器的消息传输与身份查询，路由、双端客户端、审批和提交均调用产品模块。
function fixture({ intercept, enabled = true } = {}) {
  const previous = globalThis.chrome;
  const tabs = new Map(), ports = [], frames = [];

  const api = {
    runtime: { id: "fixture", getURL: (path) => "chrome-extension://fixture/" + path },
    tabs: { get: (id) => tabs.get(id) },
    windows: { get: (id) => ({ id, type: "normal", incognito: false }) },
  };
  const start = () =>
    new ToolHandoff({
      api,
      isPaused: () => false,
      repository: {
        ensureLoaded: () => {},
        getEffectiveSettings: () => ({ tools: { enabled } }),
      },
      authority: {
        active(sender) {
          assert.equal(sender.documentId, tabs.get(sender.tab.id)?.documentId);
        },
      },
    });
  let server = start();
  const clients = [];
  const changes = new Set();
  function create(tabId, toolId, extra = {}, windowId = 1) {
    const url = api.runtime.getURL("pages/tools/index.html");
    const tab = { id: tabId, windowId, incognito: false, url, documentId: "doc-" + tabId };
    tabs.set(tabId, tab);
    const sender = { id: "fixture", frameId: 0, url, documentId: tab.documentId, tab: { ...tab } };
    function connect({ name }) {
      let closed = false;
      const listeners = [{}, {}];
      const { port1, port2 } = new MessageChannel();
      const wire = [port1, port2];
      wire.forEach((socket, i) =>
        socket.onmessage = ({ data }) => {
          if (!closed) listeners[i].message(JSON.parse(data));
        }
      );
      function side(i) {
        return {
          name,
          sender,
          onMessage: { addListener: (fn) => listeners[i].message = fn },
          onDisconnect: { addListener: (fn) => listeners[i].disconnect = fn },
          disconnect() {
            if (closed) return;
            closed = true;
            wire.forEach((socket) => socket.close());
            for (const item of listeners) item.disconnect?.();
          },
          postMessage(m) {
            if (closed) throw Error();
            frames.push(m.type);
            const transmit = (value) => wire[i].postMessage(JSON.stringify(value));
            if (
              !intercept?.({ m, tabId, i, transmit, disconnect: this.disconnect, server })
            ) transmit(m);
          },
        };
      }
      const client = side(0);
      server.connect(side(1));
      ports.push(client);
      return client;
    }
    globalThis.chrome = {
      storage: {
        onChanged: {
          addListener: (fn) => changes.add(fn),
          removeListener: (fn) => changes.delete(fn),
        },
      },
      runtime: {
        connect,
        sendMessage: () => Promise.resolve({ ok: enabled, code: "TOOLS_DISABLED" }),
      },
    };
    const client = createHandoff({
      toolId,
      getState: () => ({ revision: 1, selectionRevision: 0 }),
      ...extra,
    });
    clients.push(client);
    return client;
  }
  return {
    create,
    frames,
    get server() {
      return server;
    },
    ports,
    tabs,
    disable: () => enabled = false,
    changed: () => Promise.all([...changes].map((fn) => fn())),
    changes,
    enable: () => enabled = true,
    restart() {
      server = start();
      ports.forEach((port) => port.disconnect());
    },
    close() {
      clients.forEach((c) => c.dispose());
      if (previous) globalThis.chrome = previous;
      else delete globalThis.chrome;
    },
  };
}

Deno.test("本页确认、版本变化、取消、改投和回执", async () => {
  const f = fixture();
  try {
    let revision = 1, selectionRevision = 0, count = 0;
    const a = f.create(1, source, { getState: () => ({ revision, selectionRevision }) });
    const send = (inspect, prepare) =>
      a.send(target, markdown, {
        target: f.create(1, target, {
          inspect,
          prepare,
          apply() {
            count++;
            return true;
          },
        }),
      });
    const ok = await send((summary) => {
      assert.equal(summary.lines, 2);
      assert.equal(summary.chars, 3);
      return { mode: "below" };
    });
    assert(ok.ok && (await a.query(ok.transferId)).ok);
    assert.equal((await send(() => ({ ok: false, code: "NEW_INSTANCE" }))).code, "NEW_INSTANCE");
    assert.equal((await send(() => false)).code, "CANCELLED");
    assert.equal(
      (await send(() => {
        selectionRevision++;
        return { mode: "append" };
      })).code,
      "SELECTION_LOST",
    );
    selectionRevision = 0;
    assert.equal(
      (await send(() => ({ mode: "cursor" }), () => {
        revision++;
        return { ok: true };
      })).code,
      "STALE_RESULT",
    );
    assert.equal(count, 1);
  } finally {
    f.close();
  }
});

Deno.test("同窗跨标签逐帧传输且只提交一次，阻止网页和失效文档", async () => {
  const f = fixture();
  try {
    const a = f.create(1, source);
    let writes = 0;
    const text = "甲🧪乙".repeat(70000);
    f.create(2, target, {
      inspect: () => ({ mode: "append" }),
      prepare: () => ({ ok: true, prepared: 3 }),
      apply(slice, options) {
        assert.equal(slice.text, text);
        assert.equal(options.prepared, 3);
        writes++;
        return true;
      },
    });
    f.create(3, target, {}, 2);
    f.create(1, target);
    const items = await a.list(target, { slot: "input" });
    assert.equal(items.length, 1);
    const result = await a.send(target, { ...markdown, text }, { target: items[0] });
    assert(result.ok, result.code);
    assert.equal((await a.query(result.transferId)).code, "OK");
    assert.equal(writes, 1);
    assert(f.frames.filter((type) => type === "next").length >= 4);
    assert.equal((await a.send(target, markdown, { target: items[0] })).ok, false);
    const sender = f.ports[0].sender;
    for (
      const change of [{ url: "https://example.test/" }, { id: "other" }, { frameId: 1 }, {
        documentId: "stale",
      }, { tab: { ...sender.tab, incognito: true } }]
    ) {
      assert.equal((await f.server.status({ ...sender, ...change }, source)).ok, false);
    }
    assert.equal(f.ports[0].name, PORT_NAME);
    assert.equal(f.server.jobs.size, 0);
  } finally {
    f.close();
  }
});

Deno.test("跨页明确改投、准备后停用、断线、目标位置移动均不写入", async () => {
  for (const reason of ["NEW_INSTANCE", "DISCONNECTED", "TARGET_CHANGED", "TOOLS_DISABLED"]) {
    const f = fixture();
    try {
      let position = 0, writes = 0;
      const a = f.create(1, source);
      f.create(2, target, {
        getState: () => ({ revision: 1, selectionRevision: 0, position }),
        inspect() {
          if (reason === "NEW_INSTANCE") return { ok: false, code: reason };
          if (reason === "DISCONNECTED") f.ports[1].disconnect();
          if (reason === "TARGET_CHANGED") position++;
          return { mode: "below" };
        },
        prepare() {
          if (reason === "TOOLS_DISABLED") f.disable();
          return { ok: true };
        },
        apply() {
          writes++;
          return true;
        },
      });
      const [entry] = await a.list(target);
      const result = await a.send(target, markdown, { target: entry });
      assert.equal(result.ok, false);
      assert.equal(result.code, reason);
      assert.equal(writes, 0);
      assert.equal(f.server.jobs.size, 0);
    } finally {
      f.close();
    }
  }
});

Deno.test("提交后回执丢失按原编号查询，工作线程失忆或未收到 applied 不重放", async () => {
  for (const loss of ["result", "applied", "restart"]) {
    let writes = 0, dropped = false;
    const f = fixture({
      intercept({ m, tabId, disconnect }) {
        if (
          dropped ||
          !(loss === "applied"
            ? m.type === "applied" && tabId === 2
            : m.type === "result" && tabId === 1 && m.ok)
        ) return false;
        dropped = true;
        disconnect();
        return true;
      },
    });
    try {
      const a = f.create(1, source);
      const b = f.create(2, target, {
        apply() {
          writes++;
          return true;
        },
      });
      const [entry] = await a.list(target);
      const result = await a.send(target, markdown, { target: entry });
      assert(dropped);
      assert.equal(result.code, "RECEIPT_UNKNOWN");
      assert.equal(writes, 1);
      assert.equal((await b.query(result.transferId)).code, "OK");
      if (loss === "restart") f.restart();
      const receipt = await a.query(result.transferId);
      assert.equal(receipt.code, loss === "result" ? "OK" : "RECEIPT_UNKNOWN");
      assert.equal(receipt.ok, loss === "result");
      assert.equal(receipt.transferId, result.transferId);
      assert.equal(f.frames.filter((type) => type === "commit").length, 2);
      assert.equal(f.frames.filter((type) => type === "offer").length, 1);
      assert.equal(writes, 1);
      assert.equal(f.server.jobs.size, 0);
    } finally {
      f.close();
    }
  }
});

Deno.test("过期、失序、重复块、超额和取消都释放目标暂存", async () => {
  for (const reason of ["expired", "skipped", "duplicate", "oversize", "cancel"]) {
    let writes = 0, signal, changed = false;
    const controller = new AbortController();
    const f = fixture({
      intercept({ m, i, transmit, server }) {
        if (changed || m.type !== "chunk" || i !== 0) return;
        changed = true;
        if (reason === "expired") server.jobs.get(m.transferId).expires = Date.now() - 1;
        if (reason === "skipped") transmit({ ...m, index: 1 });
        else if (reason === "duplicate") {
          transmit(m);
          transmit(m);
        } else if (reason === "oversize") transmit({ ...m, data: "a".repeat(262144) });
        else if (reason === "cancel") controller.abort();
        else transmit(m);
        return true;
      },
    });
    try {
      const a = f.create(1, source);
      f.create(2, target, {
        inspect(summary) {
          signal = summary.signal;
          return { mode: "append" };
        },
        apply() {
          writes++;
          return true;
        },
      });
      const [entry] = await a.list(target);
      const result = await a.send(target, { ...markdown, text: "文".repeat(100000) }, {
        target: entry,
        signal: controller.signal,
      });
      assert(changed);
      assert.equal(
        result.code,
        ({
          expired: "TRANSFER_EXPIRED",
          skipped: "UNSUPPORTED_TYPE",
          duplicate: "UNSUPPORTED_TYPE",
          oversize: "DISCONNECTED",
          cancel: "CANCELLED",
        })[reason],
        reason,
      );
      for (let i = 0; i < 100 && !signal.aborted; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert(signal.aborted, reason);
      assert.equal(f.server.jobs.size, 0);
      assert.equal(f.server.descriptions.size, 0);
      assert.equal(writes, 0);
      assert(!f.frames.includes("commit"));
    } finally {
      f.close();
    }
  }
});

Deno.test("停用时登记失败，重新启用后可主动列举和登记，旧动作不重放", async () => {
  const f = fixture({ enabled: false });
  try {
    const a = f.create(1, source);
    const b = f.create(2, target, { apply: () => true });
    assert.deepEqual(await a.list(target), []);
    assert.equal(f.server.peers.size, 0);
    f.enable();
    b.reconnect();
    assert.equal((await a.list(target)).length, 1);
    assert(!f.frames.includes("offer"));
  } finally {
    f.close();
  }
});

Deno.test("固定关闭有效的 Markdown 路由，即使正式工具全启用也拒绝直开、列举和发送", async () => {
  const f = fixture();
  let writes = 0;
  try {
    const a = f.create(1, source);
    const b = f.create(2, target, {
      apply() {
        writes++;
        return true;
      },
    });
    const params = new URLSearchParams({ tool: target, source: "action" });
    assert(validateLaunch(params).ok);
    const [candidate] = await a.list(target);
    assert(candidate);
    assert(prepareTransfer(source, target, markdown));
    globalThis.BrowserToolboxToolRegistry = {
      ...active,
      isActive: (id) => id !== target && active.isActive(id),
    };
    assert.equal(validateLaunch(params).ok, false);
    assert.equal((await f.server.status(f.ports[1].sender, target)).ok, false);
    assert.deepEqual(await a.list(target), []);
    for (const entry of [candidate, b]) {
      assert.equal((await a.send(target, markdown, { target: entry })).code, "UNSUPPORTED_TYPE");
    }
    assert.equal(writes, 0);
    assert(!f.frames.includes("offer"));
  } finally {
    globalThis.BrowserToolboxToolRegistry = active;
    f.close();
  }
});

Deno.test("列交接保留缺失、空字符串、空值、原始行号和长整数原文", () => {
  const data = ["", "", "null", "99999999999999999991"];
  const slice = {
    ...base,
    kind: "column",
    data,
    text: data.join("\n"),
    columnNumber: 2,
    missing: [true, false, false, false],
    rowNumbers: [1, 3, 5, 6],
    types: ["missing", "string", "null", "number"],
  };
  const send = (input) => prepareTransfer("json.extract", "text.batch", input);
  const result = send(slice);
  for (const key of ["missing", "types", "rowNumbers", "data"]) {
    assert.deepEqual(result[key], slice[key]);
  }
  assert.throws(() => send({ ...slice, missing: [false, false, false, false] }));
  assert.throws(() => send({ ...slice, rowNumbers: [1, 2, 2, 4] }));
});

import {
  defaults as batchDefaults,
  receive as receiveColumn,
} from "../../../pages/tools/studio/text_batch/model.js";
import { columnSlice, MISSING } from "../../../pages/tools/studio/shared/data/json.js";
import { generatePython } from "../../../pages/tools/studio/code_format/python.js";

for (const value of [null, "", "甲\r乙", "甲\n乙", "甲\r\n乙"]) {
  Deno.test("D 单项列保真 " + JSON.stringify(value), () => {
    const node = value === null
      ? MISSING
      : { kind: "string", type: "string", raw: JSON.stringify(value) };
    const input = { ...base, ...columnSlice([node], { rowNumbers: [27], columnNumber: 2 }) };
    const result = prepareTransfer("json.extract", "text.batch", input);
    assert.equal(result.count, 1);
    assert.deepEqual(result.data, [value ?? ""]);
    assert.equal(result.text, result.data.join("\n"));
    assert.deepEqual(result.rowNumbers, [27]);
    assert.deepEqual(result.missing, [value === null]);
    const received = receiveColumn(result, { text: "" }, "replace", batchDefaults);
    assert.deepEqual(received.cells, [{
      value: value ?? "",
      type: value === null ? "missing" : "string",
      missing: value === null,
      row: 27,
      column: 2,
    }]);
  });
}

Deno.test("列拒绝空伪造、稀疏数组、错行及含元数据越界", () => {
  const send = (extra) =>
    prepareTransfer("json.extract", "text.batch", { ...base, kind: "column", text: "", ...extra });
  for (
    const extra of [
      {},
      { data: [] },
      { data: Array(1) },
      { data: [""], count: 0 },
      { data: [""], types: ["number"] },
      { data: [""], rowNumbers: [0] },
      { data: [""], missing: [true], types: ["string"] },
      { data: ["a\rb"], text: "a\nb" },
    ]
  ) assert.throws(() => send(extra));
  assert.throws(() => prepareTransfer("image.ocr", target, { ...base, kind: "text", text: "" }));
  const text = "x".repeat(5 * 1024 * 1024);
  assert.throws(() => send({ text, data: [text] }), { code: "LIMIT_EXCEEDED" });
});

Deno.test("仅发送者、忙碌者不提供标题，接收按同名实例授权，落点移动即失效", async () => {
  const f = fixture();
  try {
    let reads = 0, writes = 0, position = 1, busy = false;
    const a = f.create(1, source);
    const getState = () => {
      reads++;
      return { revision: 1, selectionRevision: 0, title: "不可列出" };
    };
    const only = f.create(2, target, { getState });
    f.create(2, target, { getState, apply: () => true, canReceive: () => false });
    f.create(2, target, {
      getState: () => ({ revision: 1, selectionRevision: 0, title: "允许", position }),
      canReceive: () => !busy,
      apply() {
        writes++;
        return true;
      },
    });
    const list = await a.list(target);
    assert.deepEqual(list.map((x) => x.title), ["允许"]);
    assert.equal(reads, 0);
    assert.equal((await a.send(target, markdown, { target: only })).ok, false);
    position++;
    assert.equal((await a.send(target, markdown, { target: list[0] })).code, "TARGET_CHANGED");
    const [entry] = await a.list(target);
    busy = true;
    assert.equal((await a.send(target, markdown, { target: entry })).ok, false);
    assert.equal(writes, 0);
    assert.deepEqual(await a.list(target), []);
  } finally {
    f.close();
  }
});

import { pixelBudget, runImageTask } from "../../../pages/tools/studio/shared/image/index.js";
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);
const imageSlice = {
  ...base,
  kind: "image",
  data: new Blob([png], { type: "image/png" }),
  width: 1,
  height: 1,
  merged: true,
  version: 1,
};

Deno.test("整链图像排队取消和停用均不解码，重新授权后逐项串行复验", async () => {
  const f = fixture(), decode = globalThis.createImageBitmap;
  let decodes = 0, writes = 0;
  globalThis.createImageBitmap = (...args) => {
    decodes++;
    return decode(...args);
  };
  try {
    const a = f.create(1, "page.capture");
    const b = f.create(1, "image.ocr", {
      apply() {
        writes++;
        return true;
      },
    });
    const send = (signal) => a.send("image.ocr", imageSlice, { target: b, signal });
    for (const reason of ["cancel", "disabled"]) {
      const entered = Promise.withResolvers(), exit = Promise.withResolvers();
      const holder = runImageTask(() => {
        entered.resolve();
        return exit.promise;
      });
      await entered.promise;
      const controller = new AbortController();
      const pending = send(controller.signal);
      try {
        for (let i = 0; i < 100; i++) {
          const queue = await navigator.locks.query();
          if (queue.pending.some((x) => x.name === "BrowserToolbox.studio.image")) break;
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        assert(
          (await navigator.locks.query()).pending.some((x) =>
            x.name === "BrowserToolbox.studio.image"
          ),
        );
        if (reason === "cancel") {
          controller.abort();
          assert.equal((await pending).code, "CANCELLED");
          assert(
            !(await navigator.locks.query()).pending.some((x) =>
              x.name === "BrowserToolbox.studio.image"
            ),
          );
        } else f.disable();
      } finally {
        exit.resolve();
        await holder;
      }
      if (reason === "disabled") assert.equal((await pending).code, "TOOLS_DISABLED");
      f.enable();
      assert.equal(decodes, 0);
      assert.equal(writes, 0);
    }
    assert((await send()).ok);
    assert.equal(decodes, 1);
    assert.equal(writes, 1);
    assert.equal(pixelBudget.used, 0);
  } finally {
    globalThis.createImageBitmap = decode;
    f.close();
  }
});

Deno.test("准备资源在版本、落点、停用、拒绝和迟到时归还，接管后不误释放", async () => {
  for (
    const reason of [
      "version",
      "position",
      "disabled",
      "refuse",
      "late",
      "cancel",
      "timeout",
      "success",
    ]
  ) {
    const f = fixture();
    const c = new AbortController(),
      started = Promise.withResolvers(),
      resume = Promise.withResolvers(),
      done = Promise.withResolvers();
    let revision = 1, position = 1, signal, release;
    const nativeNow = Date.now;
    try {
      const a = f.create(1, source);
      const b = f.create(1, target, {
        getState: () => ({ revision, position, selectionRevision: 0 }),
        async prepareInput(_, options) {
          signal = options.signal;
          started.resolve();
          if (reason === "late") await resume.promise;
          release = pixelBudget.reserve(2, 2);
          if (signal.aborted) release();
          else signal.addEventListener("abort", release, { once: true });
          if (reason === "cancel") await resume.promise;
          if (reason === "timeout") Date.now = () => nativeNow() + 130000;
          if (reason === "version") revision++;
          if (reason === "position") position++;
          if (reason === "disabled") f.disable();
          done.resolve();
          return { ok: true, prepared: release };
        },
        apply(_, options) {
          assert.equal(options.prepared, release);
          return reason !== "refuse";
        },
      });
      const pending = a.send(target, markdown, { target: b, signal: c.signal });
      await started.promise;
      if (reason === "late" || reason === "cancel") c.abort();
      const result = await pending;
      resume.resolve();
      await done.promise;
      if (reason === "timeout") assert.equal(result.code, "TRANSFER_EXPIRED");
      assert.equal(result.ok, reason === "success", reason);
      f.close();
      assert.equal(signal.aborted, reason !== "success", reason);
      assert.equal(pixelBudget.used, reason === "success" ? 16 : 0, reason);
    } finally {
      Date.now = nativeNow;
      resume.resolve();
      release?.();
      f.close();
    }
  }
});

Deno.test("三语言交接仅允许脱敏样例，Python 文本须与共享生成器逐字匹配", async () => {
  const f = fixture();
  try {
    const a = f.create(1, "curl.convert");
    const seen = [];
    f.create(2, "code.format", {
      apply(slice) {
        seen.push(slice.language);
        return true;
      },
    });
    for (const language of ["javascript", "java", "python"]) {
      for (const valid of [false, true]) {
        const value = valid ? "<REDACTED>" : "WB2_TEST_VALUE";
        const request = {
          method: "POST",
          url: "https://example.test/?api_key=%3CREDACTED%3E",
          headers: [["Authorization", "Bearer <REDACTED>"]],
          json: { nested: { credential: "<REDACTED>" } },
          cookies: [["id", "<REDACTED>"]],
        };
        const text = language === "javascript"
          ? 'fetch("https://example.test/?token=%3CREDACTED%3E",{headers:{"X-Credential":"' +
            value + '"}})'
          : language === "java"
          ? '.header("Authorization","Bearer <REDACTED>").header("X-Passwd","' + value + '")'
          : generatePython(request) + (valid ? "" : "\n# " + value);
        const [entry] = await a.list("code.format");
        const result = await a.send("code.format", {
          ...base,
          kind: "code",
          language,
          text,
          redacted: true,
          ...(language === "python" ? { request } : {}),
        }, { target: entry });
        assert.equal(result.ok, valid, language + " " + result.code);
        if (!valid) assert.equal(result.code, "REVIEW_REQUIRED");
      }
    }
    assert.deepEqual(seen, ["javascript", "java", "python"]);
  } finally {
    f.close();
  }
});

Deno.test("设置变更复验双端，等待中的确认立即取消，重连后旧动作不重放", async () => {
  for (const local of [true, false]) {
    const f = fixture();
    const start = Promise.withResolvers(), resume = Promise.withResolvers();
    try {
      let writes = 0;
      const a = f.create(1, source);
      const b = f.create(local ? 1 : 2, target, {
        inspect(summary) {
          start.resolve(summary.signal);
          return resume.promise;
        },
        apply() {
          writes++;
          return true;
        },
      });
      const [entry] = await a.list(target);
      const result = a.send(target, markdown, { target: local ? b : entry });
      const signal = await start.promise;
      await f.changed();
      assert(!signal.aborted);
      f.disable();
      await f.changed();
      assert(signal.aborted);
      assert.equal((await result).code, "TOOLS_DISABLED");
      f.enable();
      resume.resolve({ mode: "replace" });
      await f.changed();
      assert.equal(writes, 0);
      assert.equal(f.changes.size, 2);
      if (!local) {
        f.restart();
        await new Promise((resolve) => setTimeout(resolve, 550));
        assert.equal((await a.list(target)).length, 1);
        assert.equal(writes, 0);
      }
    } finally {
      resume.resolve(false);
      f.close();
    }
    assert.equal(f.changes.size, 0);
  }
});

Deno.test("同名目标再次列举后旧条目不能借用新落点授权", async () => {
  const f = fixture();
  try {
    let position = 1, writes = 0;
    const a = f.create(1, source);
    f.create(2, target, {
      getState: () => ({ position, revision: 0, selectionRevision: 0 }),
      apply() {
        writes++;
        return true;
      },
    });
    const [first] = await a.list(target);
    position++;
    const [next] = await a.list(target);
    assert.equal(first.instanceId, next.instanceId);
    assert.equal((await a.send(target, markdown, { target: first })).ok, false);
    assert.equal(writes, 0);
    assert((await a.send(target, markdown, { target: next })).ok);
    assert.equal(writes, 1);
  } finally {
    f.close();
  }
});

Deno.test("切换来源栏位与未确认的覆盖均不提交，原文与标题不进入发送帧", async () => {
  const f = fixture();
  try {
    let slot = "A", writes = 0;
    const sender = f.create(1, source, { sourceSlot: () => slot });
    const occupied = f.create(1, target, {
      getState: () => ({ revision: 0, selectionRevision: 0, occupied: true, dirty: true }),
      apply() {
        writes++;
        return true;
      },
    });
    assert.equal((await sender.send(target, markdown, { target: occupied })).code, "TARGET_DIRTY");
    const other = f.create(1, target, {
      inspect() {
        slot = "B";
        return { mode: "append" };
      },
      apply() {
        writes++;
        return true;
      },
    });
    assert.equal((await sender.send(target, markdown, { target: other })).code, "SOURCE_CHANGED");
    assert(
      !f.frames.includes("offer") && !f.frames.includes("chunk") && !f.frames.includes("described"),
    );
    assert.equal(writes, 0);
  } finally {
    f.close();
  }
});
