// SPDX-License-Identifier: GPL-3.0-or-later
import { analyze, renderOutput } from "./model.js";
self.onmessage = async ({ data }) => {
  try {
    const plan = await analyze(data.text, data.options);
    // 取消某一规则时仍识别其范围，在输出中标为保留原值，避免切换导致明文直接出现。
    const exceptions = data.exceptions ?? new Set();
    for (const hit of plan.hits) if (data.disabled?.includes(hit.type)) exceptions.add(hit.id);
    const output = renderOutput(plan, exceptions, data.protect);
    // 表格行与原文留在线程内，不重复复制到主页面。
    self.postMessage({ plan: { hits: plan.hits, lines: plan.lines }, exceptions, output });
  } catch (error) {
    self.postMessage({ code: error.code ?? "INVALID_INPUT", line: error.line });
  }
};
