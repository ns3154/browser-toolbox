// SPDX-License-Identifier: GPL-3.0-or-later
import { rejects, strictEqual as equal } from "node:assert/strict";
import { verifyPixels } from "../../../pages/tools/studio/shared/handoff/slice.js";
import { pixelBudget, runImageTask } from "../../../pages/tools/studio/shared/image/index.js";

const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);
const input = (...parts) => ({ data: new Blob(parts, { type: "image/png" }), width: 1, height: 1 });
Deno.test("真实 PNG 经交接解码，越界尺寸、附加内容、动画和隐藏元数据均拒绝", async () => {
  await verifyPixels(input(png));
  await rejects(verifyPixels({ ...input(png), width: 2 }), { code: "UNSUPPORTED_TYPE" });
  for (const name of ["acTL", "fcTL", "fdAT", "tEXt", "iTXt", "zTXt", "eXIf", "IHDR"]) {
    await rejects(
      verifyPixels(
        input(png.slice(0, 33), new Uint8Array(4), name, new Uint8Array(4), png.slice(33)),
      ),
      { code: "UNSUPPORTED_TYPE" },
    );
  }
  await rejects(verifyPixels(input(png, "extra")), { code: "UNSUPPORTED_TYPE" });
  await rejects(verifyPixels(input(png.slice(0, -12))), { code: "UNSUPPORTED_TYPE" });
  const bad = png.slice();
  bad.fill(0, 41, 52);
  await rejects(verifyPixels(input(bad)), { code: "INVALID_INPUT" });
  equal(pixelBudget.used, 0);
});

Deno.test("保留多稿后复验受同一预算限制，失败只归还本次资源", async () => {
  const a = pixelBudget.reserve(4096, 4096, 2), b = pixelBudget.reserve(4096, 4096);
  try {
    equal(pixelBudget.available, 0);
    await rejects(verifyPixels(input(png)), { code: "LIMIT_EXCEEDED" });
    equal(pixelBudget.available, 0);
    b();
    b();
    await verifyPixels(input(png));
    equal(pixelBudget.used, 128 * 1024 * 1024);
  } finally {
    a();
    b();
  }
  equal(pixelBudget.used, 0);
});

Deno.test("交接与外层共用排队锁，等待中停止可撤销，异常后可重入", async () => {
  const entered = Promise.withResolvers(), exit = Promise.withResolvers();
  const first = runImageTask(async () => {
    entered.resolve();
    await exit.promise;
    throw new Error("任务失败");
  });
  await entered.promise;
  try {
    const c = new AbortController();
    const wait = verifyPixels(input(png), { signal: c.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    c.abort();
    await rejects(wait, { name: "AbortError" });
    equal(pixelBudget.used, 0);
  } finally {
    exit.resolve();
    await rejects(first, /任务失败/);
  }
  await verifyPixels(input(png));
  equal(pixelBudget.used, 0);
});
