// SPDX-License-Identifier: GPL-3.0-or-later
import * as ui from "./ui.js";
import { choose, guard, label, toolName } from "./dialogs.js";
import { createLifecycle } from "./lifecycle.js";
import { assertInputBudget, diagnostic, LIMITS } from "./limits.js";
import { createDownloads, readText } from "./files.js";
import { factories, loadStyle } from "./modules.js";
import { receiveSelection, register, send } from "./transfer.js";
import { activeTool, directory, openSeparate } from "./directory.js";

const legacy = ["json.format", "page.markdown"];
const registry = () => globalThis.BrowserToolboxToolRegistry;
const loader = () => globalThis.BrowserToolboxToolLoader;

export function createHost(api) {
  const sessions = [];
  const lifetime = new AbortController();
  const host = { api, sessions, open, activate, dirty, close, dispose, active: null, busy: false };
  const errorText = (code) => ui.t(api.handoffMessageKey(code));
  function dirty(item) {
    return Boolean(item.view?.dirty ?? item.dirty);
  }
  function leave(event) {
    if (sessions.some(dirty)) {
      event.preventDefault();
      event.returnValue = true;
    }
  }
  function updateGuard() {
    document.defaultView.removeEventListener("beforeunload", leave);
    if (!lifetime.signal.aborted && sessions.some(dirty)) {
      document.defaultView.addEventListener("beforeunload", leave);
    }
  }
  function close(item) {
    if (!sessions.includes(item)) return;
    sessions.splice(sessions.indexOf(item), 1);
    item.controller.abort();
    item.port?.dispose();
    item.ctx.clearToast?.();
    item.view?.dispose?.();
    for (const session of sessions) if (session.parent === item) session.parent = null;
    if (host.active === item) host.active = null;
    updateGuard();
  }
  function dispose() {
    lifetime.abort();
    for (const item of [...sessions]) close(item);
  }
  document.defaultView.addEventListener("pagehide", (event) => {
    if (!event.persisted) dispose();
  }, { signal: lifetime.signal });
  function name(item) {
    return item.view?.inspectInput?.(api.selectionSlot(item.id))?.title || toolName(item.id);
  }
  function navigation(item) {
    const bar = item.ctx.navigation;
    bar.replaceChildren();
    if (item.parent) {
      bar.append(
        ui.button(label("Return", { name: toolName(item.parent.id) }), () => back(item), {
          small: true,
          variant: "ghost",
        }),
      );
    }
    if (sessions.length > 1) {
      bar.append(ui.button(label("Sessions"), () => manage(item), { small: true }));
    }
  }
  async function manage(item, full = false, protectedTarget, pending) {
    const signal = pending ? AbortSignal.any([pending, item.ctx.signal]) : item.ctx.signal;
    if (!full && host.busy) return;
    const choice = await choose({
      signal,
      title: label("Sessions"),
      message: full ? label("Capacity") : "",
      content(body, finish) {
        const list = ui.node("div", "studio-cards");
        for (const other of sessions) {
          if (other === item || other === protectedTarget) continue;
          list.append(
            ui.button(
              name(other) + (dirty(other) ? " · " + label("Dirty") : ""),
              () => finish({ other }),
              { disabled: full },
            ),
            ui.button(label("Close"), () => finish({ other, remove: true }), {
              variant: "danger-outline",
            }),
          );
        }
        body.append(list);
      },
    });
    if (!choice || host.active !== item) return false;
    const { other, remove } = choice;
    if (!remove) return back(item, other);
    if (
      !await guard({
        title: label("Close"),
        message: label("ReplaceHint", { title: name(other) }),
        confirm: label("Close"),
        download: other.view.download ? () => other.view.download() : null,
      }, signal)
    ) return false;
    close(other);
    navigation(item);
    return true;
  }
  async function back(item, target = item.parent) {
    if (host.busy || !target || host.active !== item || !sessions.includes(target)) return false;
    if (
      dirty(item) &&
      !await choose({
        title: label("Unsaved", { title: name(item) }),
        message: label("KeepOriginal"),
        signal: item.ctx.signal,
        download: item.view.download ? () => item.view.download() : null,
        options: [{ value: true, text: label("Keep"), primary: true }],
      })
    ) return false;
    if (host.busy || host.active !== item || !sessions.includes(target)) return false;
    activate(target);
    return true;
  }
  function suspend(item) {
    if (!item) return;
    const root = item.ctx.root;
    item.focus = root.contains(document.activeElement) ? document.activeElement : null;
    item.saved = item.view?.saveState?.();
    item.ctx.clearToast?.();
    item.ctx.suspendJobs();
    item.view?.suspend?.();
  }
  function show(item) {
    document.body.className = item.studio ? "studio-document" : "tool-workbench-document";
    document.body.dataset.toolId = item.id;
    document.title = toolName(item.id);
    const current = document.querySelector("main[data-tool-page]");
    if (current !== item.ctx.root) current.replaceWith(item.ctx.root);
  }
  // 只交换正在呈现的 DOM。源实例的选区、滚动、撤销栈和端口随实例保留。
  function activate(item) {
    if (!item || item === host.active || !sessions.includes(item)) return;
    suspend(host.active);
    host.active = item;
    show(item);
    navigation(item);
    if (item.saved !== undefined) item.view.restoreState?.(item.saved);
    item.view.resume?.();
    if (item.focus?.isConnected) item.focus.focus({ preventScroll: true });
  }
  async function handoff(item, id, input, options) {
    if (!activeTool(item.id) || !activeTool(id)) return { ok: false, code: "UNSUPPORTED_TYPE" };
    if (host.busy || !item.port || host.active !== item) return { ok: false, code: "CANCELLED" };
    host.busy = true;
    try {
      const result = await send(host, item, id, input, options);
      if (result.ok) {
        if (host.active && host.active !== item) {
          host.active.parent = item;
          navigation(host.active);
        }
        host.active?.ctx.toast(label("Sent", { name: toolName(id) }));
      } else if (result.code !== "CANCELLED") {
        item.ctx.status(errorText(result.code), { error: true });
      }
      updateGuard();
      return result;
    } finally {
      host.busy = false;
    }
  }
  function context(item, params, incoming) {
    const { signal } = item.controller;
    const isCurrent = () => host.active === item && !signal.aborted;
    const lifecycle = createLifecycle(crypto.randomUUID(), signal, isCurrent);
    const descriptor = registry().get(item.id);
    return {
      ...ui,
      ...lifecycle,
      descriptor,
      params,
      incoming,
      signal,
      isCurrent,
      instanceId: lifecycle.revision().instanceId,
      limits: LIMITS,
      assertInputBudget: (...texts) => assertInputBudget(descriptor, ...texts),
      setDirty(value) {
        item.dirty = Boolean(value);
        updateGuard();
      },
      changed(type) {
        if (type !== "selection") item.ctx.clearToast?.();
        queueMicrotask(updateGuard);
        return lifecycle.changed(type);
      },
      canHandoff: activeTool,
      handoff: (id, slice, options) => handoff(item, id, slice, options),
      back: () => back(item),
      async guard(options) {
        item.ctx.clearToast?.();
        const before = lifecycle.revision();
        return isCurrent() && await guard(options, signal) && lifecycle.current(before);
      },
      download: createDownloads(signal),
      readText: (file, options = {}) =>
        readText(file, {
          maxBytes: descriptor.maxInputBytes || LIMITS.textBytes,
          ...options,
          signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal,
        }),
      async copy(text) {
        if (!isCurrent() || typeof text !== "string" || !text) return false;
        const version = lifecycle.revision();
        const ok = await globalThis.BrowserToolboxToolRuntime.copyText(text, { signal }).catch(() =>
          false
        );
        if (!lifecycle.current(version)) return false;
        item.ctx.toast(ui.t(ok ? "toolCopied" : "toolCopyUnavailable"), !ok);
        return ok;
      },
    };
  }
  async function open(id, incoming = false, launch = {}) {
    if (lifetime.signal.aborted) throw diagnostic("CANCELLED");
    const parent = host.active;
    if (!activeTool(id)) throw diagnostic("UNSUPPORTED_TYPE");
    if (
      sessions.length > LIMITS.sources &&
      !await manage(parent, true, launch.protectedTarget, launch.signal)
    ) {
      throw diagnostic("CANCELLED");
    }
    const implementation = loader().load(id);
    if (!implementation.studio && !legacy.includes(id)) throw diagnostic("UNSUPPORTED_TYPE");
    if (implementation.studio || parent) {
      const status = await api.toolStatus(id);
      if (!status.ok) throw diagnostic(status.code);
    }
    if (lifetime.signal.aborted || launch.signal?.aborted || host.active !== parent) {
      throw diagnostic("CANCELLED");
    }
    const params = launch.params ?? new URLSearchParams({ tool: id, source: "settings" });
    const item = { id, controller: new AbortController(), studio: implementation.studio, parent };
    // 等样式就绪再换掉原稿或首屏占位，失败时仍有可读错误和重试入口。
    if (item.studio) {
      await loadStyle(
        id,
        launch.signal ? AbortSignal.any([launch.signal, lifetime.signal]) : lifetime.signal,
      );
      if (lifetime.signal.aborted || launch.signal?.aborted || host.active !== parent) {
        throw diagnostic("CANCELLED");
      }
    }
    item.ctx = context(item, params, incoming);
    suspend(parent);
    host.active = item;
    sessions.push(item);
    try {
      if (item.studio) {
        Object.assign(item.ctx, ui.createFrame(item.ctx.descriptor));
        show(item);
        item.view = await implementation.mount(item.ctx, factories);
      } else {
        const { mountWorkbench } = await import("../../workbench.js");
        if (!item.ctx.isCurrent()) throw diagnostic("CANCELLED");
        item.view = await mountWorkbench(
          item.ctx.descriptor,
          implementation,
          params,
          launch.consume,
          launch.acknowledge,
          {
            studio: item.ctx,
            signal: item.controller.signal,
            isCurrent: item.ctx.isCurrent,
            onMounted(view, ctx) {
              item.ctx = ctx;
              item.view = view;
              ctx.navigation = ui.node("div", "studio-legacy-nav");
              ctx.root.querySelector(".workbench-header").append(ctx.navigation);
            },
          },
        );
      }
      if (!item.ctx.isCurrent() || !item.view) throw diagnostic("CANCELLED");
      if (item.studio && launch.token) {
        try {
          await receiveSelection(item, api.selectionSlot(id), launch.consume, launch.acknowledge);
        } catch (error) {
          item.ctx.status(errorText(error.code ?? "DISCONNECTED"), { error: true });
        }
      } else if (item.studio && params.has("notice")) {
        item.ctx.status(ui.t(api.selectionNoticeKey(params.get("notice"))), { warning: true });
      }
      if (!item.ctx.isCurrent()) throw diagnostic("CANCELLED");
      register(host, item);
      navigation(item);
      updateGuard();
      return item;
    } catch (error) {
      close(item);
      if (parent) activate(parent);
      throw error;
    }
  }
  document.addEventListener("click", async (event) => {
    const link = event.target.closest?.(
      "a.studio-brand, a.studio-catalog, .workbench-breadcrumb a[href]",
    );
    if (
      !link || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey ||
      event.shiftKey || event.altKey
    ) return;
    event.preventDefault();
    const item = host.active;
    if (host.busy || !item?.port) return;
    host.busy = true;
    try {
      const id = await directory(item.ctx);
      if (!id || host.active !== item) return;
      if (loader().load(id).studio || legacy.includes(id)) await open(id);
      else openSeparate(id);
    } catch (error) {
      item.ctx.status(errorText(error.code), { error: true });
    } finally {
      host.busy = false;
    }
  }, { signal: lifetime.signal });
  return host;
}
