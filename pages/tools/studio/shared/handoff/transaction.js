// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, LIMITS } from "../limits.js";
import { check, integer, safeCode, selectionSlot } from "./protocol.js";
import { summarize, verifyPixels } from "./slice.js";

const notices = Object.freeze({
  "selection-too-large": "toolSelectionTooLarge",
  "empty-selection": "toolEmptySelection",
  "selection-manual": "studioHandoffManual",
  "selection-unavailable": "studioHandoffStorage",
});
export const selectionNoticeKey = (notice) =>
  Object.hasOwn(notices, notice) ? notices[notice] : null;

export function validateLaunch(params) {
  const toolId = params.get("tool") ?? (params.size === 0 ? "json.format" : null);
  const source = params.get("source") ?? "action";
  const descriptor = globalThis.BrowserToolboxToolRegistry?.get(toolId);
  // 旧编解码器允许空选区提示与领取回执并存。提示不提供正文，也不授予领取权。
  const codecNotice = toolId === "codec.transform" && source === "selection" &&
    params.get("notice") === "empty-selection" && Boolean(params.get("inputToken"));
  if (params.has("notice") && params.has("inputToken") && !codecNotice) {
    return { ok: false, code: "PERMISSION_DENIED" };
  }
  if (!globalThis.BrowserToolboxToolRegistry?.isActive(toolId)) {
    return { ok: false, code: "UNSUPPORTED_TYPE" };
  }
  if (descriptor && toolId === "page.markdown" && source === "fullTextDraft" && params.size === 2) {
    return { ok: true, toolId, source, slot: "input" };
  }
  const keys = ["tool", "source", "inputToken", "notice"];
  if (
    !descriptor || [...params.keys()].some((key) =>
      !keys.includes(key) ||
      params.getAll(key).length !== 1
    ) ||
    (source === "settings"
      ? !descriptor.surfaces.settings
      : !descriptor.allowedSources.includes(source))
  ) {
    return { ok: false, code: "UNSUPPORTED_TYPE" };
  }
  if (
    params.get("notice") === "tools-disabled" && source === "selection" && !params.has("inputToken")
  ) {
    return { ok: false, code: "TOOLS_DISABLED" };
  }
  // 地址只决定打开哪个界面。票据存在与否、目标身份及授权留给后台判断。
  if (
    (params.has("inputToken") || params.has("notice")) &&
    (source !== "selection" || toolId === "page.markdown" || descriptor.inputMode === "none" ||
      !descriptor.surfaces.contextMenu ||
      params.has("notice") && !selectionNoticeKey(params.get("notice")))
  ) {
    return { ok: false, code: "PERMISSION_DENIED" };
  }
  return { ok: true, toolId, source, slot: selectionSlot(toolId) };
}

export async function toolStatus(toolId) {
  try {
    const reply = await globalThis.chrome.runtime.sendMessage({
      handler: "browserToolbox.toolStatus",
      toolId,
    });
    return reply?.ok === true
      ? { ok: true }
      : { ok: false, code: safeCode(reply?.code, "PERMISSION_DENIED") };
  } catch (_) {
    return { ok: false, code: "DISCONNECTED" };
  }
}

export function lifetime(...signals) {
  const controller = new AbortController();
  const { signal } = controller;
  const expires = Date.now() + LIMITS.transferMs;
  const abort = (code) => controller.abort(diagnostic(code));
  const cancel = () => abort("CANCELLED");
  const timer = setTimeout(() => abort("TRANSFER_EXPIRED"), LIMITS.transferMs);
  const cleanup = new Set();
  const finish = () => {
    for (const release of cleanup) release();
    cleanup.clear();
    clearTimeout(timer);
    for (const other of signals) other?.removeEventListener("abort", cancel);
  };
  signal.addEventListener("abort", finish, { once: true });
  for (const other of signals) {
    if (other?.aborted) {
      cancel();
      break;
    }
    other?.addEventListener("abort", cancel, { once: true });
  }
  const active = () => {
    if (Date.now() >= expires) abort("TRANSFER_EXPIRED");
    if (signal.aborted) throw signal.reason;
  };
  function wait(task) {
    return new Promise((resolve, reject) => {
      const stopped = () => reject(signal.reason);
      if (signal.aborted) stopped();
      else signal.addEventListener("abort", stopped, { once: true });
      Promise.resolve(task).then(resolve, reject).finally(() =>
        signal.removeEventListener("abort", stopped)
      );
    });
  }
  return { signal, abort, finish, active, wait, onFinish: (release) => cleanup.add(release) };
}

// 只在设置变更后重新询问后台。主题等无关改动不取消，结束后迟到的应答不能撤销接管。
export function watchAccess(life, ...ids) {
  const storage = globalThis.chrome?.storage?.onChanged;
  if (!storage || life.signal.aborted) return;
  let finished = false;
  async function changed() {
    const statuses = await Promise.all(ids.map(toolStatus));
    const denied = statuses.find((item) => !item.ok);
    if (!finished && denied) life.abort(denied.code);
  }
  storage.addListener(changed);
  life.onFinish(() => {
    finished = true;
    storage.removeListener(changed);
  });
}

export function readState(endpoint, slot) {
  check(!endpoint.signal.aborted, "CANCELLED");
  const value = endpoint.getState(slot);
  check(integer(value?.revision) && integer(value.selectionRevision), "STALE_RESULT");
  const { revision, selectionRevision, dirty, occupied, position, title } = value;
  return {
    revision,
    selectionRevision,
    dirty: Boolean(dirty),
    occupied: Boolean(occupied),
    position: JSON.stringify(position),
    title: typeof title === "string" ? title.slice(0, 160) : "",
  };
}

function sourceSlot(endpoint) {
  const option = endpoint.sourceSlot;
  return (typeof option === "function" ? option() : option) ?? selectionSlot(endpoint.toolId);
}

export function captureSource(endpoint, life) {
  life.active();
  const slot = sourceSlot(endpoint);
  const state = readState(endpoint, slot);
  return {
    state,
    verify() {
      life.active();
      check(sourceSlot(endpoint) === slot, "SOURCE_CHANGED");
      const now = readState(endpoint, slot);
      check(now.revision === state.revision, "STALE_RESULT");
      check(
        now.selectionRevision === state.selectionRevision && now.position === state.position,
        "SELECTION_LOST",
      );
    },
  };
}

export function available(endpoint, local = false) {
  return !endpoint.signal.aborted && !endpoint.receiving && !endpoint.sending &&
    typeof endpoint.apply === "function" && endpoint.apply.constructor.name !== "AsyncFunction" &&
    (!endpoint.canReceive || endpoint.canReceive(local) === true);
}

export function captureTarget(endpoint, summary, transferId, life, expected, local = false) {
  life.active();
  check(available(endpoint, local), "TARGET_DIRTY");
  const { slot } = summary;
  const state = readState(endpoint, slot);
  if (expected) {
    check(
      state.revision === expected.revision &&
        state.selectionRevision === expected.selectionRevision &&
        state.position === expected.position && state.dirty === expected.dirty &&
        state.occupied === expected.occupied,
      "TARGET_CHANGED",
    );
  }
  endpoint.receiving = life;
  life.onFinish(() => {
    if (endpoint.receiving === life) endpoint.receiving = null;
  });
  let mode, slice, prepared;
  const options = () => ({
    mode,
    slot,
    transferId,
    targetRevision: state.revision,
    selectionRevision: state.selectionRevision,
    signal: life.signal,
    prepared,
  });
  const verify = () => {
    life.active();
    check(
      endpoint.receiving === life && (!endpoint.canReceive || endpoint.canReceive(local)),
      "TARGET_CHANGED",
    );
    const now = readState(endpoint, slot);
    check(
      now.revision === state.revision && now.selectionRevision === state.selectionRevision &&
        now.position === state.position && now.occupied === state.occupied &&
        now.dirty === state.dirty,
      "TARGET_CHANGED",
    );
  };
  return {
    verify,
    async inspect() {
      verify();
      if (!endpoint.inspect) check(!state.occupied && !state.dirty, "TARGET_DIRTY");
      const answer = endpoint.inspect
        ? await life.wait(endpoint.inspect({
          ...structuredClone(summary),
          transferId,
          signal: life.signal,
        }))
        : { mode: "replace" };
      verify();
      if (answer?.ok === false && answer.code === "NEW_INSTANCE") {
        throw Object.assign(diagnostic("NEW_INSTANCE"), { confirmed: true });
      }
      check(answer && answer.ok !== false, "CANCELLED");
      mode = answer.mode;
      check(
        !(endpoint.toolId === "markdown.edit" && (state.occupied || state.dirty) &&
          mode === "replace"),
        "TARGET_DIRTY",
      );
      check(
        ["replace", "append"].includes(mode) || endpoint.toolId === "markdown.edit" &&
            ["below", "cursor"].includes(mode),
        "TARGET_DIRTY",
      );
    },
    async prepare(input, authorize) {
      verify();
      check(mode && !slice);
      slice = input;
      if (slice.kind === "image") {
        await life.wait(verifyPixels(slice, { signal: life.signal, authorize }));
        verify();
      }
      const prepare = endpoint.prepare ?? endpoint.prepareInput;
      if (prepare) {
        const result = await life.wait(prepare(structuredClone(slice), options()));
        verify();
        check(result?.ok === true, safeCode(result?.code));
        prepared = result.prepared;
      }
    },
    // 此处不跨越异步边界。占用编号、检查落点、写入及落下回执在同一个调用栈。
    commit() {
      verify();
      check(slice && !endpoint.receipts.has(transferId), "RECEIPT_UNKNOWN");
      check(
        typeof endpoint.apply === "function" && endpoint.apply.constructor.name !== "AsyncFunction",
      );
      endpoint.remember(transferId, "RECEIPT_UNKNOWN");
      let result;
      try {
        result = endpoint.apply(slice, options());
      } catch (_) {
        throw diagnostic("RECEIPT_UNKNOWN");
      }
      if (result?.then) {
        Promise.resolve(result).catch(() => {});
        throw diagnostic("RECEIPT_UNKNOWN");
      }
      if (result !== true && result?.ok !== true) {
        const code = safeCode(result?.code, "TARGET_CHANGED");
        endpoint.remember(transferId, code);
        throw diagnostic(code);
      }
      endpoint.remember(transferId, "OK");
    },
  };
}

export async function localTransfer(source, target, slice, snapshot, life, transferId) {
  const summary = summarize(slice, target.toolId);
  const targetState = captureTarget(target, summary, transferId, life, undefined, true);
  async function authorize() {
    const results = await life.wait(
      Promise.all([toolStatus(source.toolId), toolStatus(target.toolId)]),
    );
    for (const result of results) check(result.ok, result.code);
    snapshot.verify();
    targetState.verify();
  }
  await authorize();
  await targetState.inspect();
  snapshot.verify();
  await authorize();
  await targetState.prepare(slice, authorize);
  await authorize();
  snapshot.verify();
  targetState.commit();
  return { ok: true, transferId };
}
