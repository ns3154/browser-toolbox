// SPDX-License-Identifier: GPL-3.0-or-later
// 公开嵌入的空文档在一次性组件授权完成前不可输入，也不接受网页传入的动作。
import * as messenger from "./ui_component_messenger.js";

const input = document.getElementById("keywords");
let initialized = false;
let revision = 0;

messenger.registerHandler(({ data }) => {
  if (data?.name === "mount" && !initialized) {
    const session = globalThis.BrowserToolboxUIAuthorization?.session;
    if (session?.component !== "highlightInput" || session.incognito !== false) return;
    initialized = true;
    document.documentElement.lang = data.language;
    document.title = data.label;
    input.setAttribute("aria-label", data.label);
    document.getElementById("hint").textContent = data.hint;
    input.maxLength = data.limit;
    input.disabled = false;
    input.hidden = false;
    messenger.postMessage({ name: "mounted" });
    return;
  }
  if (!initialized) return;
  if (data.name === "palette") {
    for (const token of ["surface", "text", "border", "accent", "danger"]) {
      input.style.setProperty("--" + token, data.colors[token]);
    }
    input.style.colorScheme = data.scheme;
  } else if (data.name === "focus") {
    input.focus({ preventScroll: true });
  } else if (data.name === "clear") {
    revision = data.revision;
    input.value = "";
    input.removeAttribute("aria-invalid");
  } else if (data.name === "invalid") {
    if (data.invalid) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }
});
input.addEventListener("input", (event) => {
  if (!initialized || !event.isTrusted) return;
  messenger.postMessage({ name: "changed", value: input.value, revision });
});
input.addEventListener("keydown", (event) => {
  if (!initialized || !event.isTrusted || event.isComposing || event.key !== "Escape") return;
  event.preventDefault();
  messenger.postMessage({ name: "dismiss" });
});
globalThis.addEventListener("pagehide", () => {
  initialized = false;
  input.value = "";
  input.hidden = input.disabled = true;
}, { once: true });
messenger.init();
