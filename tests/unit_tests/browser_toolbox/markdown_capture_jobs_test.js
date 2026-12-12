// SPDX-License-Identifier: GPL-3.0-or-later
import "../test_helper.js";
import "../../../lib/browser_toolbox/tools/markdown_contract.js";
import "../../../pages/tools/markdown/templates.js";
import { JSDOM } from "jsdom";
import { MarkdownCapture } from "../../../background_scripts/browser_toolbox/markdown_capture.js";
import { MarkdownJobs } from "../../../background_scripts/browser_toolbox/markdown_jobs.js";
import { createMarkdownClient } from "../../../pages/tools/markdown/client.js";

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
    assert.equal(["content_scripts/browser_toolbox/markdown_reader.js"], files);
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
});
