// SPDX-License-Identifier: GPL-3.0-or-later
// 三个键分别存放单条格式、批量格式和共用开关，不保存来源或选择。
const FORMAT_KEYS = {
  single: "browserToolboxLinkCopySingleFormat",
  batch: "browserToolboxLinkCopyBatchFormat",
};
const TRACKING_KEY = "browserToolboxLinkCopyStripTracking";
const FORMATS = new Set(["url", "title", "markdown"]);

function defaults(scope) {
  return { format: scope === "batch" ? "title" : "markdown", stripTracking: false };
}

function validPatch(patch) {
  const result = {};
  if (patch && FORMATS.has(patch.format)) result.format = patch.format;
  if (patch && typeof patch.stripTracking === "boolean") {
    result.stripTracking = patch.stripTracking;
  }
  return result;
}

function storageFor(scope, incognito) {
  // 只有明确的普通环境才能访问共用的本机存储；无痕状态由各界面自行记忆。
  if (incognito !== false || !Object.hasOwn(FORMAT_KEYS, scope)) return null;
  return globalThis.browser?.storage?.local || globalThis.chrome?.storage?.local || null;
}

export async function loadLinkPreferences(scope, incognito) {
  const result = defaults(scope);
  const storage = storageFor(scope, incognito);
  if (!storage) return result;
  const formatKey = FORMAT_KEYS[scope];
  const saved = await storage.get([formatKey, TRACKING_KEY]);
  if (FORMATS.has(saved?.[formatKey])) result.format = saved[formatKey];
  if (typeof saved?.[TRACKING_KEY] === "boolean") result.stripTracking = saved[TRACKING_KEY];
  return result;
}

export async function saveLinkPreferences(scope, incognito, patch) {
  const updates = validPatch(patch);
  const storage = storageFor(scope, incognito);
  if (!storage) return { ...defaults(scope), ...updates };
  const current = await loadLinkPreferences(scope, incognito);
  const values = {};
  if (Object.hasOwn(updates, "format")) values[FORMAT_KEYS[scope]] = updates.format;
  if (Object.hasOwn(updates, "stripTracking")) values[TRACKING_KEY] = updates.stripTracking;
  if (Object.keys(values).length) await storage.set(values);
  return { ...current, ...updates };
}
