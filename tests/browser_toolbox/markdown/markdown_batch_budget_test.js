// SPDX-License-Identifier: GPL-3.0-or-later
import {
  BATCH_DOCUMENT_LIMIT,
  batchDocumentBytes,
  exceedsBatchBudget,
} from "../../../pages/tools/markdown/batch_budget.js";

function assert(value, message) {
  if (!value) throw new Error(message);
}

Deno.test("批量预算按 UTF-8 和附件目标计算，并在 16 MiB 边界拒绝新增页", () => {
  const result = { markdown: "中文", parts: ["中文"] };
  const small = batchDocumentBytes(result, { assets: [] }, []);
  const withTarget = batchDocumentBytes(result, { assets: [] }, [{
    id: 1,
    href: "data:image/png;base64,AAAA",
  }]);
  assert(small > result.markdown.length, "中文必须按 UTF-8 字节计量");
  assert(withTarget > small, "受限附件目标必须计入保留内存");
  assert(!exceedsBatchBudget(BATCH_DOCUMENT_LIMIT - small, 0, small), "恰好达到上限应允许");
  assert(exceedsBatchBudget(BATCH_DOCUMENT_LIMIT - small + 1, 0, small), "超限必须拒绝");
  assert(!exceedsBatchBudget(BATCH_DOCUMENT_LIMIT, small, small), "替换页面时应扣除旧体积");
});
