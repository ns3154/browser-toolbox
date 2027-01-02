// SPDX-License-Identifier: GPL-3.0-or-later
import { KeyMappingsParser } from "../../background_scripts/commands.js";
import { parseConfig } from "../../background_scripts/user_search_engines.js";

// 两页沿用 Vimium 语法。只解析草稿，不初始化命令或更新运行中的搜索引擎。
function errorsFor(value, parse, fallback) {
  if (typeof value !== "string") return [fallback];
  try {
    return parse(value.trim()).validationErrors;
  } catch {
    // 超长按键序列等解析异常只影响当前字段，不能绕过保存校验。
    return [fallback];
  }
}

export function syntaxErrors(keyMappings, searchEngines) {
  return {
    keyMappings: errorsFor(
      keyMappings,
      (text) => KeyMappingsParser.parse(text, false),
      "Unable to parse the key mappings.",
    ),
    searchEngines: errorsFor(searchEngines, parseConfig, "Unable to parse the search engines."),
  };
}

// textarea 会把 CRLF 和 CR 转成 LF。只要显示内容相同，就沿用原存储字符串。
export function originalIfUnchanged(text, saved) {
  const normalize = (value) => value.replace(/\r\n?/g, "\n");
  return typeof text === "string" && typeof saved === "string" &&
      normalize(text) === normalize(saved)
    ? saved
    : text;
}

// 经典脚本只接收有效性，避免把包含用户原文的解析消息带到主设置页。
function validate(keyMappings, searchEngines) {
  const errors = syntaxErrors(keyMappings, searchEngines);
  return {
    keyMappings: errors.keyMappings.length === 0,
    searchEngines: errors.searchEngines.length === 0,
  };
}

globalThis.BrowserToolboxSettingsSyntax = Object.freeze({ validate, originalIfUnchanged });
