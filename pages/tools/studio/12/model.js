// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, inputLimit, LIMITS } from "../shared/limits.js";
import { runRegex } from "../shared/regex/index.js";

const head =
  /^(?:\d{4}[-/]\d\d[-/]\d\d[ T])?([01]\d:[0-5]\d:[0-5]\d(?:[.,]\d+)?|2[0-3]:[0-5]\d:[0-5]\d(?:[.,]\d+)?)\s+(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\b\s*(?:\[([^\]]*)\]\s*)?(?:\[([^\]]*)\]\s*)?/;
const continuation =
  /^\s*(?:Caused by:|Suppressed:|at\s+\S+\(|\.\.\.\s+\d+\s+(?:common frames omitted|more)|[\w.$]+(?:Exception|Error|Throwable)(?::|$))/;
export function parseLine(text) {
  const m = head.exec(text);
  if (!m) return null;
  const body = text.slice(m[0].length);
  return {
    time: m[1],
    level: m[2],
    thread: m[3] ?? "",
    request: m[4] ?? "",
    prefix: m[0].length,
    className: /^([\w.$]+)\s+[-–]/.exec(body)?.[1] ?? "",
  };
}

function check(signal) {
  if (signal?.aborted) throw diagnostic("CANCELLED");
}

// 直接在原字节上定位换行。解码器只负责校验及解析前缀，永远不把全文保存在索引里。
export async function indexLog(file, { chunk = LIMITS.chunkBytes, signal, progress } = {}) {
  if (file.size > LIMITS.logBytes) throw diagnostic("LIMIT_EXCEEDED");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const words = [""], ids = new Map([["", 0]]);
  function intern(s) {
    if (!ids.has(s)) {
      ids.set(s, words.length);
      words.push(s);
    }
    return ids.get(s);
  }
  const blocks = [];
  const step = 4096;
  let size = 0,
    recognized = 0,
    start = 0,
    lastCR = false,
    prefix = "",
    owner = 0,
    eol = "",
    bom = false;
  function finish(end, sep) {
    if (size >= LIMITS.logLines) throw diagnostic("LIMIT_EXCEEDED");
    if (size % step === 0) blocks.push(new Uint32Array(step * 8));
    const block = blocks.at(-1), p = (size % step) * 8;
    const meta = parseLine(prefix);
    if (meta) {
      owner = size + 1;
      recognized++;
    } else if (!continuation.test(prefix)) owner = 0;
    block[p] = start;
    block[p + 1] = end;
    block[p + 2] = owner;
    block[p + 3] = size + 1;
    if (owner) {
      const base = blocks[Math.floor((owner - 1) / step)];
      base[((owner - 1) % step) * 8 + 3] = size + 1;
    }
    if (meta) {
      block[p + 4] = intern(meta.time);
      block[p + 5] = intern(meta.level);
      block[p + 6] = intern(meta.thread);
      block[p + 7] = intern(meta.request);
      if (meta.className) classes.set(owner, intern(meta.className));
    }
    size++;
    prefix = "";
    if (!eol) eol = sep;
  }
  const classes = new Map();
  check(signal);
  if (file.size >= 3) {
    const first = new Uint8Array(await file.slice(0, 3).arrayBuffer());
    bom = first[0] === 239 && first[1] === 187 && first[2] === 191;
    if (bom) start = 3;
  }
  for (let offset = 0; offset < file.size; offset += chunk) {
    check(signal);
    const bytes = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer());
    let decoded;
    try {
      decoded = decoder.decode(bytes, { stream: true });
    } catch {
      throw diagnostic("READ_FAILED");
    }
    let cursor = 0;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (b === 10 && lastCR) {
        if (size === 1) eol = "\r\n";
        start = offset + i + 1;
        cursor++;
      } else if (b === 13 || b === 10) {
        const stop = decoded.indexOf(b === 13 ? "\r" : "\n", cursor);
        prefix += decoded.slice(cursor, Math.min(stop, cursor + 2048 - prefix.length));
        finish(offset + i, b === 13 ? "\r" : "\n");
        start = offset + i + 1;
        cursor = stop + 1;
      }
      lastCR = b === 13;
    }
    prefix += decoded.slice(cursor, cursor + 2048 - prefix.length);
    progress?.(offset + bytes.length);
  }
  check(signal);
  try {
    decoder.decode();
  } catch {
    throw diagnostic("READ_FAILED");
  }
  if (file.size > (bom ? 3 : 0)) finish(file.size, "");
  return { size, blocks, step, words, classes, recognized, eol: eol || "\n", bom };
}

export function lineAt(index, n) {
  const { step, blocks, words, classes } = index;
  if (!Number.isInteger(n) || n < 1 || n > index.size) throw diagnostic("SELECTION_LOST");
  const b = blocks[Math.floor((n - 1) / step)], i = ((n - 1) % step) * 8;
  const owner = b[i + 2] || n;
  const block = blocks[Math.floor((owner - 1) / step)], p = ((owner - 1) % step) * 8;
  return {
    start: b[i],
    end: b[i + 1],
    owner,
    last: block[p + 3],
    time: words[block[p + 4]],
    level: words[block[p + 5]],
    thread: words[block[p + 6]],
    request: words[block[p + 7]],
    className: words[classes.get(owner)] || "",
  };
}

export function ranges(selected) {
  const list = [];
  for (const n of [...selected].sort((a, b) => a - b)) {
    const prev = list.at(-1);
    if (prev && prev[1] + 1 === n) prev[1] = n;
    else if (!prev || prev[1] !== n) list.push([n, n]);
  }
  return list;
}

const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// 稀疏选区也只合并邻近的读取，跳过的物理行不会出现在返回值。
export async function readRows(source, numbers, signal) {
  const { index, file } = source;
  const rows = [];
  for (let i = 0; i < numbers.length;) {
    check(signal);
    const { start } = lineAt(index, numbers[i]);
    let j = i + 1;
    while (j < numbers.length && lineAt(index, numbers[j]).end - start <= LIMITS.chunkBytes) j++;
    const end = lineAt(index, numbers[j - 1]).end;
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    check(signal);
    for (; i < j; i++) {
      const m = lineAt(index, numbers[i]);
      rows.push(decode.decode(bytes.subarray(m.start - start, m.end - start)));
    }
  }
  return rows;
}

export async function selection(source, selected, target, signal) {
  const numbers = [...new Set(selected)].sort((a, b) => a - b);
  if (!numbers.length) throw diagnostic("SELECTION_LOST");
  let total = numbers.length - 1;
  for (const n of numbers) {
    const { start, end } = lineAt(source.index, n);
    total += end - start;
  }
  if (total > (target ? inputLimit(target) : LIMITS.textBytes)) throw diagnostic("LIMIT_EXCEEDED");
  const rows = await readRows(source, numbers, signal);
  const text = rows.join("\n");
  if (target && !text.trim()) throw diagnostic("EMPTY");
  if (text.split("\n").length !== numbers.length) throw diagnostic("SELECTION_LOST");
  return { kind: "logLines", range: ranges(numbers), text, count: numbers.length, unit: "lines" };
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
export async function filter(source, f, signal, progress) {
  const { index } = source;
  const candidates = new Uint32Array(index.size);
  let count = 0, entries = 0;
  const hidden = [];
  let excludedCount = 0, excludedRequest, reasons = 0;
  if (!f.plain && f.from && f.to && f.from > f.to) throw diagnostic("TIME");
  for (let n = 1; n <= index.size; n++) {
    if (n % 16384 === 0) {
      await pause();
      check(signal);
    }
    const m = lineAt(index, n);
    if (!f.plain) {
      const time = m.time.slice(0, 8);
      if ((f.from && time < f.from) || (f.to && (!time || time > f.to))) continue;
      if (
        (f.request && m.request !== f.request) || (f.thread && m.thread !== f.thread) ||
        (f.level && m.level !== f.level)
      ) {
        if (!excludedCount) excludedRequest = m.request;
        else if (excludedRequest !== m.request) excludedRequest = "";
        excludedCount++;
        if (f.request && m.request !== f.request) reasons |= 1;
        if (f.thread && m.thread !== f.thread) reasons |= 2;
        if (f.level && m.level !== f.level) reasons |= 4;
        if (hidden.length < 8) hidden.push(n);
        continue;
      }
    }
    if (f.plain || m.owner === n) entries++;
    candidates[count++] = n;
  }
  const hits = [];
  const rows = candidates.subarray(0, count);
  if (f.search) {
    // 按完整原行划窗，正则不得跨不连续的候选行吞并隐藏数据。
    let i = 0;
    do {
      check(signal);
      let j = i, bytes = 0;
      while (j < count && j - i < 8192) {
        const m = lineAt(index, rows[j]);
        if (f.regex && j > i && rows[j] !== rows[j - 1] + 1) break;
        if (j > i && bytes + m.end - m.start > LIMITS.chunkBytes) break;
        bytes += m.end - m.start + 1;
        j++;
      }
      if (f.regex && bytes - 1 > inputLimit("regex.test")) throw diagnostic("LIMIT_EXCEEDED");
      const texts = await readRows(source, rows.subarray(i, j), signal);
      if (f.regex) {
        const result = await runRegex({ pattern: f.search, flags: "gm", text: texts.join("\n") }, {
          signal,
        });
        if (result.truncated) throw diagnostic("LIMIT_EXCEEDED");
        let line = 0, base = 0;
        for (const { start, end } of result.matches) {
          if (!texts.length) break;
          while (line + 1 < texts.length && base + texts[line].length < start) {
            base += texts[line++].length + 1;
          }
          if (end > base + texts[line].length) throw diagnostic("MULTILINE");
          hits.push({ n: rows[i + line], start: start - base, end: end - base });
        }
      } else {
        for (let k = 0; k < texts.length; k++) {
          let pos = 0;
          while ((pos = texts[k].indexOf(f.search, pos)) !== -1) {
            hits.push({ n: rows[i + k], start: pos, end: pos + f.search.length });
            if (hits.length > LIMITS.regexMatches) throw diagnostic("LIMIT_EXCEEDED");
            pos += f.search.length;
          }
        }
      }
      if (hits.length > LIMITS.regexMatches) throw diagnostic("LIMIT_EXCEEDED");
      progress?.(rows[i], rows[j - 1]);
      i = j;
      if (i < count) await pause();
    } while (i < count);
  }
  check(signal);
  return { rows, entries, hits, hidden, excludedCount, excludedRequest, reasons };
}

export function displayRows(index, result, { only, context, plain, folded }) {
  const base = only ? [...new Set(result.hits.map((h) => h.n))] : result.rows;
  const dim = new Set();
  if (!context && !only && !folded.size) {
    const ordinals = new Uint32Array(base.length);
    let entry = 0;
    for (let i = 0; i < base.length; i++) {
      if (plain || lineAt(index, base[i]).owner === base[i]) entry++;
      ordinals[i] = entry;
    }
    return { rows: base, dim, ordinals };
  }
  const rows = [], ordinals = [];
  function around(x) {
    if (!plain && folded.size) {
      const { owner } = lineAt(index, x);
      if (owner !== x && folded.has(owner)) return;
    }
    rows.push(x);
    dim.add(x);
    ordinals.push(0);
  }
  let last = 0, entry = 0;
  for (const n of base) {
    const m = lineAt(index, n);
    if (!plain && m.owner !== n && folded.has(m.owner)) continue;
    if (plain || m.owner === n) entry++;
    const first = Math.max(1, n - context);
    if (context && last) {
      for (let x = last + 1; x < Math.min(first, last + context + 1); x++) {
        around(x);
      }
    }
    for (let x = Math.max(first, last + 1); x < n; x++) {
      around(x);
    }
    rows.push(n);
    ordinals.push(entry);
    last = n;
  }
  if (last) {
    for (let n = last + 1; n <= Math.min(index.size, last + context); n++) {
      around(n);
    }
  }
  return { rows, dim, ordinals };
}

// 区间内部直接保留原字节。两个离散区间之间只取前一原行自己的换行，末空行须显式勾选。
export function exportLog(source, selected) {
  const parts = [];
  const spans = ranges(selected);
  for (let i = 0; i < spans.length; i++) {
    const [a, b] = spans[i];
    const start = a === 1 ? 0 : lineAt(source.index, a).start;
    const stop = i + 1 === spans.length
      ? lineAt(source.index, b).end
      : lineAt(source.index, b + 1).start;
    parts.push(source.file.slice(start, stop));
  }
  return new Blob(parts, { type: "text/plain;charset=utf-8" });
}
