// 时间转换工具：明确单位并拒绝无效日期，避免把本地输入发送到外部服务。
(function () {
  const FILETIME_EPOCH = 116444736000000000n;
  const decimalTimestamp = /^[+-]?\d+(?:\.\d+)?$/;
  const zoneFormatters = new Map();

  function pad(value, length = 2) {
    return String(value).padStart(length, "0");
  }

  function formatLocalDate(milliseconds, includeMilliseconds = true) {
    const date = new Date(milliseconds);
    if (Number.isNaN(date.getTime())) throw new Error("时间无效。");
    const result = [
      `${formatYear(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
      `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
    ].join(" ");
    return includeMilliseconds ? `${result}.${pad(date.getMilliseconds(), 3)}` : result;
  }

  function formatYear(year) {
    return year < 0 ? "-" + pad(-year, 4) : pad(year, 4);
  }

  function formatTimeZone(milliseconds, timeZone) {
    try {
      if (!zoneFormatters.has(timeZone)) {
        zoneFormatters.set(timeZone, new Intl.DateTimeFormat("en-GB", {
          timeZone,
          era: "short",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
        }));
      }
      const parts = zoneFormatters.get(timeZone).formatToParts(milliseconds);
      const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
      const year = values.era === "BC" ? 1 - Number(values.year) : Number(values.year);
      return `${formatYear(year)}-${values.month}-${values.day} ${values.hour}:${values.minute}:${values.second}`;
    } catch (_) {
      throw new Error("时区名称无效。");
    }
  }

  function parseLocalDate(value) {
    const text = String(value).trim();
    if (!text) throw new Error("当地时间无效。");
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) return parseIso(text);
    const match =
      /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2})(?::(\d{1,2})(?::(\d{1,2})(?:[.,](\d{1,3}))?)?)?)?$/
        .exec(text);
    if (!match) throw new Error("当地时间格式无效。");
    const [
      ,
      yearText,
      monthText,
      dayText,
      hourText = "0",
      minuteText = "0",
      secondText = "0",
      millisecondText = "0",
    ] = match;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const hour = Number(hourText);
    const minute = Number(minuteText);
    const second = Number(secondText);
    const millisecond = Number(millisecondText.padEnd(3, "0"));
    const date = new Date(0);
    date.setHours(0, 0, 0, 0);
    date.setFullYear(year, month - 1, day);
    date.setHours(hour, minute, second, millisecond);
    if (
      date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day ||
      date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second ||
      date.getMilliseconds() !== millisecond
    ) throw new Error("当地时间无效。");
    return date.getTime();
  }

  // 直接移动十进制小数点，再向零截断。例如 1.001 秒必须精确得到 1001 毫秒。
  function scaledTimestamp(value, places) {
    if (!decimalTimestamp.test(value)) {
      // 旧转换入口还接受科学计数法等 Number 可读格式。
      value = String(Number(value));
      if (value.includes("e")) return String(Math.trunc(Number(value) * 10 ** places));
    }
    const [whole, fraction = ""] = value.split(".");
    return whole + fraction.slice(0, places).padEnd(places, "0");
  }

  function unixMillisecondsToFiletime(milliseconds) {
    const number = Number(milliseconds);
    if (!Number.isFinite(number) || Math.abs(number) > 8640000000000) {
      throw new Error("Unix 毫秒时间戳无效或超出范围。");
    }
    return BigInt(scaledTimestamp(milliseconds, 4)) + FILETIME_EPOCH;
  }

  function parseFiletime(value) {
    try {
      return BigInt(String(value).trim());
    } catch (_) {
      throw new Error("Windows FILETIME 必须是整数。");
    }
  }

  function filetimeToUnixUnits(filetime, ticksPerUnit) {
    const delta = filetime - FILETIME_EPOCH;
    // BigInt 除法向零截断，纪元前不满一单位的部分属于前一秒或前一毫秒。
    return delta / ticksPerUnit - (delta % ticksPerUnit < 0n ? 1n : 0n);
  }

  function formatUnixTimestamp(filetime, kind) {
    const ticks = BigInt(filetime) - FILETIME_EPOCH;
    const places = kind === "seconds" ? 7 : 4;
    const digits = (ticks < 0n ? -ticks : ticks).toString().padStart(places + 1, "0");
    const fraction = digits.slice(-places).replace(/0+$/, "");
    return (ticks < 0n ? "-" : "") + digits.slice(0, -places) + (fraction ? "." + fraction : "");
  }

  function parseIso(value) {
    const text = String(value).trim();
    if (!text) throw new Error("ISO 日期无效。");
    // 无时区的日期时间会依赖设备本地时区；拒绝静默猜测，日期-only 则按 ISO 规则视为 UTC。
    const hasTime = /\d[T ]\d/.test(text);
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
    if (hasTime && !hasZone) throw new Error("ISO 日期时间必须明确包含时区（Z 或 UTC 偏移量）。");
    const timestamp = Date.parse(text);
    if (!Number.isFinite(timestamp)) throw new Error("ISO 日期无效。");
    return timestamp;
  }

  function run(input, options = {}) {
    const { mode = "isoToTimestamp", timezone = "UTC" } = options;
    const value = String(input).trim();
    if (mode === "isoToUnixSeconds" || mode === "isoToTimestamp") {
      const timestamp = parseIso(value);
      return {
        output: String(Math.floor(timestamp / 1000)),
        metadata: { mode, milliseconds: timestamp },
      };
    }
    if (mode === "isoToUnixMilliseconds") {
      const timestamp = parseIso(value);
      return { output: String(timestamp), metadata: { mode, milliseconds: timestamp } };
    }
    if (mode === "unixSecondsToIso" || mode === "timestampToIso") {
      const number = Number(value);
      if (!Number.isFinite(number) || Math.abs(number) > 8640000000) {
        throw new Error("Unix 时间戳无效或超出范围。");
      }
      const filetime = FILETIME_EPOCH + BigInt(scaledTimestamp(value, 7));
      const milliseconds = Number(filetimeToUnixUnits(filetime, 10000n));
      const date = new Date(milliseconds);
      if (Number.isNaN(date.getTime())) throw new Error("Unix 时间戳无效。");
      return { output: date.toISOString(), metadata: { mode, milliseconds } };
    }
    if (mode === "unixMillisecondsToIso") {
      const number = Number(value);
      if (!Number.isFinite(number) || Math.abs(number) > 8640000000000) {
        throw new Error("Unix 毫秒时间戳无效或超出范围。");
      }
      const milliseconds = Number(filetimeToUnixUnits(unixMillisecondsToFiletime(value), 10000n));
      const date = new Date(milliseconds);
      if (Number.isNaN(date.getTime())) throw new Error("Unix 时间戳无效。");
      return { output: date.toISOString(), metadata: { mode, milliseconds } };
    }
    if (mode === "unixSecondsToLocal" || mode === "unixMillisecondsToLocal") {
      const sourceMode = mode === "unixSecondsToLocal"
        ? "unixSecondsToIso"
        : "unixMillisecondsToIso";
      const result = run(value, { mode: sourceMode });
      return {
        output: formatLocalDate(result.metadata.milliseconds),
        metadata: { mode, milliseconds: result.metadata.milliseconds },
      };
    }
    if (mode === "localToUnixSeconds" || mode === "localToUnixMilliseconds") {
      const milliseconds = parseLocalDate(value);
      const output = mode === "localToUnixSeconds"
        ? String(Math.floor(milliseconds / 1000))
        : String(milliseconds);
      return { output, metadata: { mode, milliseconds } };
    }
    if (mode === "isoToTimezone") {
      const timestamp = parseIso(value);
      try {
        const formatted = new Intl.DateTimeFormat("en-GB", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date(timestamp));
        return { output: formatted, metadata: { mode, timezone } };
      } catch (_) {
        throw new Error("时区名称无效。");
      }
    }
    if (mode === "unixToFiletime") {
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || Math.abs(seconds) > 8640000000) {
        throw new Error("Unix 秒时间戳无效。");
      }
      const filetime = BigInt(scaledTimestamp(value, 7)) + FILETIME_EPOCH;
      return { output: filetime.toString(), metadata: { mode, unit: "100ns" } };
    }
    if (mode === "unixMillisecondsToFiletime") {
      return {
        output: unixMillisecondsToFiletime(value).toString(),
        metadata: { mode, unit: "100ns" },
      };
    }
    if (mode === "filetimeToUnix") {
      const seconds = filetimeToUnixUnits(parseFiletime(value), 10000000n);
      return { output: seconds.toString(), metadata: { mode, unit: "seconds" } };
    }
    if (mode === "filetimeToLocal") {
      const milliseconds = Number(filetimeToUnixUnits(parseFiletime(value), 10000n));
      if (!Number.isFinite(milliseconds) || Math.abs(milliseconds) > 8640000000000) {
        throw new Error("Windows FILETIME 无效或超出范围。");
      }
      return {
        output: formatLocalDate(milliseconds),
        metadata: { mode, milliseconds, unit: "local" },
      };
    }
    throw new Error("未知的时间转换模式。");
  }

  function parseInput(input, mode = "auto") {
    const value = String(input).trim();
    const integer = /^[+-]?(\d+)$/.exec(value);
    let kind = mode;
    if (mode === "auto") {
      const length = integer?.[1].length;
      if (length === 10) kind = "seconds";
      else if (length === 13) kind = "milliseconds";
      else if (length > 13) kind = "filetime";
      else if (/^\d{4}-\d{2}-\d{2}$|(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) kind = "iso";
      else kind = "local";
    }
    let milliseconds;
    let filetime;
    if (kind === "filetime" && integer) {
      filetime = BigInt(value);
      milliseconds = Number(filetimeToUnixUnits(filetime, 10000n));
    } else if ((kind === "seconds" || kind === "milliseconds") && decimalTimestamp.test(value)) {
      if (!Number.isFinite(Number(value))) throw new Error("时间无效或超出范围。");
      const ticks = BigInt(scaledTimestamp(value, kind === "seconds" ? 7 : 4));
      filetime = FILETIME_EPOCH + ticks;
      milliseconds = Number(filetimeToUnixUnits(filetime, 10000n));
    } else if (kind === "iso") {
      // Date.parse 会归一化部分无效月日，先验明日历日期。
      const parts = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/i.exec(value);
      if (!parts) throw new Error("ISO 日期无效。");
      const [, year, month, day] = parts.map(Number);
      const date = new Date(0);
      date.setUTCFullYear(year, month - 1, day);
      if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new Error("ISO 日期无效。");
      // Date 处理时区和整毫秒，秒的小数第 4 至 7 位单独换算成 FILETIME 刻度。
      const time = /[T ](\d{2}):\d{2}:\d{2}\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i.exec(value);
      const fraction = time?.[2] || "";
      if (time?.[1] === "24" && /[1-9]/.test(fraction)) throw new Error("ISO 日期无效。");
      milliseconds = parseIso(fraction.length > 3 ? value.replace("." + fraction, "." + fraction.slice(0, 3)) : value);
      const ticks = BigInt(fraction.slice(3, 7).padEnd(4, "0"));
      filetime = FILETIME_EPOCH + BigInt(milliseconds) * 10000n + ticks;
    } else if (kind === "local") {
      milliseconds = parseLocalDate(value);
    }
    const timestamp = new Date(milliseconds).getTime();
    if (!Number.isFinite(timestamp)) throw new Error("时间无效或超出范围。");
    return {
      kind,
      milliseconds: timestamp,
      filetime: String(filetime ?? (BigInt(timestamp) * 10000n + FILETIME_EPOCH)),
    };
  }

  globalThis.BrowserToolboxTimeTool = Object.freeze({
    run,
    parseInput,
    formatLocalDate,
    formatTimeZone,
    formatUnixTimestamp,
  });
})();
