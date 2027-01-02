// SPDX-License-Identifier: GPL-3.0-or-later
import "../../test_helper.js";
import "../../../../lib/browser_toolbox/tools/markdown_contract.js";
import "../../../../pages/tools/markdown/templates.js";
import { JSDOM } from "jsdom";
import { MarkdownCapture } from "../../../../background_scripts/browser_toolbox/markdown/markdown_capture.js";
import { MarkdownJobs } from "../../../../background_scripts/browser_toolbox/markdown/markdown_jobs.js";
import { createMarkdownClient } from "../../../../pages/tools/markdown/client.js";

const event = () => {
  const listeners = [];
  return {
    addListener: (listener) => listeners.push(listener),
    emit: (...args) => {
      for (const listener of listeners) listener(...args);
    },
  };
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const snapshot = () => ({ version: 1, scope: "page", blocks: [], assets: [], warnings: [] });
const readerData = () => ({
  snapshot: snapshot(),
  targets: [],
  captureId: "capture",
  readerMarker: "reader-marker",
  template: {},
  capturedRules: [],
});

function captureFixture() {
  const tab = {
    id: 11,
    windowId: 4,
    url: "https://fixture.example/path",
    title: "fixture",
    incognito: false,
    status: "complete",
  };
  const calls = [];
  const navigation = {
    onCommitted: event(),
    onHistoryStateUpdated: event(),
    onReferenceFragmentUpdated: event(),
    getFrame: async () => ({ documentId: "document-1", documentLifecycle: "active", url: tab.url }),
  };
  const api = {
    tabs: { get: async () => ({ ...tab }), onRemoved: event(), onReplaced: event() },
    webNavigation: navigation,
    permissions: { contains: async () => true },
    scripting: {
      executeScript: async (input) => {
        if (
          input.target.documentIds && input.target.documentIds[0] !== "document-1"
        ) throw new Error();
        const source = input.func?.toString() || "";
        let result;
        if (
          source.includes("options.scope") &&
          source.includes("BrowserToolboxMarkdownReader.capture")
        ) {
          calls.push(input.args[0]);
          const scope = input.args[0].scope;
          result = scope === "selection" ? { error: "SELECTION_LOST" } : {
            result: {
              snapshot: snapshot(),
              targets: [],
              captureId: "0123456789abcdef0123456789abcdef",
            },
          };
        } else if (source.includes("selections: new Map()")) {
          result = {
            marker: "light-marker",
            selectionToken: input.args?.[0] ? "selection-token" : null,
          };
        } else if (source.includes("BrowserToolbox.markdownDocumentIdentity.v1")) {
          result = "light-marker";
        } else if (source.includes("documentMarker({ create: true })")) {
          result = "reader-marker";
        } else if (source.includes("BrowserToolboxMarkdownReader.previewRules")) {
          result = {
            result: { rules: [{ id: "one", count: 1, affectedBlocks: 2 }], excludedBlocks: 2 },
          };
        }
        return [{ frameId: 0, documentId: "document-1", result }];
      },
    },
  };
  const repository = {
    ensureLoaded: async () => {},
    getEffectiveSettings: () => ({
      tools: { enabled: true },
      effectiveModules: { enabled: true },
    }),
  };
  return { api, tab, calls, capture: new MarkdownCapture({ api, repository }) };
}

function port(tabId, source = "page") {
  const onMessage = event(), onDisconnect = event(), messages = [];
  return {
    name: "BrowserToolbox.markdown.v1",
    sender: {
      id: "test",
      frameId: 0,
      documentId: `workspace-${tabId}`,
      tab: { id: tabId, incognito: false, windowId: 4 },
      url: `chrome-extension://test/pages/tools/index.html?tool=page.markdown&source=${source}`,
    },
    onMessage,
    onDisconnect,
    messages,
    postMessage: (message) => messages.push(message),
    disconnect: () => onDisconnect.emit(),
  };
}

function jobsFixture(create = async () => ({ id: 42, incognito: false })) {
  const capture = {
    verify: async (ref) => ({ id: ref.tabId, windowId: 4 }),
    capture: async () => readerData(),
    release: async () => {},
    image: async () => ({}),
  };
  const api = {
    runtime: { id: "test", getURL: (path) => `chrome-extension://test/${path}` },
    tabs: { create, onRemoved: event(), update: async () => {} },
    webNavigation: { onCommitted: event() },
    windows: { update: async () => {} },
  };
  return { api, capture, jobs: new MarkdownJobs({ api, capture }) };
}

context("BrowserToolbox Markdown capture and handoff", () => {
  should("bind with lightweight identity and reject a same-URL navigation", async () => {
    const { api, tab, capture, calls } = captureFixture();
    const files = [];
    const execute = api.scripting.executeScript;
    api.scripting.executeScript = (input) => {
      if (input.files) files.push(...input.files);
      return execute(input);
    };
    const ref = await capture.bind(tab.id, tab);
    assert.equal(0, files.length);
    await capture.capture(ref, { scope: "page" });
    assert.equal(["content_scripts/browser_toolbox/markdown/markdown_reader.js"], files);
    assert.equal("page", calls[0].scope);
    api.webNavigation.onCommitted.emit({ tabId: tab.id, frameId: 0, url: tab.url });
    let error;
    try {
      await capture.capture(ref, { scope: "page" });
    } catch (failure) {
      error = failure.code;
    }
    assert.equal("SOURCE_CHANGED", error);
    assert.equal(1, calls.length);
  });

  should("never expand a lost selection into a page capture", async () => {
    const { tab, capture, calls } = captureFixture();
    const ref = await capture.bind(tab.id, { ...tab, selectionText: "选中内容" });
    let error;
    try {
      await capture.capture(ref, { scope: "selection", selectionText: "选中内容" });
    } catch (failure) {
      error = failure.code;
    }
    assert.equal("SELECTION_LOST", error);
    assert.equal(["selection"], calls.map((call) => call.scope));
  });

  should("release a reader session if the captured snapshot fails validation", async () => {
    const { api, tab, capture } = captureFixture();
    const execute = api.scripting.executeScript;
    api.scripting.executeScript = async (input) => {
      const result = await execute(input);
      if (input.func?.toString().includes("BrowserToolboxMarkdownReader.capture")) {
        result[0].result.result.snapshot.scope = "invalid";
      }
      return result;
    };
    const released = [];
    capture.release = async (_ref, id) => released.push(id);
    const ref = await capture.bind(tab.id, tab);
    let code;
    try {
      await capture.capture(ref, { scope: "page" });
    } catch (error) {
      code = error.code;
    }
    assert.equal("INVALID_SNAPSHOT", code);
    assert.equal(["0123456789abcdef0123456789abcdef"], released);
  });

  should("release only from the original document after its navigation epoch changes", async () => {
    const { api, tab, capture } = captureFixture();
    const ref = await capture.bind(tab.id, tab);
    const dom = new JSDOM("<body></body>");
    const oldDocument = globalThis.document;
    const oldReader = globalThis.BrowserToolboxMarkdownReader;
    const identityKey = Symbol.for("BrowserToolbox.markdownDocumentIdentity.v1");
    const oldIdentity = globalThis[identityKey];
    const released = [];
    try {
      globalThis.document = dom.window.document;
      globalThis[identityKey] = {
        document: dom.window.document,
        root: dom.window.document.documentElement,
        value: ref.marker,
      };
      globalThis.BrowserToolboxMarkdownReader = { release: (id) => released.push(id) };
      api.scripting.executeScript = async (input) => [{
        frameId: 0,
        documentId: "document-1",
        result: input.func(...input.args),
      }];
      api.webNavigation.onHistoryStateUpdated.emit({ tabId: tab.id, frameId: 0 });
      await capture.release(ref, "original");
      globalThis[identityKey].value = "another-document";
      await capture.release(ref, "other");
      assert.equal(["original"], released);
    } finally {
      globalThis.document = oldDocument;
      globalThis.BrowserToolboxMarkdownReader = oldReader;
      if (oldIdentity) globalThis[identityKey] = oldIdentity;
      else delete globalThis[identityKey];
      dom.window.close();
    }
  });

  should(
    "reject another selection containing the same text after the original range was bound",
    async () => {
      const { api, tab, capture } = captureFixture();
      const dom = new JSDOM("<body><p id='a'>相同文字</p><p id='b'>相同文字</p></body>");
      const oldDocument = globalThis.document, oldSelection = globalThis.getSelection;
      const oldReader = globalThis.BrowserToolboxMarkdownReader;
      const identityKey = Symbol.for("BrowserToolbox.markdownDocumentIdentity.v1");
      const oldIdentity = globalThis[identityKey];
      let reads = 0;
      globalThis.document = dom.window.document;
      globalThis.getSelection = () => dom.window.getSelection();
      globalThis.BrowserToolboxMarkdownReader = {
        documentMarker: () => "reader-marker",
        capture: async () => {
          reads++;
          return {
            snapshot: snapshot(),
            targets: [],
            captureId: "0123456789abcdef0123456789abcdef",
          };
        },
      };
      delete globalThis[identityKey];
      api.scripting.executeScript = async (
        input,
      ) => [{
        frameId: 0,
        documentId: "document-1",
        result: input.func ? await input.func(...(input.args || [])) : undefined,
      }];
      const select = (id) => {
        const range = dom.window.document.createRange();
        range.selectNodeContents(dom.window.document.querySelector(id));
        const selection = dom.window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      };
      try {
        select("#a");
        const ref = await capture.bind(tab.id, { ...tab, selectionText: "相同文字" });
        select("#b");
        let error;
        try {
          await capture.capture(ref, { scope: "selection", selectionText: "相同文字" });
        } catch (failure) {
          error = failure.code;
        }
        assert.equal("SELECTION_LOST", error);
        assert.equal(0, reads);
      } finally {
        globalThis.document = oldDocument;
        globalThis.getSelection = oldSelection;
        globalThis.BrowserToolboxMarkdownReader = oldReader;
        if (oldIdentity) globalThis[identityKey] = oldIdentity;
        else delete globalThis[identityKey];
        dom.window.close();
      }
    },
  );

  should("validate rule preview selectors before using the original document", async () => {
    const { tab, capture } = captureFixture();
    const ref = await capture.bind(tab.id, tab);
    const result = await capture.previewRules(ref, "capture", "reader-marker", {
      rules: [{ id: "one", selector: "main" }],
      excludeRuleIds: ["one"],
    });
    assert.equal(2, result.excludedBlocks);
    let error;
    try {
      await capture.previewRules(ref, "capture", "reader-marker", {
        rules: [{ id: "one", selector: "main, body" }],
        excludeRuleIds: [],
      });
    } catch (failure) {
      error = failure.code;
    }
    assert.equal("INVALID_OPTIONS", error);
  });

  should("pair an early connection to its exact created tab and deliver only once", async () => {
    let finish;
    const { jobs } = jobsFixture(() => new Promise((resolve) => finish = resolve));
    const ref = { tabId: 11, windowId: 4, incognito: false };
    const opened = jobs.openSingle(ref, { source: "page", tab: { windowId: 4 } });
    await tick();
    const wrong = port(43), right = port(42);
    jobs.connect(wrong);
    jobs.connect(right);
    const hello = { type: "HELLO", version: 1, instanceId: crypto.randomUUID() };
    wrong.onMessage.emit(hello);
    right.onMessage.emit(hello);
    finish({ id: 42, incognito: false });
    await opened;
    assert.isTrue(right.messages.some((message) => message.type === "READY"));
    assert.isFalse(wrong.messages.some((message) => message.type === "READY"));
    const ready = right.messages.find((message) => message.type === "READY");
    const claim = { type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 };
    right.onMessage.emit(claim);
    right.onMessage.emit(claim);
    await tick();
    assert.equal(1, right.messages.filter((message) => message.type === "SNAPSHOT").length);
    right.onMessage.emit({ ...claim, type: "ACK" });
    right.onMessage.emit(claim);
    await tick();
    assert.equal(1, right.messages.filter((message) => message.type === "SNAPSHOT").length);
    right.disconnect();
    wrong.disconnect();
  });

  should("deduplicate the same single-page command before waiting for capture", async () => {
    const { jobs, capture } = jobsFixture();
    let finish, captures = 0;
    capture.capture = () => {
      captures++;
      return new Promise((resolve) => finish = resolve);
    };
    const ref = { tabId: 11, windowId: 4, incognito: false };
    const options = { source: "page", tab: { windowId: 4 }, requestId: "duplicate-12345" };
    const first = jobs.openSingle(ref, options);
    const duplicate = await jobs.openSingle(ref, options);
    assert.equal("DUPLICATE_REQUEST", duplicate.code);
    assert.equal(1, captures);
    finish(readerData());
    assert.isTrue((await first).ok);
    jobs.dispose(jobs.jobs.get(42));
  });

  should("pair a connection arriving while the created tab is still being verified", async () => {
    const { jobs, capture } = jobsFixture();
    let finishVerify;
    capture.verify = () => new Promise((resolve) => finishVerify = resolve);
    const opened = jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
      source: "page",
      tab: { windowId: 4 },
    });
    await tick();
    const view = port(42);
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    assert.isFalse(view.messages.some((message) => message.type === "READY"));
    finishVerify({ id: 11 });
    await opened;
    assert.isTrue(view.messages.some((message) => message.type === "READY"));
    view.disconnect();
  });

  should("discard the undelivered copy when the workspace document reloads", async () => {
    const { jobs, api } = jobsFixture();
    const url = "chrome-extension://test/pages/tools/index.html?tool=page.markdown&source=page";
    api.webNavigation.onCommitted.emit({ tabId: 42, frameId: 0, documentId: "first", url });
    await jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
      source: "page",
      tab: { windowId: 4 },
    });
    const item = jobs.jobs.get(42).items[0];
    api.webNavigation.onCommitted.emit({ tabId: 42, frameId: 0, documentId: "reloaded", url });
    assert.isFalse(jobs.jobs.has(42));
    assert.equal(null, item.data);
    const view = port(42);
    view.sender.documentId = "reloaded";
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    assert.isFalse(view.messages.some((message) => message.type === "READY"));
    view.disconnect();
  });

  should(
    "expire an unclaimed copy and keep settings pages outside the handoff channel",
    async () => {
      const { jobs } = jobsFixture();
      await jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
        source: "page",
        tab: { windowId: 4 },
      });
      const job = jobs.jobs.get(42), item = job.items[0];
      item.deadline = Date.now();
      jobs.expireItem(job, item);
      await tick();
      assert.equal(null, item.data);
      assert.equal("JOB_EXPIRED", item.code);
      const settings = port(99);
      settings.sender.url =
        "chrome-extension://test/pages/tools/index.html?tool=page.markdown&source=settings";
      assert.isFalse(jobs.validWorkspace(settings.sender));
      assert.isTrue(jobs.validWorkspace(settings.sender, { templates: true }));
      settings.sender.url += "&inputToken=forged";
      assert.isFalse(jobs.validWorkspace(settings.sender, { templates: true }));
      jobs.dispose(job);
    },
  );

  should("clear an undelivered snapshot when its source changes", async () => {
    const { jobs, capture } = jobsFixture();
    await jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
      source: "page",
      tab: { windowId: 4 },
    });
    capture.onInvalidated(11);
    const view = port(42);
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = view.messages.find((message) => message.type === "READY");
    view.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
    await tick();
    assert.isFalse(view.messages.some((message) => message.type === "SNAPSHOT"));
    assert.isTrue(
      view.messages.some((message) =>
        message.type === "FAILED" && message.code === "SOURCE_CHANGED"
      ),
    );
    view.disconnect();
  });

  should("report each batch failure before done and allow a fresh retry generation", async () => {
    const { jobs } = jobsFixture();
    const ref = { tabId: 11, windowId: 4, incognito: false };
    await jobs.openJob({
      mode: "batch",
      scope: "page",
      source: "command",
      incognito: false,
      items: [{ itemId: 0, generation: 1, ref, state: "failed", code: "TIMEOUT", scope: "page" }, {
        itemId: 1,
        generation: 1,
        ref,
        state: "failed",
        code: "TIMEOUT",
        scope: "page",
      }],
    });
    const view = port(42, "command");
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = view.messages.find((message) => message.type === "READY");
    view.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
    await tick();
    assert.isFalse(view.messages.some((message) => message.type === "DONE"));
    assert.isTrue(view.messages.some((message) =>
      message.type === "FAILED" &&
      message.itemId === 0 && message.retryable === true
    ));
    view.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 1, generation: 1 });
    await tick();
    assert.isTrue(view.messages.some((message) => message.type === "DONE"));
    view.onMessage.emit({ type: "RETRY", jobId: ready.jobId, itemId: 0, generation: 1 });
    assert.isTrue(
      view.messages.some((message) => message.type === "ITEM_READY" && message.generation === 2),
    );
    view.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 2 });
    await tick();
    assert.isTrue(
      view.messages.some((message) => message.type === "SNAPSHOT" && message.generation === 2),
    );
    view.disconnect();
  });

  should(
    "mark unavailable or changed sources non-retryable and enforce that in the backend",
    async () => {
      const { jobs } = jobsFixture();
      await jobs.openJob({
        mode: "batch",
        scope: "page",
        source: "command",
        incognito: false,
        items: [{
          itemId: 0,
          generation: 1,
          ref: null,
          scope: "page",
          state: "failed",
          code: "RESTRICTED_PAGE",
        }, {
          itemId: 1,
          generation: 1,
          ref: { tabId: 11 },
          scope: "page",
          state: "failed",
          code: "SOURCE_CHANGED",
        }],
      });
      const view = port(42, "command");
      jobs.connect(view);
      view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
      const ready = view.messages.find((message) => message.type === "READY");
      for (const itemId of [0, 1]) {
        view.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId, generation: 1 });
        await tick();
        view.onMessage.emit({ type: "RETRY", jobId: ready.jobId, itemId, generation: 1 });
      }
      assert.isFalse(view.messages.some((message) => message.type === "ITEM_READY"));
      assert.isTrue(
        view.messages.filter((message) => message.type === "FAILED")
          .every((message) => message.retryable === false),
      );
      view.disconnect();
    },
  );

  should("forward the backend retry flag to the workspace", async () => {
    const original = chrome.runtime.connect;
    const channel = port(42);
    const failures = [];
    chrome.runtime.connect = () => channel;
    try {
      const client = createMarkdownClient({ onFailure: (value) => failures.push(value) });
      client.start();
      channel.onMessage.emit({
        type: "READY",
        jobId: "job",
        mode: "single",
        scope: "page",
        total: 1,
        items: [{ itemId: 0, generation: 1 }],
      });
      channel.onMessage.emit({
        type: "FAILED",
        itemId: 0,
        generation: 1,
        code: "TIMEOUT",
        retryable: true,
      });
      assert.isTrue(failures[0].retryable);
      client.dispose();
    } finally {
      chrome.runtime.connect = original;
    }
  });

  should("keep the next claim active when a failed snapshot callback finishes late", async () => {
    const original = chrome.runtime.connect;
    const channel = port(42);
    let finishFirst;
    chrome.runtime.connect = () => channel;
    try {
      const client = createMarkdownClient({
        onSnapshot: ({ itemId }) =>
          itemId === 0 ? new Promise((resolve) => finishFirst = resolve) : Promise.resolve(),
      });
      client.start();
      channel.onMessage.emit({
        type: "READY",
        jobId: "job",
        mode: "batch",
        scope: "page",
        total: 3,
        items: [0, 1, 2].map((itemId) => ({ itemId, generation: 1 })),
      });
      channel.onMessage.emit({ type: "SNAPSHOT", jobId: "job", itemId: 0, generation: 1 });
      channel.onMessage.emit({
        type: "FAILED",
        itemId: 0,
        generation: 1,
        code: "JOB_EXPIRED",
        retryable: true,
      });
      assert.equal(
        [0, 1],
        channel.messages.filter((entry) => entry.type === "CLAIM")
          .map((entry) => entry.itemId),
      );
      finishFirst();
      await tick();
      assert.equal(
        [0, 1],
        channel.messages.filter((entry) => entry.type === "CLAIM")
          .map((entry) => entry.itemId),
      );
      assert.isFalse(channel.messages.some((entry) => entry.type === "ACK" && entry.itemId === 0));
      channel.onMessage.emit({ type: "SNAPSHOT", jobId: "job", itemId: 1, generation: 1 });
      await tick();
      assert.equal(
        [0, 1, 2],
        channel.messages.filter((entry) => entry.type === "CLAIM")
          .map((entry) => entry.itemId),
      );
      client.dispose();
    } finally {
      chrome.runtime.connect = original;
    }
  });

  should("enqueue a retry only once when its old item failed while waiting", async () => {
    const original = chrome.runtime.connect;
    const channel = port(42);
    let finishFirst;
    chrome.runtime.connect = () => channel;
    try {
      const client = createMarkdownClient({
        onSnapshot: ({ itemId }) =>
          itemId === 0 ? new Promise((resolve) => finishFirst = resolve) : Promise.resolve(),
      });
      client.start();
      channel.onMessage.emit({
        type: "READY",
        jobId: "job",
        mode: "batch",
        scope: "page",
        total: 3,
        items: [0, 1, 2].map((itemId) => ({ itemId, generation: 1 })),
      });
      channel.onMessage.emit({ type: "SNAPSHOT", jobId: "job", itemId: 0, generation: 1 });
      channel.onMessage.emit({
        type: "FAILED",
        itemId: 1,
        generation: 1,
        code: "JOB_EXPIRED",
        retryable: true,
      });
      client.retry(1);
      channel.onMessage.emit({ type: "ITEM_READY", itemId: 1, generation: 2 });
      finishFirst();
      await tick();
      const next = channel.messages.filter((entry) => entry.type === "CLAIM").at(-1);
      channel.onMessage.emit({
        type: "SNAPSHOT",
        jobId: "job",
        itemId: next.itemId,
        generation: next.generation,
      });
      await tick();
      const last = channel.messages.filter((entry) => entry.type === "CLAIM").at(-1);
      channel.onMessage.emit({
        type: "SNAPSHOT",
        jobId: "job",
        itemId: last.itemId,
        generation: last.generation,
      });
      await tick();
      assert.equal(3, channel.messages.filter((entry) => entry.type === "CLAIM").length);
      assert.equal(
        [0, 1, 2],
        channel.messages.filter((entry) => entry.type === "CLAIM")
          .map((entry) => entry.itemId).sort(),
      );
      client.dispose();
    } finally {
      chrome.runtime.connect = original;
    }
  });

  should("answer image requests before acknowledgement and after source invalidation", async () => {
    const { jobs, capture } = jobsFixture();
    capture.capture = async () => {
      const data = readerData();
      data.snapshot.assets = [{ id: 3, kind: "image" }];
      return data;
    };
    const requested = [];
    capture.image = async (_ref, _captureId, assetId) => {
      requested.push(assetId);
      return { value: "像素" };
    };
    await jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
      source: "page",
      tab: { windowId: 4 },
    });
    const view = port(42);
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = view.messages.find((message) => message.type === "READY");
    const base = { jobId: ready.jobId, itemId: 0, generation: 1 };
    view.onMessage.emit({ ...base, type: "CLAIM" });
    await tick();
    view.onMessage.emit({ ...base, type: "IMAGES", requestId: "image-1", assetId: 3 });
    await tick();
    assert.equal([], requested);
    assert.equal(
      "IMAGE_UNAVAILABLE",
      view.messages.find((entry) => entry.requestId === "image-1").code,
    );
    view.onMessage.emit({ ...base, type: "ACK" });
    view.onMessage.emit({ ...base, type: "IMAGES", requestId: "image-2", assetId: 3 });
    await tick();
    assert.equal([3], requested);
    assert.equal("像素", view.messages.find((entry) => entry.requestId === "image-2").data.value);
    view.onMessage.emit({ ...base, type: "IMAGES", requestId: "image-3", assetId: 4 });
    await tick();
    assert.equal([3], requested);
    assert.equal(
      "IMAGE_UNAVAILABLE",
      view.messages.find((entry) => entry.requestId === "image-3").code,
    );
    capture.onInvalidated(11);
    view.onMessage.emit({ ...base, type: "IMAGES", requestId: "image-4", assetId: 3 });
    await tick();
    assert.equal([3], requested);
    assert.equal(
      "SOURCE_CHANGED",
      view.messages.find((entry) => entry.requestId === "image-4").code,
    );
    view.disconnect();
  });

  should("discard an image result if its source is invalidated before handoff", async () => {
    const { jobs, capture } = jobsFixture();
    capture.capture = async () => {
      const data = readerData();
      data.snapshot.assets = [{ id: 3, kind: "image" }];
      return data;
    };
    let finishImage;
    capture.image = () => new Promise((resolve) => finishImage = resolve);
    await jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
      source: "page",
      tab: { windowId: 4 },
    });
    const view = port(42);
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = view.messages.find((message) => message.type === "READY");
    const base = { jobId: ready.jobId, itemId: 0, generation: 1 };
    view.onMessage.emit({ ...base, type: "CLAIM" });
    await tick();
    view.onMessage.emit({ ...base, type: "ACK" });
    view.onMessage.emit({ ...base, type: "IMAGES", requestId: "image-1", assetId: 3 });
    capture.onInvalidated(11);
    finishImage({ value: "过期像素" });
    await tick();
    const reply = view.messages.find((entry) => entry.requestId === "image-1");
    assert.equal("SOURCE_CHANGED", reply.code);
    assert.equal(undefined, reply.data);
    view.disconnect();
  });

  should("release a captured session if opening the workspace fails", async () => {
    const { jobs, capture } = jobsFixture(async () => {
      throw new Error("create failed");
    });
    const released = [];
    capture.release = async (_ref, id) => released.push(id);
    const result = await jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
      source: "page",
      tab: { windowId: 4 },
    });
    assert.isFalse(result.ok);
    assert.equal(["capture"], released);
  });

  should("release an unacknowledged captured session when it expires", async () => {
    const { jobs, capture } = jobsFixture();
    const released = [];
    capture.release = async (_ref, id) => released.push(id);
    await jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
      source: "page",
      tab: { windowId: 4 },
    });
    const job = jobs.jobs.get(42), item = job.items[0];
    item.deadline = Date.now();
    jobs.expireItem(job, item);
    await tick();
    assert.equal("JOB_EXPIRED", item.code);
    assert.equal(["capture"], released);
    jobs.dispose(job);
    assert.equal(["capture"], released);
  });

  should("release the captured session when verification fails before delivery", async () => {
    const { jobs, capture } = jobsFixture();
    const released = [];
    capture.release = async (_ref, id) => released.push(id);
    await jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
      source: "page",
      tab: { windowId: 4 },
    });
    capture.verify = async () => {
      throw new Error("changed");
    };
    const view = port(42);
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = view.messages.find((message) => message.type === "READY");
    view.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
    await tick();
    assert.isTrue(view.messages.some((entry) => entry.type === "FAILED"));
    assert.equal(["capture"], released);
    view.disconnect();
  });

  should("release a capture that completes after its batch was cancelled", async () => {
    const { jobs, capture } = jobsFixture();
    const released = [];
    let finishCapture;
    capture.release = async (_ref, id) => released.push(id);
    capture.capture = () => new Promise((resolve) => finishCapture = resolve);
    await jobs.openJob({
      mode: "batch",
      scope: "page",
      source: "command",
      incognito: false,
      items: [{
        itemId: 0,
        generation: 1,
        ref: { tabId: 11 },
        title: "",
        scope: "page",
        state: "pending",
      }],
    });
    const view = port(42, "command");
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = view.messages.find((message) => message.type === "READY");
    view.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
    await tick();
    view.onMessage.emit({ type: "CANCEL", jobId: ready.jobId });
    finishCapture(readerData());
    await tick();
    assert.equal(["capture"], released);
    assert.isFalse(view.messages.some((entry) => entry.type === "SNAPSHOT"));
    view.disconnect();
  });

  should("allow an explicit rule count only for the acknowledged single-page task", async () => {
    const { jobs, capture } = jobsFixture();
    let captures = 0, previews = 0;
    capture.capture = async () => {
      captures++;
      return readerData();
    };
    capture.previewRules = async (_ref, _captureId, _marker, input) => {
      previews++;
      assert.equal("main", input.rules[0].selector);
      return { rules: [{ id: "one", count: 1, affectedBlocks: 2 }], excludedBlocks: 2 };
    };
    await jobs.openSingle({ tabId: 11, windowId: 4, incognito: false }, {
      source: "page",
      scope: "page",
      tab: { windowId: 4 },
    });
    const view = port(42);
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = view.messages.find((message) => message.type === "READY");
    const base = { jobId: ready.jobId, itemId: 0, generation: 1 };
    const request = {
      ...base,
      type: "PREVIEW_RULES",
      requestId: "r1",
      rules: [{ id: "one", selector: "main" }],
      excludeRuleIds: ["one"],
    };
    view.onMessage.emit(request);
    assert.isTrue(view.messages.some((message) =>
      message.type === "RULE_PREVIEW" &&
      message.requestId === "r1" && message.code === "PERMISSION_DENIED"
    ));
    view.onMessage.emit({ ...base, type: "CLAIM" });
    await tick();
    view.onMessage.emit({ ...base, type: "ACK" });
    view.onMessage.emit({ ...request, requestId: "r2" });
    await tick();
    assert.equal(1, captures);
    assert.equal(1, previews);
    assert.isTrue(view.messages.some((message) =>
      message.type === "RULE_PREVIEW" &&
      message.requestId === "r2" && message.data?.excludedBlocks === 2
    ));
    let finishPreview;
    capture.previewRules = () => new Promise((resolve) => finishPreview = resolve);
    view.onMessage.emit({ ...request, requestId: "r3" });
    view.onMessage.emit({ ...request, requestId: "r4" });
    assert.isTrue(view.messages.some((message) =>
      message.requestId === "r4" &&
      message.code === "PERMISSION_DENIED"
    ));
    capture.onInvalidated(11);
    finishPreview({ rules: [], excludedBlocks: 0 });
    await tick();
    assert.isTrue(view.messages.some((message) =>
      message.requestId === "r3" &&
      message.code === "SOURCE_CHANGED"
    ));
    view.onMessage.emit({ ...request, requestId: "r5" });
    assert.isTrue(view.messages.some((message) =>
      message.requestId === "r5" &&
      message.code === "PERMISSION_DENIED"
    ));
    view.disconnect();
  });

  should("reject forged rule previews from selection and batch jobs", async () => {
    for (const [mode, scope] of [["single", "selection"], ["batch", "page"]]) {
      const { jobs, capture } = jobsFixture();
      let previews = 0;
      capture.previewRules = async () => {
        previews++;
        return {};
      };
      await jobs.openJob({
        mode,
        scope,
        source: "command",
        incognito: false,
        items: [{
          itemId: 0,
          generation: 1,
          ref: { tabId: 11 },
          scope,
          state: "complete",
          captureId: "capture",
          readerMarker: "marker",
        }],
      });
      const view = port(42, "command");
      jobs.connect(view);
      view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
      const ready = view.messages.find((message) => message.type === "READY");
      view.onMessage.emit({
        type: "PREVIEW_RULES",
        jobId: ready.jobId,
        itemId: 0,
        generation: 1,
        requestId: "forged",
        rules: [{ id: "one", selector: "main" }],
        excludeRuleIds: [],
      });
      assert.equal(0, previews);
      assert.isTrue(view.messages.some((message) =>
        message.requestId === "forged" &&
        message.code === "PERMISSION_DENIED"
      ));
      view.disconnect();
    }
  });

  should("reject a batch retry if the document title changed", async () => {
    const { jobs, capture } = jobsFixture();
    let reads = 0;
    capture.verify = async () => ({ title: "new title" });
    capture.capture = async () => {
      reads++;
      return readerData();
    };
    await jobs.openJob({
      mode: "batch",
      scope: "page",
      source: "command",
      incognito: false,
      items: [{
        itemId: 0,
        generation: 1,
        ref: { tabId: 11 },
        scope: "page",
        title: "old title",
        state: "failed",
        code: "TIMEOUT",
      }],
    });
    const view = port(42, "command");
    jobs.connect(view);
    view.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = view.messages.find((message) => message.type === "READY");
    const base = { jobId: ready.jobId, itemId: 0 };
    view.onMessage.emit({ ...base, type: "RETRY", generation: 1 });
    view.onMessage.emit({ ...base, type: "CLAIM", generation: 2 });
    await tick();
    assert.equal(0, reads);
    assert.isTrue(view.messages.some((message) =>
      message.type === "FAILED" &&
      message.generation === 2 && message.code === "SOURCE_CHANGED"
    ));
    view.disconnect();
  });

  should("require renewed batch confirmation when a selected source has changed", async () => {
    const { jobs } = jobsFixture();
    const sender = {
      id: "test",
      frameId: 0,
      documentId: "list-document",
      tab: { id: 80, windowId: 4, incognito: false },
      url: "chrome-extension://test/pages/tab_list.html",
    };
    jobs.remember(jobs.previews, jobs.senderKey(sender), {
      scope: "page",
      rows: [
        {
          ref: null,
          code: "SOURCE_CHANGED",
          title: "changed",
          url: "https://example.test/",
          tabId: 7,
        },
      ],
    });
    assert.equal("SOURCE_CHANGED", (await jobs.startBatch(sender)).code);
    assert.equal(0, jobs.jobs.size);
  });

  should("start the most recently confirmed batch when previews finish out of order", async () => {
    const { api, jobs, capture } = jobsFixture();
    const sender = {
      id: "test",
      frameId: 0,
      documentId: "list-document",
      tab: { id: 80, windowId: 4, incognito: false },
      url: "chrome-extension://test/pages/tab_list.html",
    };
    const item = (tabId) => ({
      tabId,
      title: `标题 ${tabId}`,
      url: `https://fixture.example/${tabId}`,
      windowId: 4,
      incognito: false,
    });
    api.tabs.get = async (tabId) => ({ title: `标题 ${tabId}` });
    let finishOld;
    capture.bind = (tabId) =>
      tabId === 11
        ? new Promise((resolve) => finishOld = () => resolve({ tabId }))
        : Promise.resolve({ tabId });
    capture.verify = async (ref) => ({ title: `标题 ${ref.tabId}` });

    const oldPreview = jobs.previewBatch(sender, [item(11)], "page");
    await tick();
    const latest = await jobs.previewBatch(sender, [item(12)], "article");
    assert.equal(12, latest.items[0].tabId);
    finishOld();
    assert.equal("SOURCE_CHANGED", (await oldPreview).code);
    const started = await jobs.startBatch(sender);
    assert.isTrue(started.ok);
    const job = jobs.jobs.get(started.tabId);
    assert.equal("article", job.scope);
    assert.equal([12], job.items.map((entry) => entry.ref.tabId));
    jobs.dispose(job);
  });

  should("discard a still-pending batch preview when start consumes it", async () => {
    const { api, jobs, capture } = jobsFixture();
    const sender = {
      id: "test",
      frameId: 0,
      documentId: "list-document",
      tab: { id: 80, windowId: 4, incognito: false },
      url: "chrome-extension://test/pages/tab_list.html",
    };
    api.tabs.get = async () => ({ title: "标题" });
    let finish;
    capture.bind = () => new Promise((resolve) => finish = () => resolve({ tabId: 11 }));
    const preview = jobs.previewBatch(sender, [{
      tabId: 11,
      title: "标题",
      url: "https://fixture.example/",
      windowId: 4,
      incognito: false,
    }], "page");
    await tick();
    assert.equal("SOURCE_CHANGED", (await jobs.startBatch(sender)).code);
    finish();
    assert.equal("SOURCE_CHANGED", (await preview).code);
    assert.equal("SOURCE_CHANGED", (await jobs.startBatch(sender)).code);
    assert.equal(0, jobs.jobs.size);
  });

  should(
    "invalidate a selected source that changes while its binding is still pending",
    async () => {
      const { api, jobs, capture } = jobsFixture();
      const sender = {
        id: "test",
        frameId: 0,
        documentId: "list-document",
        tab: { id: 80, windowId: 4, incognito: false },
        url: "chrome-extension://test/pages/tab_list.html",
      };
      api.tabs.get = async () => ({ title: "标题" });
      let finish;
      capture.bind = () =>
        new Promise((resolve) =>
          finish = () => {
            resolve({ tabId: 11 });
            capture.onInvalidated(11);
          }
        );
      const preview = jobs.previewBatch(sender, [{
        tabId: 11,
        title: "标题",
        url: "https://fixture.example/",
        windowId: 4,
        incognito: false,
      }], "page");
      await tick();
      finish();
      assert.equal("SOURCE_CHANGED", (await preview).code);
      assert.equal("SOURCE_CHANGED", (await jobs.startBatch(sender)).code);
    },
  );

  should(
    "invalidate a batch preview if an earlier source changes while binding another",
    async () => {
      const { api, jobs, capture } = jobsFixture();
      const sender = {
        id: "test",
        frameId: 0,
        documentId: "list-document",
        tab: { id: 80, windowId: 4, incognito: false },
        url: "chrome-extension://test/pages/tab_list.html",
      };
      const item = (tabId) => ({
        tabId,
        title: `标题 ${tabId}`,
        url: `https://fixture.example/${tabId}`,
        windowId: 4,
        incognito: false,
      });
      api.tabs.get = async (tabId) => ({ title: `标题 ${tabId}` });
      let finish;
      capture.bind = (tabId) =>
        tabId === 12
          ? new Promise((resolve) => finish = () => resolve({ tabId }))
          : Promise.resolve({ tabId });
      const preview = jobs.previewBatch(sender, [item(11), item(12)], "page");
      await tick();
      capture.onInvalidated(11);
      finish();
      assert.equal("SOURCE_CHANGED", (await preview).code);
      assert.equal("SOURCE_CHANGED", (await jobs.startBatch(sender)).code);
      assert.equal(0, jobs.jobs.size);
    },
  );
});

context("网页转 Markdown 领取边界", () => {
  should("没有任务时只报告失败，空快照和迟到完成不能成功", async () => {
    const original = chrome.runtime.connect;
    const channel = port(42), received = [];
    chrome.runtime.connect = () => channel;
    const client = createMarkdownClient({
      source: "action",
      onFailure: ({ code }) => received.push(code),
      onDone: () => received.push("DONE"),
      onSnapshot: () => received.push("SNAPSHOT"),
    });
    try {
      client.start();
      channel.onMessage.emit({ type: "ITEM_READY", generation: 1 });
      channel.onMessage.emit({ type: "FAILED", code: "NO_JOB" });
      channel.onMessage.emit({ type: "SNAPSHOT", jobId: null });
      channel.onMessage.emit({ type: "DONE" });
      channel.disconnect();
      await tick();
      assert.equal(["NO_JOB"], received);
      assert.equal(["HELLO"], channel.messages.map((m) => m.type));
    } finally {
      client.dispose();
      chrome.runtime.connect = original;
    }
  });
});

context("网页转 Markdown 的来源和代次", () => {
  for (const end of ["cancel", "disconnect"]) {
    should("迟到错误和越代消息不推进队列，结束后忽略回调 " + end, async () => {
      const original = chrome.runtime.connect;
      const channel = port(42), failures = [], snapshots = [];
      chrome.runtime.connect = () => channel;
      const emit = channel.onMessage.emit;
      const claims = () =>
        channel.messages.filter((m) => m.type === "CLAIM").map((m) => [m.itemId, m.generation]);
      let resolve;
      const client = createMarkdownClient({
        onFailure: ({ code }) => failures.push(code),
        onSnapshot: ({ itemId }) => {
          snapshots.push(itemId);
          return new Promise((done) => resolve = done);
        },
      });
      try {
        client.start();
        emit({
          type: "READY",
          jobId: "job",
          items: [0, 1].map((itemId) => ({ itemId, generation: 1 })),
        });
        emit({ type: "FAILED", code: "NO_JOB" });
        emit({ type: "FAILED", itemId: 99, code: "UNKNOWN" });
        emit({ type: "ITEM_READY", itemId: 0, generation: 2 });
        emit({ type: "FAILED", itemId: 0, generation: 1, jobId: "other", code: "OLD" });
        emit({ type: "SNAPSHOT", jobId: "job" });
        assert.equal([[0, 1]], claims());
        assert.equal([], failures);
        emit({ type: "FAILED", itemId: 0, generation: 1, code: "TIMEOUT", retryable: true });
        client.retry(0);
        emit({ type: "ITEM_READY", itemId: 0, generation: 5 });
        emit({ type: "ITEM_READY", itemId: 0, generation: 2 });
        emit({ type: "FAILED", itemId: 0, generation: 1, code: "OLD" });
        emit({ type: "SNAPSHOT", jobId: "job", itemId: 0, generation: 1 });
        emit({ type: "FAILED", itemId: 1, generation: 1, code: "RESTRICTED" });
        assert.equal([[0, 1], [1, 1], [0, 2]], claims());
        emit({ type: "SNAPSHOT", jobId: "job", itemId: 0, generation: 2 });
        emit({ type: "SNAPSHOT", jobId: "job", itemId: 0, generation: 2 });
        assert.equal([0], snapshots);
        if (end === "cancel") client.cancel();
        else channel.disconnect();
        resolve();
        emit({ type: "FAILED", itemId: 0, generation: 2, code: "OLD" });
        emit({ type: "ITEM_READY", itemId: 0, generation: 3 });
        await tick();
        assert.equal(
          ["TIMEOUT", "RESTRICTED", ...(end === "cancel" ? [] : ["DISCONNECTED"])],
          failures,
        );
        assert.equal(0, channel.messages.filter((m) => m.type === "ACK").length);
        assert.equal(
          end === "cancel" ? 1 : 0,
          channel.messages.filter((m) => m.type === "CANCEL").length,
        );
        assert.equal(3, claims().length);
      } finally {
        client.dispose();
        chrome.runtime.connect = original;
      }
    });
  }
});

context("网页转 Markdown 空列表和已确认来源", () => {
  should("拒绝空列表，已确认来源的迟到失败不会覆盖文稿或重新排队", async () => {
    const original = chrome.runtime.connect;
    for (const empty of [true, false]) {
      const channel = port(42), events = [];
      chrome.runtime.connect = () => channel;
      const client = createMarkdownClient({
        onReady: () => events.push("READY"),
        onSnapshot: ({ itemId }) => events.push(itemId),
        onFailure: ({ code }) => events.push(code),
      });
      try {
        client.start();
        const item = { itemId: 0, generation: 1 };
        channel.onMessage.emit({ type: "READY", jobId: "job", items: empty ? [] : [item] });
        channel.onMessage.emit({ type: "SNAPSHOT", jobId: "job", ...item });
        await tick();
        channel.onMessage.emit({ type: "FAILED", ...item, code: "JOB_EXPIRED" });
        channel.onMessage.emit({ type: "ITEM_READY", itemId: 0, generation: 2 });
        await tick();
        assert.equal(empty ? ["NO_JOB"] : ["READY", 0], events);
        assert.equal(
          empty ? ["HELLO"] : ["HELLO", "CLAIM", "ACK"],
          channel.messages.map((m) => m.type),
        );
      } finally {
        client.dispose();
        chrome.runtime.connect = original;
      }
    }
  });
});
