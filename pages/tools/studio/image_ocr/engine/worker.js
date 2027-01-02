// SPDX-License-Identifier: GPL-3.0-or-later
import { loadModel } from "./model.js";
import { readPixels } from "./reader.js";

loadModel().then((match) => {
  self.onmessage = ({ data }) => {
    try {
      const result = readPixels(
        data,
        match,
        (percent) => self.postMessage({ type: "progress", percent }),
      );
      self.postMessage({ type: "done", result });
    } catch (error) {
      self.postMessage({
        type: "error",
        code: error.code === "LIMIT_EXCEEDED" ? error.code : "OCR_FAILED",
      });
    }
  };
  self.postMessage({ type: "ready" });
}).catch(() => self.postMessage({ type: "error", code: "OCR_UNAVAILABLE" }));
