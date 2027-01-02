// SPDX-License-Identifier: GPL-3.0-or-later
import { infer } from "./infer.js";
import { parseStrictJson } from "../shared/data/index.js";
self.onmessage = ({ data: { text, path, incoming } }) => {
  try {
    if (incoming !== undefined) {
      // 单次交接必须是一个严格 JSON 值，合并后的全部样例也必须可推断。
      parseStrictJson(incoming);
      infer(text, path);
      self.postMessage({ valid: true });
    } else self.postMessage({ model: infer(text, path) });
  } catch (error) {
    self.postMessage({ error: { code: error.code ?? "INVALID_JSON", offset: error.offset ?? 0 } });
  }
};
