// SPDX-License-Identifier: GPL-3.0-or-later
// 草稿只存在当前工作台内存；失效的转换结果不能覆盖用户输入。
const SINGLE_LIMIT = 5 * 1024 * 1024;
const BATCH_LIMIT = 16 * 1024 * 1024;

export function markdownUtf8Bytes(value) {
  if (typeof value !== "string") throw new TypeError("INVALID_MARKDOWN");
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 && code <= 0xdbff && index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}

export function createMarkdownDrafts({ mode = "single" } = {}) {
  if (!["single", "batch"].includes(mode)) throw new TypeError("INVALID_DRAFT_MODE");
  const entries = new Map();
  const limit = mode === "batch" ? BATCH_LIMIT : SINGLE_LIMIT;
  let totalBytes = 0;

  function assertId(itemId) {
    if (
      !(typeof itemId === "string" && itemId.length > 0 && itemId.length <= 128) &&
      !(Number.isSafeInteger(itemId) && itemId >= 0)
    ) throw new TypeError("INVALID_DRAFT_ID");
  }

  function ensure(itemId) {
    assertId(itemId);
    if (!entries.has(itemId)) {
      entries.set(itemId, {
        original: "",
        value: "",
        bytes: 0,
        editRevision: 0,
        generation: -1,
        pending: null,
      });
    }
    return entries.get(itemId);
  }

  function snapshot(entry) {
    return entry
      ? {
        original: entry.original,
        value: entry.value,
        dirty: entry.value !== entry.original,
        bytes: entry.bytes,
        withinLimit: entry.bytes <= SINGLE_LIMIT,
      }
      : null;
  }

  function change(entry, value) {
    if (typeof value !== "string") throw new TypeError("INVALID_MARKDOWN");
    if (entry.value !== value) {
      totalBytes -= entry.bytes;
      entry.value = value;
      entry.bytes = markdownUtf8Bytes(value);
      totalBytes += entry.bytes;
      entry.editRevision++;
    }
    return snapshot(entry);
  }

  return Object.freeze({
    begin(itemId, generation) {
      if (!Number.isSafeInteger(generation) || generation < 0) {
        throw new TypeError("INVALID_GENERATION");
      }
      const entry = ensure(itemId);
      if (generation <= entry.generation) return null;
      entry.generation = generation;
      const ticket = Object.freeze({ generation, editRevision: entry.editRevision });
      entry.pending = ticket;
      return ticket;
    },
    replaceOriginal(itemId, markdown, ticket) {
      if (typeof markdown !== "string") throw new TypeError("INVALID_MARKDOWN");
      const entry = entries.get(itemId);
      if (!entry || !ticket || entry.pending !== ticket) return null;
      entry.pending = null;
      const untouched = entry.editRevision === ticket.editRevision &&
        entry.value === entry.original;
      entry.original = markdown;
      if (untouched) change(entry, markdown);
      return snapshot(entry);
    },
    update(itemId, value) {
      return change(ensure(itemId), value);
    },
    touch(itemId) {
      const entry = entries.get(itemId);
      if (!entry) return null;
      // 输入法组合开始时文字可能尚未变化，但旧转换不能覆盖正在编辑的文本框。
      entry.editRevision++;
      return snapshot(entry);
    },
    get(itemId) {
      return snapshot(entries.get(itemId));
    },
    restore(itemId) {
      const entry = entries.get(itemId);
      return entry ? change(entry, entry.original) : null;
    },
    remove(itemId) {
      const entry = entries.get(itemId);
      if (entry) totalBytes -= entry.bytes;
      return entries.delete(itemId);
    },
    clear() {
      entries.clear();
      totalBytes = 0;
    },
    summary() {
      let dirtyCount = 0;
      let individualWithinLimit = true;
      for (const entry of entries.values()) {
        if (entry.value !== entry.original) dirtyCount++;
        if (entry.bytes > SINGLE_LIMIT) individualWithinLimit = false;
      }
      return {
        bytes: totalBytes,
        limit,
        withinLimit: totalBytes <= limit && individualWithinLimit,
        dirtyCount,
        count: entries.size,
      };
    },
  });
}

export const MARKDOWN_DRAFT_LIMITS = Object.freeze({ single: SINGLE_LIMIT, batch: BATCH_LIMIT });
