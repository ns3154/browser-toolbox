// SPDX-License-Identifier: GPL-3.0-or-later
// 仅用于固定短句的测试校对。按逆序返回最少编辑，保留正确的相邻字符与原始换行。
export function corrections(raw, expected) {
  const a = Array.from(raw), b = Array.from(expected);
  if (a.length > 64 || b.length > 64) throw new Error("订单短句长度异常");
  const cost = Array.from(
    { length: a.length + 1 },
    (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i + j),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cost[i][j] = a[i - 1] === b[j - 1]
        ? cost[i - 1][j - 1]
        : 1 + Math.min(cost[i][j - 1], cost[i - 1][j], cost[i - 1][j - 1]);
    }
  }
  const changes = [];
  let i = a.length, j = b.length;
  while (i || j) {
    if (i && j && a[i - 1] === b[j - 1]) {
      i--;
      j--;
      continue;
    }
    const end = a.slice(0, i).join("").length;
    const before = cost[i][j] - 1;
    const replace = i && j && cost[i - 1][j - 1] === before;
    const remove = replace || i && cost[i - 1][j] === before;
    const insert = replace || !remove;
    if (remove) i--;
    changes.push({ start: a.slice(0, i).join("").length, end, value: insert ? b[--j] : "" });
  }
  return changes;
}
