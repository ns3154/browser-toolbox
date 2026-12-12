// SPDX-License-Identifier: GPL-3.0-or-later
import { node, t } from "./workbench_view.js";
import { cityName, dayDifference, offsetAt, worldZones } from "./time_zones.js";

const time = globalThis.BrowserToolboxTimeTool;
const currentColumn = 12;
const columns = Array.from({ length: 24 }, (_, i) => i - currentColumn);
const hourLabel = (delta) => (delta > 0 ? "+" : "") + delta + "h";

export function mountMatrix(section, copy, shift, dayLabel, signal) {
  const scroll = section.querySelector(".tc-scroll");
  const rows = section.querySelector(".tc-rows");
  const hint = section.querySelector(".tc-hover-hour");
  const focus = rows.querySelector(".focus-col");
  const ruler = section.querySelector(".tc-ruler");
  for (const delta of columns) {
    ruler.append(
      node(
        "span",
        delta === 0 ? "tc-current" : "",
        delta === 0 ? t("toolTimeCurrentColumn") : delta % 3 ? "·" : hourLabel(delta),
      ),
    );
  }

  const cities = worldZones.map((zone) => {
    const row = node("div", "tc-world-row");
    row.dataset.worldZone = zone;
    const city = node("button", "tc-city");
    city.type = "button";
    const offset = node("small");
    const badge = node("span", "tc-city-shift");
    const meta = node("span", "tc-city-meta");
    meta.append(offset, badge);
    city.append(node("strong", "", cityName(zone)), meta);
    const button = node("button", "tc-world-time");
    button.type = "button";
    const code = node("code");
    const date = node("span");
    const hms = node("b");
    code.append(date, " ", hms);
    button.append(code);
    const strip = node("div", "tc-cells");
    const cells = columns.map((delta, i) => {
      const cell = node("button", "tc-hour");
      cell.type = "button";
      cell.dataset.col = String(i);
      cell.tabIndex = -1;
      strip.append(cell);
      return cell;
    });
    row.append(city, strip, button);
    rows.append(row);
    row.addEventListener("click", () => {
      if (!button.disabled) copy(code.textContent, row);
    });
    return { row, zone, city, offset, badge, button, code, date, hms, cells };
  });

  let tabStop = cities[0].cells[currentColumn];
  tabStop.tabIndex = 0;
  function focusCell(cell) {
    tabStop.tabIndex = -1;
    tabStop = cell;
    tabStop.tabIndex = 0;
  }
  let hovered;
  function highlight(col) {
    if (col === hovered) return;
    for (const { cells } of cities) {
      cells[hovered]?.classList.remove("is-hovered");
      cells[col]?.classList.add("is-hovered");
    }
    hovered = col;
    hint.textContent = col == null || col === currentColumn ? "" : hourLabel(col - currentColumn);
  }
  rows.addEventListener("pointerover", (event) => {
    const cell = event.target.closest(".tc-hour:enabled");
    highlight(cell ? Number(cell.dataset.col) : null);
  });
  rows.addEventListener("pointerleave", () => highlight(null));
  for (const [index, { row, cells, code }] of cities.entries()) {
    const strip = row.querySelector(".tc-cells");
    strip.addEventListener("click", (event) => {
      event.stopPropagation();
      const cell = event.target.closest(".tc-hour:enabled");
      if (!cell) return;
      const delta = Number(cell.dataset.col) - currentColumn;
      if (delta) shift(delta);
      else copy(code.textContent, row);
    });
    strip.addEventListener("focusin", (event) => focusCell(event.target));
    strip.addEventListener("keydown", (event) => {
      const col = Number(event.target.dataset.col);
      let next;
      switch (event.key) {
        case "ArrowLeft":
          next = cells[col - 1];
          break;
        case "ArrowRight":
          next = cells[col + 1];
          break;
        case "ArrowUp":
          next = cities[index - 1]?.cells[col];
          break;
        case "ArrowDown":
          next = cities[index + 1]?.cells[col];
          break;
        case "Home":
          next = cells[0];
          break;
        case "End":
          next = cells.at(-1);
          break;
        default:
          return;
      }
      event.preventDefault();
      next?.focus();
    });
  }

  // 小屏首次进入时同时看到城市和当前列。之后保留用户在槽内自行选取的位置。
  const narrow = matchMedia("(max-width: 860px)");
  function centerColumn() {
    if (!narrow.matches) return;
    const cityWidth = cities[0].city.offsetWidth;
    const cell = cities[0].cells[currentColumn].getBoundingClientRect();
    scroll.scrollLeft += cell.left - scroll.getBoundingClientRect().left + cell.width / 2 -
      (scroll.clientWidth + cityWidth) / 2;
  }
  let frame = null;
  const scheduleCenter = () => {
    if (signal?.aborted) return;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = null;
      if (!signal?.aborted) centerColumn();
    });
  };
  if (!signal?.aborted) {
    narrow.addEventListener("change", scheduleCenter);
    signal?.addEventListener("abort", () => {
      narrow.removeEventListener("change", scheduleCenter);
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    }, { once: true });
    scheduleCenter();
  }

  return function renderMatrix(parsed, target, localOffset) {
    focus.hidden = !parsed;
    if (!parsed) highlight(null);
    for (const { row, zone, city, offset, badge, button, date, hms, cells } of cities) {
      row.classList.toggle("is-target", zone === target);
      city.disabled = button.disabled = !parsed;
      const ms = parsed?.milliseconds;
      const zoned = parsed ? time.formatTimeZone(ms, zone) : "";
      const [ymd, clock] = zoned.split(" ");
      date.textContent = ymd;
      hms.textContent = clock || "—";
      const here = parsed && offsetAt(ms, zone);
      offset.textContent = here?.label || "";
      badge.textContent = parsed ? dayLabel(dayDifference(ms, here, localOffset)) : "";
      const copyLabel = [t("toolCodecCopyShort"), cityName(zone), zoned].join(" ");
      city.setAttribute("aria-label", copyLabel);
      button.setAttribute("aria-label", copyLabel);

      for (const [i, cell] of cells.entries()) {
        const delta = columns[i];
        const instant = ms + delta * 3600000;
        cell.disabled = !parsed || Math.abs(instant) > 8640000000000000;
        if (cell.disabled) {
          cell.removeAttribute("data-band");
          cell.removeAttribute("aria-label");
          cell.textContent = "";
          continue;
        }
        const wall = delta === 0 ? zoned : time.formatTimeZone(instant, zone);
        const [day, clock] = wall.split(" ");
        const hour = clock.slice(0, 2);
        cell.dataset.band = hour >= "09" && hour <= "17"
          ? "day"
          : hour >= "06" && hour <= "21"
          ? "twilight"
          : "night";
        cell.textContent = hour;
        if (hour === "00") cell.append(node("small", "", day.slice(-5).replace("-", "/")));
        cell.setAttribute(
          "aria-label",
          delta ? [cityName(zone), wall, hourLabel(delta)].join(" · ") : copyLabel,
        );
      }
    }
  };
}
