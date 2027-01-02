// SPDX-License-Identifier: GPL-3.0-or-later
import { offsetAt } from "../../time_zones.js";
import { assertInputBudget, LIMITS } from "../shared/limits.js";

export const weekdays = "SUN MON TUE WED THU FRI SAT".split(" ");
const months = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
export const ranges = {
  Second: [0, 59],
  Minute: [0, 59],
  Hour: [0, 23],
  Day: [1, 31],
  Month: [1, 12],
  Week: [0, 7],
  Year: [1970, 2099],
};
export function keys(dialect, year = false) {
  const names = ["Minute", "Hour", "Day", "Month", "Week"];
  if (dialect === "quartz") {
    names.unshift("Second");
    if (year) names.push("Year");
  }
  return names;
}
function fail(code, details = {}) {
  throw Object.assign(new Error(code), { code, ...details });
}
function field(name, raw, quartz) {
  const [min, max] = name === "Week" && quartz ? [1, 7] : ranges[name];
  const invalid = () => fail("Invalid", { name, min, max });
  const text = raw.toUpperCase();
  function integer(s, lo, hi) {
    if (!/^\d+$/.test(s) || +s < lo || +s > hi) invalid();
    return +s;
  }
  function value(s) {
    if (name === "Month" && months.includes(s)) return months.indexOf(s) + 1;
    if (name === "Week" && weekdays.includes(s)) return weekdays.indexOf(s) + min;
    return integer(s, min, max);
  }
  const values = new Set();
  const result = { raw, name, min, max, values: [], any: text === "*" || text === "?" };
  if (quartz && (name === "Day" || name === "Week") && text === "?") return result;
  if (quartz && name === "Day") {
    const end = /^L(?:-(\d{1,2}))?(W)?$/.exec(text);
    if (end) {
      return { ...result, special: end[2] ? "LastWork" : "Last", n: integer(end[1] ?? "0", 0, 30) };
    }
    const near = /^(\d{1,2})W$/.exec(text);
    if (near) return { ...result, special: "Near", n: value(near[1]) };
  }
  if (quartz && name === "Week") {
    if (text === "L") return { ...result, values: [6] };
    const match = /^([A-Z]{3}|\d{1,2})(L|#([1-5]))$/.exec(text);
    if (match) {
      return {
        ...result,
        special: match[3] ? "Nth" : "Final",
        n: Number(match[3] || 0),
        weekday: value(match[1]) - 1,
      };
    }
  }
  for (const part of text.split(",")) {
    const [base, stride, extra] = part.split("/");
    if (extra !== undefined) invalid();
    const step = stride === undefined ? 1 : integer(stride, 1, max);
    let from = min, to = max;
    if (base !== "*") {
      const bounds = base.split("-");
      if (bounds.length > 2) invalid();
      from = value(bounds[0]);
      to = bounds.length === 2 ? value(bounds[1]) : stride === undefined ? from : max;
      if (to < from) invalid();
    } else if (text.includes(",")) invalid();
    for (let i = from; i <= to; i += step) values.add(name === "Week" ? (i - min) % 7 : i);
  }
  result.values = [...values].sort((a, b) => a - b);
  return result;
}

export function parse(text, dialect = "linux") {
  assertInputBudget("cron.expression", text);
  if (!text.trim()) fail("Empty");
  const parts = text.trim().split(/\s+/);
  const quartz = dialect === "quartz";
  if (!quartz && dialect !== "linux") fail("Dialect");
  const names = keys(dialect, parts.length === 7);
  if (parts.length !== names.length) {
    fail(quartz ? "NeedQuartz" : "NeedLinux", { count: parts.length });
  }
  const rule = { dialect };
  names.forEach((name, i) => rule[name] = field(name, parts[i], quartz));
  if (quartz && (rule.Day.raw === "?") === (rule.Week.raw === "?")) fail("Question");
  return rule;
}
export function weekText(values, quartz) {
  if (values.length === 7) return "*";
  if (values.join() === "1,2,3,4,5") return quartz ? "MON-FRI" : "1-5";
  return values.map((x) => quartz ? weekdays[x] : x).join(",");
}
export function convert(rule) {
  const { Minute, Hour, Day, Month, Week, Second, Year } = rule;
  const time = Minute.raw + " " + Hour.raw;
  if (!Second) {
    if (!Day.any && !Week.any) fail("Loss");
    return Week.any
      ? `0 ${time} ${Day.raw} ${Month.raw} ?`
      : `0 ${time} ? ${Month.raw} ${weekText(Week.values, true)}`;
  }
  if (Year || Second.values.join() !== "0" || Day.special || Week.special) fail("Loss");
  return `${time} ${Day.any ? "*" : Day.raw} ${Month.raw} ${
    Week.any ? "*" : weekText(Week.values, false)
  }`;
}

function matches({ Day, Week }, day, last, weekday) {
  if (Week.special) {
    return weekday === Week.weekday &&
      (Week.special === "Final" ? day + 7 > last : Math.ceil(day / 7) === Week.n);
  }
  if (Day.special) {
    const date = Day.special === "Near" ? Day.n : last - Day.n;
    if (date < 1 || date > last) return false;
    if (Day.special === "Last") return day === date;
    const w = (weekday + date - day + 35) % 7;
    const delta = w === 6 ? (date === 1 ? 2 : -1) : w === 0 ? (date === last ? -2 : 1) : 0;
    return day === date + delta;
  }
  const d = Day.values.includes(day), w = Week.values.includes(weekday);
  return Day.any ? Week.any || w : Week.any ? d : d || w;
}

const DAY = 86400;
function wallTime(start) {
  if (!/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?$/.test(start)) fail("StartError");
  const iso = start.replace(" ", "T") + (start.length === 16 ? ":00" : "");
  const ms = Date.parse(iso + "Z");
  if (
    !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== iso ||
    +iso.slice(0, 4) < 1970 || +iso.slice(0, 4) > 9991
  ) fail("StartError");
  return ms / 1000;
}

// 将当地日期映射到按真实时间排列的恒定偏移区间。回拨产生两个重叠区间，跳时产生空隙。
function intervals(midnight, at) {
  const list = [];
  let left = midnight - DAY, offset = at(left).seconds;
  function add(right) {
    const lo = Math.max(0, left + offset - midnight), hi = Math.min(DAY, right + offset - midnight);
    if (lo < hi) list.push({ lo, hi, offset });
    left = right;
  }
  for (let edge = left + DAY / 4; edge <= midnight + 2 * DAY; edge += DAY / 4) {
    if (at(edge).seconds === offset) continue;
    let a = edge - DAY / 4, b = edge;
    while (b - a > 1) {
      const m = Math.floor((a + b) / 2);
      if (at(m).seconds === offset) a = m;
      else b = m;
    }
    add(b);
    offset = at(b).seconds;
  }
  add(midnight + 2 * DAY);
  return list;
}

function* times(rule, lo, hi) {
  for (const h of rule.Hour.values) {
    if (h * 3600 >= hi) break;
    if ((h + 1) * 3600 <= lo) continue;
    for (const m of rule.Minute.values) {
      const base = h * 3600 + m * 60;
      if (base >= hi) break;
      if (base + 60 <= lo) continue;
      for (const s of rule.Second?.values ?? [0]) {
        if (base + s >= lo && base + s < hi) yield base + s;
      }
    }
  }
}

// 下拉框和推算器必须对同一当地时刻作出相同的跳时、回拨判定。
export function resolveStart({ zone, start, offset }) {
  const wall = wallTime(start);
  const midnight = Math.floor(wall / DAY) * DAY;
  if (!zone) fail("ZoneError");
  function at(s) {
    try {
      return offsetAt(s * 1000, zone);
    } catch {
      fail("ZoneError");
    }
  }
  const first = intervals(midnight, at);
  const offsets = first.filter((x) => wall - midnight >= x.lo && wall - midnight < x.hi)
    .map((x) => at(wall - x.offset));
  if (!offsets.length) fail("Gap");
  if (offsets.length > 1 && !offsets.some((x) => x.seconds === offset)) fail("Fold", { offsets });
  const chosen = offsets.length === 1 ? offsets[0] : offsets.find((x) => x.seconds === offset);
  return { wall, midnight, at, first, offsets, chosen };
}

export function* search(rule, { zone, start, count = 6, offset }, now = () => performance.now()) {
  const begin = now();
  let checkpoint = begin, candidates = 0;
  function tick() {
    if (++candidates > LIMITS.cronCandidates || now() - begin >= LIMITS.cronMs) fail("Budget");
  }
  if (!Number.isInteger(count) || count < 1 || count > 100) fail("CountError");
  const { wall, midnight, at, first, offsets, chosen } = resolveStart({ zone, start, offset });
  const origin = wall - chosen.seconds;
  const date = new Date(midnight * 1000), year = date.getUTCFullYear();
  const explicit = rule.Year && !rule.Year.any;
  const years = explicit
    ? rule.Year.values
    : Array.from({ length: LIMITS.cronYears + 1 }, (_, i) => year + i);
  const end = Date.UTC(year + LIMITS.cronYears, date.getUTCMonth(), date.getUTCDate()) / 1000;
  if (rule.Year && year > rule.Year.max || years.at(-1) < year) fail("Expired");
  const bounded = explicit || rule.Year && year + LIMITS.cronYears > rule.Year.max;
  const rows = [];
  let possible = false, missing = false;
  outer: for (const y of years) {
    if (y < year) continue;
    if (rule.Year && y > rule.Year.max) break;
    for (const m of rule.Month.values) {
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      for (let d = 1; d <= last; d++) {
        tick();
        if (now() - checkpoint > 12) {
          yield;
          checkpoint = now();
        }
        const ms = Date.UTC(y, m - 1, d), day = ms / 1000;
        if (!explicit && day >= end) break outer;
        const weekday = new Date(ms).getUTCDay();
        if (!matches(rule, d, last, weekday)) continue;
        possible = true;
        if (day < midnight) continue;
        // 当指定日期尚未过去且存在计划时间，却没有任何真实时刻时，区分跳时与过期。
        if (bounded && !times(rule, Math.max(0, wall - day + 1), DAY).next().done) missing = true;
        for (const { lo, hi, offset: delta } of day === midnight ? first : intervals(day, at)) {
          const lower = Math.max(lo, origin + delta - day + 1);
          for (const sec of times(rule, lower, hi)) {
            tick();
            const instant = day + sec - delta;
            const actual = at(instant);
            if (actual.seconds !== delta || instant <= origin) continue;
            rows.push({
              ms: instant * 1000,
              local: new Date((instant + delta) * 1000).toISOString().slice(0, 19).replace(
                "T",
                " ",
              ),
              weekday,
              label: actual.label,
              seconds: instant - origin,
            });
            if (rows.length === count) break outer;
          }
        }
      }
    }
  }
  tick();
  if (!possible) {
    // 第五个星期在某些月份可能连续多年不出现，不能据八年窗口断言永久无解。
    if (!explicit && rule.Week.special === "Nth" && rule.Week.n === 5) fail("Budget");
    fail("Impossible");
  }
  if (!rows.length && bounded) fail(missing ? "Missing" : "Expired", { offsets });
  if (!rows.length) fail("Budget");
  return {
    rows,
    offsets,
    chosen,
    partial: rows.length < count ? (bounded ? "Exhausted" : "Budget") : "",
  };
}
export function predict(rule, options, now) {
  const it = search(rule, options, now);
  let result;
  do {
    result = it.next();
  } while (!result.done);
  return result.value;
}
