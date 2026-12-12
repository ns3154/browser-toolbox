// SPDX-License-Identifier: GPL-3.0-or-later
import { icon, node, t } from "./workbench_view.js";
import { cityNames } from "./time_zone_names.js";

const cityKeys = new Map([
  ["UTC", "toolZoneUtc"],
  ["Asia/Shanghai", "toolZoneShanghai"],
  ["America/New_York", "toolZoneNewYork"],
  ["America/Los_Angeles", "toolZoneSanFrancisco"],
  ["Europe/London", "toolZoneLondon"],
  ["Asia/Tokyo", "toolZoneTokyo"],
  ["Europe/Berlin", "toolZoneFrankfurt"],
  ["Asia/Singapore", "toolZoneSingapore"],
]);
const quickZones = [...cityKeys.keys()].slice(0, 6);
export const worldZones = [
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/Berlin",
  "Asia/Singapore",
  "Asia/Tokyo",
];
const offsetFormatters = new Map();
const localeColumns = ["en", "es", "ja", "zh-CN", "zh-TW"];

function exemplar(zone) {
  return cityNames[zone]?.[localeColumns.indexOf(document.documentElement.lang)] ||
    zone.split("/").at(-1).replaceAll("_", " ");
}

export function cityName(zone) {
  return cityKeys.has(zone) ? t(cityKeys.get(zone)) : exemplar(zone);
}

export function offsetAt(ms, zone) {
  if (!offsetFormatters.has(zone)) {
    offsetFormatters.set(
      zone,
      new Intl.DateTimeFormat("en-GB", { timeZone: zone, timeZoneName: "longOffset" }),
    );
  }
  const name =
    offsetFormatters.get(zone).formatToParts(ms).find((part) => part.type === "timeZoneName").value;
  const [, sign, h, m, s = 0] = /([+-])(\d\d):(\d\d)(?::(\d\d))?/.exec(name) || [];
  const seconds = sign
    ? (sign === "-" ? -1 : 1) * (Number(h) * 3600 + Number(m) * 60 + Number(s))
    : 0;
  return { seconds, label: sign ? name.replace("GMT", "UTC") : "UTC+00:00" };
}

export function dayDifference(ms, offset, localOffset) {
  const day = (seconds) => Math.floor((ms + seconds * 1000) / 86400000);
  return day(offset.seconds) - day(localOffset.seconds);
}

function searchText(text) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("_", " ");
}

// Intl 支持的主时区直接枚举；当地 ICU 列在新旧名称下的城市以及手动输入的别名均交给浏览器复核。
function supportedId(id) {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: id }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export function mountZonePicker(card, onChange, referenceTime, signal) {
  const picker = card.querySelector(".tc-picker");
  const trigger = picker.querySelector("#time-zone");
  const pop = picker.querySelector(".tc-pop");
  const search = picker.querySelector("input");
  const list = picker.querySelector("ul");
  const empty = picker.querySelector(".tc-no-zones");
  const quick = card.querySelector(".tc-quick");
  let selected = "America/New_York";
  let catalog;
  let matches = [];
  let active = -1;

  function updateSelection(zone) {
    selected = zone;
    trigger.replaceChildren(
      node("span", "tc-city-label", cityName(zone)),
      node("span", "tc-zone-id", zone),
      icon("chevron"),
    );
    trigger.title = zone;
    for (const button of quick.children) {
      button.setAttribute("aria-pressed", String(button.dataset.zone === zone));
    }
  }
  function close(restoreFocus = false) {
    pop.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    search.setAttribute("aria-expanded", "false");
    search.removeAttribute("aria-activedescendant");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
  function choose(zone, restoreFocus) {
    updateSelection(zone);
    close(restoreFocus);
    onChange();
  }
  function mark(index) {
    list.children[active]?.setAttribute("aria-selected", "false");
    active = index;
    const option = list.children[index];
    if (!option) {
      search.removeAttribute("aria-activedescendant");
      return;
    }
    option.setAttribute("aria-selected", "true");
    search.setAttribute("aria-activedescendant", option.id);
    // 只移动弹层内部的列表，窄屏搜索不应把整张工作台卷走。
    const top = option.offsetTop - list.offsetTop;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + option.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + option.offsetHeight - list.clientHeight;
    }
  }

  function filter() {
    if (!catalog) {
      const zones = new Set([
        "UTC",
        ...quickZones,
        ...worldZones,
        ...(Intl.supportedValuesOf?.("timeZone") || []),
      ]);
      for (const id of Object.keys(cityNames)) {
        if (!zones.has(id) && supportedId(id)) zones.add(id);
      }
      catalog = [...zones].sort().map((id) => ({
        id,
        words: searchText([id, cityName(id), exemplar(id)].join(" ")),
      }));
    }
    const raw = search.value.trim();
    const query = searchText(raw);
    matches = catalog.filter(({ words }) => words.includes(query)).map(({ id }) => id);
    if (raw && /^[a-z0-9_+/-]+$/i.test(raw)) {
      const exact = supportedId(raw);
      if (exact && !matches.includes(exact)) matches.unshift(exact);
    }
    const ms = referenceTime();
    list.replaceChildren(...matches.map((id, i) => {
      const li = node("li");
      li.id = "time-zone-option-" + i;
      li.dataset.id = id;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", "false");
      li.append(
        node("span", "", cityName(id)),
        node("small", "tc-option-id", id),
        node("small", "tc-option-offset", offsetAt(ms, id).label),
      );
      return li;
    }));
    empty.hidden = matches.length > 0;
    mark(raw ? 0 : Math.max(0, matches.indexOf(selected)));
  }
  function open() {
    pop.hidden = false;
    search.value = "";
    trigger.setAttribute("aria-expanded", "true");
    search.setAttribute("aria-expanded", "true");
    filter();
    search.focus({ preventScroll: true });
  }
  for (const zone of quickZones) {
    const button = node("button", "", cityName(zone));
    button.type = "button";
    button.dataset.zone = zone;
    button.addEventListener("click", () => choose(zone, false));
    quick.append(button);
  }
  trigger.addEventListener("click", () => pop.hidden ? open() : close());
  trigger.addEventListener("keydown", (event) => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    open();
  });
  search.addEventListener("input", filter);
  search.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") close(true);
    else if (event.key === "Enter" && matches[active]) choose(matches[active], true);
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      mark(
        Math.max(0, Math.min(matches.length - 1, active + (event.key === "ArrowDown" ? 1 : -1))),
      );
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });
  list.addEventListener("click", (event) => {
    const option = event.target.closest("[role=option]");
    if (option) choose(option.dataset.id, true);
  });
  // 鼠标按下列表时保留组合框焦点，点击选项后再把焦点交还触发器。
  list.addEventListener("mousedown", (event) => event.preventDefault());
  picker.addEventListener("focusout", (event) => {
    if (!pop.hidden && !picker.contains(event.relatedTarget)) close();
  });
  const onPointerDown = (event) => {
    if (!pop.hidden && !picker.contains(event.target)) close();
  };
  if (!signal?.aborted) {
    document.addEventListener("pointerdown", onPointerDown);
    signal?.addEventListener("abort", () => document.removeEventListener("pointerdown", onPointerDown), { once: true });
  }
  updateSelection(selected);
  return {
    get value() {
      return selected;
    },
  };
}
