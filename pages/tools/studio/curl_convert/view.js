// SPDX-License-Identifier: GPL-3.0-or-later
import { highlight } from "../code_format/highlight.js";
import { LIMITS } from "../shared/limits.js";
export const languages = {
  javascript: "JavaScript Fetch",
  python: "Python requests",
  java: "Java HttpClient",
};
export function layout(ctx, actions) {
  const { node, button } = ctx, t = (key, v) => ctx.t("studio11" + key, v);
  const control = (id, key, run, options = {}) =>
    button(t(key), run, { id: "s11-" + id, small: true, ...options });
  const reveal = control("reveal", "Reveal", actions.reveal);
  const undo = control("undo", "Undo", () => actions.move(false), { variant: "ghost" });
  const redo = control("redo", "Redo", () => actions.move(true), { variant: "ghost" });
  ctx.localNote.textContent = t("Local");
  ctx.actions.append(reveal);
  const lang = ctx.segments(
    t("Language"),
    Object.entries(languages),
    "javascript",
    actions.language,
  );
  lang.element.id = "s11-language";
  const tag = node("span", "tag s11-tag");
  const wrap = control("wrap", "Wrap", () => {
    const on = ctx.board.classList.toggle("s11-wrap");
    wrap.setAttribute("aria-pressed", String(on));
  });
  wrap.setAttribute("aria-pressed", "false");
  ctx.toolbar.append(
    node("strong", "", t("Language")),
    lang.element,
    node("span", "s11-safe", "✓ " + t("Safe")),
    tag,
    wrap,
  );
  const left = node("div", "s11-left");
  const command = ctx.panel(t("Source"), {
    actions: [undo, redo, control("clear", "Clear", actions.clear, { variant: "ghost" })],
  });
  const source = node("textarea", "s11-source");
  source.id = "s11-source";
  source.autocomplete = "off";
  source.spellcheck = false;
  source.wrap = "off";
  source.setAttribute("autocapitalize", "off");
  source.setAttribute("aria-label", t("Source"));
  source.placeholder = t("Paste");
  const gutter = node("div", "s11-lines");
  gutter.setAttribute("aria-hidden", "true");
  const overlay = node("pre", "s11-overlay");
  overlay.setAttribute("aria-hidden", "true");
  const editor = node("div", "s11-editor");
  editor.append(overlay, source);
  command.body.classList.add("s11-command");
  command.body.append(gutter, editor);
  function scroll() {
    gutter.scrollTop = overlay.scrollTop = source.scrollTop;
    overlay.scrollLeft = source.scrollLeft;
  }
  source.addEventListener("scroll", scroll);
  function lines(hidden = false) {
    const text = source.value;
    const count = Math.min(LIMITS.previewLines, text.split("\n", LIMITS.previewLines).length);
    gutter.textContent = Array.from({ length: count }, (_, i) => i + 1).join("\n");
    const light = !hidden && text.length < 65536;
    source.classList.toggle("s11-highlight", light);
    overlay.replaceChildren();
    if (light) {
      for (const part of text.split(/(<REDACTED>|'[^']*'|^curl\b)/gm)) {
        if (part.startsWith("'")) {
          const span = node("span", "s11-string");
          for (const item of part.split(/(<REDACTED>)/g)) {
            span.append(
              item === "<REDACTED>" ? node("span", "s11-mask", "•".repeat(item.length)) : item,
            );
          }
          overlay.append(span);
        } else overlay.append(node("span", part === "curl" ? "s11-keyword" : "", part));
      }
    }
    scroll();
  }
  const method = node("input", "tag s11-method");
  method.dataset.field = "method";
  method.autocomplete = "off";
  method.spellcheck = false;
  method.setAttribute("aria-label", t("EditMethod"));
  method.title = t("EditMethod");
  method.addEventListener("focus", () => method.select());
  const methodOld = node("span", "s11-old");
  const fields = ctx.panel(t("Parsed"), { result: true, actions: [methodOld, method] });
  const foot = node("div", "s11-foot"), hint = node("span", "s11-hint");
  const reset = control("restore", "Restore", actions.reset, { small: false });
  const generate = control("generate", "Generate", actions.generate, {
    primary: true,
    small: false,
  });
  foot.append(hint, reset, generate);
  fields.element.append(foot);
  left.append(command.element, fields.element);
  const copy = control("copy", "Copy", actions.copy, { primary: true });
  const second = control("copy-pane", "Copy", actions.copy, { variant: "soft" });
  const send = control("send", "Send", actions.send, { variant: "soft" });
  send.hidden = !ctx.canHandoff("code.format");
  const result = ctx.panel(t("Example"), { result: true, actions: [copy, send] });
  const notes = node("div", "s11-notes");
  notes.setAttribute("role", "status");
  const output = node("pre", "s11-output");
  output.id = "s11-output";
  output.tabIndex = 0;
  output.setAttribute("aria-label", t("Example"));
  const numbers = node("div", "s11-lines");
  numbers.setAttribute("aria-hidden", "true");
  const code = node("div", "s11-code");
  code.append(numbers, output);
  output.addEventListener("scroll", () => numbers.scrollTop = output.scrollTop);
  result.body.append(notes, code);
  result.body.classList.add("s11-result");
  const bottom = node("div", "s11-foot s11-bottom");
  bottom.append(node("span", "s11-hint", t("Safe")), second);
  result.element.append(bottom);
  ctx.board.classList.add("s11-board");
  ctx.board.append(left, result.element);
  function display(slice) {
    const name = languages[lang.value];
    result.header.querySelector("h2").textContent = t("Title", { name });
    copy.textContent = t("CopyName", { name: name.split(" ").at(-1) });
    second.textContent = copy.textContent;
    copy.disabled = second.disabled = send.disabled = !slice;
    const text = slice?.text || "";
    numbers.textContent = text
      ? Array.from({
        length: Math.min(LIMITS.previewLines, text.split("\n", LIMITS.previewLines).length),
      }, (_, i) => i + 1).join("\n")
      : "";
    output.replaceChildren();
    if (text.length > 65536) output.textContent = text;
    else {
      for (const token of highlight(text, lang.value)) {
        output.append(
          ["string", "keyword", "function", "class"].includes(token.type)
            ? node("span", "s11-" + token.type, token.text)
            : token.text,
        );
      }
    }
  }
  return {
    t,
    source,
    lines,
    fields,
    tag,
    method,
    methodOld,
    hint,
    notes,
    reveal,
    undo,
    redo,
    reset,
    generate,
    send,
    display,
    lang,
  };
}
