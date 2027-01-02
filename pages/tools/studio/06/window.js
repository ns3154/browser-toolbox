// SPDX-License-Identifier: GPL-3.0-or-later
// 固定行高仅用于长列表。保留可见行两端的缓冲，滚动时复用仍在窗口内的焦点节点。
export function windowRows(view, host, count, height, label, render) {
  const limit = 24;
  if (count <= limit) {
    for (let i = 0; i < count; i++) host.append(render(i));
    return;
  }
  view.classList.add("s06-virtual");
  view.tabIndex = 0;
  view.setAttribute("aria-label", label);
  host.classList.add("s06-window");
  host.style.setProperty("--s06-height", height + "px");
  host.style.height = count * height + "px";
  const mounted = new Map();
  function draw() {
    const start = Math.min(count - limit, Math.max(0, Math.floor(view.scrollTop / height) - 4));
    const end = start + limit;
    for (const [index, row] of mounted) {
      if (index >= start && index < end) continue;
      if (row.contains(document.activeElement)) view.focus({ preventScroll: true });
      row.remove();
      mounted.delete(index);
    }
    let next = null;
    for (let i = end - 1; i >= start; i--) {
      let row = mounted.get(i);
      if (!row) {
        row = render(i);
        row.dataset.index = String(i);
        row.style.top = i * height + "px";
        if (row.matches("tr")) row.setAttribute("aria-rowindex", String(i + 2));
        else {
          row.setAttribute("aria-posinset", String(i + 1));
          row.setAttribute("aria-setsize", String(count));
        }
        host.insertBefore(row, next);
        mounted.set(i, row);
      }
      next = row;
    }
  }
  view.onscroll = draw;
  view.onkeydown = (event) => {
    if (
      event.target.closest(".s06-virtual") !== view || event.altKey || event.metaKey ||
      event.ctrlKey
    ) return;
    const index = Number(
      event.target.closest("[data-index]")?.dataset.index ?? Math.floor(view.scrollTop / height),
    );
    const step = Math.max(1, Math.floor(view.clientHeight / height));
    const target = {
      ArrowUp: index - 1,
      ArrowDown: index + 1,
      PageUp: index - step,
      PageDown: index + step,
      Home: 0,
      End: count - 1,
    }[event.key];
    if (typeof target !== "number") return;
    event.preventDefault();
    const i = Math.max(0, Math.min(count - 1, target));
    view.scrollTop = i * height;
    draw();
    const row = mounted.get(i);
    (row.matches("button") ? row : row.querySelector("summary,button"))?.focus({
      preventScroll: true,
    });
  };
  draw();
}
