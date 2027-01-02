// SPDX-License-Identifier: GPL-3.0-or-later
import { imagePoint, pixelRect, selectionKey } from "../shared/image/index.js";
export function selectionControls(
  { node, btn, t, ctx, picture, fields, size, mode, locked, apply, refresh },
) {
  const marker = node("div", "s18-marker");
  picture.append(marker);
  const inputs = {};
  let selection = null, start = null, direction = {};
  const text = node("input", "s18-text");
  text.maxLength = 256;
  text.placeholder = t("TextHint");
  text.setAttribute("aria-label", t("Text"));
  text.oninput = () => {
    ctx.changed("selection");
    refresh();
  };
  const group = node("div", "s18-coordinates");
  const names = ["x", "y", "width", "height"];
  for (const name of names) {
    const label = node("label", "", t(name));
    const input = inputs[name] = node("input");
    input.type = "number";
    input.name = name;
    input.step = "1";
    input.min = ["x", "y"].includes(name) ? "0" : "1";
    label.append(input);
    group.append(label);
    input.oninput = () => {
      if (locked()) return;
      const r = Object.fromEntries(names.map((k) => [k, inputs[k].valueAsNumber]));
      const valid = names.every((k) =>
        Number.isSafeInteger(r[k]) && r[k] >= Number(inputs[k].min)
      ) &&
        r.x + r.width <= size().width && r.y + r.height <= size().height;
      update(valid ? r : null, true);
    };
  }
  const ok = btn("apply", commit, { primary: true, small: true });
  const cancel = btn("cancel", () => {
    reset();
    picture.focus();
  }, { small: true });
  group.append(ok, cancel);
  fields.append(text, group);
  function update(r, keep = false) {
    selection = r;
    group.hidden = !r && !keep;
    marker.hidden = !r;
    ok.disabled = !r;
    if (r) {
      const { width, height } = size();
      if (!keep) { for (const key of names) inputs[key].value = String(r[key]); }
      Object.assign(marker.style, {
        left: r.x / width * 100 + "%",
        top: r.y / height * 100 + "%",
        width: r.width / width * 100 + "%",
        height: r.height / height * 100 + "%",
      });
    }
    ctx.changed("selection");
    refresh();
  }
  function reset() {
    start = null;
    direction = {};
    text.value = "";
    update(null);
  }
  function commit() {
    if (!selection || locked()) return;
    if (mode() === "text" && !text.value.trim()) {
      text.focus();
      return;
    }
    apply(selection, text.value, direction);
  }
  function point(e) {
    return imagePoint(
      size(),
      start?.bounds ?? picture.getBoundingClientRect(),
      e.clientX,
      e.clientY,
      { clamp: true },
    );
  }
  function move(e) {
    if (!start || e.pointerId !== start.id || locked()) return;
    const p = point(e);
    direction = { left: p.x < start.x, up: p.y < start.y };
    const x = Math.min(start.x, p.x), y = Math.min(start.y, p.y);
    const { width, height } = size();
    update(
      pixelRect({
        x: Math.min(x, width - 1),
        y: Math.min(y, height - 1),
        width: Math.max(1, Math.abs(p.x - start.x)),
        height: Math.max(1, Math.abs(p.y - start.y)),
      }, size()),
    );
  }
  picture.onpointerdown = (e) => {
    if (e.button !== 0 || locked() || start) return;
    picture.focus({ preventScroll: true });
    picture.setPointerCapture(e.pointerId);
    start = { ...point(e), id: e.pointerId, bounds: picture.getBoundingClientRect() };
  };
  picture.onpointermove = move;
  picture.onpointerup = (e) => {
    if (!start || start.id !== e.pointerId || locked()) return;
    const p = point(e);
    if (Math.hypot(p.x - start.x, p.y - start.y) < 1) {
      start = null;
      begin(p);
      return;
    }
    move(e);
    start = null;
    refresh();
    commit();
  };
  picture.onlostpointercapture = () => {
    if (start) reset();
  };
  function begin(p = { x: 0, y: 0 }) {
    direction = {};
    const x = Math.min(size().width - 1, Math.floor(p.x)),
      y = Math.min(size().height - 1, Math.floor(p.y));
    update({
      x,
      y,
      width: Math.min(160, size().width - x),
      height: Math.min(34, size().height - y),
    });
  }
  function key(e) {
    if (locked() || e.isComposing) return;
    if (e.key === "Escape" && (!group.hidden || text.value)) {
      e.preventDefault();
      reset();
      picture.focus();
      return;
    }
    if (e.key === "Enter" && (e.target === picture || e.target.tagName === "INPUT")) {
      e.preventDefault();
      if (group.hidden) {
        begin();
        picture.focus();
      } else commit();
    } else if (e.target === picture && e.key.startsWith("Arrow")) {
      e.preventDefault();
      if (!selection) begin();
      update(selectionKey(selection, size(), e));
    }
  }
  picture.onkeydown = key;
  fields.onkeydown = key;
  marker.hidden = group.hidden = text.hidden = true;
  return {
    reset,
    begin,
    get pending() {
      return !group.hidden || !!text.value;
    },
    sync() {
      text.hidden = mode() !== "text";
      fields.hidden = text.hidden && (group.hidden || !!start);
      for (const item of fields.querySelectorAll("button,input")) {
        item.disabled = locked() ||
          (item === ok && !selection);
      }
    },
  };
}
