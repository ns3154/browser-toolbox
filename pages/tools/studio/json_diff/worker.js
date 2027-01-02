// SPDX-License-Identifier: GPL-3.0-or-later
import { compare, confirmedCsv, report } from "./compare.js";
import { parseStrictJson } from "../shared/data/index.js";

self.onmessage = ({ data }) => {
  try {
    if (data.validate !== undefined) {
      parseStrictJson(data.validate);
      self.postMessage({ ok: true });
      return;
    }
    const result = compare(data);
    if (result.changes) {
      // 导出串和视图使用同一快照，先在可停止的线程中核对完整编码大小。
      try {
        result.output = report(result);
      } catch (error) {
        if (error.code !== "LIMIT_EXCEEDED") throw error;
        result.output = null;
      }
      if (data.csv && result.changes.length) {
        try {
          result.csv = confirmedCsv(result, data.csv);
        } catch (error) {
          if (error.code !== "LIMIT_EXCEEDED") throw error;
        }
      }
      // 只有预览可省略尾部。定位仍用整份原文的绝对偏移，导出不经过预览。
      const trim = (source) => {
        if (source?.raw.length > 1024) source.raw = source.raw.slice(0, 1024) + "…";
      };
      for (const list of [result.changes, result.same]) {
        for (const item of list) {
          trim(item.A);
          trim(item.B);
        }
      }
      for (const group of result.groups) {
        group.A.forEach(trim);
        group.B.forEach(trim);
        trim(group.reference?.source);
      }
    }
    self.postMessage(result);
  } catch (error) {
    self.postMessage({ code: error.code || "INVALID_JSON" });
  }
};
