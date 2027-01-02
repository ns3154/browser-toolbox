// SPDX-License-Identifier: GPL-3.0-or-later
import { check, error } from "../../../pages/tools/studio/shared/page/wire.js";

export const scopes = Object.freeze({
  "url.parse": ["url"],
  "link.extract": ["page", "selection"],
  "page.read": ["page", "selection"],
  "page.outline": ["outline"],
  "page.capture": ["visible", "region", "full"],
  "color.pick": ["visible"],
  "page:tables": ["tables"],
  "page:images": ["images"],
  "page:highlight": ["highlight"],
  "table.compare": ["tables"],
  "image.compress": ["images"],
});
export const fromPage = Object.freeze({ "table.compare": "tables", "image.compress": "images" });
export const uid = () => crypto.randomUUID();
export const lifetime = 120000;
const toolPath = "pages/tools/index.html";
const directories = ["pages/mouse_options.html", toolPath];
const path = (url) => url?.split(/[?#]/, 1)[0];
const activeDoc = (frame) =>
  frame && (!frame.documentLifecycle || frame.documentLifecycle === "active");
const validTab = (tab) =>
  tab?.incognito === false && !tab.discarded && !tab.frozen && !tab.hidden &&
  !tab.pendingUrl && !(tab.splitViewId >= 0) && Number.isSafeInteger(tab.id) && tab.id >= 0 &&
  Number.isSafeInteger(tab.windowId) && tab.windowId >= 0;
const usable = (tab) => {
  if (!validTab(tab) || tab.status === "loading" || !tab.url || tab.url.length > 262144) {
    return false;
  }
  try {
    const url = new URL(tab.url);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password &&
      !["chromewebstore.google.com", "addons.mozilla.org"].includes(url.hostname) &&
      !(url.hostname === "chrome.google.com" && url.pathname.startsWith("/webstore")) &&
      !(url.hostname === "microsoftedge.microsoft.com" && url.pathname.startsWith("/addons"));
  } catch {
    return false;
  }
};

export function remember(map, key, value, limit = 64) {
  const old = map.get(key);
  if (old && old !== value) forget(map, key);
  else clearTimeout(old?.timer);
  if (!old && map.size >= limit) {
    const first = map.keys().next().value;
    forget(map, first);
  }
  value.expires = Date.now() + lifetime;
  value.timer = setTimeout(() => {
    if (map.get(key) === value) forget(map, key);
  }, lifetime);
  value.timer?.unref?.();
  map.set(key, value);
  return value;
}
export function forget(map, key) {
  const value = map.get(key);
  clearTimeout(value?.timer);
  map.delete(key);
  value?.dispose?.();
  return value?.expires > Date.now() ? value : null;
}

export class SourceAuthority {
  constructor(
    {
      api = chrome,
      capture,
      repository,
      origin = globalThis.BrowserToolboxTabListOrigin,
      authority,
      registry = globalThis.BrowserToolboxToolRegistry,
      isPaused = () => false,
    },
  ) {
    Object.assign(this, { api, capture, repository, origin, registry, isPaused });
    this.authority = authority || new globalThis.BrowserToolboxDocumentAuthority(api);
    this.launches = new Map();
    this.tasks = new Set();
    this.grants = new Map();
    this.incoming = new Map();
    // 不能只比较任务起止两张标签快照。离开又切回也撤销本轮授权。
    const invalidate = (id) => {
      for (const job of this.tasks) {
        if (job.ref?.tabId === id || job.owner?.id === id) job.abort("SOURCE_CHANGED");
      }
      for (const [key, item] of this.grants) if (item.ref.tabId === id) forget(this.grants, key);
      for (const [key, item] of this.launches) {
        if (item.ref.tabId === id) forget(this.launches, key);
      }
      for (const map of [this.readings, this.candidates, this.resumes]) {
        if (map) { for (const [key, item] of map) if (item.ref.tabId === id) forget(map, key); }
      }
    };
    api.tabs.onRemoved?.addListener((id) => {
      invalidate(id);
      forget(this.launches, id);
      forget(this.incoming, id);
    });
    api.tabs.onDetached?.addListener(invalidate);
    api.tabs.onReplaced?.addListener((next, prev) => {
      invalidate(prev);
      invalidate(next);
    });
    api.tabs.onUpdated?.addListener((id, diff) => {
      if (
        diff.url || diff.status === "loading" || diff.frozen || diff.discarded || diff.hidden ||
        "splitViewId" in diff
      ) invalidate(id);
    });
    for (const event of ["onCommitted", "onHistoryStateUpdated", "onReferenceFragmentUpdated"]) {
      api.webNavigation[event]?.addListener((d) => {
        if (d.frameId === 0) invalidate(d.tabId);
      });
    }
    api.tabs.onActivated?.addListener(({ tabId, windowId }) => {
      for (const job of this.tasks) {
        if (job.windowId === windowId && (tabId !== job.active || job.opening?.activated != null)) {
          // 新标签的激活事件可能先于 create 返回，只暂记首次激活，返回后必须与新标签一致。
          if (job.opening && job.opening.activated == null) job.opening.activated = tabId;
          else job.abort("SOURCE_CHANGED");
        }
      }
    });
    api.windows.onFocusChanged?.addListener((id) => {
      for (const job of this.tasks) if (id !== job.windowId) job.abort("SOURCE_CHANGED");
    });
    const changed = (id) => {
      for (const job of this.tasks) if (job.ref?.tabId === id) job.abort("SOURCE_CHANGED");
    };
    api.tabs.onZoomChange?.addListener(({ tabId }) => changed(tabId));
    api.windows.onBoundsChanged?.addListener((win) => {
      for (const job of this.tasks) if (job.windowId === win.id) job.abort("SOURCE_CHANGED");
    });
    api.permissions?.onRemoved?.addListener(() => {
      for (const job of this.tasks) job.abort("RESTRICTED_PAGE");
      for (const key of this.grants.keys()) forget(this.grants, key);
    });
  }
  settings(tab) {
    const site = this.repository.getEffectiveSettings(tab.url, {});
    const session = this.repository.getEffectiveSettings(tab.url);
    check(
      !this.isPaused(tab.id) && this.repository.sessionOverrides?.enabled !== false &&
        [site, session].every((s) =>
          s?.tools?.enabled === true &&
          s.effectiveModules?.enabled === true && s.general?.enabled !== false
        ),
      "TOOLS_DISABLED",
    );
    return session.general || {};
  }
  async foreground(windowId, id, popup = false) {
    const [win, active] = await Promise.all([
      this.api.windows.get(windowId),
      this.api.tabs.query({ windowId, active: true }),
    ]);
    check(
      win?.id === windowId && win.type === "normal" && win.incognito === false &&
        (popup || win.focused === true) && win.state !== "minimized" &&
        active.length === 1 && active[0].id === id && active[0].windowId === windowId &&
        active[0].active === true && validTab(active[0]),
      "SOURCE_CHANGED",
    );
    return active[0];
  }
  enabled(id) {
    return typeof id === "string" && Object.hasOwn(scopes, id) &&
      (id.startsWith("page:") || this.registry?.isActive?.(id) === true);
  }
  async owner(sender, toolId, active = true) {
    check(
      Object.hasOwn(scopes, toolId) && sender?.id === this.api.runtime.id &&
        sender.frameId === 0 && activeDoc(sender) && validTab(sender.tab) &&
        typeof sender.documentId === "string" && sender.documentId.length > 0 &&
        (toolId.startsWith("page:") ? directories : [toolPath]).some((file) =>
          path(sender.url) === this.api.runtime.getURL(file)
        ),
      "RESTRICTED_PAGE",
    );
    check(this.enabled(toolId), "TOOLS_DISABLED");
    const { id, windowId } = sender.tab;
    const [tab, frame] = await Promise.all([
      this.api.tabs.get(id),
      this.authority.active(sender),
      this.repository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry),
      active ? this.foreground(windowId, id) : null,
    ]);
    // 扩展页可能不出现在 webNavigation。适配器核验文档后，仍需锁定同一顶层页面与窗口。
    let exact = frame.url === tab?.url && (frame.frameId == null || frame.frameId === 0);
    if (frame.extensionContext) {
      const contexts = await this.api.runtime.getContexts({ documentIds: [sender.documentId] });
      const context = contexts[0];
      exact = contexts.length === 1 && context.documentId === sender.documentId &&
        context.frameId === 0 &&
        context.tabId === id && context.windowId === windowId && context.incognito === false &&
        context.contextType === "TAB" && context.documentUrl === tab?.url;
    }
    check(
      validTab(tab) && tab.id === id && tab.windowId === windowId && activeDoc(frame) &&
        frame.documentId === sender.documentId && exact &&
        path(tab.url) === path(sender.url) && (!active || tab.active === true),
      "SOURCE_CHANGED",
    );
    const settings = this.repository.getEffectiveSettings("");
    check(
      this.enabled(toolId) && !this.isPaused(tab.id) && settings.tools?.enabled === true &&
        this.repository.sessionOverrides?.enabled !== false &&
        settings.effectiveModules?.enabled !== false,
      "TOOLS_DISABLED",
    );
    return tab;
  }
  async candidate(tab, windowId) {
    check(usable(tab) && tab.windowId === windowId, "RESTRICTED_PAGE");
    const { tab: fresh, frame } = await this.capture.current(tab.id);
    check(
      usable(fresh) && fresh.id === tab.id && fresh.windowId === windowId &&
        fresh.url === tab.url && frame.url === fresh.url && activeDoc(frame),
      "SOURCE_CHANGED",
    );
    this.settings(fresh);
    return {
      tabId: tab.id,
      windowId,
      url: fresh.url,
      documentId: frame.documentId || null,
      incognito: false,
    };
  }
  async bind(candidate) {
    const ref = await this.capture.bind(candidate.tabId, candidate);
    check(
      ref.windowId === candidate.windowId && ref.url === candidate.url && ref.incognito === false &&
        (!candidate.documentId || ref.documentId === candidate.documentId) &&
        (ref.documentId || ref.marker),
      "SOURCE_CHANGED",
    );
    return ref;
  }
  async verifyPage(ref, active = true, popup = false) {
    const tab = await this.capture.verify(ref);
    check(
      usable(tab) && tab.id === ref.tabId && tab.windowId === ref.windowId && tab.url === ref.url &&
        (!active || tab.active === true),
      "SOURCE_CHANGED",
    );
    if (active) {
      const live = await this.foreground(ref.windowId, ref.tabId, popup);
      check(live.url === ref.url && usable(live), "SOURCE_CHANGED");
    }
    return this.settings(tab);
  }
  async prepareLaunch(toolId, source, sender = source, target) {
    if (
      !this.enabled(toolId) || Object.hasOwn(fromPage, toolId) ||
      toolId.startsWith("page:")
    ) return null;
    let popup, binding, tab, documentId;
    try {
      check(sender?.id === this.api.runtime.id && activeDoc(sender));
      const embedded =
        path(sender.url) === this.api.runtime.getURL("pages/command_panel_page.html");
      const center = path(sender.url) === this.api.runtime.getURL("pages/command_center.html");
      if (embedded || center) {
        tab = source.tab;
        documentId = source.commandPanelDocumentId;
        check(
          target && documentId && source.frameId === 0 && source.documentId === documentId &&
            source.url === tab.url && target.tabId === tab.id && target.documentId === documentId &&
            target.url === tab.url && target.tabUrl === tab.url && (target.frameId ?? 0) === 0,
        );
        if (embedded) {
          check(
            sender.frameId > 0 && sender.tab?.id === tab.id &&
              sender.tab?.windowId === tab.windowId && sender.tab.url === tab.url &&
              sender.tab.incognito === false,
          );
        } else check(!sender.tab);
      } else {check(
          source === sender && path(sender.url) === this.api.runtime.getURL("pages/action.html"),
        );}
      if (!embedded) {
        const file = center ? "pages/command_center.html" : "pages/action.html";
        popup = await this.origin.popupContext(sender, file);
        check(popup?.incognito === false);
        binding = this.origin.popups.get(popup.documentId);
        check(binding?.documentId && binding.source && !binding.pageActionPending);
        if (center) {
          check(
            binding.documentId === documentId && binding.source.id === tab.id &&
              binding.source.windowId === tab.windowId && binding.source.url === tab.url,
          );
        }
        tab = binding.source;
        documentId = binding.documentId;
      }
      const valid = () =>
        !binding || !binding.invalid && !binding.claimed && !binding.pageActionPending &&
          Date.now() < binding.expires && this.origin.popups.get(popup.documentId) === binding;
      check(valid() && tab.incognito === false && documentId);
      const candidate = await this.candidate(tab, tab.windowId);
      check(candidate.documentId === documentId);
      const ref = await this.bind(candidate);
      await this.verifyPage(ref, true, !!popup);
      if (popup) {
        check(
          await this.origin.popupFocused(sender, popup, tab) &&
            (await this.origin.popupContext(
                sender,
                center ? "pages/command_center.html" : "pages/action.html",
              ))?.documentId === popup.documentId &&
            valid(),
        );
        check(this.enabled(toolId), "TOOLS_DISABLED");
        binding.claimed = true;
      }
      return this.enabled(toolId) ? { ref, toolId } : null;
    } catch {
      return null;
    }
  }
  finishLaunch(item, tabId) {
    if (
      item && this.enabled(item.toolId) && Number.isSafeInteger(tabId) && tabId >= 0 &&
      tabId !== item.ref.tabId
    ) {
      remember(this.launches, tabId, item);
    }
  }
  async dispatch(invocation, source, run, sender = source, target) {
    if (invocation?.commandName !== "BrowserToolbox.openTool") return await run();
    const id = invocation.options?.toolId;
    const item = await this.prepareLaunch(id, source, sender, target);
    const result = await run();
    if (result?.ok) this.finishLaunch(item, result.data?.tabId);
    return result;
  }
  job(owner, ref, active) {
    const controller = new AbortController();
    const job = {
      owner,
      ref,
      windowId: ref.windowId,
      active,
      signal: controller.signal,
      abort: (code) => controller.abort(error(code)),
      check: () => controller.signal.throwIfAborted(),
      close: () => {
        clearTimeout(timer);
        this.tasks.delete(job);
      },
    };
    const timer = setTimeout(() => job.abort("TIMEOUT"), lifetime);
    this.tasks.add(job);
    return job;
  }
}
