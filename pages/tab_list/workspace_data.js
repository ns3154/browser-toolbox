// SPDX-License-Identifier: GPL-3.0-or-later
import {
  checkSnapshot,
  fail,
  inspectGroups,
  LIMITS,
  ordinaryTab,
  parseGroups,
  prepareWorkspace,
  validName,
  withinBudget,
  WorkspaceError,
} from "./workspace_validation.js";
import { watchOpenTabs } from "./workspace_tabs.js";

export { LIMITS, prepareWorkspace, WorkspaceError };

// 独立本机键，不参与配置、迁移、同步或备份。限制按序列化后的 UTF-8 字节数计算。
export const WORKSPACE_KEY = "browserToolboxTabWorkspacesV1";

function sameGroup(a, b) {
  return typeof a?.id === "string" && a.id === b?.id && a.name === b.name &&
    Array.isArray(a.urls) && Array.isArray(b.urls) &&
    a.urls.length === b.urls.length && a.urls.every((url, index) => url === b.urls[index]);
}

// 存储可能调整对象字段顺序。数组位置、字段集合和每个原始值都必须一致。
function sameRaw(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b) || Array.isArray(a) && a.length !== b.length) {
    return false;
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameRaw(a[key], b[key]));
}

// 只将通知内容与已校验的快照比较，不直接把通知当成可展示的记录。
export function sameWorkspaceSnapshot(groups, value) {
  if (value === undefined) return groups.length === 0;
  return Array.isArray(value) && groups.length === value.length &&
    groups.every((group, i) => sameGroup(group, value[i]) && Object.keys(value[i]).length === 3);
}

export function createWorkspaceService({
  api, isPrivate, locks = globalThis.navigator?.locks, storageChanged = () => false,
}) {
  const snapshots = new WeakMap(), healthy = new WeakMap(), invalid = new WeakMap();
  const pendingRemovals = new WeakMap();
  let owner;
  function guard(stale) {
    if (isPrivate() !== false) fail("tabWorkspacePrivate");
    if (stale !== undefined && stale() !== false) fail("tabWorkspaceChanged");
  }

  async function currentTab(stale) {
    guard(stale);
    let tab;
    try {
      tab = await api.tabs.getCurrent();
    } catch (_) {
      fail("tabWorkspacePrivate");
    }
    guard(stale);
    if (!ordinaryTab(tab) || tab.pendingUrl || tab.status === "loading") {
      fail("tabWorkspacePrivate");
    }
    return tab;
  }

  async function currentWindow(stale) {
    guard(stale);
    if (!owner) {
      const { id, windowId, cookieStoreId, url } = await currentTab(stale);
      guard(stale);
      owner ??= { id, windowId, cookieStoreId, url };
    }
    // 移窗通知可能晚于接口回执。不重新绑定新窗口，最后再查管理页本身，
    // 防止窗口仍在但管理页已在等待期间被移动、替换或开始导航。
    let window;
    try {
      window = await api.windows.get(owner.windowId);
    } catch (_) {
      fail("tabWorkspacePrivate");
    }
    guard(stale);
    if (window?.id !== owner.windowId || window.type !== "normal" || window.incognito !== false) {
      fail("tabWorkspacePrivate");
    }
    const current = await currentTab(stale);
    guard(stale);
    if (
      current.url !== owner.url ||
      current.id !== owner.id || current.windowId !== owner.windowId ||
      current.cookieStoreId !== owner.cookieStoreId
    ) fail("tabWorkspacePrivate");
    return owner.windowId;
  }

  async function getTab(id) {
    try {
      return await api.tabs.get(id);
    } catch (_) {
      return null;
    }
  }

  async function readRaw(expectRemoved = false, stale) {
    await currentWindow(stale);
    guard(stale);
    let data;
    try {
      data = await api.storage.local.get([WORKSPACE_KEY]);
    } catch (_) {
      fail("tabWorkspaceReadFailed");
    }
    await currentWindow(stale);
    guard(stale);
    if (
      Object.prototype.toString.call(data) !== "[object Object]" ||
      Object.keys(data).some((key) => key !== WORKSPACE_KEY)
    ) fail("tabWorkspaceReadFailed");
    if (!Object.hasOwn(data, WORKSPACE_KEY)) return [];
    if (expectRemoved) fail("tabWorkspaceUnverified");
    return data[WORKSPACE_KEY];
  }

  async function list() {
    const raw = await readRaw();
    guard();
    return parseGroups(raw);
  }

  function expose(raw) {
    const checked = inspectGroups(raw);
    const snapshot = structuredClone(raw);
    const groups = checked.map((group, index) => {
      const handle = group ?? Object.freeze({ invalid: true });
      const registry = group === null ? invalid : healthy;
      registry.set(handle, { snapshot, index });
      return handle;
    });
    snapshots.set(groups, snapshot);
    return groups;
  }

  async function inspect() {
    const raw = await readRaw();
    guard();
    return expose(raw);
  }

  function matches(groups, value) {
    // 通知也必须是无损的存储值。不同类型的空对象不能按零个字段判成同一份记录。
    try {
      if (value !== undefined) checkSnapshot(value);
    } catch (_) {
      return false;
    }
    const snapshot = snapshots.get(groups);
    if (!snapshot) return sameWorkspaceSnapshot(groups, value);
    // 本页的变更通知可能早于写入回执。仅在写入期间接受同一次检查的精确目标，
    // 其余变化仍由界面撤销意图。通知不能代替锁内回读。
    const pending = pendingRemovals.get(snapshot);
    if (pending) return pending.length ? sameRaw(pending, value) : value === undefined;
    return value === undefined ? snapshot.length === 0 : sameRaw(snapshot, value);
  }

  async function reviewed(expected) {
    const entry = healthy.get(expected);
    if (!entry) return find(await list(), expected);
    const raw = await readRaw();
    guard();
    const group = inspectGroups(raw)[entry.index];
    if (!group || !sameRaw(raw, entry.snapshot) || !sameGroup(group, expected)) {
      fail("tabWorkspaceChanged");
    }
    return group;
  }

  // 同一扩展的多个管理页不可同时改写清单，也不排队重放已过时的恢复意图。
  async function exclusive(operation, load = list, stale) {
    guard(stale);
    return await locks.request(WORKSPACE_KEY, { ifAvailable: true }, async (lock) => {
      guard(stale);
      if (!lock) fail("tabWorkspaceBusy");
      const data = await load();
      guard(stale);
      return await operation(data);
    });
  }

  async function write(groups, stale) {
    if (!withinBudget(groups)) fail("tabWorkspaceSizeLimit");
    await currentWindow();
    // 持锁期间仍可能收到其他写入方的通知。请求发出前再次核对，发出后只做回读。
    guard(storageChanged);
    if (stale?.()) fail("tabManageChanged");
    await persist(groups);
    // 写入已发出，回读失败不能视为未写入，更不能自动重试。
    let saved;
    try {
      saved = parseGroups(await readRaw(!groups.length));
    } catch (_) {
      fail("tabWorkspaceUnverified");
    }
    if (!sameWorkspaceSnapshot(groups, saved)) fail("tabWorkspaceUnverified");
    return saved;
  }

  async function persist(groups) {
    try {
      if (groups.length) await api.storage.local.set({ [WORKSPACE_KEY]: groups });
      else await api.storage.local.remove(WORKSPACE_KEY);
    } catch (_) {
      fail("tabWorkspaceWriteFailed");
    }
  }

  async function removeInvalid(handle, stale) {
    const entry = invalid.get(handle);
    // 在第一次等待前消耗意图。争锁失败、撤销或回执不明都必须重新检查并确认。
    if (!entry || !invalid.delete(handle) || typeof stale !== "function") {
      fail("tabWorkspaceChanged");
    }
    const { snapshot, index } = entry;
    const remaining = snapshot.filter((_, i) => i !== index);
    async function commit(raw) {
      if (inspectGroups(raw)[index] !== null || !sameRaw(snapshot, raw)) {
        fail("tabWorkspaceChanged");
      }
      inspectGroups(remaining);
      const latest = await readRaw(false, stale);
      guard(stale);
      if (inspectGroups(latest)[index] !== null || !sameRaw(snapshot, latest)) {
        fail("tabWorkspaceChanged");
      }
      guard(stale);
      pendingRemovals.set(snapshot, remaining);
      await persist(structuredClone(remaining));
      try {
        guard(stale);
        const saved = await readRaw(!remaining.length, stale);
        guard(stale);
        const groups = expose(saved);
        if (!sameRaw(remaining, saved)) fail("tabWorkspaceUnverified");
        return groups;
      } catch (_) {
        fail("tabWorkspaceUnverified");
      }
    }
    try {
      const result = await exclusive(commit, () => readRaw(false, stale), stale);
      guard(stale);
      return result;
    } finally {
      if (pendingRemovals.get(snapshot) === remaining) pendingRemovals.delete(snapshot);
    }
  }

  function checkName(groups, value, url, except, source) {
    const name = typeof value === "string" && !/[\p{Cc}\u2028\u2029\ufeff]/u.test(value)
      ? value.trim()
      : "";
    if (!validName(name, url, source)) fail("tabWorkspaceInvalidName");
    if (groups.some((group) => group.id !== except && group.name === name)) {
      fail("tabWorkspaceNameTaken");
    }
    return name;
  }

  function save(items, value, stale = () => false) {
    return exclusive(async (groups) => {
      if (groups.length >= LIMITS.groups) fail("tabWorkspaceGroupLimit");
      if (!Array.isArray(items) || !items.length || items.length > LIMITS.tabs || stale()) {
        fail("tabManageChanged");
      }
      // 确认时复查最初的 ID 和窗口，不能把跳转后的新页或同网址替身写入工作区。
      const [windows, current] = await Promise.all([
        api.windows.getAll({ windowTypes: ["normal"] }),
        Promise.all(items.map(({ id }) => getTab(id))),
      ]);
      guard();
      const normal = new Set(
        windows.filter((w) => w.type === "normal" && w.incognito === false).map((w) => w.id),
      );
      if (!normal.has(owner.windowId)) fail("tabWorkspacePrivate");
      const verified = prepareWorkspace(current).items;
      if (
        stale() || verified.length !== items.length ||
        verified.some((tab, i) =>
          !normal.has(tab.windowId) || tab.id === owner.id || tab.id !== items[i].id ||
          tab.windowId !== items[i].windowId || tab.cookieStoreId !== items[i].cookieStoreId ||
          tab.url !== items[i].url
        )
      ) fail("tabManageChanged");
      const urls = verified.map((item) => item.url);
      const name = checkName(groups, value, urls[0], undefined, items[0]);
      return await write([{ id: crypto.randomUUID(), name, urls }, ...groups], stale);
    });
  }

  function find(groups, expected) {
    const group = groups.find((item) => item.id === expected?.id);
    if (!group || !sameGroup(group, expected)) fail("tabWorkspaceChanged");
    return group;
  }

  function rename(expected, value) {
    return exclusive(async (groups) => {
      const group = find(groups, expected);
      const name = checkName(groups, value, group.urls[0], group.id);
      return await write(groups.map((item) => item === group ? { ...group, name } : item));
    });
  }

  function remove(expected) {
    return exclusive((groups) => {
      const group = find(groups, expected);
      return write(groups.filter((item) => item !== group));
    });
  }

  async function preview(expected) {
    const group = await reviewed(expected);
    guard();
    const watcher = watchOpenTabs(api.tabs, new Set(group.urls), owner.id, guard, currentWindow);
    try {
      return await watcher.check((existing) => existing);
    } finally {
      watcher.release();
    }
  }

  async function openTab(windowId, url, watcher) {
    guard();
    let created;
    try {
      created = await api.tabs.create({ windowId, url, active: false });
    } catch (_) {
      await currentWindow();
      return "failed";
    }
    await currentWindow();
    // 创建回执可能只有 ID。若已明确返回错窗、隐藏或非普通环境，不再读取该标签。
    if (
      !ordinaryTab({ windowId, incognito: false, ...created }) || created.id === owner.id ||
      created.windowId !== undefined && created.windowId !== windowId
    ) {
      return "unconfirmed";
    }
    // 浏览器可能只返回新 ID 或尚未提交的导航。只按这个 ID 回读，不按地址寻找替身。
    const tab = await watcher.verify(created.id, windowId, url, getTab);
    if (!ordinaryTab(tab) || tab.id !== created.id || tab.windowId !== windowId) {
      return "unconfirmed";
    }
    if (tab.pendingUrl) return tab.pendingUrl === url ? "opening" : "unconfirmed";
    return tab.url === url ? "opened" : "unconfirmed";
  }

  function restore(expected, selected, { stopped = () => false, progress = () => {} } = {}) {
    return exclusive(async (group) => {
      const wanted = new Set(selected);
      const urls = group.urls.filter((url) => wanted.has(url));
      if (!urls.length || wanted.size !== urls.length) fail("tabWorkspaceChanged");
      const result = new Map(urls.map((url) => [url, "stopped"]));
      let completed = 0;
      const watcher = watchOpenTabs(api.tabs, wanted, owner.id, guard, currentWindow);
      try {
        for (const url of urls) {
          if (stopped()) break;
          const status = await watcher.check((existing, windowId) => {
            wanted.delete(url);
            return existing.has(url) ? "existing" : openTab(windowId, url, watcher);
          }, stopped);
          if (!status) break;
          result.set(url, status);
          progress(++completed, urls.length);
        }
      } finally {
        watcher.release();
      }
      return result;
    }, () => reviewed(expected));
  }

  return { list, inspect, matches, removeInvalid, save, rename, remove, preview, restore };
}
