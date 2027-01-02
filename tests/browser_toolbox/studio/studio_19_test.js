// SPDX-License-Identifier: GPL-3.0-or-later
import { deepStrictEqual as eq, ok, rejects, throws } from "node:assert/strict";
import { describe, fromHex } from "../../../pages/tools/studio/color_pick/color.js";
import { receiver } from "../../../pages/tools/studio/color_pick/receive.js";
import { imagePoint, pixelBudget } from "../../../pages/tools/studio/shared/image/index.js";

Deno.test("19 同一组通道、色相回绕、黑白灰与原值分级", () => {
  const c = describe(fromHex("#336699"));
  eq([c.hex, c.rgb, c.hsl, c.ratio.toFixed(4), c.ratio.toFixed(1), c.grade], [
    "#336699",
    "rgb(51, 102, 153)",
    "hsl(210, 50%, 40%)",
    "5.9978",
    "6.0",
    "AA",
  ]);
  eq(describe([255, 0, 255]).hsl, "hsl(300, 100%, 50%)");
  eq(describe([0, 255, 0]).hsl, "hsl(120, 100%, 50%)");
  eq(describe([128, 128, 128]).hsl, "hsl(0, 0%, 50.1961%)");
  eq(describe([0, 0, 0]).ratio, 21);
  eq(describe([255, 255, 255]).ratio, 1);
  eq(describe([119, 119, 119]).ratio.toFixed(1), "4.5");
  eq(describe([119, 119, 119]).grade, "Fail");
  throws(() => fromHex("white"));
});
Deno.test("19 透明保留原始通道，合成后不提前量化，透明底色与灰阶阈值", () => {
  const c = describe([0, 0, 0, 128], "#eeeeee");
  eq(c.hex, "#00000080");
  eq(c.composite, "#777777");
  eq(c.rgb, "rgba(0, 0, 0, 0.502)");
  eq(c.hsl, "hsla(0, 0%, 0%, 0.502)");
  const exact = 1.05 / (0.05 + ((238 * 127 / 65025 + .055) / 1.055) ** 2.4);
  ok(Math.abs(c.ratio - exact) < 1e-12);
  eq(describe([51, 102, 153, 0], "#000000").ratio, 21);
  eq(describe([51, 102, 153, 0]).hex, "#33669900");
  eq(describe([51, 102, 153, 0]).ratio, 1);
});
Deno.test("19 1、1.25、2 倍原图坐标半开边界", () => {
  for (const scale of [1, 1.25, 2]) {
    const size = { width: 650, height: 440 },
      box = { left: 4, top: 5, width: 650 / scale, height: 440 / scale };
    const { x, y } = imagePoint(size, box, 4 + 482.5 / scale, 5 + 164.5 / scale);
    eq([Math.floor(x), Math.floor(y)], [482, 164]);
    eq(imagePoint(size, box, 4 + box.width, 5), null);
  }
});
function setup(wait = () => Promise.resolve()) {
  const owner = new AbortController(), life = new AbortController();
  const state = { revision: 3, selectionRevision: 4, occupied: true };
  const opts = {
    targetRevision: 3,
    selectionRevision: 4,
    signal: life.signal,
    transferId: "id1",
    slot: "input",
    mode: "replace",
  };
  const image = {
    sourceTool: "page.capture",
    sourceRevision: 6,
    selectionRevision: 5,
    slot: "input",
    version: 2,
    kind: "image",
    merged: true,
    width: 1,
    height: 1,
    data: new Blob(["x"], { type: "image/png" }),
  };
  let closes = 0, accepted;
  const ctx = { signal: owner.signal, isCurrent: () => true, canHandoff: () => true };
  const view = receiver(ctx, () => state, (f) => {
    accepted = f;
  }, async () => {
    await wait();
    const release = pixelBudget.reserve(1, 1);
    return {
      close() {
        closes++;
        release();
      },
    };
  });
  const prepare = async () => opts.prepared = await view.prepareInput(structuredClone(image), opts);
  return {
    life,
    state,
    owner,
    opts,
    image,
    prepare,
    accept: () => view.acceptInput(image, opts),
    closed: () => closes,
    frame: () => accepted,
    ctx,
  };
}
Deno.test("19 预备画布夹具：准备取消、销毁、迟到与解码异常", async () => {
  const before = pixelBudget.used;
  for (const who of ["life", "owner"]) {
    const s = setup();
    await s.prepare();
    eq(pixelBudget.used, before + 4);
    s[who].abort();
    eq(s.accept(), false);
    eq(s.closed(), 1);
    eq(pixelBudget.used, before);
  }
  const wait = Promise.withResolvers(), s = setup(() => wait.promise);
  const pending = s.prepare();
  s.life.abort();
  wait.resolve();
  await rejects(pending);
  eq(s.closed(), 1);
  eq(pixelBudget.used, before);
  const failure = setup(() => Promise.reject(new Error("解码失败")));
  await rejects(failure.prepare(), /解码失败/);
  eq(failure.accept(), false);
  eq(pixelBudget.used, before);
});
Deno.test("19 预备画布夹具：来源、选区、版本、激活、模式、事务改变拒绝，已确认替换可提交一次", async () => {
  for (
    const change of [
      (s) => s.state.revision++,
      (s) => s.state.selectionRevision++,
      (s) => s.image.version++,
      (s) => s.image.sourceRevision++,
      (s) => s.image.selectionRevision++,
      (s) => s.opts.transferId = "id2",
      (s) => s.ctx.canHandoff = () => false,
      (s) => s.opts.mode = "append",
      (s) => s.state.busy = true,
      (s) => s.opts.prepared = {},
      (s) => s.image.merged = false,
      (s) => s.image.sourceTool = "x",
    ]
  ) {
    const s = setup();
    await s.prepare();
    change(s);
    eq(s.accept(), false);
    eq(s.closed(), 1);
    eq(s.frame(), undefined);
  }
  const s = setup();
  await s.prepare();
  eq(s.accept(), true);
  eq(s.accept(), false);
  await rejects(s.prepare());
  s.life.abort();
  s.owner.abort();
  eq(s.closed(), 0);
  s.frame().close();
  eq(s.closed(), 1);
});
