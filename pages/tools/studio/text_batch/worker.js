// SPDX-License-Identifier: GPL-3.0-or-later
import { calculate } from "./model.js";
self.onmessage = ({ data }) => {
  try {
    const result = calculate(data);
    self.postMessage({ ...result, size: result.rows.length, rows: undefined });
  } catch (error) {
    self.postMessage({ error: error.code ?? "Failed" });
  }
};
