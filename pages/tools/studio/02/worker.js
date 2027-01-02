// SPDX-License-Identifier: GPL-3.0-or-later
import { reflowPython } from "./python.js";
import { runFormat } from "./format.js";
self.onmessage = ({ data: { text, options, request } }) => {
  if (request) {
    try {
      const output = reflowPython(request, text, options.indent);
      self.postMessage({ language: "python", output });
    } catch {
      self.postMessage({ error: "PythonOnly" });
    }
    return;
  }
  self.postMessage(runFormat(text, options));
};
