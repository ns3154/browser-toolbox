// SPDX-License-Identifier: GPL-3.0-or-later
import { choose, inspectTransfer, label, toolName, transferLabel } from "./dialogs.js";
import { activeTool } from "./directory.js";
import { button, t } from "./ui.js";
import { lifetime, watchAccess } from "./handoff/transaction.js";
import { assertInputBudget, diagnostic } from "./limits.js";

export function stateOf(session, slot) {
  const { view, ctx } = session;
  const info = view?.inspectInput?.(slot) ?? {};
  const version = ctx.revision();
  return {
    ...info,
    revision: info.revision ?? view?.revision ?? view?.interactionRevision ??
      view?.input?.interactionRevision ?? version.input + version.options,
    selectionRevision: info.selectionRevision ?? view?.selectionRevision ?? version.selection,
    dirty: Boolean(info.dirty ?? view?.dirty ?? session.dirty),
    occupied: Boolean(info.occupied ?? info.dirty ?? view?.dirty ?? session.dirty),
    position: structuredClone(info.position ?? [info.start, info.end, info.line, info.column]),
  };
}

function requireVersion(session, options) {
  const state = stateOf(session, options.slot);
  if (
    options.signal.aborted || session.ctx.signal.aborted || !session.ctx.isCurrent() ||
    state.revision !== options.targetRevision ||
    state.selectionRevision !== options.selectionRevision
  ) {
    throw diagnostic("TARGET_CHANGED");
  }
}

export async function prepare(session, slice, options) {
  requireVersion(session, options);
  if (typeof slice.text === "string") assertInputBudget(session.id, slice.text);
  const prepared = await session.view.prepareInput?.(slice, options);
  requireVersion(session, options);
  if (prepared === false || prepared?.ok === false) {
    return { ok: false, code: prepared?.code ?? "UNSUPPORTED_TYPE" };
  }
  return { ok: true, prepared };
}

export function apply(session, slice, options) {
  try {
    requireVersion(session, options);
  } catch (error) {
    return { ok: false, code: error.code };
  }
  return session.view.acceptInput?.(slice, options) ?? false;
}

export async function receiveSelection(session, slot, consume, acknowledge) {
  const { ctx } = session;
  const before = stateOf(session, slot);
  const options = {
    slot,
    signal: ctx.signal,
    transferId: crypto.randomUUID(),
    mode: "replace",
    targetRevision: before.revision,
    selectionRevision: before.selectionRevision,
  };
  const input = await consume();
  if (!ctx.isCurrent()) return;
  if (
    !input || input.toolId !== session.id || input.source && input.source !== "selection" ||
    typeof input.input !== "string" || !input.input
  ) {
    ctx.status(t("toolTokenInvalid"), { error: true });
    return;
  }
  if (before.dirty || before.occupied || session.view.input?.pendingFile) {
    throw diagnostic("TARGET_CHANGED");
  }
  const slice = { sourceTool: "selection", kind: "text", text: input.input, slot };
  const unchanged = () => {
    verify(session, slot, before, false);
    if (session.view.input?.pendingFile) throw diagnostic("TARGET_CHANGED");
  };
  unchanged();
  const life = lifetime(ctx.signal);
  watchAccess(life, session.id);
  options.signal = life.signal;
  try {
    const result = await life.wait(prepare(session, slice, options));
    life.active();
    unchanged();
    if (!result.ok) throw diagnostic(result.code);
    const applied = apply(session, slice, { ...options, prepared: result.prepared });
    if (applied !== true && !applied?.ok) throw diagnostic(applied?.code ?? "TARGET_CHANGED");
  } catch (error) {
    life.abort(error.code ?? "CANCELLED");
    throw error;
  } finally {
    life.finish();
  }
  await acknowledge();
}

function display(target, id, remote) {
  return [
    label(remote ? "OtherTab" : "ThisTab"),
    target.title || toolName(id),
    target.dirty ? label("Dirty") : "",
  ].filter(Boolean).join(" · ");
}

// 改换目标栏位后重新列举，旧列表的版本和迟到应答不得用于新栏位。
async function destination(source, id, slice, sessions, api, signal) {
  let slot = slice.slot;
  for (;;) {
    const statuses = await Promise.all([api.toolStatus(source.id), api.toolStatus(id)]);
    for (const status of statuses) if (!status.ok) throw diagnostic(status.code);
    if (signal.aborted) throw diagnostic("CANCELLED");
    const local = sessions.filter((item) =>
      item.id === id && item.port?.toolId === id && item.port.canReceive()
    ).map((item) => ({
      item,
      state: stateOf(item, slot),
    }));
    const remote = slice.kind === "image" ? [] : await source.port.list(id, { slot, signal });
    const options = [{ value: { slot }, text: label("New"), primary: true, destination: "new" }];
    for (const { item, state } of local) {
      options.push({
        value: { slot, item, state },
        text: display(state, id, false),
        destination: "local",
      });
    }
    for (const entry of remote) {
      options.push({
        value: { slot, entry },
        text: display(entry, id, true),
        destination: "remote",
      });
    }
    const choice = await choose({
      signal,
      title: label("Destination"),
      message: transferLabel({ ...slice, slot, targetTool: id }),
      options,
      content(body, finish) {
        if (api.selectionSlot(id) === "A") {
          body.append(
            button(label("ChangeSide", { side: slot === "A" ? "B" : "A" }), () => finish("switch")),
          );
        }
      },
    });
    if (choice !== "switch") return choice;
    slot = slot === "A" ? "B" : "A";
  }
}

function verify(session, slot, before, source) {
  const now = stateOf(session, slot);
  if (
    before.revision !== now.revision || before.occupied !== now.occupied ||
    before.dirty !== now.dirty
  ) {
    throw diagnostic(source ? "SOURCE_CHANGED" : "TARGET_CHANGED");
  }
  if (
    now.selectionRevision !== before.selectionRevision ||
    JSON.stringify(now.position) !== JSON.stringify(before.position)
  ) {
    throw diagnostic(source ? "SELECTION_LOST" : "TARGET_CHANGED");
  }
}

export async function send(host, source, id, input, options = {}) {
  const { api } = host;
  const life = lifetime(source.ctx.signal);
  const { signal } = life;
  const stop = () => life.abort("CANCELLED");
  watchAccess(life, source.id, id);
  source.stop = stop;
  source.slot = options.sourceSlot;
  let created;
  try {
    const from = source.sourceSlot();
    const snapshot = stateOf(source, from);
    const slice = api.prepareTransfer(source.id, id, {
      sourceRevision: snapshot.revision,
      selectionRevision: snapshot.selectionRevision,
      ...input,
      slot: options.slot ?? input.slot ?? api.selectionSlot(id),
    });
    const check = () => {
      if (signal.aborted) throw diagnostic("CANCELLED");
      if (
        source.sourceSlot() !== from || slice.sourceRevision !== snapshot.revision ||
        slice.selectionRevision !== snapshot.selectionRevision
      ) throw diagnostic("SOURCE_CHANGED");
      verify(source, from, snapshot, true);
    };
    check();
    const choice = await life.wait(destination(source, id, slice, host.sessions, api, signal));
    life.active();
    if (!choice) throw diagnostic("CANCELLED");
    slice.slot = choice.slot;
    const deliver = async (target) => {
      check();
      const result = await source.port.send(id, slice, { target, signal });
      if (result.code === "RECEIPT_UNKNOWN" && result.transferId) {
        const receipt = await source.port.query(result.transferId).catch(() => null);
        if (receipt?.ok && receipt.code === "OK") {
          return { ok: true, transferId: result.transferId };
        }
      }
      return result;
    };
    const fresh = async () => {
      check();
      created = await host.open(id, true, { protectedTarget: choice.item, signal });
      return await deliver(created.port);
    };
    check();
    let result;
    if (choice.item) {
      if (!host.sessions.includes(choice.item) || !choice.item.port.canReceive()) {
        throw diagnostic("TARGET_CHANGED");
      }
      verify(choice.item, slice.slot, choice.state, false);
      host.activate(choice.item);
      verify(choice.item, slice.slot, choice.state, false);
      result = await deliver(choice.item.port);
    } else if (choice.entry) {
      const cancel = button(t("cancel"), stop, { small: true, variant: "soft" });
      cancel.dataset.cancelTransfer = "";
      source.ctx.navigation.append(cancel);
      try {
        result = await deliver(choice.entry);
      } finally {
        cancel.remove();
      }
    } else result = await fresh();
    // 只有接收人明确确认另开，才会在新实例重新授权。普通失败和未知回执绝不重投。
    if (result.code === "NEW_INSTANCE" && !created) {
      host.activate(source);
      result = await fresh();
    }
    if (!result.ok) throw Object.assign(diagnostic(result.code), { transferId: result.transferId });
    return result;
  } catch (error) {
    if (!source.ctx.signal.aborted) host.activate(source);
    if (
      created && error.code !== "RECEIPT_UNKNOWN" && !host.dirty(created) &&
      !stateOf(created, api.selectionSlot(id)).occupied
    ) host.close(created);
    return { ok: false, code: error.code ?? "DISCONNECTED", transferId: error.transferId };
  } finally {
    life.finish();
    source.stop = source.slot = null;
  }
}

export function register(host, session) {
  const { api } = host;
  const { ctx, id, view } = session;
  session.sourceSlot = () => session.slot ?? view.sourceSlot ?? api.selectionSlot(id);
  session.port = api.createHandoff({
    toolId: id,
    signal: ctx.signal,
    sourceSlot: session.sourceSlot,
    getState: (slot) => stateOf(session, slot),
    canReceive: (local) =>
      activeTool(id) && typeof view.acceptInput === "function" &&
      view.acceptInput.constructor.name !== "AsyncFunction" && !view.busy &&
      !view.input?.pendingFile &&
      !session.stop && (local || !host.busy) && !document.querySelector("dialog[open]"),
    async inspect(summary) {
      if (
        !activeTool(summary.sourceTool) || !activeTool(id) || !view.acceptInput || session.stop ||
        document.querySelector("dialog[open]")
      ) return false;
      const prior = host.active;
      if (prior !== session && host.busy) return false;
      if (prior !== session) {
        host.activate(session);
        // 对方在确认或准备期间取消、超时、断线，返回本页原实例。
        summary.signal.addEventListener("abort", () => {
          if (host.active === session) host.activate(prior);
        }, { once: true });
      }
      const state = stateOf(session, summary.slot);
      const answer = await inspectTransfer(
        summary,
        state,
        view.download ? () => view.download(summary.slot) : null,
      );
      if ((!answer || answer.ok === false) && prior !== session && host.active === session) {
        host.activate(prior);
      }
      return answer;
    },
    prepare: (slice, options) => prepare(session, slice, options),
    apply: typeof view.acceptInput === "function"
      ? (slice, options) => apply(session, slice, options)
      : undefined,
  });
}
