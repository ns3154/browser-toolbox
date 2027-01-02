// SPDX-License-Identifier: GPL-3.0-or-later
import { ok } from "node:assert/strict";
// 组合图须保留各阶段，单张终态截图无法证明交接、取消和返回。
export const frames = {
  G1: [
    "settings",
    "selection",
    "java",
    "blank",
    "xml",
    "regex-syntax",
    "regex-fixed",
    "regex-zero",
    "regex-running",
    "regex-stopped",
    "regex-timeout",
    "regex-empty",
    "committed",
    "existing",
    "cancel-existing",
    "cron-mismatch",
    "cron-daily",
    "cron-weekdays",
    "cron-year",
    "cron-minute",
    "cron-february",
  ],
  G2: ["root", "ids", "unique", "fragment", "query", "sql", "existing", "cancel-existing"],
  G3: [
    "sql",
    "restored",
    "default",
    "terminated",
    "return-sql",
    "existing",
    "cancel-existing",
    "mask",
    "masked",
    "exception",
    "reviewed",
    "return-mask",
  ],
  G4: [
    "outline",
    "chapter",
    "converted",
    "bottom",
    "notes",
    "external",
    "links",
    "existing",
    "cancel-existing",
  ],
  G5: [
    "draft",
    "masked",
    "compressed",
    "review",
    "recognized",
    "corrected",
    "preview",
    "cancel",
    "selection",
    "inserted",
    "undo",
  ],
};
export function checkJourney(group, shots) {
  const required = frames[group];
  if (!required) return;
  let index = 0;
  for (const shot of shots) {
    if (
      shot.id === group && shot.state === required[index] &&
      shot.file === group + "-" + shot.state + ".png"
    ) index++;
  }
  ok(index === required.length, group + " 缺少分镜或顺序不符 " + required[index]);
}
