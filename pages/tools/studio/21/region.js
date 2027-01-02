// SPDX-License-Identifier: GPL-3.0-or-later
import { imagePoint, pixelRect, selectionKey } from "../shared/image/index.js";

export function regionControls(ctx, t, read, change) {
  const { node, button } = ctx;
  const frame = node("div", "s21-frame"), box = node("div", "s21-box"), badge = node("span");
  box.id = "s21-region";
  box.append(badge);
  box.tabIndex = 0;
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", t("Keys"));
  const details = node("details", "s21-size"),
    summary = node("summary"),
    fields = node("div", "s21-fields");
  summary.id = "s21-coordinates";
  const inputs = {};
  for (
    const [key, label] of [["x", "X"], ["y", "Y"], ["width", t("Width")], ["height", t("Height")]]
  ) {
    const input = inputs[key] = node("input"), wrapper = node("label", "", label);
    input.type = "number";
    input.name = key;
    input.min = key.length === 1 ? 0 : 1;
    wrapper.append(input);
    fields.append(wrapper);
  }
  function apply() {
    const { image } = read();
    const rect = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.valueAsNumber]));
    try {
      const clipped = pixelRect(rect, image);
      if (Object.keys(rect).some((k) => rect[k] !== clipped[k])) throw new RangeError();
      change(clipped);
      details.open = false;
      box.focus();
    } catch {
      ctx.status(t("Bounds"), { error: true });
    }
  }
  fields.append(button(t("Apply"), apply, { id: "s21-apply", small: true }));
  fields.onkeydown = (e) => {
    if (e.key === "Enter") apply();
  };
  details.append(summary, fields, node("div", "", t("Keys")));
  function draw(r) {
    const { image } = read();
    box.hidden = !r;
    if (!r || !image) return;
    const percent = (n, d) => 100 * n / d + "%";
    Object.assign(box.style, {
      left: percent(r.x, image.width),
      top: percent(r.y, image.height),
      width: percent(r.width, image.width),
      height: percent(r.height, image.height),
    });
    const { result, recognizedRegion: old, language, recognizedLanguage } = read();
    const same = result && old && language === recognizedLanguage &&
      ["x", "y", "width", "height"].every((k) => r[k] === old[k]);
    badge.textContent = same
      ? t("RegionLines", { n: result.lines.length })
      : t("Region") + " · " + r.width + " × " + r.height;
    badge.hidden = r.width / image.width < .32;
    badge.classList.toggle("s21-inside", r.y / image.height < .1);
  }
  function refresh() {
    const { image, region } = read();
    frame.hidden = details.hidden = !image;
    draw(region);
    if (!image) {
      frame.replaceChildren(box);
      return;
    }
    const canvas = image.canvas;
    canvas.id = "s21-image";
    canvas.setAttribute("aria-label", t("Original"));
    if (frame.firstChild !== canvas) frame.prepend(canvas);
    for (const other of frame.querySelectorAll("canvas")) if (other !== canvas) other.remove();
    const r = region ?? { x: 0, y: 0, width: image.width, height: image.height };
    summary.textContent = t("Adjust") + " · " + r.x + ", " + r.y + " · " + r.width + " × " +
      r.height + " px";
    for (const k in inputs) inputs[k].value = r[k];
  }
  function local() {
    const { image, region } = read();
    if (!image) return;
    if (!region) {
      change({
        x: 0,
        y: 0,
        width: Math.ceil(image.width / 2),
        height: Math.ceil(image.height / 2),
      });
    }
    box.focus();
  }
  box.onkeydown = (e) => {
    if (!["Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const { image, region } = read();
    change(selectionKey(region, image, e));
  };
  let drag;
  function point(e) {
    const { image } = read();
    return imagePoint(image, image.canvas.getBoundingClientRect(), e.clientX, e.clientY, {
      clamp: true,
    });
  }
  frame.onpointerdown = (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    const { image, region } = read();
    frame.setPointerCapture(e.pointerId);
    drag = {
      id: e.pointerId,
      image,
      start: point(e),
      move: box.contains(e.target) && !e.shiftKey ? region : null,
    };
  };
  frame.onpointermove = (e) => {
    if (!drag || drag.id !== e.pointerId || drag.image !== read().image) return;
    const { start, move, image } = drag, p = point(e);
    const dx = p.x - start.x, dy = p.y - start.y;
    if (move) {
      drag.next = {
        ...move,
        x: Math.max(0, Math.min(image.width - move.width, Math.round(move.x + dx))),
        y: Math.max(0, Math.min(image.height - move.height, Math.round(move.y + dy))),
      };
    } else if (dx && dy) {
      drag.next = pixelRect({
        x: Math.min(start.x, p.x),
        y: Math.min(start.y, p.y),
        width: Math.abs(dx),
        height: Math.abs(dy),
      }, image);
    }
    if (drag.next) draw(drag.next);
  };
  frame.onpointerup = (e) => {
    if (drag?.id !== e.pointerId) return;
    frame.onpointermove(e);
    const current = drag;
    drag = null;
    if (current.image === read().image && current.next) {
      change(current.next);
      box.focus();
    } else refresh();
  };
  frame.onlostpointercapture = () => {
    if (drag) {
      drag = null;
      refresh();
    }
  };
  return { frame, details, refresh, local };
}
