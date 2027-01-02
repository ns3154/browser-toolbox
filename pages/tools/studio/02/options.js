// SPDX-License-Identifier: GPL-3.0-or-later
// 仅比较同一个简单 Java 方法的形参，不把方法调用、复杂泛型或注释中的逗号当参数。
export function addedParameter(before, after) {
  function signature(text) {
    const head = text.slice(0, 2048).replace(/^(?:\s|\/\/[^\n]*\n)+/, "");
    const match =
      /^(?:(?:public|protected|private|final|static)\s+)*([\w$]+)\s+([\w$]+)\s*\(([^()]*)\)\s*\{/
        .exec(head);
    if (!match) return;
    const params = match[3].trim()
      ? match[3].split(",").map((part) => part.trim().split(/\s+/))
      : [];
    if (
      !params.every((pair) =>
        pair.length === 2 && pair.every((word) => /^[a-zA-Z_$][\w$]*$/.test(word))
      )
    ) return;
    return { method: match[1] + " " + match[2], params: params.map((pair) => pair.join(" ")) };
  }
  const a = signature(before), b = signature(after);
  if (!a || !b || a.method !== b.method || b.params.length !== a.params.length + 1) return;
  const i = b.params.findIndex((param, index) => param !== a.params[index]);
  if (!a.params.slice(i).every((param, index) => param === b.params[i + index + 1])) return;
  const name = b.params[i].split(" ")[1];
  if (!a.params.some((param) => param.endsWith(" " + name))) return name;
}

export function indentPicker(ctx, select) {
  const label = select.getAttribute("aria-label");
  const box = ctx.node("div", "s02-picker");
  const menu = ctx.node("div", "s02-menu");
  menu.id = "s02-indent-menu";
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", label);
  const trigger = ctx.button("", () => menu.hidden ? open() : close(), { id: "s02-indent-button" });
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-controls", menu.id);
  select.hidden = true;
  box.append(select, trigger, menu);
  for (const option of select.options) {
    const item = ctx.button(option.textContent, () => {
      if (select.value !== option.value) {
        select.value = option.value;
        select.dispatchEvent(
          new select.ownerDocument.defaultView.Event("change", { bubbles: true }),
        );
      }
      close();
      trigger.focus();
    }, { small: true });
    item.setAttribute("role", "option");
    item.tabIndex = -1;
    item.dataset.value = option.value;
    menu.append(item);
  }
  function sync() {
    const current = select.selectedOptions[0].textContent;
    trigger.textContent = current + " ▾";
    trigger.setAttribute("aria-label", label + " " + current);
    for (const item of menu.children) {
      item.setAttribute("aria-selected", String(item.dataset.value === select.value));
    }
  }
  function open() {
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    menu.children[select.selectedIndex].focus();
  }
  function close() {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !menu.hidden) {
      e.preventDefault();
      e.stopPropagation();
      close();
      trigger.focus();
    } else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      if (menu.hidden) return open();
      const n = menu.children.length;
      const i = Array.from(menu.children).indexOf(e.target);
      menu.children[
        e.key === "Home"
          ? 0
          : e.key === "End"
          ? n - 1
          : (i + n + (e.key === "ArrowUp" ? -1 : 1)) % n
      ].focus();
    }
  });
  box.addEventListener("focusout", (e) => {
    if (!box.contains(e.relatedTarget)) close();
  });
  ctx.root.addEventListener("pointerdown", (e) => {
    if (!box.contains(e.target)) close();
  });
  select.addEventListener("change", sync);
  close();
  sync();
  return box;
}
