// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import {
  createWorkspaceService,
  prepareWorkspace,
  WORKSPACE_KEY,
} from "../../../pages/tab_list/workspace_data.js";

export function eventSource(listeners = new Set()) {
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit(...args) {
      for (const listener of [...listeners]) listener(...args);
    },
    get size() {
      return listeners.size;
    },
  };
}

export function tab(id, url = "https://example.test/page/" + id, other = {}) {
  return {
    id,
    url,
    windowId: 1,
    incognito: false,
    title: "只在内存出现",
    status: "complete",
    ...other,
  };
}

export function fixture(sources = [tab(1), tab(2)]) {
  const state = {
    private: false,
    owner: tab(900),
    sources,
    local: {},
    reads: 0,
    writes: 0,
    windows: [{ id: 1, type: "normal", incognito: false }],
    live: new Map(sources.map((item) => [item.id, item])),
    created: [],
    listeners: new Set(),
  };
  const api = {
    storage: {
      get sync() {
        throw new Error("工作区不可访问同步空间");
      },
      local: {
        get(keys) {
          assert.deepEqual(keys, [WORKSPACE_KEY]);
          state.reads++;
          return structuredClone(state.local);
        },
        set(patch) {
          assert.deepEqual(Object.keys(patch), [WORKSPACE_KEY]);
          state.writes++;
          Object.assign(state.local, structuredClone(patch));
        },
        remove(key) {
          assert.equal(key, WORKSPACE_KEY);
          state.writes++;
          delete state.local[key];
        },
      },
    },
    tabs: {
      getCurrent() {
        return state.owner;
      },
      get(id) {
        if (!state.live.has(id)) return Promise.reject(new Error("测试标签已关闭"));
        return Promise.resolve(structuredClone(state.live.get(id)));
      },
      query(query) {
        assert.deepEqual(query, { windowType: "normal" });
        return [...state.live.values()];
      },
      create(details) {
        const next = tab(100 + state.created.length, details.url, { windowId: details.windowId });
        state.live.set(next.id, next);
        state.created.push(details);
        return next;
      },
      onUpdated: eventSource(state.listeners),
      onCreated: eventSource(),
      onAttached: eventSource(),
      onDetached: eventSource(),
      onRemoved: eventSource(),
      onReplaced: eventSource(),
    },
    windows: {
      get(id) {
        return state.windows.find((item) => id === item.id);
      },
      getAll() {
        return state.windows;
      },
    },
  };
  const isPrivate = () => state.private;
  const service = createWorkspaceService({ api, isPrivate });
  const save = (name = "阅读清单") => service.save(prepareWorkspace(sources).items, name);
  return { api, state, service, save, isPrivate };
}
