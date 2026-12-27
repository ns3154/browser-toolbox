// SPDX-License-Identifier: GPL-3.0-or-later
import { assertSize, labelAction, node, segments, t } from "./workbench_view.js";
import { mountMatrix } from "./time_matrix.js";
import { dayDifference, mountZonePicker, offsetAt } from "./time_zones.js";

const time = globalThis.BrowserToolboxTimeTool;
const resultKeys = {
  local: "toolTimeLocal",
  zone: "toolTimeTarget",
  iso: "toolTimeIsoUtc",
  seconds: "toolTimeUnixSeconds",
  milliseconds: "toolTimeUnixMillis",
  filetime: "toolTimeFiletime",
};
const recognized = {
  seconds: "toolTimeParsedSeconds",
  milliseconds: "toolTimeParsedMillis",
  filetime: "toolTimeParsedFiletime",
  iso: "toolTimeParsedIso",
  local: "toolTimeParsedLocal",
};

function mountClock(toolbar, copy, signal) {
  const readouts = [
    ["local", "toolTimeNow", (ms) => time.formatLocalDate(ms, false)],
    ["seconds", "toolTimeUnixSeconds", (ms) => String(Math.floor(ms / 1000))],
    ["milliseconds", "toolTimeUnixMillis", String],
  ].map(([unit, key, format]) => {
    const button = node("button", "tc-tick");
    button.type = "button";
    const label = node("span", "", t(key));
    const value = node("span", "tc-tick-value");
    value.id = "time-current-" + unit + "-value";
    button.id = "time-current-" + unit;
    label.id = button.id + "-label";
    // 数值按钮保留纯值 textContent；整个标签和值共享同一点击区域。
    const sample = node("div", "tc-sample");
    button.setAttribute("aria-labelledby", label.id + " " + value.id);
    button.append(value);
    sample.append(label, button);
    sample.addEventListener("click", () => copy(value.textContent, sample));
    toolbar.append(sample);
    return { value, format };
  });
  function tick() {
    const now = Date.now();
    for (const { value, format } of readouts) value.textContent = format(now);
  }
  const toggle = node("button", "tc-pause");
  toggle.id = "time-current-toggle";
  toggle.type = "button";
  toggle.setAttribute("aria-pressed", "false");
  labelAction(toggle, "toolTimePause", "pause");
  toolbar.append(toggle);
  tick();
  let timer = setInterval(tick, 100);
  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  toggle.addEventListener("click", () => {
    if (signal?.aborted) return;
    const paused = timer !== null;
    if (paused) {
      clearInterval(timer);
      timer = null;
    } else {
      tick();
      timer = setInterval(tick, 100);
    }
    toggle.setAttribute("aria-pressed", String(paused));
    labelAction(toggle, paused ? "toolTimeResume" : "toolTimePause", paused ? "play" : "pause");
  });
}

function shiftedInput(parsed, hours, auto) {
  const next = parsed.milliseconds + hours * 3600000;
  let text;
  switch (parsed.kind) {
    case "seconds":
    case "milliseconds":
    case "filetime": {
      const ticks = BigInt(parsed.filetime) + BigInt(hours) * 36000000000n;
      text = parsed.kind === "filetime" ? String(ticks) : time.formatUnixTimestamp(ticks, parsed.kind);
      break;
    }
    case "iso": {
      // 加减整小时不会改变最后四位刻度。负 FILETIME 的余数也要落在同一毫秒内。
      const ticks = (BigInt(parsed.filetime) % 10000n + 10000n) % 10000n;
      const fraction = String(ticks).padStart(4, "0").replace(/0+$/, "");
      return new Date(next).toISOString().replace("Z", fraction + "Z");
    }
    case "local": {
      const wall = time.formatLocalDate(next, next % 1000 !== 0);
      // 夏令时回拨会让同一个墙钟时间出现两次。只有在本地串丢失这一小时的信息时才加时区。
      try {
        if (time.parseInput(wall).milliseconds === next) return wall;
      } catch {
        // 跨出四位年份时仍有可表示的瞬间，交给调用方选择可解析的单位。
      }
      return new Date(next).toISOString();
    }
  }
  if (!auto) return text;
  const width = { seconds: 10, milliseconds: 13, filetime: 14 }[parsed.kind];
  return (text.startsWith("-") ? "-" : "") + text.replace(/^-/, "").padStart(width, "0");
}

export function mountTime(ctx) {
  const { board, toolbar } = ctx;
  const page = board.closest("main");
  page.classList.add("time-page");
  const nav = page.querySelector("nav");
  const actions = page.querySelector(".workbench-header-actions");
  nav.append(actions.firstElementChild);
  actions.replaceWith(toolbar);
  toolbar.className = "tc-reference";
  toolbar.setAttribute("role", "group");
  toolbar.setAttribute("aria-label", t("toolTimeReference"));
  const status = ctx.footer.querySelector("#tool-status");
  const template = document.querySelector("#time-workspace-template").content.cloneNode(true);
  globalThis.BrowserToolboxI18n.apply(template);
  board.replaceChildren(template);
  const input = board.querySelector("#time-input");
  const dock = input.closest(".tc-dock");
  dock.append(status);

  const feedback = new WeakMap();
  const feedbackTimers = new Set();
  ctx.signal?.addEventListener("abort", () => {
    for (const timer of feedbackTimers) clearTimeout(timer);
    feedbackTimers.clear();
  }, { once: true });
  async function copy(text, element) {
    if (!await ctx.copy(text)) return;
    if (ctx.signal?.aborted) return;
    const previous = feedback.get(element);
    clearTimeout(previous);
    feedbackTimers.delete(previous);
    element.classList.add("is-copied");
    const timer = setTimeout(() => {
      feedbackTimers.delete(timer);
      element.classList.remove("is-copied");
    }, 1100);
    feedbackTimers.add(timer);
    feedback.set(element, timer);
  }
  mountClock(toolbar, copy, ctx.signal);
  const parseModes = segments(
    "time-parse",
    t("toolTimeParseMode"),
    [
      ["auto", t("toolTimeAuto")],
      ["seconds", t("toolTimeUnixSeconds")],
      ["milliseconds", t("toolTimeUnixMillis")],
      ["filetime", "FILETIME"],
    ],
    "auto",
    refresh,
  );
  dock.append(parseModes.element);
  parseModes.element.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const choices = [...parseModes.buttons.values()];
    const i = choices.indexOf(event.target);
    const next =
      choices[(i + (event.key === "ArrowLeft" ? -1 : 1) + choices.length) % choices.length];
    next.focus();
    next.click();
  });

  const locale = document.documentElement.lang;
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const dates = new Map();
  function fullDate(ms, zone) {
    if (!dates.has(zone)) {
      dates.set(zone, new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "full" }));
    }
    return dates.get(zone).format(ms);
  }
  const unit = (unit, options) =>
    new Intl.NumberFormat(locale, { style: "unit", unit, ...options });
  const days = unit("day", { signDisplay: "always" });
  const hours = unit("hour", { unitDisplay: "long" });
  const minutes = unit("minute", { unitDisplay: "long" });
  const dayLabel = (delta) => delta ? days.format(delta) : "";
  function relative(deltaSeconds) {
    const count = Math.round(Math.abs(deltaSeconds) / 60);
    if (!count) return t("toolTimeSameOffset");
    const parts = [];
    if (count >= 60) parts.push(hours.format(Math.floor(count / 60)));
    if (count % 60) parts.push(minutes.format(count % 60));
    return t(deltaSeconds > 0 ? "toolTimeAhead" : "toolTimeBehind", { offset: parts.join(" ") });
  }

  let parsed;
  let values = {};
  const cards = [...board.querySelectorAll(".tc-card")];
  const picker = mountZonePicker(cards[1], refresh, () => parsed?.milliseconds ?? Date.now(), ctx.signal);
  for (const card of cards) {
    card.querySelector(".tc-major").addEventListener(
      "click",
      () => copy(values[card.dataset.timeResult], card),
    );
  }
  const ledger = board.querySelector(".tc-ledger");
  for (
    const [id, detail] of [["iso", "UTC"], ["seconds", t("toolTimeSecondsEpoch")], [
      "milliseconds",
      t("toolTimeMillisEpoch"),
    ], ["filetime", t("toolTimeFiletimeHint")]]
  ) {
    const button = node("button", "tc-entry");
    button.type = "button";
    button.dataset.timeResult = id;
    const label = node("span", "tc-entry-label", id === "iso" ? "ISO 8601" : t(resultKeys[id]));
    label.append(" ", node("small", "", detail));
    button.append(label, node("code"));
    button.addEventListener("click", () => copy(values[id], button));
    ledger.append(button);
  }
  const copyAll = board.querySelector("#tool-copy");
  copyAll.addEventListener("click", () => {
    const lines = Object.entries(resultKeys).map(([id, key]) => t(key) + "\t" + values[id]);
    copy(lines.join("\n"), copyAll);
  });

  // 只记录用户对原文的操作。即使原文已空，主动清空也应阻止迟到的选区回填。
  let interactionRevision = 0;
  function onLocalEdit() {
    interactionRevision++;
    refresh();
  }

  function shift(hours) {
    if (!parsed) return;
    const auto = parseModes.value === "auto";
    let text = shiftedInput(parsed, hours, auto);
    if ((parsed.kind === "iso" || parsed.kind === "local") && /^[+-]\d{6}-/.test(text)) {
      // 日期输入限四位年份；越界时继续保存实际瞬间，使用显式毫秒单位。
      parseModes.set("milliseconds");
      text = shiftedInput({ ...parsed, kind: "milliseconds" }, hours, false);
    }
    // 超过十位的秒或十三位的毫秒只能靠显式单位消歧，继续按原单位拨时。
    if (
      auto && ["seconds", "milliseconds"].includes(parsed.kind) &&
      text.replace(/^-/, "").length > (parsed.kind === "seconds" ? 10 : 13)
    ) {
      parseModes.set(parsed.kind);
    }
    input.value = text;
    onLocalEdit();
  }
  const renderMatrix = mountMatrix(board.querySelector("#time-world"), copy, shift, dayLabel, ctx.signal);

  function refresh() {
    parsed = undefined;
    let error;
    try {
      assertSize(ctx, input.value);
      if (input.value.trim()) parsed = time.parseInput(input.value, parseModes.value);
    } catch (issue) {
      error = t(issue.messageKey || "toolTimeInvalidInput");
    }
    ctx.status(error || (parsed ? t(recognized[parsed.kind]) : t("toolTimeWaiting")), {
      error: Boolean(error),
    });
    input.setAttribute("aria-invalid", String(Boolean(error)));
    const ms = parsed?.milliseconds;
    const zone = picker.value;
    values = parsed
      ? {
        local: time.formatLocalDate(ms),
        zone: time.formatTimeZone(ms, zone),
        iso: new Date(ms).toISOString(),
        seconds: String(Math.floor(ms / 1000)),
        milliseconds: String(ms),
        filetime: parsed.filetime,
      }
      : {};
    const local = offsetAt(ms ?? Date.now(), localZone);
    const target = parsed && offsetAt(ms, zone);
    for (const card of cards) {
      const id = card.dataset.timeResult;
      const value = values[id];
      const clock = value?.split(" ")[1];
      card.querySelector("code").textContent = value || "—";
      const button = card.querySelector(".tc-major");
      button.disabled = !parsed;
      button.setAttribute(
        "aria-label",
        [t("toolCodecCopyShort"), t(resultKeys[id]), value].filter(Boolean).join(" · "),
      );
      card.querySelector(".tc-hms").textContent = clock?.slice(0, 8) || "--:--:--";
      card.querySelector(".tc-date").textContent = parsed
        ? fullDate(ms, id === "local" ? localZone : zone)
        : "—";
    }
    cards[0].querySelector(".tc-major small").textContent = values.local?.slice(-4) || ".---";
    cards[0].querySelector(".tc-zone-id").textContent = localZone + " · " + local.label;
    cards[1].querySelector(".tc-relative").textContent = target
      ? target.label + " · " + relative(target.seconds - local.seconds)
      : "";
    const badge = cards[1].querySelector(".tc-shift");
    badge.textContent = target ? dayLabel(dayDifference(ms, target, local)) : "";
    badge.hidden = !badge.textContent;
    copyAll.disabled = !parsed;
    for (const button of ledger.children) {
      button.querySelector("code").textContent = values[button.dataset.timeResult] || "—";
      button.disabled = !parsed;
    }
    renderMatrix(parsed, zone, local);
  }
  function set(value) {
    input.value = value;
    input.setSelectionRange(value.length, value.length);
  }
  input.addEventListener("input", onLocalEdit);
  board.querySelector("#time-fill-now").addEventListener("click", () => {
    parseModes.set("auto");
    set(String(Date.now()));
    onLocalEdit();
  });
  board.querySelector("#time-clear").addEventListener("click", () => {
    set("");
    onLocalEdit();
    input.focus();
  });
  set(ctx.params.has("inputToken") || ctx.params.has("notice") ? "" : String(Date.now()));
  input.focus({ preventScroll: true });
  return {
    input: { set },
    refresh,
    get interactionRevision() {
      return interactionRevision;
    },
  };
}
