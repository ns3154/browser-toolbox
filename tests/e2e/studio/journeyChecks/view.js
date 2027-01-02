// SPDX-License-Identifier: GPL-3.0-or-later
import { createLifecycle } from "../../../../pages/tools/studio/shared/lifecycle.js";
import { JSDOM, VirtualConsole } from "jsdom";
import * as ui from "../../../../pages/tools/studio/shared/ui.js";

// 每个场景独立装载真实视图。复制只截取工作台收到的正文，不触碰系统剪贴板。
export async function withView(id, mount, run) {
  const errors = [], virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error));
  const { window: w } = new JSDOM("<!doctype html>", { pretendToBeVisual: true, virtualConsole });
  const restore = new Map();
  const controller = new w.AbortController();
  let frame;
  try {
    for (
      const [key, value] of Object.entries({
        document: w.document,
        window: w,
        requestAnimationFrame: w.requestAnimationFrame.bind(w),
        cancelAnimationFrame: w.cancelAnimationFrame.bind(w),
        BrowserToolboxI18n: { message: (key) => key },
      })
    ) {
      restore.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    frame = ui.createFrame({ id, titleKey: id });
    document.body.append(frame.root);
    const copies = [];

    const ctx = {
      ...ui,
      ...frame,
      signal: controller.signal,
      isCurrent: () => !controller.signal.aborted,
      ...createLifecycle(id, controller.signal, () => !controller.signal.aborted),
      canHandoff: (key) => BrowserToolboxToolRegistry.isActive(key),
      setDirty(value) {
        session.dirty = value;
      },
      guard: () => false,
      download: () => false,
      copy(text) {
        copies.push(text);
        return true;
      },
    };
    const session = { id, ctx };
    session.view = mount(ctx);
    await run({
      session,
      copies,
      get: (q) => document.querySelector(q),
      cancel: () => controller.abort(),
    });
    if (errors.length) throw new AggregateError(errors, "工作台视图事件异常");
  } finally {
    controller.abort();
    frame?.clearToast();
    w.close();
    for (const [key, value] of restore) {
      if (value) Object.defineProperty(globalThis, key, value);
      else delete globalThis[key];
    }
  }
}
