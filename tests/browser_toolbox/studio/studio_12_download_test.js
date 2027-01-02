// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { exportLog, indexLog } from "../../../pages/tools/studio/log_view/model.js";
import { JSDOM } from "jsdom";
import * as files from "../../../pages/tools/studio/shared/files.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
const min = LIMITS.archiveBytes, max = LIMITS.logBytes;
const block = new Blob(["a".repeat(1024 * 1024 - 2) + "\r\n"]);
const source = new Blob(Array(101).fill(block), { type: "text/plain" });
const log = (n) => source.slice(0, n, "text/plain");
async function fixture(run) {
  const win = new JSDOM("<!doctype html><body></body>").window;
  const doc = globalThis.document, ctrl = new AbortController(), clicks = [];
  globalThis.document = win.document;
  // 禁止导航，只观察共享函数实际创建的 URL、Blob 及下载文件名。
  win.HTMLAnchorElement.prototype.click = function () {
    clicks.push({ url: this.href, name: this.download });
  };
  const download = files.createDownloads(ctrl.signal);
  try {
    await run({ download, ctrl, clicks, win });
  } finally {
    ctrl.abort();
    globalThis.document = doc;
    win.close();
  }
}
Deno.test("12 真实共享下载：96 MiB 两侧、100 MiB 原始和选择日志，超限拒绝", () =>
  fixture(async ({ download, clicks, ctrl }) => {
    for (const n of [min - 1, min, min + 1, max]) {
      const blob = log(n);
      const validated = await files.validateLogDownload(blob, ctrl.signal);
      assert.equal(download(validated, "original.log"), true, "日志字节 " + n);
      const { url, name } = clicks.at(-1);
      assert.equal(
        name,
        clicks.length === 1 ? "original.log" : "original (" + clicks.length + ").log",
      );
      const actual = await (await fetch(url)).blob();
      assert.equal(actual.size, n);
      for (let offset = 0; offset < n; offset += LIMITS.chunkBytes) {
        const stop = offset + LIMITS.chunkBytes;
        assert.deepEqual(
          new Uint8Array(await actual.slice(offset, stop).arrayBuffer()),
          new Uint8Array(await blob.slice(offset, stop).arrayBuffer()),
        );
      }
    }
    await assert.rejects(files.validateLogDownload(log(max + 1), ctrl.signal), {
      code: "LIMIT_EXCEEDED",
    });
    assert(!download(log(max + 1), "selection.log"));
    ctrl.abort();
    await assert.rejects(fetch(clicks[0].url));
    assert(!download(block, "aborted.log"));
  }));
Deno.test("12 共享下载：未验证、改名 ZIP、二进制、失效、失败、文件名和同名保护", () =>
  fixture(async ({ download, ctrl, clicks, win }) => {
    const zip = source.slice(0, min + 1, "application/zip");
    assert(!download(zip, "data.zip", "application/zip"));
    assert(!download(zip, "selection.log"));
    assert(!download(log(min + 1), "original.log"));
    assert(download(zip.slice(0, min, "application/zip"), "ok.zip", "application/zip"));
    assert(!download(new Uint8Array(min + 1), "selection.log"));

    for (
      const blob of [
        zip,
        source.slice(0, min + 1, "text/csv"),
        source.slice(0, min + 1, "image/png"),
        new Blob(["PK\x03\x04", block, min.toString()]),
        new Blob(["\0"]),
        new Blob([new Uint8Array([255])]),
      ]
    ) {
      await assert.rejects(files.validateLogDownload(blob, ctrl.signal), { code: "READ_FAILED" });
    }
    await assert.rejects(files.validateLogDownload(log(max), AbortSignal.abort()), {
      code: "CANCELLED",
    });
    const good = await files.validateLogDownload(log(min + 1), ctrl.signal);
    assert(!download(good, "file.zip"));
    assert(!download(good, "file.log", "application/zip"));
    assert(!download(new Blob([good]), "file.log"));
    assert(download(good, "../selection.log"));
    assert(!clicks.at(-1).name.includes("/"));
    const before = clicks.length;
    let refused;
    win.HTMLAnchorElement.prototype.click = function () {
      refused = this.href;
      throw Error("模拟点击失败");
    };
    assert(!download(good, "file.log"));
    assert.equal(clicks.length, before);
    assert(refused);
    await assert.rejects(fetch(refused));
  }));
Deno.test("12 索引后 100 MiB 原样勾选，含尾空行，通过共享下载逐字节回读", () =>
  fixture(async ({ download, ctrl, clicks }) => {
    const file = log(max), index = await indexLog(file);
    assert.equal(index.size, 101);
    const out = exportLog({ file, index }, Array.from({ length: index.size }, (_, i) => i + 1));
    assert.equal(out.size, max);
    const checked = await files.validateLogDownload(out, ctrl.signal);
    assert(download(checked, "selection.log"));
    const actual = await (await fetch(clicks[0].url)).blob();
    assert.equal(actual.size, max);
    for (let i = 0; i < max; i += LIMITS.chunkBytes) {
      assert.deepEqual(
        new Uint8Array(await actual.slice(i, i + LIMITS.chunkBytes).arrayBuffer()),
        new Uint8Array(await file.slice(i, i + LIMITS.chunkBytes).arrayBuffer()),
      );
    }
  }));
