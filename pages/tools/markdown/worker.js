// SPDX-License-Identifier: GPL-3.0-or-later
import { convertSnapshot } from "./serialize.js";
self.onmessage = ({ data }) => {
  if (data?.type !== "convert") return;
  try {
    self.postMessage({
      type: "result",
      generation: data.generation,
      result: convertSnapshot(data),
    });
  } catch (error) {
    self.postMessage({
      type: "error",
      generation: data.generation,
      code: typeof error?.code === "string" ? error.code : "WORKER_FAILED",
    });
  }
};
