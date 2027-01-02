// SPDX-License-Identifier: GPL-3.0-or-later
import { ok } from "node:assert/strict";

const legacy = [
  "json.format",
  "config.convert",
  "text.diff",
  "codec.transform",
  "time.convert",
  "id.generate",
  "password.generate",
  "table.convert",
  "page.markdown",
  "qr.code",
];
const ids = [
  "markdown.edit",
  "code.format",
  "text.batch",
  "regex.test",
  "cron.expression",
  "json.diff",
  "json.extract",
  "json.entity",
  "table.compare",
  "url.parse",
  "curl.convert",
  "log.view",
  "sql.restore",
  "data.mask",
  "link.extract",
  "page.read",
  "page.outline",
  "page.capture",
  "color.pick",
  "image.compress",
  "image.ocr",
];
const numbers = Array.from({ length: 22 }, (_, i) => String(i).padStart(2, "0"));
const journeys = ["G1", "G2", "G3", "G4", "G5"];
const matrix = Array.from({ length: 7 }, (_, i) => "matrix" + (i + 1));
export const groups = [
  ...numbers,
  ...journeys,
  "adaptation",
  "handoff",
  "offline",
  "measure",
  "exports",
  "imageTabs",
  "imageFrames",
  ...matrix,
];
export function suitePath(group) {
  ok(groups.includes(group), "未知分组");
  if (matrix.includes(group)) return "matrix/index.js";
  if (["imageTabs", "imageFrames"].includes(group)) return "shared/image.js";
  return group + "/index.js";
}
export function toolId(key) {
  const id = ids[numbers.indexOf(key) - 1] ?? key;
  ok(ids.includes(id) || legacy.includes(id), "未知工具编号或稳定 ID");
  return id;
}
export function figures(group) {
  if (group === "adaptation") return ["A1", "A2", "A3", "A4", "A5", "A6"];
  if (journeys.includes(group)) return [group];
  if (!numbers.includes(group)) return [];
  const suffixes = group === "00"
    ? "ac"
    : ["01", "14"].includes(group)
    ? "ab"
    : ["02", "03", "06", "07", "08", "09", "10", "11", "12", "13", "15", "18", "20", "21"].includes(
        group,
      )
    ? "a"
    : "";
  return [...(group === "01" ? ["00b"] : []), group, ...Array.from(suffixes, (s) => group + s)];
}
export function options(args) {
  const params = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i], v = args[i + 1];
    ok(
      ["--groups", "--output"].includes(k) && !params.has(k) && v && !v.startsWith("--"),
      "参数无效或重复",
    );
    params.set(k, v);
  }
  const selected = params.get("--groups")?.split(",") ?? groups;
  ok(
    new Set(selected).size === selected.length && selected.every((g) => groups.includes(g)),
    "未知或重复的组",
  );
  return { selected, output: params.get("--output") };
}
export function checkResult(group, report) {
  ok(
    report.assertions.length && report.assertions.every((a) => a.passed),
    "缺少有效断言或存在失败断言",
  );
  for (const id of figures(group)) ok(report.shots.some((s) => s.id === id), "缺少实图 " + id);
  ok(!report.external.length, "出现外部请求");
}
