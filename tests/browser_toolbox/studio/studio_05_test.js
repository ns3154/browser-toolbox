// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { convert, parse, predict } from "../../../pages/tools/studio/cron_expression/cron.js";

const sh = { zone: "Asia/Shanghai", start: "2027-01-01 09:01" };
const ny = { zone: "America/New_York", start: "2027-03-01 00:00" };
const q = (s) => parse(s, "quartz");
const dates = (rule, options = sh) => predict(rule, options).rows.map((x) => x.local);
Deno.test("05 上海、严格晚于起点和双向方言转换", () => {
  const text = "0 9 * * 1-5", rule = parse(text);
  assert.deepEqual(
    dates(rule),
    ["04", "05", "06", "07", "08", "11"].map((d) => "2027-01-" + d + " 09:00:00"),
  );
  assert.equal(convert(rule), "0 0 9 ? * MON-FRI");
  assert.equal(convert(q(convert(rule))), text);
  assert.deepEqual(dates(rule), dates(q("0 0 9 ? * MON-FRI 2027")));
  assert.equal(dates(q("0 0 9 * * ?"))[0], "2027-01-02 09:00:00");
  assert.equal(
    dates(parse("0 9 * * *"), { ...sh, start: "2027-01-01 09:00" })[0],
    "2027-01-02 09:00:00",
  );
  for (const x of ["1 0 9 * * ?", "0 0 9 * * ? 2027", "0 0 9 L * ?", "0 0 9 ? * MON#2"]) {
    assert.throws(() => convert(q(x)), /Loss/);
  }
  assert.throws(() => convert(parse("0 9 1 * MON")), /Loss/);
  assert.deepEqual(dates(parse("0 9 1 * MON")).slice(0, 5).map((x) => x.slice(5, 10)), [
    "01-04",
    "01-11",
    "01-18",
    "01-25",
    "02-01",
  ]);
});
Deno.test("05 日历、末日、工作日、星期及年份边界", () => {
  const first = (x) => dates(q("0 0 9 " + x))[0].slice(0, 10);
  for (
    const [expr, want] of [
      ["L FEB ?", "2027-02-28"],
      ["L-2 FEB ?", "2027-02-26"],
      ["LW JAN ?", "2027-01-29"],
      ["1W MAY ?", "2027-05-03"],
      ["31W JAN ?", "2027-01-29"],
      ["? * 6L", "2027-01-29"],
      ["? * L", "2027-01-02"],
      ["? * MON#2", "2027-01-11"],
      ["? * 2#5", "2027-03-29"],
      ["? * SUN#1", "2027-01-03"],
      ["? * 7#1", "2027-01-02"],
      ["29 FEB ?", "2028-02-29"],
      ["1 JAN ? 2099", "2099-01-01"],
      ["1 JAN ? *", "2028-01-01"],
    ]
  ) assert.equal(first(expr), want, expr);
  for (const w of ["0", "7", "SUN", "0,7"]) {
    const r = parse("0 9 * * " + w);
    assert.deepEqual(dates(r), dates(q("0 0 9 ? * 1")));
    assert.equal(convert(r), "0 0 9 ? * SUN");
  }
  assert.equal(
    dates(q("0 0 9 * * ? 1970"), { ...sh, start: "1970-01-01 00:00" })[0],
    "1970-01-01 09:00:00",
  );
  assert.equal(dates(q("0 0 9 * * ? *"), { ...sh, start: "2099-12-30 10:00" }).length, 1);
  assert.throws(() => first("1 JAN ? 2026"), /Expired/);
  assert.throws(() => first("29 FEB ? 2027"), /Impossible/);
  assert.throws(() => dates(parse("0 0 31 2 *")), /Impossible/);
  assert.equal(dates(parse("*/10 8-10 * * *"))[0], "2027-01-01 09:10:00");
});
Deno.test("05 跳时、回拨、半小时回拨和起点歧义", () => {
  assert.throws(() => dates(q("0 30 2 14 3 ? 2027"), ny), /Missing/);
  assert.throws(
    () => dates(q("0 30 2 14 3 ? 2027"), { ...ny, start: "2027-03-15 00:00" }),
    /Expired/,
  );
  assert.throws(() => dates(parse("* * * * *"), { ...ny, start: "2027-03-14 02:30" }), /Gap/);
  assert.equal(
    dates(parse("30 2 * * *"), { ...ny, start: "2027-03-13 03:00" })[0],
    "2027-03-15 02:30:00",
  );
  const fall = { ...ny, start: "2027-11-07 00:59", count: 4 };
  const rows = predict(parse("0,30 1 * * *"), fall).rows;
  assert.deepEqual(rows.map((x) => x.local.slice(11, 16)), ["01:00", "01:30", "01:00", "01:30"]);
  assert.deepEqual(rows.map((x) => x.label), ["UTC-04:00", "UTC-04:00", "UTC-05:00", "UTC-05:00"]);
  const fold = { ...ny, start: "2027-11-07 01:59:59" };
  const seconds = q("* * * * * ?");
  assert.throws(() => predict(seconds, fold), /Fold/);
  assert.equal(dates(seconds, { ...fold, offset: -14400 })[0], "2027-11-07 01:00:00");
  assert.equal(dates(seconds, { ...fold, offset: -18000 })[0], "2027-11-07 02:00:00");
  const half =
    predict(parse("45 1 * * *"), { zone: "Australia/Lord_Howe", start: "2027-04-04 00:00" }).rows;
  assert.equal(half[1].ms - half[0].ms, 1800000);
});
Deno.test("05 错误定位、未支持的语法与预算", () => {
  assert.throws(() => parse("61 9 * * 1-5"), { name: "Minute", min: 0, max: 59 });
  assert.throws(() => parse("0 0 9 * * ?"), /NeedLinux/);
  for (
    const x of [
      "0 0 9 * * *",
      "0 0 9 ? * ?",
      "0 0 9 ? * 0",
      "0 0 9 ? * MON#6",
      "0 0 9 ? * MON#1,FRI",
      "0 0 9 32W * ?",
      "0 0 9 1,2W * ?",
      "0 0 9 ? * 2 2100",
      "0 0 9 * * ? 1969",
      "0 0 9 * * ? 2027/0",
    ]
  ) assert.throws(() => q(x));
  for (
    const x of [
      "0 9 ? * 1",
      "0 9 L * *",
      "0 0 * * 8",
      "*/0 * * * *",
      "0 9 * JAN-DEC MON#1",
      "0 0 * * 5-1",
    ]
  ) assert.throws(() => parse(x));
  const r = parse("* * * * *");
  for (const count of [0, 101, 1.5]) {
    assert.throws(() => predict(r, { ...sh, count }), /CountError/);
  }
  assert.equal(dates(r, { ...sh, count: 100 }).length, 100);
  assert.throws(() => predict(r, { ...sh, start: "2027-02-29 00:00" }), /StartError/);
  assert.throws(() => predict(r, { ...sh, zone: "Bad/Zone" }), /ZoneError/);
  assert.throws(() => parse("字".repeat(1366)), { code: "LIMIT_EXCEEDED" });
  let ms = 0;
  assert.throws(() => predict(r, sh, () => ms += 2001), /Budget/);
  assert.throws(
    () => predict(q("0 0 0 ? FEB MON#5"), { ...sh, start: "2016-03-01 00:00" }),
    /Budget/,
  );
});
Deno.test("05 年份范围、年月步进、星号上限与指名远年", () => {
  const wildcard = q("0 0 9 * * ? *");
  assert.equal(predict(wildcard, { ...sh, start: "2099-12-30 10:00" }).partial, "Exhausted");
  assert.throws(() => predict(wildcard, { ...sh, start: "2099-12-31 09:00" }), /Expired/);
  assert.throws(() => predict(wildcard, { ...sh, start: "2100-01-01 00:00" }), /Expired/);
  assert.deepEqual(dates(q("0 0 9 1 JAN-MAY/2 ? 2080-2082/2")), [
    "2080-01-01 09:00:00",
    "2080-03-01 09:00:00",
    "2080-05-01 09:00:00",
    "2082-01-01 09:00:00",
    "2082-03-01 09:00:00",
    "2082-05-01 09:00:00",
  ]);
  assert.equal(dates(q("0 30 2 14 MAR ? 2027,2028"), ny)[0], "2028-03-14 02:30:00");
  assert.equal(dates(q("0 0 9 ? JAN SUN#5 2027"))[0], "2027-01-31 09:00:00");
  assert.throws(() => dates(q("0 0 9 ? FEB SUN#5 2027")), /Impossible/);
});
