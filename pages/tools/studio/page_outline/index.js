// SPDX-License-Identifier: GPL-3.0-or-later
import { createPageSource } from "../shared/page/page_source.js";

export function mount(ctx) {
  return launchOutline(ctx, createPageSource({ toolId: "page.outline", signal: ctx.signal }));
}

export function launchOutline(ctx, page) {
  const t = (k) => ctx.t("studio17" + k);
  const card = ctx.node("section", "s17-start");
  const open = ctx.button(t("Open"), start, { primary: true });
  open.dataset.s17 = "open";
  const cancel = ctx.button(t("Cancel"), stop);
  cancel.hidden = true;
  card.append(ctx.node("p", "", t("Intro")), open, cancel);
  ctx.board.append(card);
  let active, revision = 0, disposed = false;
  function stop() {
    active?.abort();
    active = null;
    cancel.hidden = true;
    open.disabled = false;
    if (!disposed && ctx.isCurrent()) ctx.status(page.message({ code: "CANCELLED" }));
  }
  async function start() {
    if (disposed || active || !ctx.isCurrent()) return;
    const job = active = new AbortController();
    const valid = () => active === job && !job.signal.aborted && !disposed && ctx.isCurrent();
    open.disabled = true;
    cancel.hidden = false;
    ctx.status(t("Waiting"));
    try {
      const result = await page.request({ scope: "outline", signal: job.signal, valid });
      if (!valid()) return;
      cancel.hidden = true;
      const data = result.snapshot, first = data?.blocks?.[0];
      // 章节权限只由 P 的本次事务授予，不从快照标题或相同内容推断。
      if (
        result.scope !== "chapter" || result.fullPage !== false || !result.sourceId ||
        !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now() ||
        data?.scope !== "selection" || first?.kind !== "heading" || first.id !== result.blockId ||
        data.blocks.slice(1).some((b) => b.kind === "heading" && b.level <= first.level) ||
        !data.assets?.every((a) => a.access === "blocked")
      ) throw { code: "SOURCE_CHANGED" };
      if (!ctx.canHandoff("page.read")) return ctx.status(t("Unavailable"), { warning: true });
      revision++;
      const sent = await page.withChapter(result, () => {
        if (!valid() || result.expiresAt <= Date.now()) throw { code: "TRANSFER_EXPIRED" };
        return ctx.handoff("page.read", { kind: "snapshot", data });
      });
      if (valid() && !sent?.ok) {
        ctx.status(page.message(sent), { error: sent?.code !== "CANCELLED" });
      }
    } catch (e) {
      if (valid()) ctx.status(page.message(e), { error: e?.code !== "CANCELLED" });
    } finally {
      if (active === job) {
        active = null;
        cancel.hidden = true;
        open.disabled = false;
      }
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    page.dispose();
    card.remove();
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  return {
    get revision() {
      return revision;
    },
    get selectionRevision() {
      return revision;
    },
    acceptInput: () => false,
    inspectInput: () => ({
      dirty: false,
      occupied: false,
      revision,
      selectionRevision: revision,
      modes: [],
    }),
    suspend: stop,
    resume() {
      ctx.status(t("Intro"));
    },
    dispose,
  };
}
