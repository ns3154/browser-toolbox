// SPDX-License-Identifier: GPL-3.0-or-later
// 只使用合成标签和内存端口，验证划词交接的身份、撤销与一次性约束。
import assert from "node:assert/strict";
import "../../../lib/browser_toolbox/tools/smart_selection.js";
import "../../../lib/browser_toolbox/tools/selection_quote.js";
import { SmartSelectionCoordinator } from "../../../background_scripts/browser_toolbox/smart_selection/smart_selection_coordinator.js";

const event = () => {
  const listeners = new Set();
  return {
    addListener: (callback) => listeners.add(callback),
    fire: (...args) => {
      for (const callback of [...listeners]) callback(...args);
    },
  };
};
const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(test) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const result = test();
    if (result) return result;
    await delay(1);
  }
  throw new Error("等待合成端口回复超时");
}
function fixture(
  { text = "  免费额度  ", incognito = false, capability = true, autoVerify = true } = {},
) {
  const tab = {
    id: 7,
    windowId: 3,
    active: true,
    incognito,
    status: "complete",
    url: "https://example.test/source",
    title: "Synthetic",
    index: 0,
  };
  const identity = { documentId: "document-a", runtimeEpoch: 1, incognito };
  const sender = {
    id: "extension",
    tab: { ...tab },
    frameId: 0,
    documentId: "document-a",
    url: tab.url,
  };
  let frame = { documentId: "document-a", documentLifecycle: "active", url: tab.url };
  let settings = {
    tools: { enabled: true, smartSelection: { enabled: true } },
    effectiveModules: { enabled: true, smartSelection: true },
  };
  let available = capability, focused = true, onOpen = null;
  const operations = [], responses = [], verifies = [];
  const port = {
    name: "browser-toolbox.smart-selection.v1",
    sender,
    onMessage: event(),
    onDisconnect: event(),
    postMessage(message) {
      if (message.type === "verifyLocalSelection") {
        verifies.push(message);
        if (autoVerify) {
          queueMicrotask(() =>
            this.onMessage.fire({
              type: "localSelectionVerified",
              nonce: message.nonce,
              ok: true,
            })
          );
        }
      } else responses.push(message);
    },
    disconnect() {
      this.onDisconnect.fire();
    },
  };
  const api = {
    runtime: { id: "extension" },
    tabs: { get: async () => ({ ...tab }) },
    windows: { get: async () => ({ focused }) },
    webNavigation: { getFrame: async () => frame },
  };
  const authority = {
    role: (value) => value.id === "extension" && value.frameId === 0 ? "content" : "other",
    verify: async (candidate) => {
      if (
        candidate.documentId !== identity.documentId ||
        candidate.runtimeEpoch !== identity.runtimeEpoch ||
        candidate.incognito !== identity.incognito
      ) throw Object.assign(new Error(), { code: "STALE_RUNTIME" });
      return { frameId: 0 };
    },
  };
  const localSearch = {
    async canReceiveSelection({ tab: candidate }) {
      return available && candidate.id === tab.id;
    },
    async openSelection(value) {
      operations.push(value);
      if (onOpen) return await onOpen(value);
      try {
        await value.verifySource(true);
        await value.verifySource(false);
        await value.verifySource(false);
        return { ok: true };
      } catch (error) {
        return { ok: false, code: error.code };
      }
    },
  };
  const coordinator = new SmartSelectionCoordinator({
    api,
    authority,
    localSearch,
    repository: { ensureLoaded: async () => {}, getEffectiveSettings: () => settings },
    tokenStore: { discard: async () => {} },
    localVerifyTimeout: 40,
    localHandoffTimeout: 200,
  });
  assert.equal(coordinator.connect(port), true);
  const request = (id, action, extra = {}) => ({
    id,
    action,
    selectionId: "selection-a",
    generation: 1,
    identity,
    text,
    ...extra,
  });
  const send = async (requestValue) => {
    port.onMessage.fire(requestValue);
    return await waitFor(() => responses.find((message) => message.id === requestValue.id));
  };
  return {
    coordinator,
    port,
    tab,
    sender,
    identity,
    source: () => send(request("source", "source")),
    send,
    request,
    operations,
    responses,
    verifies,
    setFrame: (value) => frame = value,
    setAvailable: (value) => available = value,
    setFocused: (value) => focused = value,
    setSettings: (value) => settings = value,
    setOpen: (value) => onOpen = value,
    setVerify: (value) => authority.verify = value,
  };
}

Deno.test("短词只交接原始 trim 副本并在激活前后验证同一选区", async () => {
  const f = fixture();
  const initial = await f.source();
  assert.equal(initial.localSearchAvailable, true);
  assert.equal(initial.localSearchMode, "auto");
  assert.equal(Object.hasOwn(initial, "query"), false);
  const result = await f.send(f.request("run", "localSearch"));
  assert.equal(result.ok, true);
  assert.equal(f.operations.length, 1);
  const operation = f.operations[0];
  assert.equal(operation.query, "免费额度");
  assert.equal(operation.autoStart, true);
  assert.equal(operation.tab.id, 7);
  assert.equal(operation.documentId, "document-a");
  assert.equal(operation.selectionId, "selection-a");
  assert.equal(operation.generation, 1);
  assert.deepEqual(f.verifies.map((item) => item.requireActive), [true, false, false]);
  assert.equal(new Set(f.verifies.map((item) => item.nonce)).size, 3);
  assert.equal((await f.send(f.request("repeat", "localSearch"))).code, "RESULT_UNKNOWN");
  assert.equal(f.operations.length, 1);
  f.port.disconnect();
});

Deno.test("多行、编码与长文本只预填，敏感或超限内容不交接", async () => {
  for (const text of ["first\nsecond", "SGVsbG8=", "key=value", "长".repeat(129)]) {
    const f = fixture({ text });
    const initial = await f.source();
    assert.equal(initial.localSearchMode, "confirm");
    assert.equal((await f.send(f.request("run", "localSearch"))).ok, true);
    assert.equal(f.operations[0].query, text.trim());
    assert.equal(f.operations[0].autoStart, false);
    f.port.disconnect();
  }
  for (
    const text of [
      " ",
      "password=secretvalue",
      "字".repeat(513),
      " ".repeat(4100) + "password%3Dsecretvalue",
    ]
  ) {
    const f = fixture({ text });
    const initial = await f.source();
    assert.equal(initial.localSearchMode, "blocked");
    assert.equal((await f.send(f.request("run", "localSearch"))).code, "PERMISSION_DENIED");
    assert.equal(f.operations.length, 0);
    f.port.disconnect();
  }
});

Deno.test("无痕或旧版缺失能力不交接，来源变更与额外字段被拒绝", async () => {
  const privatePage = fixture({ incognito: true });
  assert.equal((await privatePage.source()).localSearchAvailable, false);
  assert.equal(
    (await privatePage.send(privatePage.request("run", "localSearch"))).code,
    "SEARCH_UNAVAILABLE",
  );
  assert.equal(privatePage.operations.length, 0);
  privatePage.port.disconnect();
  const missing = fixture({ capability: false });
  assert.equal((await missing.source()).localSearchAvailable, false);
  assert.equal(
    (await missing.send(missing.request("run", "localSearch"))).code,
    "SEARCH_UNAVAILABLE",
  );
  missing.port.disconnect();
  const oldVersion = fixture();
  oldVersion.coordinator.localSearch = {};
  assert.equal((await oldVersion.source()).localSearchAvailable, false);
  assert.equal(
    (await oldVersion.send(oldVersion.request("run", "localSearch"))).code,
    "SEARCH_UNAVAILABLE",
  );
  oldVersion.port.disconnect();
  const stale = fixture();
  await stale.source();
  assert.equal(
    (await stale.send(stale.request("extra", "localSearch", { query: "forged" }))).code,
    "INVALID_OPTIONS",
  );
  assert.equal(
    (await stale.send(stale.request("stale", "localSearch", { generation: 2 }))).code,
    "STALE_SELECTION",
  );
  stale.setFrame({ documentId: "other", documentLifecycle: "active", url: stale.tab.url });
  assert.equal((await stale.send(stale.request("changed", "localSearch"))).code, "SOURCE_CHANGED");
  assert.equal(stale.operations.length, 0);
  stale.port.disconnect();
});

Deno.test("复核答复必须属于当前随机 nonce，复核失败不得递送", async () => {
  const f = fixture({ autoVerify: false });
  await f.source();
  f.port.onMessage.fire(f.request("run", "localSearch"));
  const check = await waitFor(() => f.verifies[0]);
  f.port.onMessage.fire({ type: "localSelectionVerified", nonce: "not-the-nonce", ok: true });
  f.port.onMessage.fire({
    type: "localSelectionVerified",
    nonce: check.nonce,
    ok: true,
    extra: true,
  });
  await delay(2);
  assert.equal(f.responses.some((message) => message.id === "run"), false);
  f.port.onMessage.fire({ type: "localSelectionVerified", nonce: check.nonce, ok: false });
  const result = await waitFor(() => f.responses.find((message) => message.id === "run"));
  assert.equal(result.code, "STALE_SELECTION");
  assert.equal(f.operations.length, 1);
  assert.equal(f.verifies.length, 1);
  f.port.disconnect();
});

Deno.test("预期激活后可验证失焦来源，非预期失焦和停用仍拒绝", async () => {
  const expected = fixture();
  expected.setOpen(async (value) => {
    try {
      await value.verifySource(true);
      expected.tab.active = false;
      await value.verifySource(false);
      return { ok: true };
    } catch (error) {
      return { ok: false, code: error.code };
    }
  });
  await expected.source();
  assert.equal((await expected.send(expected.request("run", "localSearch"))).ok, true);
  assert.deepEqual(expected.verifies.map((item) => item.requireActive), [true, false]);
  expected.port.disconnect();
  const inactive = fixture();
  inactive.setOpen(async (value) => {
    inactive.tab.active = false;
    try {
      await value.verifySource(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, code: error.code };
    }
  });
  await inactive.source();
  assert.equal(
    (await inactive.send(inactive.request("run", "localSearch"))).code,
    "SOURCE_CHANGED",
  );
  inactive.port.disconnect();
  const disabled = fixture();
  disabled.setOpen(async (value) => {
    await value.verifySource(true);
    disabled.setSettings({
      tools: { enabled: false },
      effectiveModules: { enabled: true, smartSelection: true },
    });
    try {
      await value.verifySource(false);
      return { ok: true };
    } catch (error) {
      return { ok: false, code: error.code };
    }
  });
  await disabled.source();
  assert.equal(
    (await disabled.send(disabled.request("run", "localSearch"))).code,
    "TOOLS_DISABLED",
  );
  disabled.port.disconnect();
});

Deno.test("验证超时显示未确认且同次选区不能再次提交", async () => {
  const f = fixture({ autoVerify: false });
  await f.source();
  const result = await f.send(f.request("run", "localSearch"));
  assert.equal(result.code, "RESULT_UNKNOWN");
  assert.equal((await f.send(f.request("again", "localSearch"))).code, "RESULT_UNKNOWN");
  assert.equal(f.operations.length, 1);
  f.port.disconnect();
});

Deno.test("取消与断连立即中止稳定 signal，不自动重试或递送迟到结果", async () => {
  for (const disconnect of [false, true]) {
    const f = fixture();
    let finish;
    f.setOpen((value) =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true });
        value.signal.addEventListener("abort", () => {}, { once: true });
      })
    );
    await f.source();
    f.port.onMessage.fire(f.request("run", "localSearch"));
    const operation = await waitFor(() => f.operations[0]);
    assert.equal(operation.signal.aborted, false);
    if (disconnect) f.port.disconnect();
    else f.port.onMessage.fire({ type: "cancelLocalSelection" });
    assert.equal(operation.signal.aborted, true);
    finish();
    if (!disconnect) {
      const result = await waitFor(() => f.responses.find((message) => message.id === "run"));
      assert.equal(result.code, "RESULT_UNKNOWN");
      assert.equal((await f.send(f.request("again", "localSearch"))).code, "RESULT_UNKNOWN");
      f.port.disconnect();
    } else {
      await delay(5);
      assert.equal(f.responses.some((message) => message.id === "run"), false);
    }
    assert.equal(f.operations.length, 1);
  }
});

Deno.test("排队尚未进入交接时收到取消，不得稍后启动搜索", async () => {
  const f = fixture();
  await f.source();
  f.port.onMessage.fire(f.request("run", "localSearch"));
  f.port.onMessage.fire({ type: "cancelLocalSelection" });
  const result = await waitFor(() => f.responses.find((message) => message.id === "run"));
  assert.equal(result.code, "CANCELLED");
  assert.equal(f.operations.length, 0);
  f.port.disconnect();
});

Deno.test("等待选区复核期间取消会立即解除等待，迟到真回复不能递送", async () => {
  const f = fixture({ autoVerify: false });
  await f.source();
  f.port.onMessage.fire(f.request("run", "localSearch"));
  const check = await waitFor(() => f.verifies[0]);
  f.port.onMessage.fire({ type: "cancelLocalSelection" });
  const result = await waitFor(() => f.responses.find((message) => message.id === "run"));
  assert.equal(result.code, "RESULT_UNKNOWN");
  assert.equal(f.operations[0].signal.aborted, true);
  f.port.onMessage.fire({ type: "localSelectionVerified", nonce: check.nonce, ok: true });
  await delay(5);
  assert.equal(f.verifies.length, 1);
  assert.equal(f.operations.length, 1);
  f.port.disconnect();
});

Deno.test("原生身份核验挂起时取消仍能及时结束且不启动交接", async () => {
  const f = fixture();
  await f.source();
  let entered = false;
  f.setVerify(() => {
    entered = true;
    return new Promise(() => {});
  });
  f.port.onMessage.fire(f.request("run", "localSearch"));
  await waitFor(() => entered);
  f.port.onMessage.fire({ type: "cancelLocalSelection" });
  const result = await waitFor(() => f.responses.find((message) => message.id === "run"));
  assert.equal(result.code, "CANCELLED");
  assert.equal(f.operations.length, 0);
  f.port.disconnect();
});
