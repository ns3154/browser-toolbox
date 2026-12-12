// SPDX-License-Identifier: GPL-3.0-or-later
// 搜索代次和逐页尝试互相隔离，旧结果不能改变当前选择。
export function createSession({ sessionId, generation, pages, omittedLimit = 0 }, submitted) {
  const ordered = [...pages].sort((a, b) =>
    a.windowOrder - b.windowOrder || a.tabOrder - b.tabOrder
  );
  return {
    sessionId,
    generation,
    submitted,
    pages: new Map(ordered.map((page) => [page.pageId, page])),
    order: new Map(ordered.map((page, index) => [page.pageId, index])),
    selected: new Set(),
    exported: new Set(),
    expanded: new Set(),
    hitChoices: new Map(),
    live: true,
    stopped: false,
    counts: null,
    omittedLimit,
  };
}

export function sameSession(session, event) {
  return Boolean(
    session?.live && event?.sessionId === session.sessionId &&
      event.generation === session.generation,
  );
}

export function acceptPage(session, event) {
  if (!sameSession(session, event)) return false;
  const page = event.page, previous = session.pages.get(page?.pageId);
  if (!previous || previous.status !== "pending" || previous.attemptId !== page.attemptId) {
    return false;
  }
  session.pages.set(page.pageId, page);
  const valid = new Set((page.blocks || []).map((block) => block.blockId));
  for (const block of previous.blocks || []) {
    if (!valid.has(block.blockId)) {
      session.selected.delete(block.blockId);
      session.exported.delete(block.blockId);
      session.hitChoices.delete(block.blockId);
    }
  }
  return true;
}

export function beginRetry(session, pageId, attemptId) {
  const page = session?.pages.get(pageId);
  if (!session?.live || !page || !attemptId) return false;
  for (const block of page.blocks || []) {
    session.selected.delete(block.blockId);
    session.exported.delete(block.blockId);
    session.hitChoices.delete(block.blockId);
  }
  session.pages.set(pageId, {
    ...page,
    attemptId,
    status: "pending",
    reason: null,
    blocks: [],
    matchCount: 0,
  });
  return true;
}

export function invalidatePage(session, event) {
  if (!sameSession(session, event)) return false;
  const page = session.pages.get(event.pageId);
  if (!page || page.attemptId !== event.attemptId) return false;
  for (const block of page.blocks || []) {
    session.selected.delete(block.blockId);
    session.exported.delete(block.blockId);
    session.hitChoices.delete(block.blockId);
  }
  session.pages.set(event.pageId, {
    ...page,
    status: "failed",
    reason: event.reason,
    blocks: [],
    matchCount: 0,
  });
  return true;
}

export function stopSession(session) {
  if (!session?.live) return;
  session.stopped = true;
  for (const [id, page] of session.pages) {
    if (page.status === "pending") {
      session.pages.set(id, { ...page, status: "cancelled", reason: "CANCELLED" });
    }
  }
}

export function visibleBlocks(session, page) {
  if (!session?.live || !page || !["complete", "partial"].includes(page.status)) return [];
  const blocks = page.blocks || [];
  return session.expanded.has(page.pageId) ? blocks : blocks.slice(0, 3);
}

export function selectVisible(session, checked) {
  if (!session?.live) return;
  for (const page of session.pages.values()) {
    for (const block of visibleBlocks(session, page)) {
      if (checked) session.selected.add(block.blockId);
      else session.selected.delete(block.blockId);
    }
  }
}

export function hasUnexported(session) {
  return Boolean(session && [...session.selected].some((id) => !session.exported.has(id)));
}

export function markExported(session, blockIds) {
  if (!session?.live) return;
  for (const id of blockIds) if (session.selected.has(id)) session.exported.add(id);
}

export function selectedInOrder(session) {
  if (!session?.live) return [];
  const selected = [];
  for (const page of session.pages.values()) {
    for (const block of page.blocks || []) {
      if (session.selected.has(block.blockId)) selected.push(block.blockId);
    }
  }
  return selected;
}

export function validateQuery(value) {
  const query = value.trim();
  if (!query) return { ok: false, code: "required" };
  if (
    query.length > 1024 || [...query].length > 512 || new TextEncoder().encode(query).length > 2048
  ) {
    return { ok: false, code: "tooLong" };
  }
  return { ok: true, query };
}

// 仅接受边界完整、顺序正确的偏移，避免错误片段拆开代理对。
export function safeSpans(text, spans) {
  const split = (offset) =>
    offset > 0 && offset < text.length &&
    /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset]);
  let end = 0;
  return (Array.isArray(spans) ? spans : []).filter((span) => {
    if (
      !Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < end ||
      span.end <= span.start || span.end > text.length || split(span.start) || split(span.end)
    ) {
      return false;
    }
    end = span.end;
    return true;
  });
}
