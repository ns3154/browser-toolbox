// SPDX-License-Identifier: GPL-3.0-or-later
// 当 Chrome 跨重载跨越两位数/三位数 frameId 边界导致字符串字典序重排时，
// 按各自实际的 String(frameId) 位次对照子页提示码分配，同时按路径严格核对元素与状态。
function normalizeByFrameOrder(snapshotFrames, frameOrder) {
  // 顶层 frameId 为 0。排名必须覆盖每个路径且只出现一次，否则漏排页面的提示码会被跳过。
  if (
    !Array.isArray(snapshotFrames) || !Array.isArray(frameOrder) ||
    frameOrder[0] !== "/fixture" || frameOrder.length !== snapshotFrames.length ||
    new Set(frameOrder).size !== frameOrder.length
  ) return null;
  const byPath = new Map(snapshotFrames.map((state) => [state?.path, state]));
  const ranked = frameOrder.map((path) => byPath.get(path));
  if (
    !ranked.every((state) =>
      Array.isArray(state?.markers) && state.markers.every((marker) => marker != null)
    )
  ) return null;
  return {
    byPath: snapshotFrames.map(({ domOrder: _order, markers, ...state }) => ({
      ...state,
      markers: markers.map(({ code: _c, caption: _cap, spans: _s, ...rest }) => rest),
    })),
    byRank: ranked.map(({ markers, domOrder }) => ({
      codes: markers.map(({ code, caption, spans }) => ({ code, caption, spans })),
      domOrder,
    })),
  };
}
function snapshotEqual(key, compat, canary, browsers) {
  const left = compat[key];
  const right = canary[key];
  if (JSON.stringify(left) === JSON.stringify(right)) return true;
  const leftOrder = browsers[0].frameOrders?.[key];
  const rightOrder = browsers[1].frameOrders?.[key];
  if (!leftOrder || !rightOrder || JSON.stringify(leftOrder) === JSON.stringify(rightOrder)) {
    return false;
  }
  const leftRanked = normalizeByFrameOrder(left, leftOrder);
  const rightRanked = normalizeByFrameOrder(right, rightOrder);
  return leftRanked !== null && rightRanked !== null &&
    JSON.stringify(leftRanked) === JSON.stringify(rightRanked);
}

// 现场与复核都按冻结侧逐键比较。排名取自各浏览器采集该快照时的记录，不用初始页面顺序推算。
export function hintSnapshotMismatches({ comparisons: { compat, canary }, browsers }) {
  return Object.keys(compat).filter((key) => !snapshotEqual(key, compat, canary, browsers));
}
