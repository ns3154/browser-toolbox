// SPDX-License-Identifier: GPL-3.0-or-later
import { deepStrictEqual as equal, rejects, throws } from "node:assert/strict";
import { createOcrEngine } from "../../../pages/tools/studio/image_ocr/engine/index.js";
import { loadModel } from "../../../pages/tools/studio/image_ocr/engine/model.js";
import { MODEL_DATA } from "../../../pages/tools/studio/image_ocr/engine/model_data.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
import { damagedSource, peaks } from "../../e2e/studio/offline/recovery.js";

Deno.test("OCR 专项采样：合计取同时峰值，拒绝空值", () => {
  equal(peaks([{ usedSize: 7, backingStorageSize: 2 }, { usedSize: 4, backingStorageSize: 8 }]), {
    count: 2,
    heapBytes: 7,
    backingBytes: 8,
    simultaneousBytes: 12,
  });
  throws(() => peaks([]));
  throws(() => peaks([{ usedSize: 2 }]));
});

Deno.test("OCR 专项故障注入：实际模型同长损坏触发真实校验", async () => {
  const prefix = "export const MODEL_DATA = `";
  const bad = damagedSource(prefix + MODEL_DATA).slice(prefix.length);
  equal(atob(bad).length, atob(MODEL_DATA).length);
  await rejects(loadModel(bad), /OCR_UNAVAILABLE/);
  throws(() => damagedSource("其他模块"));
});

Deno.test("OCR 真实控制器与模拟线程、时钟：故障、超时、停止、迟到消息和重跑", async () => {
  const originals = { Worker, setTimeout, clearTimeout };
  const timers = new Map(), workers = [];
  const engine = createOcrEngine();
  const input = { width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255]) };
  class Thread {
    constructor() {
      workers.push(this);
    }
    terminated = 0;
    terminate() {
      this.terminated++;
    }
    postMessage(value, transfer) {
      this.sent = structuredClone(value, { transfer });
    }
    send(type, extra = {}) {
      this.onmessage({ data: { type, ...extra } });
    }
  }
  try {
    Object.assign(globalThis, {
      Worker: Thread,
      setTimeout(fn, ms) {
        timers.set(fn, ms);
        return fn;
      },
      clearTimeout(fn) {
        timers.delete(fn);
      },
    });
    for (
      const [stage, code] of [
        ["module", "OCR_UNAVAILABLE"],
        ["checksum", "OCR_UNAVAILABLE"],
        ["load", "TIMEOUT"],
        ["read", "TIMEOUT"],
        ["stop", "CANCELLED"],
        ["dispose", "CANCELLED"],
      ]
    ) {
      const pending = engine.recognize(input);
      const worker = workers.at(-1);
      equal([...timers.values()], [LIMITS.ocrLoadMs]);
      if (["read", "stop", "dispose"].includes(stage)) {
        worker.send("ready");
        equal([...timers.values()], [LIMITS.ocrMs]);
        equal([...worker.sent.data], [1, 2, 3, 255]);
      }
      if (stage === "module") worker.onerror({ preventDefault() {} });
      else if (stage === "checksum") worker.send("error", { code: "OCR_UNAVAILABLE" });
      else if (stage === "stop") engine.cancel();
      else if (stage === "dispose") engine.dispose();
      else timers.keys().next().value();
      await rejects(pending, { code });
      equal(worker.terminated, 1);
      equal(timers.size, 0);
      equal(input.data.byteLength, 4);
      if (stage === "dispose") {
        await rejects(engine.recognize(input), { code: "CANCELLED" });
        equal(workers.at(-1), worker);
        break;
      }
      const retry = engine.recognize(input);
      worker.send("done", { result: "迟到" });
      const fresh = workers.at(-1);
      fresh.send("ready");
      fresh.send("done", { result: "新结果" });
      equal(await retry, "新结果");
      equal([worker.terminated, fresh.terminated, timers.size], [1, 1, 0]);
    }
  } finally {
    engine.dispose();
    Object.assign(globalThis, originals);
  }
});
