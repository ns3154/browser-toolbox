// SPDX-License-Identifier: GPL-3.0-or-later
// 仅由队列探针调用。把同一组已栅格化像素交给扩展入口，避免中文字库影响断言。
import { deepStrictEqual as equal, ok } from "node:assert/strict";
import { samples, unpack } from "./studio_ocr_engine_pixels.js";

export async function checkOcr(page, probe) {
  const inputs = [];
  for (const sample of samples) {
    const { width, height, data } = await unpack(sample);
    inputs.push({
      width,
      height,
      language: sample.language,
      rgba: btoa(String.fromCharCode(...data)),
    });
  }
  const report = await page.evaluate(async (inputs) => {
    const { createOcrEngine } = await import(
      chrome.runtime.getURL("pages/tools/studio/image_ocr/engine/index.js")
    );
    const engine = createOcrEngine();
    const decode = ({ width, height, rgba }) => ({
      width,
      height,
      data: Uint8ClampedArray.from(atob(rgba), (c) => c.charCodeAt(0)),
    });
    const reading = [];
    try {
      for (const input of inputs) {
        const region = decode(input);
        const steps = [];
        const result = await engine.recognize(region, {
          language: input.language,
          onProgress: (step) => steps.push(step),
        });
        reading.push({
          text: result.text,
          steps,
          intact: btoa(String.fromCharCode(...region.data)) === input.rgba,
        });
      }
      const region = decode(inputs[0]);
      const blank = await engine.recognize({
        ...region,
        data: new Uint8ClampedArray(region.data.length),
      });
      const code = (promise) => promise.then(() => "成功", (error) => error.code);
      const bad = await code(engine.recognize({ ...region, width: region.width + 1 }));
      const large = {
        width: region.width,
        height: region.height * 32,
        data: new Uint8ClampedArray(region.data.length * 32),
      };
      for (let i = 0; i < 32; i++) large.data.set(region.data, i * region.data.length);
      let stoppedAt = null;
      const stop = await code(
        engine.recognize(large, {
          language: "zh",
          onProgress({ stage, percent }) {
            if (stage === "recognizing" && percent > 0 && percent < 100) {
              stoppedAt = percent;
              engine.cancel();
            }
          },
        }),
      );
      const abort = new AbortController();
      const cancelled = await code(
        engine.recognize(region, {
          signal: abort.signal,
          onProgress({ stage }) {
            if (stage === "preparing") abort.abort();
          },
        }),
      );
      const old = code(engine.recognize(region));
      const retry = await engine.recognize(region, { language: "zh" });
      return {
        reading,
        blank,
        bad,
        stop,
        stoppedAt,
        cancelled,
        replaced: await old,
        retry: retry.text,
      };
    } finally {
      engine.dispose();
    }
  }, inputs);
  console.log(JSON.stringify({ hasCjk: probe.hasCjk, ...report }));
  equal(report.reading.length, samples.length);
  for (const [i, item] of report.reading.entries()) {
    equal(item.text, samples[i].text);
    equal(item.intact, true);
    equal(item.steps, [{ stage: "loading", percent: null }, { stage: "preparing", percent: null }, {
      stage: "recognizing",
      percent: 0,
    }, { stage: "recognizing", percent: 100 }]);
  }
  equal(report.blank, { text: "", lines: [], confidence: 0 });
  equal(report.bad, "INVALID_INPUT");
  equal(report.stop, "CANCELLED");
  ok(report.stoppedAt > 0 && report.stoppedAt < 100);
  equal(report.cancelled, "CANCELLED");
  equal(report.replaced, "CANCELLED");
  equal(report.retry, samples[0].text);
}
