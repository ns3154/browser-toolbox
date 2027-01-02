// SPDX-License-Identifier: GPL-3.0-or-later
import { restore } from "./restore.js";

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ result: restore(data.text, data.range, data.choices, data.corrections) });
  } catch (error) {
    self.postMessage({ error: error.code ?? "LIMIT_EXCEEDED" });
  }
};
