// 设置导入的变更摘要。只比较普通数据，不执行任何用户提供的代码或正则。
/**
 * 设置变更摘要。
 * @typedef {Object} BrowserToolboxSettingsChangeSummary
 * @property {Array<string>} added 新增路径。
 * @property {Array<string>} changed 修改路径。
 * @property {Array<string>} removed 删除路径。
 * @property {boolean} truncated 是否因条目上限截断。
 */
(function () {
  const MAX_ITEMS = 100;

  function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  }

  function equalValues(left, right) {
    if (Object.is(left, right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
      return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
        left.every((value, index) => equalValues(value, right[index]));
    }
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => Object.hasOwn(right, key) && equalValues(left[key], right[key]));
  }

  function pathForKey(path, key) {
    return path ? `${path}.${key}` : key;
  }

  /**
   * 比较两份普通配置并生成字段级摘要。
   * @param {unknown} before 旧配置。
   * @param {unknown} after 新配置。
   * @returns {BrowserToolboxSettingsChangeSummary} 变更摘要。
   */
  function summarize(before, after) {
    const result = { added: [], changed: [], removed: [], truncated: false };

    function add(kind, path) {
      const value = path || "settings";
      if (result[kind].includes(value)) return;
      if (result[kind].length >= MAX_ITEMS) {
        result.truncated = true;
        return;
      }
      result[kind].push(value);
    }

    function walk(left, right, path, depth = 0) {
      if (equalValues(left, right)) return;
      if (left === undefined) {
        add("added", path);
        return;
      }
      if (right === undefined) {
        add("removed", path);
        return;
      }
      if (Array.isArray(left) && Array.isArray(right)) {
        const hasStableIds = left.every((item) =>
          isPlainObject(item) && typeof item.id === "string"
        ) &&
          right.every((item) => isPlainObject(item) && typeof item.id === "string");
        if (!hasStableIds) {
          add("changed", path);
          return;
        }
        const leftById = new Map(left.map((item) => [item.id, item]));
        const rightById = new Map(right.map((item) => [item.id, item]));
        for (const [id, item] of leftById) {
          const itemPath = `${path}[${id}]`;
          if (!rightById.has(id)) add("removed", itemPath);
          else walk(item, rightById.get(id), itemPath, depth + 1);
        }
        for (const [id] of rightById) {
          if (!leftById.has(id)) add("added", `${path}[${id}]`);
        }
        if (left.length !== right.length && leftById.size === rightById.size) add("changed", path);
        return;
      }
      if (isPlainObject(left) && isPlainObject(right) && depth < 6) {
        const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
        for (const key of [...keys].sort()) {
          walk(left[key], right[key], pathForKey(path, key), depth + 1);
        }
        return;
      }
      add("changed", path);
    }

    walk(before, after, "");
    return result;
  }

  /**
   * 将字段路径的首段替换为本地化标签。
   * @param {string} path 字段路径。
   * @param {Object<string, string>} [labels] 标签映射。
   * @returns {string} 展示路径。
   */
  function formatPath(path, labels = {}) {
    const [first, ...rest] = String(path || "settings").split(".");
    return [labels[first] || first, ...rest].join(" › ");
  }

  // 只拼接固定标签和统计值。原始差异路径可能含有站点、绑定 ID 或任意用户字段名。
  const sections = {
    general: "generalAndTheme",
    browserStartup: "browserStartup",
    keyboard: "keyboard",
    mouse: "mouseGestures",
    superDrag: "superDrag",
    wheel: "wheelRocker",
    rocker: "rocker",
    cursor: "cursor",
    siteRules: "siteRules",
    tools: "shortcutToolsConfig",
    privacy: "privacyStatement",
    searchEngines: "searchEngines",
    exclusionRules: "settingsEExclusions",
    keyMappings: "keyMappings",
  };

  // 键盘导入是补丁，只比较明确提供的项，不能把其他键盘偏好预告成删除。
  function preview(before, after, { message, keyboardBefore = {}, keyboardPatch = {} }) {
    const result = { added: [], changed: [], removed: [], truncated: false };
    const counts = new Map();
    const entries = (value) => isPlainObject(value) ? value : {};
    const read = (obj, key) => Object.hasOwn(obj, key) ? obj[key] : undefined;
    function record(label, left, right, mode = "count") {
      if (equalValues(left, right)) return;
      const kind = left === undefined ? "added" : right === undefined ? "removed" : "changed";
      const values = [left, right].filter((value) => value !== undefined);
      const row = (format) => {
        const show = (value) => value === undefined ? "—" : format(value);
        result[kind].push(`${label}: ${show(left)} → ${show(right)}`);
      };
      if (mode === "switch" && values.every((value) => typeof value === "boolean")) {
        row((value) => message(value ? "enabled" : "disabled"));
      } else if (mode === "distance" && values.every((value) =>
        Number.isInteger(value) && value >= 1 && value <= 200
      )) {
        row(String);
      } else if (mode === "list" && values.every(Array.isArray)) {
        row((value) => `${message("settingsEEntries")} ${value.length}`);
      } else if (mode === "lines" && values.every((value) => typeof value === "string")) {
        row((value) => {
          const count = value.split(/\r\n?|\n/).filter(Boolean).length;
          return `${message("settingsELines")} ${count}`;
        });
      } else {
        // 只统计发生变化的字段，不暴露单个文本的长度、内容或自定义键。
        const key = `${kind}:${label}`;
        const group = counts.get(key) || { kind, label, count: 0 };
        group.count++;
        counts.set(key, group);
      }
    }

    function compare(left, right, keyboard) {
      const keys = keyboard
        ? Object.keys(right)
        : new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of keys) {
        const oldValue = read(left, key);
        const newValue = read(right, key);
        const category = Object.hasOwn(sections, key) ? sections[key] : "settingsEOther";
        const label = keyboard ? `Vimium › ${message(category)}` : message(category);
        if (
          !keyboard && Object.hasOwn(sections, key) &&
          isPlainObject(oldValue) && isPlainObject(newValue)
        ) {
          const isTools = key === "tools";
          const popupChanged = isTools &&
            (!equalValues(read(oldValue, "popup"), read(newValue, "popup")) ||
              Object.hasOwn(oldValue, "popup") !== Object.hasOwn(newValue, "popup"));
          for (const field of new Set([...Object.keys(oldValue), ...Object.keys(newValue)])) {
            // 当弹窗布局变化时，派生的 pinnedIds 合并到“弹窗布局”一次提示，避免重复列出。
            if (isTools && popupChanged && field === "pinnedIds") continue;
            const mappings = key === "keyboard" && field === "keyMappings";
            const distance = key === "mouse" && field === "activationDistancePx";
            const isPopup = isTools && field === "popup";
            const name = mappings
              ? message("keyMappings")
              : distance ? `${message("siteProfileActivationDistance")} (activationDistancePx)`
              : isPopup ? message("popupSubtabLayout")
              : field === "enabled" ? message("enabled")
              : field === "bindings" ? message("settingsEBindings")
              : message("settingsEOther");
            const mode = mappings ? "lines"
              : distance ? "distance"
              : field === "enabled" ? "switch"
              : field === "bindings" ? "list"
              : "count";
            record(`${label} › ${name}`, read(oldValue, field), read(newValue, field), mode);
          }
        } else {
          const mode = key === "keyMappings" || key === "searchEngines"
            ? "lines"
            : key === "exclusionRules" || key === "siteRules" ? "list"
            : "count";
          record(label, oldValue, newValue, mode);
        }
      }
    }
    compare(entries(before), entries(after), false);
    compare(entries(keyboardBefore), entries(keyboardPatch), true);
    for (const { kind, label, count } of counts.values()) {
      const amount = kind === "added" ? `0 → ${count}` : kind === "removed" ? `${count} → 0` : count;
      result[kind].push(`${label} › ${message("settingsEFields")}: ${amount}`);
    }
    return result;
  }

  // 以用户打开或保存后的基线判断草稿去向。列表按完整字段提交，不按下标猜测同一项。
  function draftEffects(saved, current, next) {
    const effects = { saved: false, replaced: false };
    function inspect(before, draft, final) {
      if (effects.saved && effects.replaced || equalValues(before, draft)) return;
      if (equalValues(draft, final)) {
        effects.saved = true;
      } else if (isPlainObject(draft) && isPlainObject(final) &&
        (isPlainObject(before) || before === undefined)) {
        for (const key of new Set([...Object.keys(before || {}), ...Object.keys(draft)])) {
          const get = (object) => object && Object.hasOwn(object, key) ? object[key] : undefined;
          inspect(get(before), get(draft), get(final));
        }
      } else {
        effects.replaced = true;
      }
    }
    inspect(saved, current, next);
    return effects;
  }

  function previewReportFields(fields = []) {
    if (!fields.length) return [];
    const names = fields.includes("localAssets") ? ["localAssets"] : [];
    const remaining = fields.filter((field) => field !== "…" && field !== "localAssets").length;
    if (remaining) names.push(String(remaining));
    if (fields.includes("…")) names.push("…");
    return names;
  }

  globalThis.BrowserToolboxSettingsChangeSummary = Object.freeze({
    MAX_ITEMS,
    equalValues,
    summarize,
    preview,
    draftEffects,
    previewReportFields,
    formatPath,
  });
})();
