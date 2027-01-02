// SPDX-License-Identifier: GPL-3.0-or-later
import { calculate } from "./compare.js";
globalThis.onmessage = ({ data }) => {
  try {
    globalThis.postMessage({ result: calculate(data) });
  } catch ({ code, side, line, expected, actual }) {
    globalThis.postMessage({ error: { code, side, line, expected, actual } });
  }
};
