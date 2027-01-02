// SPDX-License-Identifier: GPL-3.0-or-later
import {
  acceptPage,
  beginRetry,
  createSession,
  hasUnexported,
  invalidatePage,
  markExported,
  safeSpans,
  selectedInOrder,
  selectVisible,
  stopSession,
  validateQuery,
} from "../../../pages/tab_full_text_search/state.js";

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const block = (blockId) => ({ blockId, snippets: [], hitIds: [] });
const page = (pageId, tabOrder, status = "pending", blocks = [], attemptId = 1) => ({
  pageId,
  windowOrder: 0,
  tabOrder,
  status,
  blocks,
  attemptId,
  matchCount: blocks.length,
});
const event = (item, sessionId = "one", generation = 1) => ({ sessionId, generation, page: item });

Deno.test("结果按初始标签顺序展示，仅接受当前代次和首次终态", () => {
  const s = createSession(
    { sessionId: "one", generation: 1, pages: [page("b", 1), page("a", 0)] },
    {},
  );
  assert([...s.pages.keys()].join() === "a,b", "顺序不能被迟到页面改变");
  assert(!acceptPage(s, event(page("a", 0, "complete", [block("x")]), "old")), "旧会话必须拒绝");
  assert(!acceptPage(s, event(page("a", 0, "complete", [block("x")], 2))), "旧尝试必须拒绝");
  assert(acceptPage(s, event(page("a", 0, "complete", [block("x")]))), "当前尝试应接收");
  assert(!acceptPage(s, event(page("a", 0, "complete", [block("other")]))), "重复终态不能覆盖");
  assert(
    invalidatePage(s, {
      sessionId: "one",
      generation: 1,
      pageId: "a",
      attemptId: 1,
      reason: "SOURCE_CHANGED",
    }),
    "失效应生效",
  );
  assert(!acceptPage(s, event(page("a", 0, "complete", [block("x")]))), "失效后旧终态不能复活");
  assert(beginRetry(s, "a", 2), "失效页可重试");
  assert(
    !invalidatePage(s, { sessionId: "one", generation: 1, pageId: "a", attemptId: 1 }),
    "旧失效不能影响新尝试",
  );
  assert(!acceptPage(s, event(page("a", 0, "complete", [block("x")]))), "重试后旧终态不能污染");
  assert(acceptPage(s, event(page("a", 0, "complete", [block("new")], 2))), "新尝试可以完成");
});
Deno.test("停止后旧结果拒绝，重新尝试仍可正常接收", () => {
  const s = createSession({ sessionId: "one", generation: 1, pages: [page("a", 0)] }, {});
  stopSession(s);
  assert(s.pages.get("a").status === "cancelled", "待处理项应立即标记停止");
  assert(!acceptPage(s, event(page("a", 0, "complete", [block("late")]))), "不能接收停止后的回包");
  assert(beginRetry(s, "a", 2), "停止页应能重试");
  assert(acceptPage(s, event(page("a", 0, "complete", [block("fresh")], 2))), "重试结果应可见");
});
Deno.test("只勾选已显示段，展开和后来到达不自动勾选；失效及重试撤销对应选择", () => {
  const s = createSession(
    { sessionId: "one", generation: 1, pages: [page("a", 0), page("b", 1)] },
    {},
  );
  const blocks = ["a1", "a2", "a3", "a4"].map(block);
  acceptPage(s, event(page("a", 0, "complete", blocks)));
  selectVisible(s, true);
  assert(selectedInOrder(s).join() === "a1,a2,a3", "折叠时只选择首三段");
  s.expanded.add("a");
  acceptPage(s, event(page("b", 1, "complete", [block("b1")])));
  assert(selectedInOrder(s).join() === "a1,a2,a3", "新展开和新结果不能自动选中");
  assert(hasUnexported(s), "新选择必须标为未导出");
  markExported(s, ["a1", "a2", "a3"]);
  assert(!hasUnexported(s), "已导出项不再拦截清理");
  s.selected.add("b1");
  assert(hasUnexported(s), "额外勾选必须提示");
  assert(beginRetry(s, "a", 2), "重试页应更新代次");
  assert(selectedInOrder(s).join() === "b1", "重试仅清除该页旧段");
  invalidatePage(s, { sessionId: "one", generation: 1, pageId: "b", attemptId: 1 });
  assert(!s.selected.size, "失效时撤销旧段");
});
Deno.test("查询边界和 UTF-16 摘要高亮不截断", () => {
  assert(!validateQuery("  ").ok && validateQuery(" 词 ").query === "词", "空词拒绝并去边缘空格");
  assert(validateQuery("😀".repeat(512)).ok && !validateQuery("😀".repeat(513)).ok, "码点上限精确");
  assert(!validateQuery("字".repeat(10000)).ok, "巨大的输入先拒绝");
  const spans = safeSpans("a😀bc", [{ start: 1, end: 2 }, { start: 1, end: 3 }, {
    start: 2,
    end: 4,
  }, { start: 3, end: 5 }]);
  assert(
    spans.length === 2 && spans[0].end === 3 && spans[1].start === 3,
    "代理对与交叠边界必须安全",
  );
});
