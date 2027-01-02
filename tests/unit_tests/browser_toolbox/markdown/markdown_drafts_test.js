// SPDX-License-Identifier: GPL-3.0-or-later
import "../../test_helper.js";
import {
  createMarkdownDrafts,
  MARKDOWN_DRAFT_LIMITS,
  markdownUtf8Bytes,
} from "../../../../pages/tools/markdown/drafts.js";
import { createMarkdownClient } from "../../../../pages/tools/markdown/client.js";

context("BrowserToolbox Markdown drafts", () => {
  should("preserve empty edits and restore the generated original", () => {
    const drafts = createMarkdownDrafts();
    assert.equal(null, drafts.get("missing"));
    const ticket = drafts.begin(0, 1);
    drafts.replaceOriginal(0, "# 原文", ticket);
    const cleared = drafts.update(0, "");
    assert.equal("", cleared.value);
    assert.isTrue(cleared.dirty);
    assert.isTrue(cleared.withinLimit);
    assert.equal(0, cleared.bytes);
    assert.equal(1, drafts.summary().dirtyCount);
    const restored = drafts.restore(0);
    assert.equal("# 原文", restored.value);
    assert.isFalse(restored.dirty);
    assert.equal(0, drafts.summary().dirtyCount);
  });

  should("keep each document isolated and discard old conversion tickets", () => {
    const drafts = createMarkdownDrafts({ mode: "batch" });
    const old = drafts.begin(1, 1);
    const fresh = drafts.begin(1, 2);
    assert.equal(null, drafts.replaceOriginal(1, "旧结果", old));
    drafts.replaceOriginal(1, "第一项", fresh);
    drafts.replaceOriginal(2, "第二项", drafts.begin(2, 1));
    drafts.update(1, "修改第一项");
    assert.equal("第二项", drafts.get(2).value);
    const delayed = drafts.begin(2, 2);
    drafts.remove(2);
    drafts.update(2, "新草稿");
    assert.equal(null, drafts.replaceOriginal(2, "被删除的旧结果", delayed));
    assert.equal("新草稿", drafts.get(2).value);
    drafts.clear();
    assert.equal(0, drafts.summary().count);
    assert.equal(0, drafts.summary().bytes);
  });

  should("never overwrite edits or an edit followed by undo during conversion", () => {
    const drafts = createMarkdownDrafts();
    drafts.replaceOriginal(0, "初稿", drafts.begin(0, 1));
    const delayed = drafts.begin(0, 2);
    drafts.update(0, "用户输入");
    drafts.update(0, "初稿");
    const result = drafts.replaceOriginal(0, "新的转换结果", delayed);
    assert.equal("初稿", result.value);
    assert.equal("新的转换结果", result.original);
    assert.isTrue(result.dirty);
    const another = drafts.begin(0, 3);
    drafts.update(0, "手改内容");
    const stillEditing = drafts.replaceOriginal(0, "再转换", another);
    assert.equal("手改内容", stillEditing.value);
    assert.isTrue(stillEditing.dirty);
    assert.equal(null, drafts.begin(0, 2));
  });

  should("protect composition started while a conversion is pending", () => {
    const drafts = createMarkdownDrafts();
    assert.equal(null, drafts.touch("missing"));
    drafts.replaceOriginal(0, "原文", drafts.begin(0, 1));
    const pending = drafts.begin(0, 2);
    const before = drafts.summary();
    const during = drafts.touch(0);
    assert.equal("原文", during.value);
    assert.isFalse(during.dirty);
    assert.equal(before.bytes, drafts.summary().bytes);
    const result = drafts.replaceOriginal(0, "转换结果", pending);
    assert.equal("原文", result.value);
    assert.equal("转换结果", result.original);
    assert.isTrue(result.dirty);
  });

  should("count UTF-8 bytes and enforce individual and combined budgets without truncating", () => {
    for (const value of ["", "abc", "中文🙂", "\ud800", "\udc00", "a\ud800b"]) {
      assert.equal(new TextEncoder().encode(value).byteLength, markdownUtf8Bytes(value));
    }
    const single = createMarkdownDrafts();
    const max = "x".repeat(MARKDOWN_DRAFT_LIMITS.single);
    assert.isTrue(single.update(0, max).withinLimit);
    assert.isFalse(single.update(0, `${max}中`).withinLimit);
    assert.equal(MARKDOWN_DRAFT_LIMITS.single + 3, single.get(0).bytes);
    assert.isFalse(single.summary().withinLimit);
    const batch = createMarkdownDrafts({ mode: "batch" });
    const quarter = "a".repeat(MARKDOWN_DRAFT_LIMITS.batch / 4);
    for (let id = 0; id < 4; id++) batch.update(id, quarter);
    assert.isTrue(batch.summary().withinLimit);
    batch.update(4, "a");
    assert.isFalse(batch.summary().withinLimit);
    batch.remove(4);
    assert.isTrue(batch.summary().withinLimit);
    batch.clear();
    assert.equal(0, batch.summary().bytes);
  });

  should("open settings or missing-source editors immediately without a backend port", () => {
    const original = chrome.runtime.connect;
    let connections = 0;
    chrome.runtime.connect = () => {
      connections++;
      throw new Error("UNEXPECTED_PORT");
    };
    try {
      for (const source of ["settings", null]) {
        const failures = [];
        const client = createMarkdownClient({ source, onFailure: (value) => failures.push(value) });
        client.start();
        client.start();
        assert.equal(1, failures.length);
        assert.equal("NO_SOURCE", failures[0].code);
        client.dispose();
      }
      assert.equal(0, connections);
    } finally {
      chrome.runtime.connect = original;
    }
  });
});

context("网页转 Markdown 无来源保护", () => {
  should("握手前断线不创建空稿，也不接受断线后的任务", async () => {
    const original = chrome.runtime.connect;
    let receive, disconnect;
    const calls = [];
    chrome.runtime.connect = () => ({
      onMessage: { addListener: (fn) => receive = fn },
      onDisconnect: { addListener: (fn) => disconnect = fn },
      postMessage: ({ type }) => calls.push(type),
      disconnect: () => disconnect(),
    });
    const client = createMarkdownClient({
      source: "action",
      onReady: () => calls.push("READY"),
      onFailure: ({ code }) => calls.push(code),
    });
    try {
      client.start();
      disconnect();
      receive({ type: "READY", jobId: "late", items: [{ itemId: 0, generation: 1 }] });
      client.retry(0);
      await Promise.resolve();
      assert.equal(["HELLO", "NO_JOB"], calls);
    } finally {
      client.dispose();
      chrome.runtime.connect = original;
    }
  });
});
