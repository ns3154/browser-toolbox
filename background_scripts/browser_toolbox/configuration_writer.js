// SPDX-License-Identifier: GPL-3.0-or-later
// 配置只由后台串行提交；恢复记录在业务写入前持久化，外部新值不得被补偿覆盖。
(function () {
  const FORMAT_VERSION = 1;
  const KEYS = Object.freeze({
    index: "browserToolboxKeyboardSettings",
    state: "browserToolboxKeyboardMigrationState",
    backup: "browserToolboxKeyboardMigrationBackup",
    frequency: "browserToolboxConfigurationWriteBudget",
    toolbox: "browserToolboxSettings",
    legacyToolbox: "openKeyMouseSettings",
    legacyBackup: "browserToolboxSettingsMigrationBackup",
    schema9Projection: "browserToolboxSchema9Compatibility",
  });
  const CHUNK_PREFIX = "browserToolboxKeyboardData:";
  const ROLLBACK_BACKUP_PREFIX = "browserToolboxKeyboardRollbackBackup:";
  const IMPORT_BACKUP_PREFIX = "browserToolboxConfigurationImportBackup:";
  const TRANSITION_RECORD_PREFIX = "browserToolboxKeyboardTransition:";
  const M2_CONFLICT_CAPTURE_PREFIX = `${TRANSITION_RECORD_PREFIX}m2-observation:`;
  const M2_CONFLICT_ARCHIVE_PREFIX = `${TRANSITION_RECORD_PREFIX}m2-archive:`;
  const OLD_SEARCH_DEFAULT = "bd: https://www.baidu.com/s?wd=%s 百度";
  const NEW_SEARCH_DEFAULT = "g: https://google.com/search?q=%s Google";
  const ROLLBACK_JOURNAL_KEY = "browserToolboxKeyboardRollbackJournal";
  const SYNC_PUBLISH_JOURNAL_KEY = "browserToolboxKeyboardSyncPublishJournal";
  const MAX_CHUNK_BYTES = 7 * 1024;
  const MAX_BACKUP_BYTES = 4 * 1024 * 1024;
  const MAX_CONFLICT_REVIEW_FIELDS = 256;
  const MAX_CONFLICT_REVIEW_BYTES = 512 * 1024;
  // schema 9 兼容目标为 0603cf00；命令名同样覆盖更早的 6b9508f 基线。
  const SCHEMA9_COMMANDS = new Set([
    "BrowserToolbox.closeWindow", "BrowserToolbox.copyImageUrl", "BrowserToolbox.copyLinkText", "BrowserToolbox.copyLinkUrl",
    "BrowserToolbox.copySelection", "BrowserToolbox.downloadImage", "BrowserToolbox.maximizeWindow", "BrowserToolbox.minimizeWindow",
    "BrowserToolbox.newWindow", "BrowserToolbox.openCommandCenter", "BrowserToolbox.openImageBackground", "BrowserToolbox.openImageForeground",
    "BrowserToolbox.openLinkBackground", "BrowserToolbox.openLinkForeground", "BrowserToolbox.openSettings", "BrowserToolbox.openTool",
    "BrowserToolbox.searchSelection", "BrowserToolbox.showTabList", "BrowserToolbox.toggleFullscreen", "BrowserToolbox.toggleKeyboard",
    "BrowserToolbox.toggleMouseGestures", "BrowserToolbox.toggleSuperDrag", "LinkHints.activateMode", "LinkHints.activateModeToCopyLinkUrl",
    "LinkHints.activateModeToDownloadLink", "LinkHints.activateModeToOpenInNewForegroundTab", "LinkHints.activateModeToOpenInNewTab", "LinkHints.activateModeToOpenIncognito",
    "LinkHints.activateModeWithQueue", "Marks.activateCreateMode", "Marks.activateGotoMode", "Vomnibar.activate",
    "Vomnibar.activateBookmarks", "Vomnibar.activateBookmarksInNewTab", "Vomnibar.activateEditUrl", "Vomnibar.activateEditUrlInNewTab",
    "Vomnibar.activateInNewTab", "Vomnibar.activateTabSelection", "closeOtherTabs", "closeTabsOnLeft",
    "closeTabsOnRight", "copyCurrentUrl", "createTab", "duplicateTab",
    "enterFindMode", "enterInsertMode", "enterVisualLineMode", "enterVisualMode",
    "findSelected", "findSelectedBackwards", "firstTab", "focusInput",
    "goBack", "goForward", "goNext", "goPrevious",
    "goToRoot", "goUp", "lastTab", "mainFrame",
    "moveTabLeft", "moveTabRight", "moveTabToNewWindow", "nextFrame",
    "nextTab", "openCopiedUrlInCurrentTab", "openCopiedUrlInNewTab", "passNextKey",
    "performBackwardsFind", "performFind", "previousTab", "reload",
    "removeTab", "restoreTab", "scrollDown", "scrollFullPageDown",
    "scrollFullPageUp", "scrollLeft", "scrollPageDown", "scrollPageUp",
    "scrollRight", "scrollToBottom", "scrollToLeft", "scrollToRight",
    "scrollToTop", "scrollUp", "setZoom", "showHelp",
    "toggleMuteTab", "togglePinTab", "toggleViewSource", "visitPreviousTab",
    "zoomIn", "zoomOut", "zoomReset",
  ]);
  const SCHEMA9_POPUP_TOOLS = new Set([
    "json.format", "config.convert", "text.diff", "codec.transform", "time.convert",
    "id.generate", "password.generate", "page.markdown",
  ]);
  const SCHEMA9_MENU_TOOLS = new Set([
    "json.format", "config.convert", "text.diff", "codec.transform", "time.convert", "table.convert", "page.markdown",
  ]);
  const SCHEMA9_SITE_MODULES = new Set([
    "keyboard", "mouse", "superDrag", "wheel", "rocker", "cursor", "documentFormatter",
  ]);
  const importBackupKeyPattern =
    /^browserToolboxConfigurationImportBackup:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  const clone = (value) => structuredClone(value);
  const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
  // Chromium 的存储 JSON 会额外转义这三个字符；按转义后字节计费，避免低估配额。
  const itemBytes = (key, value) => {
    const json = JSON.stringify(value).replace(
      /[<\u2028\u2029]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    return new TextEncoder().encode(key).length + new TextEncoder().encode(json).length;
  };
  const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (!record(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  const equal = (left, right) =>
    JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
  async function digest(value) {
    const bytes = await crypto.subtle.digest("SHA-256", encode(canonical(value)));
    return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  function error(code, properties = {}) {
    return Object.assign(new Error(code), { code, ...properties });
  }
  function cell(values, key) {
    return Object.hasOwn(values, key)
      ? { present: true, value: clone(values[key]) }
      : { present: false };
  }
  function matching(actual, expected) {
    return actual.present === expected.present &&
      (!actual.present || equal(actual.value, expected.value));
  }

  // 两份观察没有可信共同基线；仅比较双方，并把数组作为不可拆分的完整配置值。
  function compareCompatibilityObservation(committed, observed, selections = null) {
    const fields = [];
    const walk = (left, right, path) => {
      if (matching(left, right)) return clone(left);
      if (left.present && right.present && record(left.value) && record(right.value)) {
        const next = {};
        const keys = [...new Set([...Object.keys(left.value), ...Object.keys(right.value)])].sort();
        for (const key of keys) {
          if (["__proto__", "constructor", "prototype"].includes(key)) {
            throw error("INVALID_CONFIGURATION_RECOVERY");
          }
          const escaped = key.replaceAll("~", "~0").replaceAll("/", "~1");
          const child = walk(cell(left.value, key), cell(right.value, key), `${path}/${escaped}`);
          if (child.present) next[key] = child.value;
        }
        return { present: true, value: next };
      }
      fields.push({ path, committed: clone(left), observed: clone(right) });
      if (fields.length > MAX_CONFLICT_REVIEW_FIELDS) {
        throw error("CONFIGURATION_CONFLICT_REVIEW_TOO_LARGE");
      }
      if (!selections) return clone(left);
      const side = selections.get(path);
      if (!["committed", "observed"].includes(side)) {
        throw error("INVALID_CONFIGURATION_CONFLICT_CHOICES");
      }
      return clone(side === "committed" ? left : right);
    };
    const keyboard = walk({ present: true, value: committed.keyboard }, {
      present: true,
      value: observed.keyboard,
    }, "/keyboard").value;
    const toolbox = walk({ present: true, value: committed.toolbox }, {
      present: true,
      value: observed.toolbox,
    }, "/toolbox").value;
    if (encode(fields).length > MAX_CONFLICT_REVIEW_BYTES) {
      throw error("CONFIGURATION_CONFLICT_REVIEW_TOO_LARGE");
    }
    if (selections && selections.size !== fields.length) {
      throw error("INVALID_CONFIGURATION_CONFLICT_CHOICES");
    }
    return { fields, keyboard, toolbox };
  }

  // 仅生成旧版设置的反向投影，不写存储；未知字段必须阻止后续回退，不能静默丢弃。
  function planLegacyKeyboardProjection(keyboard, defaults) {
    if (!record(keyboard) || !record(defaults)) throw error("INVALID_KEYBOARD_CONFIGURATION");
    const unknown = Object.keys(keyboard).filter((key) => !Object.hasOwn(defaults, key)).sort();
    if (unknown.length) throw error("UNSUPPORTED_CONFIGURATION_FIELDS", { conflicts: unknown });
    const target = {};
    const remove = [];
    for (const [key, defaultValue] of Object.entries(defaults)) {
      const value = keyboard[key];
      if (
        !Object.hasOwn(keyboard, key) ||
        (Array.isArray(defaultValue)
          ? !Array.isArray(value)
          : typeof value !== typeof defaultValue) ||
        (typeof value === "number" && !Number.isFinite(value)) ||
        encode(value).length > 256 * 1024
      ) throw error("INVALID_KEYBOARD_CONFIGURATION", { conflicts: [key] });
      if (equal(value, defaultValue)) remove.push(key);
      else target[key] = clone(value);
    }
    if (
      !Array.isArray(keyboard.exclusionRules) ||
      keyboard.exclusionRules.some((rule) =>
        !record(rule) || typeof rule.pattern !== "string" || typeof rule.passKeys !== "string"
      )
    ) throw error("INVALID_KEYBOARD_CONFIGURATION", { conflicts: ["exclusionRules"] });
    target.settingsVersion = "2.4.2";
    return { target, remove };
  }

  // 旧排除规则只理解 pattern 和 passKeys；其他字段可能改变语义，回退前必须提示并保留。
  function assertLegacyProjectionCompatible(keyboard) {
    const conflicts = [];
    for (const [index, rule] of keyboard.exclusionRules.entries()) {
      for (const key of Object.keys(rule).sort()) {
        if (key === "pattern" || key === "passKeys") continue;
        const label = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key) ? key : "未知字段";
        conflicts.push(`keyboard.exclusionRules[${index}].${label}`);
      }
    }
    if (conflicts.length) {
      throw error("UNSUPPORTED_CONFIGURATION_FIELDS", { conflicts: [...new Set(conflicts)] });
    }
  }

  // 按计划的 set/remove 顺序计算峰值；只检查，不预留配额或写入频率记录。
  function estimateSyncCapacity(before, steps, budget, limits) {
    if (!Array.isArray(budget)) throw error("INVALID_CONFIGURATION_RECOVERY");
    const projected = clone(before);
    const bytes = () =>
      Object.entries(projected).reduce((n, [key, value]) => n + itemBytes(key, value), 0);
    let peakBytes = bytes();
    let peakItems = Object.keys(projected).length;
    let syncWrites = 0;
    for (const step of steps) {
      const put = Object.entries(step.put || {}).filter(([key, value]) =>
        !Object.hasOwn(projected, key) || !equal(projected[key], value)
      );
      for (const [key, value] of put) {
        const size = itemBytes(key, value);
        if (size > limits.item) {
          throw error("browser-toolbox-sync-quota", {
            quota: "item",
            requiredBytes: size,
            limitBytes: limits.item,
          });
        }
        projected[key] = clone(value);
      }
      if (put.length) syncWrites++;
      peakBytes = Math.max(peakBytes, bytes());
      peakItems = Math.max(peakItems, Object.keys(projected).length);
      const remove = (step.remove || []).filter((key) => Object.hasOwn(projected, key));
      for (const key of remove) delete projected[key];
      if (remove.length) syncWrites++;
      peakBytes = Math.max(peakBytes, bytes());
      peakItems = Math.max(peakItems, Object.keys(projected).length);
    }
    if (peakBytes > limits.total) {
      throw error("browser-toolbox-sync-quota", {
        quota: "total",
        requiredBytes: peakBytes,
        limitBytes: limits.total,
      });
    }
    if (peakItems > limits.items) throw error("CONFIGURATION_SYNC_ITEMS");
    const now = Date.now();
    const times = budget.filter((time) => Number.isFinite(time) && time > now - 3600000);
    if (
      times.filter((time) => time > now - 60000).length + syncWrites > limits.minute ||
      times.length + syncWrites > limits.hour
    ) throw error("CONFIGURATION_SYNC_FREQUENCY");
    return { peakBytes, peakItems, syncWrites };
  }

  function mergeIdentifiedArray(baseline, incoming, current, path, conflicts) {
    const arrays = [baseline, incoming, current];
    const stringLists = ["toolbox.tools.pinnedIds", "toolbox.tools.contextMenu.toolIds"];
    const stringIdentity = stringLists.includes(path) && arrays.every((items) =>
      items.every((item) => typeof item === "string" && item.length > 0) && new Set(items).size === items.length
    );
    const identity = ["id", "pattern"].find((key) => arrays.every((items) => {
      const values = items.map((item) => record(item) && item[key]);
      return values.every((value) => typeof value === "string" && value.length > 0) &&
        new Set(values).size === values.length;
    }));
    if (!identity && !stringIdentity) return null;
    const idOf = (item) => stringIdentity ? item : item[identity];
    const ids = arrays.map((items) => items.map(idOf));
    const maps = arrays.map((items) => new Map(items.map((item) => [idOf(item), item])));
    const all = new Set(ids.flat());
    const merged = new Map();
    for (const id of all) {
      const value = merge(maps[0].get(id), maps[1].get(id), maps[2].get(id), `${path}[${id}]`, conflicts, true);
      if (value !== undefined) merged.set(id, value);
    }
    const baselineOrder = ids[0].filter((id) => maps[1].has(id));
    const incomingOrder = ids[1].filter((id) => maps[0].has(id));
    const reordered = !equal(baselineOrder, incomingOrder);
    const order = (reordered ? ids[1] : ids[2]).filter((id) => merged.has(id));
    const other = reordered ? ids[2] : ids[1];
    for (let index = 0; index < other.length; index++) {
      const id = other[index];
      if (!merged.has(id) || order.includes(id)) continue;
      const next = other.slice(index + 1).find((candidate) => order.includes(candidate));
      if (next !== undefined) order.splice(order.indexOf(next), 0, id);
      else {
        const prior = other.slice(0, index).reverse().find((candidate) => order.includes(candidate));
        if (prior === undefined) order.push(id);
        else order.splice(order.indexOf(prior) + 1, 0, id);
      }
    }
    return order.map((id) => merged.get(id));
  }

  // 用户明确保存时按稳定身份合并对象列表；无法识别身份的数组仍作为整体值。
  function merge(baseline, incoming, current, path = "settings", conflicts = [], preferIncoming = false) {
    if (equal(incoming, baseline)) return clone(current);
    if (equal(current, baseline) || equal(incoming, current)) return clone(incoming);
    if (preferIncoming && [baseline, incoming, current].every(Array.isArray)) {
      const identified = mergeIdentifiedArray(baseline, incoming, current, path, conflicts);
      if (identified) return identified;
    }
    if (record(baseline) && record(incoming) && record(current)) {
      const result = {};
      for (
        const key of new Set([
          ...Object.keys(baseline),
          ...Object.keys(incoming),
          ...Object.keys(current),
        ])
      ) {
        if (["__proto__", "constructor", "prototype"].includes(key)) {
          throw error("INVALID_CONFIGURATION");
        }
        const value = merge(
          baseline[key],
          incoming[key],
          current[key],
          `${path}.${key}`,
          conflicts,
          preferIncoming,
        );
        if (value !== undefined) result[key] = value;
      }
      return result;
    }
    conflicts.push(path);
    return clone(preferIncoming ? incoming : current);
  }

  async function createGeneration(snapshot, operationId, revision) {
    const fields = {};
    const chunks = {};
    for (const [field, value] of Object.entries(snapshot)) {
      const characters = Array.from(JSON.stringify(value));
      const names = [];
      let start = 0;
      while (start < characters.length) {
        const key = `${CHUNK_PREFIX}${operationId}:${field}:${names.length}`;
        let low = 1;
        let high = characters.length - start;
        let length = 0;
        while (low <= high) {
          const middle = Math.floor((low + high) / 2);
          const value = {
            operationId,
            part: names.length,
            text: characters.slice(start, start + middle).join(""),
          };
          if (itemBytes(key, value) <= MAX_CHUNK_BYTES) {
            length = middle;
            low = middle + 1;
          } else high = middle - 1;
        }
        if (!length) throw error("CONFIGURATION_CHUNK_TOO_LARGE");
        chunks[key] = {
          operationId,
          part: names.length,
          text: characters.slice(start, start + length).join(""),
        };
        names.push(key);
        start += length;
      }
      fields[field] = { chunks: names, digest: await digest(value) };
    }
    return { index: { formatVersion: FORMAT_VERSION, operationId, revision, fields }, chunks };
  }

  async function readGeneration(index, local, { legacyLocalChunks = false } = {}) {
    if (
      index?.formatVersion !== FORMAT_VERSION || !record(index.fields) ||
      !Number.isSafeInteger(index.revision) || index.revision < 1 ||
      typeof index.operationId !== "string" || index.operationId.length > 80
    ) {
      throw error("UNSUPPORTED_CONFIGURATION_FORMAT");
    }
    if (Object.values(index.fields).some((field) => !Array.isArray(field?.chunks))) {
      throw error("INVALID_CONFIGURATION_INDEX");
    }
    const names = Object.values(index.fields).flatMap((field) => field.chunks);
    if (
      names.length > 2048 ||
      names.some((name) =>
        typeof name !== "string" || !name.startsWith(`${CHUNK_PREFIX}${index.operationId}:`)
      )
    ) {
      throw error("INVALID_CONFIGURATION_INDEX");
    }
    const stored = await local.get(names);
    const result = {};
    for (const [field, descriptor] of Object.entries(index.fields)) {
      if (
        ["__proto__", "constructor", "prototype"].includes(field) || !descriptor.chunks.length ||
        descriptor.chunks.some((name, part) =>
          name !== `${CHUNK_PREFIX}${index.operationId}:${field}:${part}`
        )
      ) {
        throw error("INVALID_CONFIGURATION_INDEX");
      }
      const text = descriptor.chunks.map((name, part) => {
        const chunk = stored[name];
        if (
          chunk?.operationId !== index.operationId || chunk.part !== part ||
          typeof chunk.text !== "string" ||
          (legacyLocalChunks
              ? new TextEncoder().encode(name).length + encode(chunk).length
              : itemBytes(name, chunk)) > MAX_CHUNK_BYTES
        ) {
          throw error("INCOMPLETE_CONFIGURATION_GENERATION");
        }
        return chunk.text;
      }).join("");
      const value = JSON.parse(text);
      if (await digest(value) !== descriptor.digest) throw error("CONFIGURATION_DIGEST_MISMATCH");
      result[field] = value;
    }
    return result;
  }

  class ConfigurationWriter {
    constructor(
      {
        storage,
        defaults,
        migrateLegacy,
        migrateToolbox,
        validateToolbox,
        onCommit = () => {},
        afterStep = () => {},
      },
    ) {
      Object.assign(this, {
        storage,
        defaults,
        migrateLegacy,
        migrateToolbox,
        validateToolbox,
        onCommit,
        afterStep,
      });
      this.queue = Promise.resolve();
      this.lastSnapshot = null;
      this.busy = false;
      this.dirty = true;
      this.lastCaptureStatus = "none";
      this.ownedChanges = new Map();
      this.toolboxChanges = 0;
      // 仅在当前后台实例内存中保存由弹窗创建的整站禁用规则快照，绝不落盘；重启、导入、恢复或规则变化即清除。
      this.popupCreatedSiteRules = new Map();
      this.storage.onChanged?.addListener?.((changes, area) => {
        if (!["sync", "local"].includes(area)) return;
        const relevant = area === "sync"
          ? new Set([...this.keyboardKeys, "settingsVersion", KEYS.toolbox, KEYS.legacyToolbox])
          : new Set([
            KEYS.toolbox,
            KEYS.legacyToolbox,
            KEYS.index,
            KEYS.schema9Projection,
            ROLLBACK_JOURNAL_KEY,
            SYNC_PUBLISH_JOURNAL_KEY,
          ]);
        for (const [key, change] of Object.entries(changes)) {
          if (
            !relevant.has(key) &&
            !(area === "local" &&
              (key.startsWith(CHUNK_PREFIX) || key.startsWith(M2_CONFLICT_CAPTURE_PREFIX)))
          ) continue;
          const expected = this.ownedChanges.get(`${area}.${key}`);
          const actual = Object.hasOwn(change, "newValue")
            ? { present: true, value: change.newValue }
            : { present: false };
          if (!expected || !matching(actual, expected)) {
            this.dirty = true;
            if (key === KEYS.toolbox || key === KEYS.legacyToolbox) {
              this.toolboxChanges++;
              this.popupCreatedSiteRules.clear();
            }
          }
        }
      });
    }

    enqueue(task) {
      const result = this.queue.then(task);
      this.queue = result.catch(() => {});
      return result;
    }

    // 模板是独立设备本地资源，不进入同步设置及既有配置备份。
    readMarkdownPresets() {
      return this.enqueue(async () => this.readMarkdownPresetsInternal());
    }

    async readMarkdownPresetsInternal() {
      const key = "browserToolboxMarkdownPresets";
      const stored = (await this.storage.local.get(key))[key];
      if (stored == null) return { version: 1, revision: 0, items: [] };
      if (stored.version !== 1 || !Number.isSafeInteger(stored.revision) || stored.revision < 0 ||
        !Array.isArray(stored.items) || stored.items.length > 32 ||
        new TextEncoder().encode(JSON.stringify(stored)).length > 128 * 1024) {
        throw error("INVALID_MARKDOWN_PRESETS");
      }
      const templates = globalThis.BrowserToolboxMarkdownTemplates;
      if (!templates) throw error("MARKDOWN_PRESETS_UNAVAILABLE");
      const ids = new Set(templates.BUILTIN_TEMPLATES.map((item) => item.id));
      const items = stored.items.map((item) => {
        const normalized = templates.normalizeTemplate(item);
        if (ids.has(normalized.id)) throw error("INVALID_MARKDOWN_PRESETS");
        ids.add(normalized.id);
        return normalized;
      });
      return { version: 1, revision: stored.revision, items };
    }

    saveMarkdownPresets({ expectedRevision, items } = {}) {
      // 进队列前截取输入，避免等待期间被调用方修改。
      const captured = clone(items);
      return this.enqueue(async () => {
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
          !Array.isArray(captured) || captured.length > 32) throw error("INVALID_MARKDOWN_PRESETS");
        const previous = await this.readMarkdownPresetsInternal();
        if (previous.revision !== expectedRevision) throw error("MARKDOWN_PRESETS_CONFLICT");
        const templates = globalThis.BrowserToolboxMarkdownTemplates;
        if (!templates) throw error("MARKDOWN_PRESETS_UNAVAILABLE");
        const ids = new Set(templates.BUILTIN_TEMPLATES.map((item) => item.id));
        const normalized = captured.map((item) => {
          const result = templates.normalizeTemplate(item);
          if (ids.has(result.id)) throw error("INVALID_MARKDOWN_PRESETS");
          ids.add(result.id);
          return result;
        });
        const next = { version: 1, revision: previous.revision + 1, items: normalized };
        const key = "browserToolboxMarkdownPresets";
        if (new TextEncoder().encode(JSON.stringify(next)).length > 128 * 1024) {
          throw error("MARKDOWN_PRESETS_TOO_LARGE");
        }
        await this.storage.local.set({ [key]: next });
        const verified = await this.readMarkdownPresetsInternal();
        if (!equal(verified, next)) throw error("MARKDOWN_PRESETS_WRITE_FAILED");
        return verified;
      });
    }

    get keyboardKeys() {
      return Object.keys(this.defaults());
    }

    cleanToolbox(value) {
      const next = clone(value);
      next.keyboard ||= {};
      next.keyboard.keyMappings = "";
      for (const key of this.keyboardKeys) if (key !== "keyMappings") delete next.keyboard[key];
      next.searchEngines = "";
      next.exclusionRules = [];
      return next;
    }

    validateKeyboard(value) {
      const defaults = this.defaults();
      const result = {};
      for (const key of this.keyboardKeys) {
        const item = value[key];
        if (
          Array.isArray(defaults[key]) ? !Array.isArray(item) : typeof item !== typeof defaults[key]
        ) throw error("INVALID_KEYBOARD_CONFIGURATION", { conflicts: [key] });
        if (
          typeof item === "number" && !Number.isFinite(item) || encode(item).length > 256 * 1024
        ) throw error("INVALID_KEYBOARD_CONFIGURATION", { conflicts: [key] });
        result[key] = clone(item);
      }
      if (
        result.exclusionRules.some((rule) =>
          !record(rule) || typeof rule.pattern !== "string" ||
          typeof rule.passKeys !== "string"
        )
      ) {
        throw error("INVALID_KEYBOARD_CONFIGURATION", { conflicts: ["exclusionRules"] });
      }
      return result;
    }

    validateCompleteKeyboard(value) {
      if (!record(value)) throw error("INVALID_KEYBOARD_CONFIGURATION");
      const unknown = Object.keys(value).filter((key) => !this.keyboardKeys.includes(key)).sort();
      if (unknown.length) throw error("UNSUPPORTED_CONFIGURATION_FIELDS", { conflicts: unknown });
      if (!equal(Object.keys(value).sort(), [...this.keyboardKeys].sort())) {
        throw error("INVALID_KEYBOARD_CONFIGURATION");
      }
      return this.validateKeyboard(value);
    }

    async source() {
      const [syncKeyboard, syncToolbox, localToolbox] = await Promise.all([
        this.storage.sync.get([...this.keyboardKeys, "settingsVersion", "newTabUrl"]),
        this.storage.sync.get([KEYS.toolbox, KEYS.legacyToolbox]),
        this.storage.local.get([KEYS.toolbox, KEYS.legacyToolbox]),
      ]);
      let selected = null;
      for (const key of [KEYS.toolbox, KEYS.legacyToolbox]) {
        for (const [area, values] of [["local", localToolbox], ["sync", syncToolbox]]) {
          if (record(values[key])) {
            selected = { value: values[key], area, legacy: key === KEYS.legacyToolbox };
            break;
          }
        }
        if (selected) break;
      }
      if (!selected && [syncToolbox, localToolbox].some((values) =>
        [KEYS.toolbox, KEYS.legacyToolbox].some((key) => Object.hasOwn(values, key))
      )) throw error("INVALID_CONFIGURATION_RECOVERY");
      const keyboard = this.validateKeyboard(
        Object.assign(clone(this.defaults()), this.migrateLegacy(clone(syncKeyboard))),
      );
      const legacyImplicitSearch = await this.usesLegacyImplicitSearch(syncKeyboard);
      if (legacyImplicitSearch === "pending") keyboard.searchEngines = OLD_SEARCH_DEFAULT;
      const toolbox = this.cleanToolbox(
        this.validateToolbox(this.migrateToolbox(selected?.value || {})),
      );
      const area = toolbox.general?.browserSyncEnabled === false ? "local" : "sync";
      return {
        keyboard,
        toolbox,
        area,
        raw: { syncKeyboard, syncToolbox, localToolbox },
        legacyImplicitSearch,
        sourceVersion: syncKeyboard.settingsVersion || "pre-2.0",
        legacy: selected?.legacy || false,
        // 迁移器支持的未知顶层字段留在当前配置；旧版备份只收已识别字段，避免复制不明隐私数据。
        legacyBackup: selected && selected.value.schemaVersion !== toolbox.schemaVersion
          ? Object.fromEntries(
            Object.entries(selected.value).filter(([key]) =>
              Object.hasOwn(this.migrateToolbox({}), key) || key === "gestureBindings"
            ),
          )
          : null,
      };
    }

    async usesLegacyImplicitSearch(syncKeyboard) {
      if (
        Object.hasOwn(syncKeyboard, "searchEngines") ||
        this.defaults().searchEngines !== NEW_SEARCH_DEFAULT
      ) return false;
      const stored = await this.storage.local.get([KEYS.state, KEYS.index]);
      const state = stored[KEYS.state];
      if (!state) return false;
      try {
        this.assertRecoveryState(state);
        const expectedDigest = await digest(OLD_SEARCH_DEFAULT);
        if (state.phase === "COMMITTED" && !state.code &&
          equal(stored[KEYS.index], state.committedIndex) &&
          state.afterSnapshot?.keyboard?.searchEngines === OLD_SEARCH_DEFAULT &&
          state.committedIndex?.fields?.searchEngines?.digest === expectedDigest) {
          const committed = await this.loadCommitted(state, stored[KEYS.index]);
          return !this.generationFailure && committed?.keyboard?.searchEngines === OLD_SEARCH_DEFAULT
            ? "committed" : false;
        }
        // 未完成的本机事务沿用前后均一致的旧规则，才能在重启时安全恢复。
        return ["PREPARED", "APPLYING", "RECOVERING"].includes(state.phase) &&
          state.beforeSnapshot?.keyboard?.searchEngines === OLD_SEARCH_DEFAULT &&
          state.afterSnapshot?.keyboard?.searchEngines === OLD_SEARCH_DEFAULT &&
          state.beforeIndex?.fields?.searchEngines?.digest === expectedDigest &&
          state.afterIndex?.fields?.searchEngines?.digest === expectedDigest ? "pending" : false;
      } catch (_) {
        // 证据不完整时不猜测；既有冲突检测继续保护原配置。
        return false;
      }
    }

    snapshot(value, revision) {
      return {
        keyboard: clone(value.keyboard),
        toolbox: clone(value.toolbox),
        area: value.area,
        revision,
      };
    }

    keyboardSettings(value) {
      return { ...clone(value.keyboard), settingsVersion: "2.4.2" };
    }

    view(value) {
      return {
        keyboard: this.keyboardSettings(value),
        toolboxSource: {
          value: clone(value.toolbox),
          area: value.area,
          legacy: false,
          canonicalPresent: true,
        },
        revision: value.revision,
        formatVersion: FORMAT_VERSION,
      };
    }

    async loadCommitted(state, index) {
      const committedIndex = state?.committedIndex || index;
      if (!committedIndex) return null;
      if (committedIndex.formatVersion !== FORMAT_VERSION) {
        throw error("UNSUPPORTED_CONFIGURATION_FORMAT");
      }
      this.generationFailure = null;
      const expected = [...this.keyboardKeys, "toolbox"].sort();
      if (!equal(Object.keys(committedIndex.fields || {}).sort(), expected)) {
        throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
      }
      try {
        // 已存在的本机代次可能由旧字节算法切片；读取时保留兼容，新同步代次仍按新规则重切。
        const fields = await readGeneration(committedIndex, this.storage.local, {
          legacyLocalChunks: true,
        });
        const keyboard = this.validateKeyboard(fields);
        return this.committedSnapshot(keyboard, fields.toolbox, committedIndex.revision);
      } catch (failure) {
        // 分片不完整时只使用与已提交摘要逐项相符的快照，不能拿默认值或旧迁移基线顶替。
        for (const candidate of [this.lastSnapshot, state?.afterSnapshot, state?.beforeSnapshot]) {
          if (!candidate || candidate.revision !== committedIndex.revision) continue;
          const fields = { ...candidate.keyboard, toolbox: candidate.toolbox };
          if (!equal(Object.keys(fields).sort(), expected)) continue;
          const valid = await Promise.all(
            expected.map(async (field) =>
              await digest(fields[field]) === committedIndex.fields[field].digest
            ),
          );
          if (!valid.every(Boolean)) continue;
          this.validateKeyboard(candidate.keyboard);
          const snapshot = this.committedSnapshot(
            candidate.keyboard,
            candidate.toolbox,
            candidate.revision,
          );
          this.generationFailure = failure.code || "CONFIGURATION_UNAVAILABLE";
          return snapshot;
        }
        throw failure;
      }
    }

    // 只延后完整 v11 的版本标记，真实字段变化、旧版投影和故障恢复继续走原事务。
    canDeferToolboxVersion(source, raw = this.physicalToolbox(source)) {
      const physical = this.physicalToolbox(source);
      if (
        source.legacy || raw?.schemaVersion !== 11 || physical?.schemaVersion !== 11 ||
        this.hasAmbiguousPhysicalToolbox(source) ||
        !Object.hasOwn(source.raw[source.area + "Toolbox"], KEYS.toolbox)
      ) {
        return false;
      }
      const clean = this.cleanToolbox(physical);
      return equal(clean, this.cleanToolbox(raw)) &&
        globalThis.BrowserToolboxSettingsMigrations?.isVersionOnlyUpgrade(clean, source.toolbox);
    }

    committedSnapshot(keyboard, rawToolbox, revision) {
      if (!record(rawToolbox) || !Number.isSafeInteger(rawToolbox.schemaVersion) ||
        rawToolbox.schemaVersion < 0) throw error("INVALID_CONFIGURATION_RECOVERY");
      const migrate = this.migrateToolbox || globalThis.BrowserToolboxSettingsMigrations?.migrate;
      const currentVersion = migrate ? migrate({}).schemaVersion : rawToolbox?.schemaVersion;
      const oldVersion = rawToolbox.schemaVersion;
      // 先由调用方核对原始代次摘要，再迁移旧设置；未来版本仍由校验器拒绝。
      const toolbox = oldVersion < currentVersion
        ? this.validateBackupToolbox(rawToolbox)
        : this.validateToolbox(rawToolbox);
      const result = this.snapshot({
        keyboard,
        toolbox,
        area: toolbox.general?.browserSyncEnabled === false ? "local" : "sync",
      }, revision);
      if (oldVersion < currentVersion) {
        Object.defineProperty(result, "rawToolbox", { value: clone(rawToolbox) });
      }
      return result;
    }

    physicalToolbox(source) {
      for (const key of [KEYS.toolbox, KEYS.legacyToolbox]) {
        for (const area of ["localToolbox", "syncToolbox"]) {
          if (record(source.raw[area][key])) return source.raw[area][key];
        }
      }
      return null;
    }

    async loadGuardedCommitted({ state, index, conflictPending }) {
      const pending = state && !["COMMITTED", "ABORTED"].includes(state.phase);
      // 冲突阻止恢复时，首次提交的后像即使已有索引也不能被当作已提交代次。
      const committedIndex = conflictPending && pending ? state.beforeIndex || null : index;
      const evidence = conflictPending && pending ? { ...state, committedIndex } : state;
      return await this.loadCommitted(evidence, committedIndex);
    }

    assertRecoveryState(state) {
      if (
        !state || state.formatVersion !== FORMAT_VERSION ||
        !["PREPARED", "APPLYING", "RECOVERING", "COMMITTED", "ABORTED"].includes(state.phase)
      ) throw error("INVALID_CONFIGURATION_RECOVERY");
      if (
        !Array.isArray(state.steps) || state.steps.length > 12 ||
        typeof state.operationId !== "string" || state.operationId.length > 80
      ) {
        throw error("INVALID_CONFIGURATION_RECOVERY");
      }
      const allowedSync = new Set([...this.keyboardKeys, "settingsVersion", KEYS.toolbox]);
      if (
        state.garbage && (!Array.isArray(state.garbage) || state.garbage.length > 2048 ||
          state.garbage.some((key) => typeof key !== "string" || !key.startsWith(CHUNK_PREFIX)))
      ) {
        throw error("INVALID_CONFIGURATION_RECOVERY");
      }
      for (const step of state.steps) {
        if (!["sync", "local"].includes(step.area) || !record(step.cells)) {
          throw error("INVALID_CONFIGURATION_RECOVERY");
        }
        for (const [key, images] of Object.entries(step.cells)) {
          const allowed = step.area === "sync"
            ? allowedSync.has(key)
            : key === KEYS.toolbox || key === KEYS.index ||
              key.startsWith(`${CHUNK_PREFIX}${state.operationId}:`) ||
              (key === `browserToolboxCursor-${state.operationId}` &&
                key === state.afterSnapshot?.toolbox?.cursor?.localAssetId &&
                images.before?.present === false && images.after?.present === true &&
                globalThis.BrowserToolboxCursorAsset?.isSafeAsset(images.after.value));
          if (
            !allowed || typeof images.before?.present !== "boolean" ||
            typeof images.after?.present !== "boolean"
          ) throw error("INVALID_CONFIGURATION_RECOVERY");
        }
      }
    }

    async writeImage(step, direction, pending) {
      const area = this.storage[step.area];
      const values = await area.get(Object.keys(step.cells));
      const put = {};
      const remove = [];
      const conflicts = [];
      for (const [key, images] of Object.entries(step.cells)) {
        const actual = cell(values, key);
        const target = images[direction];
        if (matching(actual, target)) continue;
        if (!matching(actual, images[direction === "after" ? "before" : "after"])) {
          conflicts.push(
            `${step.area}.${
              key === KEYS.index || key.startsWith(CHUNK_PREFIX) ? "keyboardGeneration" : key
            }`,
          );
          continue;
        }
        if (target.present) put[key] = clone(target.value);
        else remove.push(key);
      }
      // 外部冲突整步停止；补偿时可安全恢复其余仍属于本次写入的字段。
      if (conflicts.length && direction === "after") {
        throw error("CONFIGURATION_RECOVERY_CONFLICT", { conflicts });
      }
      // 同一套归属检查覆盖正向写入、重放和反向补偿。键位及代次仍按原步骤批量写入。
      const change = globalThis.BrowserToolboxSettingsStorage?.changeOwnedValue;
      if (change && (Object.hasOwn(put, KEYS.toolbox) || remove.includes(KEYS.toolbox))) {
        const key = KEYS.toolbox;
        await change(this.storage, step.area, key, values[key], put[key], undefined, pending);
        delete put[key];
        if (remove.includes(key)) remove.splice(remove.indexOf(key), 1);
      }
      if (Object.keys(put).length) await area.set(put);
      if (remove.length) await area.remove(remove);
      if (!Object.keys(put).length && !remove.length) return conflicts;
      const verified = await area.get([...Object.keys(put), ...remove]);
      for (const key of [...Object.keys(put), ...remove]) {
        if (!matching(cell(verified, key), step.cells[key][direction])) {
          throw error("CONFIGURATION_READBACK_FAILED");
        }
      }
      return conflicts;
    }

    // 投影只选一个区域，不能证明切区后原处仍为空。仅检查实际含工具箱步骤的事务。
    verifyToolboxLocations(steps, actual, area, version) {
      if (!steps.some((step) => Object.hasOwn(step.cells, KEYS.toolbox))) return;
      const other = area === "sync" ? "local" : "sync";
      // source 并行读取两区后仍会等待其他设置。此时收到的新通知会使刚取得的快照失效。
      if (
        version !== this.toolboxChanges ||
        Object.hasOwn(actual.raw[other + "Toolbox"], KEYS.toolbox) ||
        !Object.hasOwn(actual.raw[area + "Toolbox"], KEYS.toolbox) ||
        steps.some((step) =>
          step.cells[KEYS.toolbox] && !matching(
            cell(actual.raw[step.area + "Toolbox"], KEYS.toolbox),
            step.cells[KEYS.toolbox].after,
          )
        )
      ) throw error("CONFIGURATION_RECOVERY_CONFLICT", { conflicts: ["configuration"] });
    }

    async persist(state) {
      await this.storage.local.set({ [KEYS.state]: clone(state) });
    }

    async compatibilityConflictKeys() {
      const area = this.storage.local;
      const names = typeof area.getKeys === "function"
        ? await area.getKeys()
        : Object.keys(await area.get(null));
      return names.filter((name) => name.startsWith(M2_CONFLICT_CAPTURE_PREFIX)).sort();
    }

    assertSupportedObservationOptions(value, depth = 0) {
      if (depth > 32) throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
      if (Array.isArray(value)) {
        for (const item of value) this.assertSupportedObservationOptions(item, depth + 1);
        return;
      }
      if (!record(value)) return;
      if (typeof value.commandName === "string" && record(value.options)) {
        const command = globalThis.BrowserToolboxCommandDefinitions?.getCommand(value.commandName);
        for (const [key, option] of Object.entries(value.options)) {
          const rule = command?.optionSchema?.[key] || command?.parameterSchema?.[key];
          if (
            /token|cookie|password|secret|authorization|credential|api[-_]?key/i.test(key) ||
            !rule || !["boolean", "string", "enum", "mappingScalar"].includes(rule.type) ||
            !["boolean", "string", "number"].includes(typeof option) ||
            typeof option === "number" && !Number.isFinite(option) ||
            rule.type === "boolean" && typeof option !== "boolean" ||
            rule.type === "string" && typeof option !== "string" ||
            rule.type === "enum" && !rule.values?.includes(option) ||
            typeof option === "string" && rule.maxLength != null && option.length > rule.maxLength
          ) throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
        }
      }
      for (const child of Object.values(value)) {
        this.assertSupportedObservationOptions(child, depth + 1);
      }
    }

    validateCompatibilityObservation(snapshot) {
      if (
        !record(snapshot) ||
        !equal(Object.keys(snapshot).sort(), ["area", "keyboard", "toolbox"]) ||
        !["local", "sync"].includes(snapshot.area)
      ) throw error("INVALID_CONFIGURATION_RECOVERY");
      const keyboard = this.validateCompleteKeyboard(snapshot.keyboard);
      assertLegacyProjectionCompatible(keyboard);
      const collect = globalThis.BrowserToolboxSettingsMigrations?.collectSettingsUnknownFields;
      if (typeof collect !== "function" || collect(snapshot.toolbox).length) {
        throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
      }
      this.assertSupportedObservationOptions(snapshot.toolbox);
      const toolbox = this.validateBackupToolbox(snapshot.toolbox);
      if (
        !equal(toolbox, snapshot.toolbox) &&
        !globalThis.BrowserToolboxSettingsMigrations?.isVersionOnlyUpgrade(
          snapshot.toolbox,
          toolbox,
        )
      ) throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
      const area = toolbox.general?.browserSyncEnabled === false ? "local" : "sync";
      if (area !== snapshot.area) throw error("INVALID_CONFIGURATION_RECOVERY");
    }

    async inspectCompatibilityConflictObservation(input) {
      const saved = clone(input);
      if (
        !record(saved) || saved.formatVersion !== FORMAT_VERSION ||
        !["m2-conflict-observation", "m2-conflict-marker", "m2-field-archive"].includes(saved.kind) ||
        typeof saved.capturedAt !== "string" || !Number.isFinite(Date.parse(saved.capturedAt)) ||
        typeof saved.recordDigest !== "string" || !/^[a-f0-9]{64}$/.test(saved.recordDigest)
      ) throw error("INVALID_CONFIGURATION_RECOVERY");
      const expected = saved.kind === "m2-conflict-observation"
        ? ["capturedAt", "committed", "formatVersion", "kind", "observed", "recordDigest"]
        : saved.kind === "m2-field-archive"
        ? ["capturedAt", "fields", "formatVersion", "kind", "recordDigest"]
        : ["capturedAt", "formatVersion", "kind", "reason", "recordDigest"];
      if (!equal(Object.keys(saved).sort(), expected)) {
        throw error("INVALID_CONFIGURATION_RECOVERY");
      }
      const { recordDigest, ...body } = saved;
      if (await digest(body) !== recordDigest) throw error("CONFIGURATION_DIGEST_MISMATCH");
      if (saved.kind === "m2-conflict-marker") {
        if (!["unsupported", "quota"].includes(saved.reason)) {
          throw error("INVALID_CONFIGURATION_RECOVERY");
        }
      } else if (saved.kind === "m2-field-archive") {
        if (!Array.isArray(saved.fields) || !saved.fields.length || saved.fields.length > MAX_CONFLICT_REVIEW_FIELDS) {
          throw error("INVALID_CONFIGURATION_RECOVERY");
        }
        const seen = new Set();
        for (const field of saved.fields) {
          if (!record(field) || !equal(Object.keys(field).sort(), ["committed", "observed", "path"]) ||
            typeof field.path !== "string" || !field.path.startsWith("/keyboard/") ||
            seen.has(field.path) || !this.keyboardKeys.includes(field.path.slice("/keyboard/".length))) {
            throw error("INVALID_CONFIGURATION_RECOVERY");
          }
          seen.add(field.path);
          const name = field.path.slice("/keyboard/".length);
          for (const item of [field.committed, field.observed]) {
            if (!record(item) || !equal(Object.keys(item).sort(), ["present", "value"]) || item.present !== true) {
              throw error("INVALID_CONFIGURATION_RECOVERY");
            }
            const keyboard = { ...clone(this.defaults()), [name]: clone(item.value) };
            this.validateKeyboard(keyboard);
            if (name === "exclusionRules") assertLegacyProjectionCompatible(keyboard);
          }
        }
        if (encode(saved.fields).length > MAX_CONFLICT_REVIEW_BYTES) {
          throw error("CONFIGURATION_CONFLICT_REVIEW_TOO_LARGE");
        }
      } else {
        this.validateCompatibilityObservation(saved.committed);
        this.validateCompatibilityObservation(saved.observed);
      }
      return saved;
    }

    async compatibilityConflictStatus(keys) {
      if (!keys.length) return "none";
      const values = await this.storage.local.get(keys);
      let status = "saved";
      for (const key of keys) {
        try {
          if (!this.validCompatibilityConflictKey(key)) {
            throw error("INVALID_CONFIGURATION_RECOVERY");
          }
          const saved = await this.inspectCompatibilityConflictObservation(values[key]);
          if (saved.kind === "m2-field-archive") throw error("INVALID_CONFIGURATION_RECOVERY");
          if (saved.kind === "m2-conflict-marker") {
            if (saved.reason === "quota" || status !== "quota") status = saved.reason;
          }
        } catch (_) {
          return "invalid";
        }
      }
      return status;
    }

    validCompatibilityConflictKey(key) {
      return typeof key === "string" && key.startsWith(M2_CONFLICT_CAPTURE_PREFIX) &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(
          key.slice(M2_CONFLICT_CAPTURE_PREFIX.length),
        );
    }

    validCompatibilityObservationKey(key) {
      if (this.validCompatibilityConflictKey(key)) return true;
      return typeof key === "string" && key.startsWith(M2_CONFLICT_ARCHIVE_PREFIX) &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(
          key.slice(M2_CONFLICT_ARCHIVE_PREFIX.length),
        );
    }

    async saveCompatibilityConflictObservation(committed, source, { forceMarker = false } = {}) {
      const asObservation = (snapshot) => ({
        keyboard: clone(snapshot.keyboard),
        toolbox: clone(snapshot.toolbox),
        area: snapshot.area,
      });
      const capturedAt = new Date().toISOString();
      let body;
      try {
        if (forceMarker) throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
        const before = asObservation(committed);
        const observed = asObservation(source);
        this.validateCompatibilityObservation(before);
        this.validateCompatibilityObservation(observed);
        body = {
          formatVersion: FORMAT_VERSION,
          kind: "m2-conflict-observation",
          capturedAt,
          committed: before,
          observed,
        };
      } catch (failure) {
        if (failure?.code !== "UNSUPPORTED_CONFIGURATION_FIELDS") throw failure;
        // 未知字段可能包含不属于配置备份的内容，只保留不含正文的阻断标记。
        body = {
          formatVersion: FORMAT_VERSION,
          kind: "m2-conflict-marker",
          capturedAt,
          reason: "unsupported",
        };
      }
      try {
        return await this.appendCompatibilityConflictObservation(body);
      } catch (failure) {
        if (
          body.kind !== "m2-conflict-observation" ||
          !["CONFIGURATION_BACKUP_QUOTA", "CONFIGURATION_LOCAL_QUOTA"].includes(failure?.code)
        ) throw failure;
        // 正文超额时优先保留更小的阻断标记；标记也放不下时保留原数据并报告失败。
        return await this.appendCompatibilityConflictObservation({
          formatVersion: FORMAT_VERSION,
          kind: "m2-conflict-marker",
          capturedAt,
          reason: "quota",
        });
      }
    }

    async appendCompatibilityConflictObservation(body) {
      const saved = { ...body, recordDigest: await digest(body) };
      await this.inspectCompatibilityConflictObservation(saved);
      const key = `${M2_CONFLICT_CAPTURE_PREFIX}${crypto.randomUUID()}`;
      const local = await this.storage.local.get(null);
      if (Object.hasOwn(local, key)) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      const bytes = itemBytes(key, saved);
      const owned = Object.entries(local).filter(([name]) =>
        name.startsWith(CHUNK_PREFIX) || name.startsWith(ROLLBACK_BACKUP_PREFIX) ||
        name.startsWith(IMPORT_BACKUP_PREFIX) || name.startsWith(TRANSITION_RECORD_PREFIX) ||
        name === ROLLBACK_JOURNAL_KEY || name === SYNC_PUBLISH_JOURNAL_KEY ||
        Object.values(KEYS).includes(name) && name !== KEYS.toolbox
      ).reduce((total, [name, value]) => total + itemBytes(name, value), bytes);
      if (owned > MAX_BACKUP_BYTES) throw error("CONFIGURATION_BACKUP_QUOTA");
      const used = typeof this.storage.local.getBytesInUse === "function"
        ? await this.storage.local.getBytesInUse(null)
        : Object.entries(local).reduce((total, [name, value]) => total + itemBytes(name, value), 0);
      if (used + bytes > (this.storage.local.QUOTA_BYTES || 10 * 1024 * 1024)) {
        throw error("CONFIGURATION_LOCAL_QUOTA");
      }
      if (Object.hasOwn(await this.storage.local.get(key), key)) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      await this.storage.local.set({ [key]: saved });
      const stored = (await this.storage.local.get(key))[key];
      if (!equal(saved, stored)) throw error("CONFIGURATION_READBACK_FAILED");
      await this.inspectCompatibilityConflictObservation(stored);
      await this.afterStep("compatibility-conflict-observation", { key });
      return saved.kind === "m2-conflict-marker" ? saved.reason : "saved";
    }

    listCompatibilityConflictObservations() {
      return this.enqueue(async () => {
        const area = this.storage.local;
        const names = typeof area.getKeys === "function"
          ? await area.getKeys()
          : Object.keys(await area.get(null));
        const keys = names.filter((name) =>
          name.startsWith(M2_CONFLICT_CAPTURE_PREFIX) || name.startsWith(M2_CONFLICT_ARCHIVE_PREFIX)
        ).sort((left, right) =>
          Number(left.startsWith(M2_CONFLICT_ARCHIVE_PREFIX)) -
            Number(right.startsWith(M2_CONFLICT_ARCHIVE_PREFIX)) || left.localeCompare(right)
        );
        const values = await this.storage.local.get(keys);
        const result = [];
        for (const key of keys) {
          try {
            if (!this.validCompatibilityObservationKey(key)) {
              throw error("INVALID_CONFIGURATION_RECOVERY");
            }
            const saved = await this.inspectCompatibilityConflictObservation(values[key]);
            if (saved.kind === "m2-field-archive" && !key.startsWith(M2_CONFLICT_ARCHIVE_PREFIX)) {
              throw error("INVALID_CONFIGURATION_RECOVERY");
            }
            result.push({
              key,
              status: saved.kind === "m2-field-archive" && key.startsWith(M2_CONFLICT_ARCHIVE_PREFIX)
                ? "field-archive"
                : saved.kind === "m2-conflict-marker"
                ? saved.reason
                : key.startsWith(M2_CONFLICT_ARCHIVE_PREFIX) ? "archived" : "saved",
              capturedAt: saved.capturedAt,
            });
          } catch (_) {
            result.push({ key, status: "invalid" });
          }
        }
        return result;
      });
    }

    exportCompatibilityConflictObservation(key) {
      return this.enqueue(async () => {
        if (!this.validCompatibilityObservationKey(key)) {
          throw error("INVALID_CONFIGURATION_RECOVERY");
        }
        const saved = await this.inspectCompatibilityConflictObservation(
          (await this.storage.local.get(key))[key],
        );
        if (!["m2-conflict-observation", "m2-field-archive"].includes(saved.kind) ||
          saved.kind === "m2-field-archive" && !key.startsWith(M2_CONFLICT_ARCHIVE_PREFIX)) {
          throw error(
            saved.reason === "quota"
              ? "CONFIGURATION_BACKUP_QUOTA"
              : "UNSUPPORTED_CONFIGURATION_FIELDS",
          );
        }
        const again = (await this.storage.local.get(key))[key];
        if (!equal(saved, again)) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        return {
          ...saved,
          writeAllowed: false,
          releaseAllowed: false,
          lineageVerified: false,
          pointInTimeVerified: false,
          includesUnknownTopLevelSyncKeys: false,
          includesSeparateLocalCursorAssets: false,
          restorableAsSettings: false,
        };
      });
    }

    async readCompatibilityConflictReview(key, expectedDigest, selections) {
      if (!this.validCompatibilityObservationKey(key)) throw error("INVALID_CONFIGURATION_RECOVERY");
      const saved = await this.inspectCompatibilityConflictObservation(
        (await this.storage.local.get(key))[key],
      );
      if (saved.kind !== "m2-conflict-observation") {
        throw error(
          saved.reason === "quota"
            ? "CONFIGURATION_BACKUP_QUOTA"
            : "UNSUPPORTED_CONFIGURATION_FIELDS",
        );
      }
      if (expectedDigest !== undefined && saved.recordDigest !== expectedDigest) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      const result = compareCompatibilityObservation(saved.committed, saved.observed, selections);
      if (!equal(saved, (await this.storage.local.get(key))[key])) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      return { saved, ...result };
    }

    // 仅识别这次版本默认值变化；无法证明来源时仍须由用户选择当前值。
    isSearchDefaultConflict(saved) {
      if (saved?.kind !== "m2-conflict-observation") return false;
      const fields = compareCompatibilityObservation(saved.committed, saved.observed).fields;
      return fields.length === 1 && fields[0].path === "/keyboard/searchEngines" &&
        fields[0].committed.present && fields[0].committed.value === OLD_SEARCH_DEFAULT &&
        fields[0].observed.present && fields[0].observed.value === NEW_SEARCH_DEFAULT &&
        this.defaults().searchEngines === NEW_SEARCH_DEFAULT;
    }

    async migrateImplicitSearchDefault(previous, committed, source = null) {
      const keys = previous.conflictKeys || [];
      if (
        previous.transitionPending || previous.state?.phase !== "COMMITTED" || previous.state.code ||
        !equal(previous.index, previous.state.committedIndex) || !committed || this.generationFailure ||
        keys.length > 1
      ) return false;
      let archived;
      try {
        source ||= await this.source();
        if (source.legacyImplicitSearch !== "committed" ||
          source.keyboard.searchEngines !== NEW_SEARCH_DEFAULT ||
          committed.keyboard.searchEngines !== OLD_SEARCH_DEFAULT) return false;
        const asObservation = (value) => ({
          keyboard: clone(value.keyboard), toolbox: clone(value.toolbox), area: value.area,
        });
        const oldSource = asObservation(source);
        oldSource.keyboard.searchEngines = OLD_SEARCH_DEFAULT;
        if (!equal(oldSource, asObservation(committed))) return false;
        if (committed.rawToolbox) {
          const physical = this.physicalToolbox(source);
          if (!physical || this.hasAmbiguousPhysicalToolbox(source) ||
            !equal(this.cleanToolbox(physical), committed.rawToolbox)) return false;
        }
        if (keys.length) {
          if (!this.validCompatibilityConflictKey(keys[0])) return false;
          const saved = await this.inspectCompatibilityConflictObservation(
            (await this.storage.local.get(keys[0]))[keys[0]],
          );
          const onlyUnsupportedMarker = saved.kind === "m2-conflict-marker" && saved.reason === "unsupported";
          if (!onlyUnsupportedMarker && (!this.isSearchDefaultConflict(saved) ||
            !equal(saved.committed, asObservation(committed)) ||
            !equal(saved.observed, asObservation(source)))) return false;
        }
        const plan = { nextKeyboard: source.keyboard, nextToolbox: source.toolbox, conflicts: [] };
        archived = await this.archiveUserSaveObservations(previous, committed, source, plan, {
          legacySearchMigration: true,
        });
        // 同时迁移旧版工具设置时写入其当前版本；默认搜索键仍按投影保持缺失。
        const rawSnapshot = committed.rawToolbox
          ? { ...committed, toolbox: clone(committed.rawToolbox) }
          : committed;
        await this.commitInternal({}, source, previous, {
          localOnly: !committed.rawToolbox || this.canDeferToolboxVersion(source),
          upgradeToolbox: Boolean(committed.rawToolbox) && !this.canDeferToolboxVersion(source),
          beforeSnapshot: rawSnapshot,
        });
        this.dirty = true;
        return true;
      } catch (failure) {
        if (failure?.simulatedTermination) throw failure;
        if (archived) await this.restoreUserSaveObservations(previous, archived.originals, archived.archives);
        return false;
      }
    }

    reviewCompatibilityConflictObservation(key) {
      return this.enqueue(async () => {
        const { saved, fields } = await this.readCompatibilityConflictReview(key);
        return {
          recordDigest: saved.recordDigest,
          fields,
          searchDefaultRecoveryAvailable: this.validCompatibilityConflictKey(key) &&
            this.isSearchDefaultConflict(saved),
          writeAllowed: false,
          releaseAllowed: false,
          lineageVerified: false,
          pointInTimeVerified: false,
        };
      });
    }

    // 只接受当前观察值，不写同步键；原观察先归档，异常和重启仍保留保护证据。
    recoverSearchDefaultConflict(key, recordDigest) {
      return this.enqueue(async () => {
        if (typeof recordDigest !== "string" || !/^[a-f0-9]{64}$/.test(recordDigest)) {
          throw error("INVALID_CONFIGURATION_CONFLICT_CHOICES");
        }
        const { saved } = await this.readCompatibilityConflictReview(key, recordDigest);
        if (!this.isSearchDefaultConflict(saved)) {
          throw error("CONFIGURATION_CONFLICT_REVIEW_REQUIRED");
        }
        const previous = await this.recover();
        if (
          previous.transitionPending || !previous.conflictPending ||
          !equal(previous.conflictKeys, [key]) || previous.state?.phase !== "COMMITTED" ||
          previous.state.code || !equal(previous.index, previous.state.committedIndex)
        ) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        const committed = await this.loadCommitted(previous.state, previous.index);
        if (!committed || this.generationFailure) {
          throw error(this.generationFailure || "CONFIGURATION_UNAVAILABLE");
        }
        const source = await this.source();
        const asObservation = (snapshot) => ({
          keyboard: snapshot.keyboard,
          toolbox: snapshot.toolbox,
          area: snapshot.area,
        });
        if (
          !equal(asObservation(committed), saved.committed) ||
          !equal(asObservation(source), saved.observed)
        ) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        const archiveKey = M2_CONFLICT_ARCHIVE_PREFIX + key.slice(M2_CONFLICT_CAPTURE_PREFIX.length);
        const local = await this.storage.local.get(null);
        const archived = Object.hasOwn(local, archiveKey);
        if (archived && !equal(local[archiveKey], saved)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        if (!archived) {
          const addedBytes = itemBytes(archiveKey, saved);
          const owned = Object.entries(local).filter(([name]) =>
            name.startsWith(CHUNK_PREFIX) || name.startsWith(ROLLBACK_BACKUP_PREFIX) ||
            name.startsWith(IMPORT_BACKUP_PREFIX) || name.startsWith(TRANSITION_RECORD_PREFIX) ||
            name === ROLLBACK_JOURNAL_KEY || name === SYNC_PUBLISH_JOURNAL_KEY ||
            Object.values(KEYS).includes(name) && name !== KEYS.toolbox
          ).reduce((total, [name, value]) => total + itemBytes(name, value), addedBytes);
          if (owned > MAX_BACKUP_BYTES) throw error("CONFIGURATION_BACKUP_QUOTA");
          const used = typeof this.storage.local.getBytesInUse === "function"
            ? await this.storage.local.getBytesInUse(null)
            : Object.entries(local).reduce((total, [name, value]) => total + itemBytes(name, value), 0);
          if (used + addedBytes > (this.storage.local.QUOTA_BYTES || 10 * 1024 * 1024)) {
            throw error("CONFIGURATION_LOCAL_QUOTA");
          }
          await this.storage.local.set({ [archiveKey]: saved });
        }
        const verify = async (active) => {
          const latest = await this.storage.local.get([
            key, archiveKey, KEYS.state, KEYS.index, ROLLBACK_JOURNAL_KEY,
            SYNC_PUBLISH_JOURNAL_KEY,
          ]);
          if (
            !equal(latest[archiveKey], saved) ||
            (active ? !equal(latest[key], saved) : Object.hasOwn(latest, key)) ||
            !equal(latest[KEYS.state], previous.state) ||
            !equal(latest[KEYS.index], previous.index) ||
            Object.hasOwn(latest, ROLLBACK_JOURNAL_KEY) ||
            Object.hasOwn(latest, SYNC_PUBLISH_JOURNAL_KEY) ||
            !equal(await this.compatibilityConflictKeys(), active ? [key] : []) ||
            !equal((await this.source()).raw, source.raw)
          ) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        };
        await this.afterStep("search-default-archive", { key, archiveKey });
        await verify(true);
        await this.storage.local.remove(key);
        try {
          await this.afterStep("search-default-archived", { key, archiveKey });
          await verify(false);
          const result = await this.commitInternal({}, source, previous, {
            localOnly: true,
            beforeSnapshot: committed,
          });
          // 重新读取来源，避免恢复过程中观察到的更新被当作已处理。
          this.dirty = true;
          await this.readInternal();
          if (this.lastReadCode) throw error(this.lastReadCode);
          return result;
        } catch (failure) {
          if (!failure?.simulatedTermination) {
            const latest = await this.storage.local.get([key, archiveKey, KEYS.state]);
            if (
              !Object.hasOwn(latest, key) && equal(latest[archiveKey], saved) &&
              equal(latest[KEYS.state], previous.state)
            ) await this.storage.local.set({ [key]: saved });
          }
          this.dirty = true;
          throw failure;
        }
      });
    }

    prepareCompatibilityConflictCandidate(key, recordDigest, choices) {
      // 固定请求参数，避免排队期间调用方修改已确认的选择。
      const requested = clone(choices);
      return this.enqueue(async () => {
        if (
          typeof recordDigest !== "string" || !/^[a-f0-9]{64}$/.test(recordDigest) ||
          !Array.isArray(requested) || requested.length > MAX_CONFLICT_REVIEW_FIELDS
        ) throw error("INVALID_CONFIGURATION_CONFLICT_CHOICES");
        const selections = new Map();
        for (const choice of requested) {
          if (
            !record(choice) || !equal(Object.keys(choice).sort(), ["path", "side"]) ||
            typeof choice.path !== "string" || !["committed", "observed"].includes(choice.side) ||
            selections.has(choice.path)
          ) throw error("INVALID_CONFIGURATION_CONFLICT_CHOICES");
          selections.set(choice.path, choice.side);
        }
        const { fields, keyboard, toolbox } = await this.readCompatibilityConflictReview(
          key,
          recordDigest,
          selections,
        );
        if (!fields.length) throw error("CONFIGURATION_CONFLICT_NO_DIFFERENCES");
        const area = toolbox.general?.browserSyncEnabled === false ? "local" : "sync";
        this.validateCompatibilityObservation({ keyboard, toolbox, area });
        return {
          keyboard,
          toolbox,
          area,
          recordDigest,
          writeAllowed: false,
          releaseAllowed: false,
          lineageVerified: false,
          pointInTimeVerified: false,
        };
      });
    }

    captureCurrentCompatibilityConflict() {
      return this.enqueue(async () => {
        const stored = await this.storage.local.get([
          KEYS.state,
          KEYS.index,
          ROLLBACK_JOURNAL_KEY,
          SYNC_PUBLISH_JOURNAL_KEY,
        ]);
        if (
          Object.hasOwn(stored, ROLLBACK_JOURNAL_KEY) ||
          Object.hasOwn(stored, SYNC_PUBLISH_JOURNAL_KEY)
        ) throw error("CONFIGURATION_TRANSITION_PENDING");
        const state = stored[KEYS.state];
        if (!state || !["COMMITTED", "ABORTED"].includes(state.phase)) {
          throw error("CONFIGURATION_CONFLICT_UNAVAILABLE");
        }
        this.assertRecoveryState(state);
        const committed = await this.loadCommitted(state, stored[KEYS.index]);
        if (!committed || this.generationFailure) {
          throw error(this.generationFailure || "CONFIGURATION_UNAVAILABLE");
        }
        const source = await this.source();
        const oldConflict = state.phase === "ABORTED" &&
          ["CONFIGURATION_EXTERNAL_CONFLICT", "CONFIGURATION_RECOVERY_CONFLICT"].includes(
            state.code,
          );
        if (
          !oldConflict && !(await this.compatibilityConflictKeys()).length &&
          equal(this.snapshot(source, committed.revision), committed)
        ) throw error("CONFIGURATION_CONFLICT_UNAVAILABLE");
        const status = await this.saveCompatibilityConflictObservation(committed, source);
        return {
          status,
          writeAllowed: false,
          releaseAllowed: false,
          lineageVerified: false,
          pointInTimeVerified: false,
        };
      });
    }

    async cleanup(state) {
      const names = state.garbage || [];
      const values = await this.storage.local.get([KEYS.index, ...names]);
      if (!equal(values[KEYS.index], state.committedIndex)) return;
      const keep = new Set(
        [state.committedIndex, state.beforeIndex].filter(Boolean)
          .flatMap((index) => Object.values(index.fields).flatMap((field) => field.chunks || [])),
      );
      const unused = names.filter((key) => {
        const value = values[key];
        if (!key.startsWith(CHUNK_PREFIX) || keep.has(key)) return false;
        return typeof value?.operationId === "string" &&
          key.startsWith(`${CHUNK_PREFIX}${value.operationId}:`) &&
          Number.isSafeInteger(value.part) && typeof value.text === "string";
      });
      if (unused.length) await this.storage.local.remove(unused);
    }

    async finishCleanup(state) {
      try {
        await this.cleanup(state);
        if (state.cleanupPending || state.garbage?.length) {
          state.cleanupPending = false;
          state.garbage = [];
          await this.persist(state);
        }
      } catch (_) {
        // 业务提交已完成，清理失败只标记重试，不能撤销有效设置或删除未知数据。
        state.cleanupPending = true;
        await this.persist(state);
      }
    }

    async recover(abortCode = null) {
      const stored = await this.storage.local.get([
        KEYS.state,
        KEYS.index,
        ROLLBACK_JOURNAL_KEY,
        SYNC_PUBLISH_JOURNAL_KEY,
      ]);
      let state = stored[KEYS.state];
      if (state) this.assertRecoveryState(state);
      const conflictKeys = await this.compatibilityConflictKeys();
      if (
        Object.hasOwn(stored, ROLLBACK_JOURNAL_KEY) ||
        Object.hasOwn(stored, SYNC_PUBLISH_JOURNAL_KEY)
      ) {
        return { state, index: stored[KEYS.index], transitionPending: true, conflictKeys };
      }
      if (conflictKeys.length) {
        // 追加记录仍存在时不触碰原恢复记录，也不能因来源暂时相同而自动解除保护。
        return { state, index: stored[KEYS.index], conflictPending: true, conflictKeys };
      }
      if (!state || ["COMMITTED", "ABORTED"].includes(state.phase)) {
        if (state?.cleanupPending) await this.finishCleanup(state);
        return { state, index: stored[KEYS.index] };
      }
      this.assertRecoveryState(state);
      state = { ...state, phase: "RECOVERING" };
      if (abortCode) state.code = abortCode;
      await this.persist(state);
      const pending = [];
      this.busy = true;
      try {
        // 已确认冲突或补偿失败时，只能反向撤销。正向重放可能把残留的后像误判为成功。
        if (
          ["CONFIGURATION_COMPENSATION_PENDING", "CONFIGURATION_EXTERNAL_CONFLICT"].includes(
            state.code,
          )
        ) {
          throw error(state.code, { conflicts: ["configuration"] });
        }
        for (let position = 0; position < state.steps.length; position++) {
          await this.writeImage(state.steps[position], "after", pending);
          state.completedSteps = position + 1;
          await this.persist(state);
        }
        const completed = await readGeneration(state.afterIndex, this.storage.local, {
          legacyLocalChunks: true,
        });
        // 先用代次摘要和原始后像核验旧事务，再把双方迁移到当前版本比较。
        if (!equal(completed, {
          ...state.afterSnapshot.keyboard,
          toolbox: state.afterSnapshot.toolbox,
        })) {
          throw error("CONFIGURATION_READBACK_FAILED");
        }
        const recovered = this.committedSnapshot(
          this.validateKeyboard(completed), completed.toolbox, state.revision,
        );
        const version = this.toolboxChanges;
        const actual = await this.source();
        if (pending.length) await globalThis.BrowserToolboxSettingsStorage.finishChanges(pending);
        this.verifyToolboxLocations(state.steps, actual, recovered.area, version);
        const physical = this.physicalToolbox(actual);
        if (
          state.afterSnapshot.area !== recovered.area ||
          !equal(this.snapshot(actual, state.revision), recovered) ||
          recovered.rawToolbox && (!physical || !equal(this.cleanToolbox(physical), recovered.rawToolbox))
        ) throw error("CONFIGURATION_RECOVERY_CONFLICT", { conflicts: ["configuration"] });
        state.phase = "COMMITTED";
        state.committedIndex = clone(state.afterIndex);
        state.code = null;
        delete state.quotaRetry;
        await this.persist(state);
        this.lastSnapshot = recovered;
        this.dirty = version !== this.toolboxChanges;
        await this.finishCleanup(state);
        await this.onCommit(this.view(this.lastSnapshot));
        return { state, index: state.afterIndex };
      } catch (caught) {
        let failure = caught;
        try {
          if (pending.length) await globalThis.BrowserToolboxSettingsStorage.finishChanges(pending);
        } catch (late) {
          failure = late;
        }
        const conflicts = [...(failure.conflicts || [])];
        try {
          try {
            for (const step of [...state.steps].reverse()) {
              conflicts.push(...await this.writeImage(step, "before", pending));
            }
          } finally {
            if (pending.length) {
              await globalThis.BrowserToolboxSettingsStorage.finishChanges(pending);
            }
          }
        } catch (_) {
          state.code = "CONFIGURATION_COMPENSATION_PENDING";
          await this.persist(state);
          throw error(state.code);
        }
        state.phase = "ABORTED";
        state.code = conflicts.length
          ? "CONFIGURATION_RECOVERY_CONFLICT"
          : failure.code || "CONFIGURATION_ABORTED";
        state.conflicts = [...new Set(conflicts)];
        state.committedIndex = clone(state.beforeIndex);
        await this.persist(state);
        this.lastSnapshot = await this.loadCommitted(state, state.beforeIndex);
        return { state, index: state.beforeIndex };
      } finally {
        this.busy = false;
      }
    }

    initialQuotaSnapshot(source) {
      const raw = source.raw.syncToolbox[KEYS.toolbox];
      // 换设备首次只收到同步旧值。代次 0 只在内存中供用户减量，不能冒充本机已提交的代次。
      if (
        source.area !== "sync" || source.legacy || ![9, 10, 11].includes(raw?.schemaVersion) ||
        Object.keys(source.raw.localToolbox).length ||
        raw.schemaVersion >= source.toolbox.schemaVersion
      ) {
        return null;
      }
      const snapshot = this.committedSnapshot(source.keyboard, this.cleanToolbox(raw), 0);
      return equal(snapshot, this.snapshot(source, 0)) ? snapshot : null;
    }

    quotaUpgradeView(snapshot, source, previous, quota, retry) {
      this.lastSnapshot = snapshot.revision ? snapshot : null;
      this.dirty = true;
      this.lastReadCode = "browser-toolbox-sync-quota";
      // 只在当前队列操作内传递核验依据，页面仅得到配额类型。
      if (retry) Object.assign(retry, { snapshot, previous, raw: source.raw, quota });
      const view = this.view(snapshot);
      view.toolboxSource.upgradeQuota = quota;
      return view;
    }

    quotaRetryDigest(state, raw, backups, quota) {
      return digest({
        quota, raw, backups, steps: state.steps, beforeIndex: state.beforeIndex,
        beforeSnapshot: state.beforeSnapshot, afterIndex: state.afterIndex,
        afterSnapshot: state.afterSnapshot, operationId: state.operationId, revision: state.revision,
      });
    }

    async verifiedQuotaCompensation(previous, snapshot, source) {
      const { state, index } = previous;
      const proof = state.quotaRetry;
      if (state.code !== "CONFIGURATION_ABORTED" || !["item", "total"].includes(proof?.quota) ||
        !equal(state.conflicts, []) || !equal(state.committedIndex, state.beforeIndex) ||
        !equal(index ?? null, state.beforeIndex) || this.generationFailure) return null;
      const backups = await this.storage.local.get([KEYS.backup, KEYS.legacyBackup, KEYS.schema9Projection]);
      if (Object.hasOwn(backups, KEYS.schema9Projection) ||
        proof.digest !== await this.quotaRetryDigest(state, source.raw, backups, proof.quota)) return null;
      const before = snapshot || this.initialQuotaSnapshot(source);
      if (!before?.rawToolbox || !equal(before, this.snapshot(source, before.revision)) ||
        !equal(state.beforeSnapshot, { ...before, toolbox: before.rawToolbox })) return null;
      // 补偿可能只成功了一部分。旧索引、暂存片、两处设置和键盘键必须逐项回到前像。
      for (const step of state.steps) {
        const current = await this.storage[step.area].get(Object.keys(step.cells));
        if (Object.entries(step.cells).some(([key, images]) =>
          !matching(cell(current, key), images.before)
        )) return null;
      }
      return before;
    }

    async readInternal({ reconcile = true, retry = null, deferInitial = false } = {}) {
      const previous = await this.recover();
      const { state, index, transitionPending, conflictPending, conflictKeys } = previous;
      let snapshot = await this.loadGuardedCommitted({ state, index, conflictPending });
      if (transitionPending) {
        // 未接入的迁移记录存在时只提供完整快照，不能用旧来源触发新一轮写入。
        if (!snapshot || this.generationFailure) {
          throw error(this.generationFailure || "CONFIGURATION_UNAVAILABLE");
        }
        this.lastSnapshot = snapshot;
        this.dirty = true;
        this.lastReadCode = "CONFIGURATION_TRANSITION_PENDING";
        return this.view(snapshot);
      }
      if (conflictPending) {
        if (!snapshot || this.generationFailure) {
          throw error(this.generationFailure || "CONFIGURATION_UNAVAILABLE");
        }
        if (await this.migrateImplicitSearchDefault(previous, snapshot)) {
          return await this.readInternal({ reconcile });
        }
        this.lastSnapshot = snapshot;
        this.dirty = true;
        this.lastReadCode = state?.phase === "ABORTED" && state.code
          ? state.code
          : index && index.formatVersion !== FORMAT_VERSION
          ? "UNSUPPORTED_CONFIGURATION_FORMAT"
          : "CONFIGURATION_EXTERNAL_CONFLICT";
        this.lastCaptureStatus = await this.compatibilityConflictStatus(conflictKeys);
        return this.view(snapshot);
      }
      if (this.generationFailure && snapshot) {
        // 读取分片期间若提交状态已变化，旧快照不能覆盖新的恢复记录。
        let latest;
        try {
          latest = await this.storage.local.get([KEYS.state, KEYS.index]);
        } catch (_) {
          this.lastSnapshot = snapshot;
          this.dirty = true;
          this.lastReadCode = "CONFIGURATION_SOURCE_UNAVAILABLE";
          return this.view(snapshot);
        }
        if (!equal(latest[KEYS.state], state) || !equal(latest[KEYS.index], index)) {
          this.lastSnapshot = snapshot;
          this.dirty = true;
          this.lastReadCode = "CONFIGURATION_EXTERNAL_CONFLICT";
          return this.view(snapshot);
        }
        // 存储没有比较并交换；即使复核通过，也不能在读取失败时写入可能已过期的状态。
        this.lastSnapshot = snapshot;
        this.dirty = true;
        this.lastReadCode = this.generationFailure;
        return this.view(snapshot);
      }
      if (state?.phase === "COMMITTED" && index && !equal(index, state.committedIndex)) {
        const code = index.formatVersion === FORMAT_VERSION
          ? "CONFIGURATION_EXTERNAL_CONFLICT"
          : "UNSUPPORTED_CONFIGURATION_FORMAT";
        try {
          this.lastCaptureStatus = await this.saveCompatibilityConflictObservation(
            snapshot,
            snapshot,
            { forceMarker: true },
          );
        } catch (failure) {
          this.lastCaptureStatus = ["CONFIGURATION_BACKUP_QUOTA", "CONFIGURATION_LOCAL_QUOTA"]
              .includes(failure?.code)
            ? "quota"
            : "failed";
        }
        this.lastSnapshot = snapshot;
        this.dirty = true;
        this.lastReadCode = code;
        if (snapshot) return this.view(snapshot);
        throw error(code);
      }
      if (state?.code && state.phase === "ABORTED") {
        if (state.quotaRetry) {
          const source = await this.source();
          const before = await this.verifiedQuotaCompensation(previous, snapshot, source);
          if (before) return this.quotaUpgradeView(before, source, previous, state.quotaRetry.quota, retry);
        }
        if (snapshot) {
          this.lastSnapshot = snapshot;
          this.dirty = false;
          return this.view(snapshot);
        }
        throw error(state.code, { conflicts: state.conflicts || [] });
      }
      let source;
      try {
        source = await this.source();
        if (source.legacyImplicitSearch) {
          // 旧默认回填仅在再次读取仍一致时生效；并发同步变化交回普通冲突检测。
          const checked = await this.source();
          if (!checked.legacyImplicitSearch || !equal(checked.raw, source.raw)) source = checked;
        }
        this.lastReadCode = null;
      } catch (failure) {
        if (!snapshot) throw failure;
        this.lastSnapshot = snapshot;
        this.dirty = true;
        this.lastReadCode = "CONFIGURATION_SOURCE_UNAVAILABLE";
        return this.view(snapshot);
      }
      const marker = (await this.storage.local.get(KEYS.schema9Projection))[KEYS.schema9Projection];
      if (!snapshot && marker !== undefined) {
        // 有兼容备份而权威代次缺失时，绝不能当作首次安装并写入当前来源。
        let guard;
        try {
          guard = await this.inspectSchema9Projection(marker);
        } catch (_) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        this.lastSnapshot = guard.snapshot;
        this.dirty = true;
        this.lastReadCode = "CONFIGURATION_EXTERNAL_CONFLICT";
        return this.view(this.lastSnapshot);
      }
      if (!snapshot) {
        // 两份有效配置沿用本地优先规则。缺少已提交代次时，损坏的规范键不能被另一处掩盖。
        if (
          [source.raw.syncToolbox, source.raw.localToolbox].some((area) =>
            Object.hasOwn(area, KEYS.toolbox) && !record(area[KEYS.toolbox])
          )
        ) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        // 换设备只收到合法 11 时，查看和撤销不创建键盘代次，也不消耗同步写入额度。
        // 代次零只供本次读取使用。明确提交时重新核对来源并走完整事务。
        if (
          deferInitial && state === undefined && index === undefined &&
          !source.legacyImplicitSearch && this.canDeferToolboxVersion(source)
        ) {
          if (retry) retry.initial = source.raw;
          return this.view(this.snapshot(source, 0));
        }
        try {
          return await this.commitInternal({}, source, { state, index });
        } catch (failure) {
          if (failure?.simulatedTermination || state !== undefined || index !== undefined ||
            failure.code !== "browser-toolbox-sync-quota" || !["item", "total"].includes(failure.quota)) {
            throw failure;
          }
          const initial = this.initialQuotaSnapshot(source);
          if (!initial) throw failure;
          return this.quotaUpgradeView(initial, source, previous, failure.quota, retry);
        }
      }
      let projectionGuard = null;
      let projectionPrepared = false;
      if (marker !== undefined) {
        try {
          projectionGuard = await this.inspectSchema9Projection(marker);
          if (state?.phase !== "COMMITTED" || state.code || !index ||
            !equal(state.committedIndex, index)) {
            throw error("CONFIGURATION_EXTERNAL_CONFLICT");
          }
          if (snapshot.rawToolbox) {
            const physical = this.physicalToolbox(source);
            if (!physical || !equal(this.cleanToolbox(physical), snapshot.rawToolbox) ||
              (snapshot.rawToolbox.schemaVersion === 9 &&
                (snapshot.revision < marker.preparedRevision ||
                  (snapshot.revision === marker.preparedRevision &&
                    !equal(snapshot.rawToolbox, projectionGuard.projection)) ||
                  !this.schema9PreservesNewFields(
                    projectionGuard.snapshot.toolbox,
                    snapshot.toolbox,
                  ))) ||
              (snapshot.rawToolbox.schemaVersion === 11 &&
                (snapshot.revision < marker.preparedRevision - 1 ||
                  (snapshot.revision === marker.preparedRevision - 1 &&
                    !equal(snapshot, projectionGuard.snapshot)) ||
                  !this.schema9PreservesNewFields(projectionGuard.snapshot.toolbox, snapshot.toolbox))) ||
              (snapshot.rawToolbox.schemaVersion === 10 &&
                (snapshot.revision < marker.preparedRevision - 1 ||
                  (snapshot.revision === marker.preparedRevision - 1 &&
                    !equal(snapshot, projectionGuard.snapshot)) ||
                  !equal(projectionGuard.snapshot.toolbox.tools?.tabFullTextSearch,
                    snapshot.toolbox.tools?.tabFullTextSearch)))) {
              throw error("CONFIGURATION_EXTERNAL_CONFLICT");
            }
            projectionPrepared = snapshot.rawToolbox.schemaVersion === 9 &&
              snapshot.revision === marker.preparedRevision;
          } else {
            // 标记先于事务写入；若事务尚未开始，或 v10 已提交后清理被中断，
            // 必须重新核对备份、代次及物理来源，再移除遗留标记。
            await this.clearSchema9Projection(marker, snapshot.revision);
            projectionGuard = null;
          }
        } catch (_) {
          // 标记或旧版字段异常时只提供可核验的新版备份，保留旧版物理数据供复核。
          this.lastSnapshot = projectionGuard?.snapshot || snapshot;
          this.dirty = true;
          this.lastReadCode = "CONFIGURATION_EXTERNAL_CONFLICT";
          return this.view(this.lastSnapshot);
        }
      }
      if (!projectionPrepared && await this.migrateImplicitSearchDefault(previous, snapshot, source)) {
        return await this.readInternal({ reconcile });
      }
      const physical = this.physicalToolbox(source);
      const rawChanged = snapshot.rawToolbox &&
        (!physical || !equal(this.cleanToolbox(physical), snapshot.rawToolbox));
      // 不覆盖原恢复记录；追加观察或标记，并在没有安全解锁协议时持续阻止后续提交。
      if (reconcile && (rawChanged || !equal(this.snapshot(source, snapshot.revision), snapshot))) {
        try {
          this.lastCaptureStatus = await this.saveCompatibilityConflictObservation(
            snapshot,
            source,
            { forceMarker: Boolean(rawChanged) },
          );
        } catch (failure) {
          if (failure?.simulatedTermination) throw failure;
          this.lastCaptureStatus = ["CONFIGURATION_BACKUP_QUOTA", "CONFIGURATION_LOCAL_QUOTA"]
              .includes(failure?.code)
            ? "quota"
            : "failed";
        }
        this.lastSnapshot = snapshot;
        this.dirty = true;
        this.lastReadCode = "CONFIGURATION_EXTERNAL_CONFLICT";
        return this.view(snapshot);
      }
      const deferVersion = !projectionGuard && !state?.code &&
        equal(state?.committedIndex, index) &&
        snapshot.rawToolbox && this.canDeferToolboxVersion(source, snapshot.rawToolbox);
      if (
        reconcile && snapshot.rawToolbox && !deferVersion && !projectionPrepared &&
        state?.phase === "COMMITTED"
      ) {
        if (this.hasAmbiguousPhysicalToolbox(source)) {
          this.lastSnapshot = snapshot;
          this.dirty = true;
          this.lastReadCode = "CONFIGURATION_CONFLICT_REVIEW_REQUIRED";
          return this.view(snapshot);
        }
        try {
          const rawSnapshot = { ...snapshot, toolbox: clone(snapshot.rawToolbox) };
          const result = await this.commitInternal({}, source, previous, {
            beforeSnapshot: rawSnapshot,
            upgradeToolbox: true,
          });
          if (projectionGuard) {
            try {
              await this.clearSchema9Projection(marker, result.revision);
            } catch (_) {
              this.dirty = true;
              this.lastReadCode = "CONFIGURATION_EXTERNAL_CONFLICT";
            }
          }
          return result;
        } catch (failure) {
          if (failure?.simulatedTermination) throw failure;
          if (marker === undefined && failure.code === "browser-toolbox-sync-quota" &&
            ["item", "total"].includes(failure.quota)) {
            return this.quotaUpgradeView(snapshot, source, previous, failure.quota, retry);
          }
          this.lastSnapshot = snapshot;
          this.dirty = true;
          this.lastReadCode = failure.code || "CONFIGURATION_UNAVAILABLE";
          return this.view(snapshot);
        }
      }
      this.lastSnapshot = snapshot;
      this.dirty = false;
      this.lastCaptureStatus = "none";
      return this.view(snapshot);
    }

    read(minimumRevision = 0, { keyboardOnly = false } = {}) {
      // APPLYING 期间继续提供完整的上一次提交，不能读取跨区域写入的中间值。
      if (
        this.lastSnapshot && this.lastSnapshot.revision >= minimumRevision &&
        (this.busy || !this.dirty)
      ) {
        // 文档初始化只用键盘字段。复用同一个已提交快照及版本检查，避免复制完整工具箱。
        const snapshot = this.lastSnapshot;
        return Promise.resolve(keyboardOnly
          ? { keyboard: this.keyboardSettings(snapshot), revision: snapshot.revision }
          : this.view(snapshot));
      }
      const pending = this.enqueue(() => this.readInternal({ deferInitial: true }));
      return keyboardOnly ? pending.then(({ keyboard, revision }) => ({ keyboard, revision })) : pending;
    }

    async preview() {
      return this.enqueue(async () => {
        let code;
        try {
          await this.readInternal({ deferInitial: true });
        } catch (failure) {
          code = failure.code || "CONFIGURATION_UNAVAILABLE";
        }
        const state = (await this.storage.local.get(KEYS.state))[KEYS.state];
        return {
          formatVersion: FORMAT_VERSION,
          revision: state?.committedIndex?.revision || 0,
          phase: state?.phase || "PREPARED",
          code: code || state?.code || this.lastReadCode || null,
          conflicts: state?.conflicts || [],
          captureStatus: this.lastCaptureStatus,
          engineName: "vimium-compat",
        };
      });
    }

    async preflight(steps, state, backup, { deferFrequencyWrite = false } = {}) {
      const syncValues = await this.storage.sync.get(null);
      const itemLimit = this.syncPreparationLimits().item;
      let projected = clone(syncValues);
      let peakBytes = Object.entries(projected).reduce(
        (n, [key, value]) => n + itemBytes(key, value),
        0,
      );
      let peakItems = Object.keys(projected).length;
      let syncWrites = 0;
      for (const step of steps.filter((step) => step.area === "sync")) {
        for (const [key, { after }] of Object.entries(step.cells)) {
          if (after.present) {
            const size = itemBytes(key, after.value);
            if (size > itemLimit) {
              throw error("browser-toolbox-sync-quota", {
                quota: "item",
                requiredBytes: size,
                limitBytes: itemLimit,
              });
            }
            projected[key] = after.value;
          }
        }
        // 与实际写入顺序一致：新值先落盘，旧键之后才删除，因此先计共存峰值。
        peakBytes = Math.max(
          peakBytes,
          Object.entries(projected).reduce((n, [key, value]) => n + itemBytes(key, value), 0),
        );
        peakItems = Math.max(peakItems, Object.keys(projected).length);
        for (const [key, { after }] of Object.entries(step.cells)) {
          if (!after.present) delete projected[key];
        }
        syncWrites += Number(Object.values(step.cells).some((images) => images.after.present)) +
          Number(Object.values(step.cells).some((images) => !images.after.present));
      }
      if (peakBytes > (this.storage.sync.QUOTA_BYTES || 102400)) {
        throw error("browser-toolbox-sync-quota", {
          quota: "total",
          requiredBytes: peakBytes,
          limitBytes: this.storage.sync.QUOTA_BYTES || 102400,
        });
      }
      if (peakItems > (this.storage.sync.MAX_ITEMS || 512)) throw error("CONFIGURATION_SYNC_ITEMS");
      const now = Date.now();
      const budget = (await this.storage.local.get(KEYS.frequency))[KEYS.frequency] || [];
      const times = budget.filter((time) => Number.isFinite(time) && time > now - 3600000);
      if (
        times.filter((time) => time > now - 60000).length + syncWrites >
          (this.storage.sync.MAX_WRITE_OPERATIONS_PER_MINUTE || 120) ||
        times.length + syncWrites > (this.storage.sync.MAX_WRITE_OPERATIONS_PER_HOUR || 1800)
      ) throw error("CONFIGURATION_SYNC_FREQUENCY");
      const additions = {
        // 为最终提交、恢复和冲突摘要预留完整记录的峰值，而非只计算 PREPARED。
        [KEYS.state]: {
          ...state,
          phase: "RECOVERING",
          completedSteps: state.steps.length,
          committedIndex: state.afterIndex,
          cleanupPending: true,
          code: "CONFIGURATION_COMPENSATION_PENDING",
          conflicts: Array(64).fill("configuration"),
          capacity: {
            peakBytes,
            peakItems,
            syncWrites,
            ownedBytes: 4194304,
            requiredBytes: 10485760,
          },
        },
        [KEYS.frequency]: [...times, ...Array(syncWrites).fill(now)],
      };
      if (backup) Object.assign(additions, backup);
      for (const step of steps.filter((step) => step.area === "local")) {
        for (const [key, { after }] of Object.entries(step.cells)) {
          if (after.present) additions[key] = after.value;
        }
      }
      const localValues = await this.storage.local.get(null);
      const owned = Object.entries({ ...localValues, ...additions }).filter(([key]) =>
        key.startsWith(CHUNK_PREFIX) || key.startsWith(ROLLBACK_BACKUP_PREFIX) ||
        key.startsWith(IMPORT_BACKUP_PREFIX) ||
        key.startsWith(TRANSITION_RECORD_PREFIX) ||
        key === ROLLBACK_JOURNAL_KEY || key === SYNC_PUBLISH_JOURNAL_KEY ||
        Object.values(KEYS).includes(key) && key !== KEYS.toolbox
      );
      const ownedBytes = owned.reduce((n, [key, value]) => n + itemBytes(key, value), 0);
      if (ownedBytes > MAX_BACKUP_BYTES) throw error("CONFIGURATION_BACKUP_QUOTA");
      const usedBytes = typeof this.storage.local.getBytesInUse === "function"
        ? await this.storage.local.getBytesInUse(null)
        : Object.entries(localValues).reduce((n, [key, value]) => n + itemBytes(key, value), 0);
      const requiredBytes = usedBytes +
        Object.entries(additions).reduce(
          (n, [key, value]) =>
            n + itemBytes(key, value) -
            (Object.hasOwn(localValues, key) ? itemBytes(key, localValues[key]) : 0),
          0,
        );
      if (requiredBytes > (this.storage.local.QUOTA_BYTES || 10 * 1024 * 1024)) {
        throw error("CONFIGURATION_LOCAL_QUOTA", {
          requiredBytes,
          limitBytes: this.storage.local.QUOTA_BYTES || 10 * 1024 * 1024,
        });
      }
      if (!deferFrequencyWrite) {
        await this.storage.local.set({ [KEYS.frequency]: additions[KEYS.frequency] });
      }
      return {
        peakBytes,
        peakItems,
        syncWrites,
        ownedBytes,
        requiredBytes,
        ...(deferFrequencyWrite ? { nextFrequency: additions[KEYS.frequency] } : {}),
      };
    }

    planCommit(input, source, { backupBeforeImport = false, preferIncoming = false } = {}) {
      const conflicts = [];
      const baseline = input.baseline || {};
      const patch = input.legacyPatch || {};
      if (!record(patch) || Object.keys(patch).some((key) => !this.keyboardKeys.includes(key))) {
        throw error("INVALID_KEYBOARD_CONFIGURATION");
      }
      if (
        backupBeforeImport && Object.hasOwn(patch, "exclusionRules") &&
        !equal(patch.exclusionRules, source.keyboard.exclusionRules)
      ) {
        try {
          assertLegacyProjectionCompatible(source.keyboard);
        } catch (failure) {
          if (failure?.code !== "UNSUPPORTED_CONFIGURATION_FIELDS") throw failure;
          const paths = failure.conflicts.slice(0, 20);
          if (failure.conflicts.length > 20) paths.push("…");
          throw error("CONFIGURATION_EXISTING_RULES_UNSUPPORTED", { conflicts: paths });
        }
      }
      const nextKeyboard = clone(source.keyboard);
      for (const [key, value] of Object.entries(patch)) {
        nextKeyboard[key] = merge(
          baseline.keyboard?.[key] ?? source.keyboard[key],
          value,
          source.keyboard[key],
          `keyboard.${key}`,
          conflicts,
          preferIncoming,
        );
      }
      let nextToolbox = source.toolbox;
      if (input.toolbox !== undefined) {
        const proposed = this.cleanToolbox(
          this.validateToolbox(this.migrateToolbox(input.toolbox)),
        );
        const baselineClean = baseline.toolbox
          ? this.cleanToolbox(baseline.toolbox)
          : source.toolbox;
        const popupGroup = (box) => ({
          hasPopup: Boolean(box?.tools && Object.hasOwn(box.tools, "popup")),
          popup: box?.tools?.popup,
          pinnedIds: box?.tools?.pinnedIds,
        });
        const baseGroup = popupGroup(baselineClean);
        const propGroup = popupGroup(proposed);
        const srcGroup = popupGroup(source.toolbox);
        const popupGroupChangedByIncoming = !equal(baseGroup, propGroup);
        const popupGroupChangedBySource = !equal(baseGroup, srcGroup);
        const popupGroupConflict = popupGroupChangedByIncoming && popupGroupChangedBySource &&
          !equal(propGroup, srcGroup);
        // 即使启用 preferIncoming，布局组与站点规则组在双端改出不同结果时也必须报冲突，禁止逐字段覆盖。
        const baseRules = baselineClean?.siteRules;
        const propRules = proposed?.siteRules;
        const srcRules = source.toolbox?.siteRules;
        const siteRulesConflict = !backupBeforeImport && Boolean(baseline.toolbox) &&
          !equal(baseRules, propRules) && !equal(baseRules, srcRules) &&
          !equal(propRules, srcRules);
        const hardConflicts = [];
        if (popupGroupConflict) {
          hardConflicts.push("toolbox.tools.popup", "toolbox.tools.pinnedIds");
        }
        if (siteRulesConflict) hardConflicts.push("toolbox.siteRules");
        if (hardConflicts.length) {
          throw error("browser-toolbox-settings-conflict", {
            conflicts: [{ name: "BrowserToolbox", paths: hardConflicts, truncated: false }],
          });
        }
        nextToolbox = merge(
          baselineClean,
          proposed,
          source.toolbox,
          "toolbox",
          conflicts,
          preferIncoming,
        );
        // 按原子组写回 (tools.popup, tools.pinnedIds)，严格区分缺失与空数组。
        nextToolbox.tools ||= {};
        const chosenGroup = popupGroupChangedByIncoming ? propGroup : srcGroup;
        if (chosenGroup.hasPopup) nextToolbox.tools.popup = clone(chosenGroup.popup);
        else delete nextToolbox.tools.popup;
        if (chosenGroup.pinnedIds !== undefined) {
          nextToolbox.tools.pinnedIds = clone(chosenGroup.pinnedIds);
        } else delete nextToolbox.tools.pinnedIds;
      }
      if (conflicts.length && !preferIncoming) {
        throw error("browser-toolbox-settings-conflict", {
          conflicts: [{ name: "BrowserToolbox", paths: conflicts, truncated: false }],
        });
      }
      this.validateKeyboard(nextKeyboard);
      this.validateToolbox(nextToolbox);
      return { nextKeyboard, nextToolbox, conflicts };
    }

    hasExplicitUserEdits(input) {
      if (!record(input) || !record(input.baseline)) return false;
      const patch = input.legacyPatch || {};
      if (!record(patch) || Object.keys(patch).some((key) => !this.keyboardKeys.includes(key))) {
        return false;
      }
      const baseline = input.baseline;
      const keys = Object.keys(patch);
      if (keys.length && (!record(baseline.keyboard) || keys.some((key) => !Object.hasOwn(baseline.keyboard, key)))) {
        return false;
      }
      try {
        const keyboard = clone(this.defaults());
        for (const key of keys) keyboard[key] = clone(baseline.keyboard[key]);
        this.validateKeyboard(keyboard);
        let changed = keys.some((key) => !equal(patch[key], baseline.keyboard[key]));
        if (input.toolbox !== undefined) {
          if (!record(baseline.toolbox)) return false;
          const before = this.cleanToolbox(this.validateToolbox(this.migrateToolbox(clone(baseline.toolbox))));
          const after = this.cleanToolbox(this.validateToolbox(this.migrateToolbox(clone(input.toolbox))));
          changed ||= !equal(before, after);
        }
        return changed;
      } catch (_) {
        return false;
      }
    }

    hasAmbiguousPhysicalToolbox(source) {
      const syncValue = source.raw.syncToolbox[KEYS.toolbox];
      const localValue = source.raw.localToolbox[KEYS.toolbox];
      const syncPresent = Object.hasOwn(source.raw.syncToolbox, KEYS.toolbox);
      const localPresent = Object.hasOwn(source.raw.localToolbox, KEYS.toolbox);
      return syncPresent && !record(syncValue) || localPresent && !record(localValue) ||
        syncPresent && localPresent && !equal(syncValue, localValue);
    }

    assertPhysicalToolboxWritable(source, plan) {
      const toolboxChanges = !equal(plan.nextToolbox, source.toolbox) ||
        (plan.nextToolbox.general?.browserSyncEnabled === false ? "local" : "sync") !== source.area;
      if (toolboxChanges && this.hasAmbiguousPhysicalToolbox(source)) {
        // 两处有不同原始配置时，本次不能清理未被观察到的另一处。
        throw error("CONFIGURATION_CONFLICT_REVIEW_REQUIRED");
      }
    }

    async archiveUserSaveObservations(previous, committed, source, plan, { legacySearchMigration = false } = {}) {
      const keys = previous.conflictKeys || [];
      if (
        previous.transitionPending || previous.state?.phase !== "COMMITTED" || previous.state.code ||
        !equal(previous.index, previous.state.committedIndex) || !committed || this.generationFailure
      ) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      const asObservation = (value) => ({
        keyboard: clone(value.keyboard),
        toolbox: clone(value.toolbox),
        area: value.area,
      });
      const committedObservation = asObservation(committed);
      const sourceObservation = asObservation(source);
      const local = await this.storage.local.get(null);
      let unsupportedMarker = false;
      if (keys.length) {
        this.assertPhysicalToolboxWritable(source, plan);
        if (keys.length === 1 && this.validCompatibilityConflictKey(keys[0])) {
          const item = await this.inspectCompatibilityConflictObservation(local[keys[0]]);
          unsupportedMarker = item.kind === "m2-conflict-marker" && item.reason === "unsupported";
        }
        if (!unsupportedMarker) {
          this.validateCompatibilityObservation(committedObservation);
          this.validateCompatibilityObservation(sourceObservation);
        }
      }
      const originals = {};
      const archives = {};
      const savedObservations = [];
      for (const key of keys) {
        if (!this.validCompatibilityConflictKey(key)) throw error("INVALID_CONFIGURATION_RECOVERY");
        const saved = await this.inspectCompatibilityConflictObservation(local[key]);
        if (!(unsupportedMarker && saved.kind === "m2-conflict-marker") &&
          (saved.kind !== "m2-conflict-observation" || !equal(saved.committed, committedObservation))) {
          throw error("CONFIGURATION_CONFLICT_REVIEW_REQUIRED");
        }
        originals[key] = saved;
        savedObservations.push(saved);
        const archiveKey = M2_CONFLICT_ARCHIVE_PREFIX + key.slice(M2_CONFLICT_CAPTURE_PREFIX.length);
        if (Object.hasOwn(local, archiveKey) && !equal(local[archiveKey], saved)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        archives[archiveKey] = saved;
      }
      if (!keys.length || !savedObservations.some((item) => equal(item.observed, sourceObservation))) {
        // 来源已再次变化时单独保留最新观察；页面并发则保留本次写入前后的配置。
        const observed = keys.length || legacySearchMigration ? sourceObservation : {
          keyboard: clone(plan.nextKeyboard),
          toolbox: clone(plan.nextToolbox),
          area: plan.nextToolbox.general?.browserSyncEnabled === false ? "local" : "sync",
        };
        const before = keys.length || legacySearchMigration ? committedObservation : sourceObservation;
        let body;
        if (unsupportedMarker) {
          if (!equal(committedObservation.toolbox, sourceObservation.toolbox) ||
            committedObservation.area !== sourceObservation.area) {
            throw error("CONFIGURATION_CONFLICT_REVIEW_REQUIRED");
          }
          const fields = compareCompatibilityObservation(committedObservation, sourceObservation).fields;
          if (!fields.length || fields.some((field) =>
            !field.path.startsWith("/keyboard/") ||
            !this.keyboardKeys.includes(field.path.slice("/keyboard/".length))
          )) throw error("CONFIGURATION_CONFLICT_REVIEW_REQUIRED");
          // 未知规则保持原样；只备份能够验证的实际键盘差异。
          body = { formatVersion: FORMAT_VERSION, kind: "m2-field-archive", capturedAt: new Date().toISOString(), fields };
        } else try {
          this.validateCompatibilityObservation(before);
          this.validateCompatibilityObservation(observed);
          body = {
            formatVersion: FORMAT_VERSION,
            kind: "m2-conflict-observation",
            capturedAt: new Date().toISOString(),
            committed: before,
            observed,
          };
        } catch (failure) {
          if (keys.length || failure?.code !== "UNSUPPORTED_CONFIGURATION_FIELDS") throw failure;
          // 无关未知字段不能复制进备份；只归档可验证的键盘冲突字段。
          const paths = legacySearchMigration ? ["keyboard.searchEngines"] : [...new Set(plan.conflicts)];
          const fields = paths.map((path) => {
            if (!path.startsWith("keyboard.") || !this.keyboardKeys.includes(path.slice("keyboard.".length))) {
              throw failure;
            }
            const name = path.slice("keyboard.".length);
            return {
              path: `/keyboard/${name}`,
              committed: cell(legacySearchMigration ? committed.keyboard : source.keyboard, name),
              observed: cell(legacySearchMigration ? source.keyboard : plan.nextKeyboard, name),
            };
          });
          body = {
            formatVersion: FORMAT_VERSION,
            kind: "m2-field-archive",
            capturedAt: new Date().toISOString(),
            fields,
          };
        }
        const saved = { ...body, recordDigest: await digest(body) };
        await this.inspectCompatibilityConflictObservation(saved);
        const archiveKey = `${M2_CONFLICT_ARCHIVE_PREFIX}${crypto.randomUUID()}`;
        if (Object.hasOwn(local, archiveKey)) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        archives[archiveKey] = saved;
      }
      const additions = Object.fromEntries(Object.entries(archives).filter(([key]) => !Object.hasOwn(local, key)));
      const addedBytes = Object.entries(additions).reduce((total, [key, value]) => total + itemBytes(key, value), 0);
      const owned = Object.entries(local).filter(([name]) =>
        name.startsWith(CHUNK_PREFIX) || name.startsWith(ROLLBACK_BACKUP_PREFIX) ||
        name.startsWith(IMPORT_BACKUP_PREFIX) || name.startsWith(TRANSITION_RECORD_PREFIX) ||
        name === ROLLBACK_JOURNAL_KEY || name === SYNC_PUBLISH_JOURNAL_KEY ||
        Object.values(KEYS).includes(name) && name !== KEYS.toolbox
      ).reduce((total, [name, value]) => total + itemBytes(name, value), addedBytes);
      if (owned > MAX_BACKUP_BYTES) throw error("CONFIGURATION_BACKUP_QUOTA");
      const used = typeof this.storage.local.getBytesInUse === "function"
        ? await this.storage.local.getBytesInUse(null)
        : Object.entries(local).reduce((total, [name, value]) => total + itemBytes(name, value), 0);
      if (used + addedBytes > (this.storage.local.QUOTA_BYTES || 10 * 1024 * 1024)) {
        throw error("CONFIGURATION_LOCAL_QUOTA");
      }
      const verify = async (active, archived) => {
        const latest = await this.storage.local.get([
          ...keys, ...Object.keys(archives), KEYS.state, KEYS.index, ROLLBACK_JOURNAL_KEY,
          SYNC_PUBLISH_JOURNAL_KEY,
        ]);
        if (
          !equal(latest[KEYS.state], previous.state) || !equal(latest[KEYS.index], previous.index) ||
          Object.hasOwn(latest, ROLLBACK_JOURNAL_KEY) || Object.hasOwn(latest, SYNC_PUBLISH_JOURNAL_KEY) ||
          !equal(await this.compatibilityConflictKeys(), active ? keys : []) ||
          !equal((await this.source()).raw, source.raw)
        ) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        for (const [key, value] of Object.entries(originals)) {
          if (active ? !equal(latest[key], value) : Object.hasOwn(latest, key)) {
            throw error("CONFIGURATION_EXTERNAL_CONFLICT");
          }
        }
        for (const [key, value] of Object.entries(archives)) {
          if (archived ? !equal(latest[key], value) :
            Object.hasOwn(local, key) ? !equal(latest[key], value) : Object.hasOwn(latest, key)) {
            throw error("CONFIGURATION_EXTERNAL_CONFLICT");
          }
        }
      };
      await verify(true, false);
      if (Object.keys(additions).length) await this.storage.local.set(additions);
      await this.afterStep(legacySearchMigration ? "search-default-auto-archive" : "user-save-archive", {
        keys, archives: Object.keys(archives),
      });
      await verify(true, true);
      if (keys.length) await this.storage.local.remove(keys);
      try {
        await this.afterStep(legacySearchMigration ? "search-default-auto-archived" : "user-save-archived", {
          keys, archives: Object.keys(archives),
        });
        await verify(false, true);
      } catch (failure) {
        if (!failure?.simulatedTermination) await this.restoreUserSaveObservations(previous, originals, archives);
        throw failure;
      }
      return { originals, archives };
    }

    async restoreUserSaveObservations(previous, originals, archives) {
      const keys = Object.keys(originals);
      if (!keys.length) return;
      const latest = await this.storage.local.get([KEYS.state, KEYS.index, ...keys, ...Object.keys(archives)]);
      if (!equal(latest[KEYS.state], previous.state) || !equal(latest[KEYS.index], previous.index)) return;
      if (Object.entries(archives).some(([key, value]) => !equal(latest[key], value))) return;
      const missing = Object.fromEntries(Object.entries(originals).filter(([key]) => !Object.hasOwn(latest, key)));
      if (Object.keys(missing).length) await this.storage.local.set(missing);
    }

    async commitInternal(
      input,
      source,
      previous,
      {
        backupBeforeImport = false,
        localOnly = false,
        beforeSnapshot = null,
        preferIncoming = false,
        restoredCursor = null,
        upgradeToolbox = false,
        retryQuota = null,
        physicalProjection = null,
        compatibilityMarker = null,
        verifyBeforeWrite = null,
      } = {},
    ) {
      const { nextKeyboard, nextToolbox } = this.planCommit(input, source, {
        backupBeforeImport,
        preferIncoming,
      });
      if (physicalProjection && !equal(
        this.cleanToolbox(this.validateBackupToolbox(physicalProjection)),
        nextToolbox,
      )) throw error("CONFIGURATION_ROLLBACK_INCOMPATIBLE");
      const revision = (previous.state?.committedIndex?.revision || previous.index?.revision || 0) +
        1;
      const operationId = restoredCursor?.operationId ?? crypto.randomUUID();
      // 初始化本地键盘代次或仅保存键位时，同步区仍保留原始版本。
      // 代次摘要也以该版本计算，不能只跳过物理写入却提交另一份摘要。
      const oldVersion = this.canDeferToolboxVersion(source);
      const deferVersion = !upgradeToolbox && !physicalProjection &&
        !backupBeforeImport && !previous.state?.code && oldVersion &&
        equal(source.toolbox, nextToolbox);
      const committedToolbox = deferVersion
        ? this.cleanToolbox(this.physicalToolbox(source))
        : physicalProjection || nextToolbox;
      const afterSnapshot = this.snapshot({
        keyboard: nextKeyboard,
        toolbox: committedToolbox,
        area: nextToolbox.general?.browserSyncEnabled === false ? "local" : "sync",
      }, revision);
      const generation = await createGeneration(
        { ...nextKeyboard, toolbox: committedToolbox },
        operationId,
        revision,
      );
      generation.index.sourceDigest = await digest({
        keyboard: nextKeyboard,
        toolbox: committedToolbox,
        area: afterSnapshot.area,
      });
      const beforeIndex = previous.state?.committedIndex || previous.index || null;
      const steps = [];
      const addStep = (area, before, after) => {
        const cells = {};
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
          const images = { before: cell(before, key), after: cell(after, key) };
          if (!matching(images.before, images.after)) cells[key] = images;
        }
        if (Object.keys(cells).length) steps.push({ area, cells });
      };
      const { target: targetKeyboard } = planLegacyKeyboardProjection(
        nextKeyboard,
        this.defaults(),
      );
      if (restoredCursor) {
        const key = `browserToolboxCursor-${operationId}`;
        if (Object.hasOwn(await this.storage.local.get(key), key)) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        // 图片与引用它的设置共用事务，配额不足时零写入，中断后按同一前像恢复。
        addStep("local", {}, { [key]: restoredCursor.value });
      }
      const rawKeyboard = Object.fromEntries(
        Object.entries(source.raw.syncKeyboard).filter(([key]) =>
          this.keyboardKeys.includes(key) || key === "settingsVersion"
        ),
      );
      if (!localOnly) addStep("sync", rawKeyboard, targetKeyboard);
      const targetArea = afterSnapshot.area;
      const otherArea = targetArea === "sync" ? "local" : "sync";
      const physical = this.physicalToolbox(source);
      const outdatedPhysical = physical && physical.schemaVersion !== nextToolbox.schemaVersion;
      const writeToolbox = !deferVersion && !localOnly &&
        !this.hasAmbiguousPhysicalToolbox(source) && (
          physicalProjection || upgradeToolbox || outdatedPhysical ||
          previous.state?.phase !== "COMMITTED" ||
          !equal(nextToolbox, source.toolbox) || targetArea !== source.area
        );
      if (writeToolbox) {
        addStep(
          targetArea,
          Object.hasOwn(source.raw[`${targetArea}Toolbox`], KEYS.toolbox)
            ? { [KEYS.toolbox]: source.raw[`${targetArea}Toolbox`][KEYS.toolbox] }
            : {},
          { [KEYS.toolbox]: physicalProjection || nextToolbox },
        );
      }
      if (writeToolbox) {
        addStep(
          otherArea,
          Object.hasOwn(source.raw[`${otherArea}Toolbox`], KEYS.toolbox)
            ? { [KEYS.toolbox]: source.raw[`${otherArea}Toolbox`][KEYS.toolbox] }
            : {},
          {},
        );
      }
      addStep("local", {}, generation.chunks);
      const rawIndex = await this.storage.local.get(KEYS.index);
      addStep("local", rawIndex, { [KEYS.index]: generation.index });
      const original = this.snapshot(source, revision - 1);
      if (oldVersion) original.toolbox = this.cleanToolbox(this.physicalToolbox(source));
      const state = {
        formatVersion: FORMAT_VERSION,
        operationId,
        revision,
        phase: "PREPARED",
        completedSteps: 0,
        steps,
        beforeIndex,
        afterIndex: generation.index,
        committedIndex: beforeIndex,
        beforeSnapshot: beforeSnapshot || original,
        afterSnapshot,
        code: null,
        sourceVersion: source.sourceVersion,
        // 只清理先前有效索引明确引用过的代次，不扫描并删除未知或未来格式的暂存片。
        garbage: [
          ...new Set([
            ...(previous.state?.garbage || []),
            ...Object.values(previous.state?.beforeIndex?.fields || {}).flatMap((field) =>
              field.chunks || []
            ),
          ]),
        ],
      };
      this.assertRecoveryState(state);
      const backupKeys = [KEYS.backup, KEYS.legacyBackup];
      if (upgradeToolbox || oldVersion) backupKeys.push(KEYS.schema9Projection);
      const storedBackups = await this.storage.local.get(backupKeys);
      const backup = {};
      if (!Object.hasOwn(storedBackups, KEYS.backup)) {
        backup[KEYS.backup] = {
          formatVersion: FORMAT_VERSION,
          sourceVersion: source.sourceVersion,
          createdAt: new Date().toISOString(),
          sourceDigest: await digest({
            keyboard: source.keyboard,
            toolbox: original.toolbox,
            area: source.area,
          }),
          baseline: original,
        };
      }
      if (
        !deferVersion && source.legacyBackup && !Object.hasOwn(storedBackups, KEYS.legacyBackup)
      ) {
        backup[KEYS.legacyBackup] = clone(source.legacyBackup);
      }
      if (retryQuota) {
        if (Object.hasOwn(storedBackups, KEYS.schema9Projection)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        // 只给用户主动缩减/关闭同步的迁移事务留重试凭据，其他失败继续保持只读。
        state.quotaRetry = {
          quota: retryQuota,
          digest: await this.quotaRetryDigest(state, source.raw, { ...storedBackups, ...backup }, retryQuota),
        };
      }
      if (compatibilityMarker) {
        if (Object.hasOwn(await this.storage.local.get(KEYS.schema9Projection), KEYS.schema9Projection)) {
          throw error("CONFIGURATION_TRANSITION_PENDING");
        }
        backup[KEYS.schema9Projection] = clone(compatibilityMarker);
      }
      let importKey, importBackup;
      if (backupBeforeImport) {
        importKey = `${IMPORT_BACKUP_PREFIX}${operationId}`;
        if (Object.hasOwn(await this.storage.local.get(importKey), importKey)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        const snapshot = original;
        const id = snapshot.toolbox.cursor?.localAssetId;
        let cursorAsset = null;
        if (id) {
          const value = cell(await this.storage.local.get(id), id);
          cursorAsset = { id, ...value };
        }
        const body = {
          formatVersion: FORMAT_VERSION,
          kind: "before-import",
          createdAt: new Date().toISOString(),
          sourceDigest: await digest({
            keyboard: snapshot.keyboard,
            toolbox: snapshot.toolbox,
            area: snapshot.area,
          }),
          snapshot,
          cursorAsset,
        };
        importBackup = { ...body, backupDigest: await digest(body) };
        await this.inspectImportBackup(importBackup);
        backup[importKey] = importBackup;
      }
      const hasVerifyBeforeWrite = typeof verifyBeforeWrite === "function";
      const capacity = await this.preflight(steps, state, backup, {
        deferFrequencyWrite: hasVerifyBeforeWrite || oldVersion,
      });
      const deferredFrequency = hasVerifyBeforeWrite || oldVersion ? capacity.nextFrequency : null;
      if (hasVerifyBeforeWrite || oldVersion) delete capacity.nextFrequency;
      state.capacity = capacity;
      // 配额预检会让出执行权；期间有新备份或其他设备改写旧值时，不能用旧前像覆盖。
      if (
        (upgradeToolbox || oldVersion) && (!equal((await this.source()).raw, source.raw) ||
          !equal(await this.storage.local.get(backupKeys), storedBackups))
      ) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      if (importKey && Object.hasOwn(await this.storage.local.get(importKey), importKey)) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      // 在第一次持久写入（频率记录、备份、PREPARED 事务）之前完成最终核验；
      // 拒绝发生在事务开始前，绝不进入 recover() 补写路径。
      if (hasVerifyBeforeWrite) {
        try {
          const recheck = await verifyBeforeWrite();
          if (recheck?.ok !== true) throw error(recheck?.code || "SOURCE_CHANGED");
          // 最后一次等待也可能让出执行权，紧贴首笔写入同步检查事件失效和会话状态。
          recheck.assertCurrent();
        } catch (failure) {
          throw failure?.code ? failure : error("SOURCE_CHANGED");
        }
      }
      if (deferredFrequency) {
        await this.storage.local.set({ [KEYS.frequency]: deferredFrequency });
      }
      if (Object.keys(backup).length) {
        // 频率记录、来源检查都可能让另一写入方先建备份。不得用旧预检结果覆盖同名原件。
        if (!equal(await this.storage.local.get(backupKeys), storedBackups)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        const change = globalThis.BrowserToolboxSettingsStorage?.changeOwnedBatch;
        if (change) await change(this.storage, "local", storedBackups, backup);
        else await this.storage.local.set(backup);
        if (!equal(await this.storage.local.get(Object.keys(backup)), backup)) {
          throw error("CONFIGURATION_READBACK_FAILED");
        }
      }
      if (compatibilityMarker) {
        const storedMarker = (await this.storage.local.get(KEYS.schema9Projection))[KEYS.schema9Projection];
        if (!equal(storedMarker, compatibilityMarker)) throw error("CONFIGURATION_READBACK_FAILED");
        await this.inspectSchema9Projection(storedMarker);
        await this.afterStep("schema9-backup", clone(state));
      }
      if (importKey) {
        const verify = async () => {
          const stored = (await this.storage.local.get(importKey))[importKey];
          if (!equal(stored, importBackup)) throw error("CONFIGURATION_READBACK_FAILED");
          await this.inspectImportBackup(stored);
          const observed = await this.storage.local.get([
            KEYS.state,
            KEYS.index,
            ROLLBACK_JOURNAL_KEY,
            SYNC_PUBLISH_JOURNAL_KEY,
          ]);
          if (
            Object.hasOwn(observed, ROLLBACK_JOURNAL_KEY) ||
            Object.hasOwn(observed, SYNC_PUBLISH_JOURNAL_KEY) ||
            !equal(observed[KEYS.state], previous.state) ||
            !equal(observed[KEYS.index], previous.index) ||
            !equal((await this.source()).raw, source.raw)
          ) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
          if (importBackup.cursorAsset) {
            const { id, ...expected } = importBackup.cursorAsset;
            if (!matching(cell(await this.storage.local.get(id), id), expected)) {
              throw error("CONFIGURATION_EXTERNAL_CONFLICT");
            }
          }
        };
        await verify();
        await this.afterStep("import-backup", clone(state));
        await verify();
      }
      if (upgradeToolbox || physicalProjection || oldVersion) {
        if (retryQuota && previous.state?.phase === "ABORTED") {
          // 预检期间也可能出现未恢复的旧片或新的外部配置，写事务之前再核对一次。
          const committed = await this.loadCommitted(previous.state, previous.index);
          if (!await this.verifiedQuotaCompensation(previous, committed, source)) {
            throw error("CONFIGURATION_EXTERNAL_CONFLICT");
          }
        }
        const observed = await this.storage.local.get([
          KEYS.state, KEYS.index, ROLLBACK_JOURNAL_KEY, SYNC_PUBLISH_JOURNAL_KEY,
          ...backupKeys,
        ]);
        if (
          Object.hasOwn(observed, ROLLBACK_JOURNAL_KEY) ||
          Object.hasOwn(observed, SYNC_PUBLISH_JOURNAL_KEY) ||
          !equal(observed[KEYS.state], previous.state) ||
          !equal(observed[KEYS.index], previous.index) ||
          ((upgradeToolbox || oldVersion) &&
            backupKeys.some((key) => !equal(observed[key], backup[key] ?? storedBackups[key]))) ||
          (await this.compatibilityConflictKeys()).length ||
          !equal((await this.source()).raw, source.raw) ||
          (compatibilityMarker && !equal(
            (await this.storage.local.get(KEYS.schema9Projection))[KEYS.schema9Projection],
            compatibilityMarker,
          ))
        ) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      await this.persist(state);
      this.ownedChanges = new Map(
        steps.flatMap((step) =>
          Object.entries(step.cells).map(([key, images]) => [`${step.area}.${key}`, images.after])
        ),
      );
      const pending = [];
      this.busy = true;
      try {
        state.phase = "APPLYING";
        await this.persist(state);
        for (let position = 0; position < steps.length; position++) {
          await this.writeImage(steps[position], "after", pending);
          state.completedSteps = position + 1;
          await this.persist(state);
          await this.afterStep(position, clone(state));
        }
        const verified = await readGeneration(generation.index, this.storage.local);
        if (!equal(verified, { ...nextKeyboard, toolbox: committedToolbox })) {
          throw error("CONFIGURATION_READBACK_FAILED");
        }
        const version = this.toolboxChanges;
        const actual = await this.source();
        const expectedSnapshot = physicalProjection || deferVersion
          ? this.committedSnapshot(nextKeyboard, committedToolbox, revision)
          : afterSnapshot;
        if (pending.length) await globalThis.BrowserToolboxSettingsStorage.finishChanges(pending);
        this.verifyToolboxLocations(steps, actual, expectedSnapshot.area, version);
        if (!equal(this.snapshot(actual, revision), expectedSnapshot)) {
          throw error("CONFIGURATION_RECOVERY_CONFLICT", { conflicts: ["configuration"] });
        }
        state.phase = "COMMITTED";
        state.committedIndex = generation.index;
        delete state.quotaRetry;
        await this.persist(state);
        this.lastSnapshot = expectedSnapshot;
        this.dirty = version !== this.toolboxChanges;
        this.lastReadCode = null;
        await this.finishCleanup(state);
      } catch (caught) {
        let failure = caught;
        try {
          if (pending.length) await globalThis.BrowserToolboxSettingsStorage.finishChanges(pending);
        } catch (late) {
          failure = late;
        }
        if (failure.simulatedTermination) throw failure;
        // 不依赖当前 catch 的内存前像，补偿与下一次启动共用持久恢复协议。
        const stop = ["CONFIGURATION_COMPENSATION_PENDING", "CONFIGURATION_EXTERNAL_CONFLICT"]
          .includes(failure.code);
        const recovered = await this.recover(stop ? failure.code : null);
        if (recovered.conflictPending) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        if (recovered.state?.phase !== "COMMITTED") throw failure;
        return this.view(this.lastSnapshot);
      } finally {
        this.busy = false;
      }
      await this.onCommit(this.view(this.lastSnapshot));
      return this.view(this.lastSnapshot);
    }

    async commitQueued(input, importSource = null, restoredCursor = null) {
      const backupBeforeImport = Boolean(importSource);
      const retry = {};
      // 不允许伪旧文件先触发本地代次创建，再在合并时才被拒绝。
      if (importSource === "file" && input.toolbox !== undefined) {
        this.validateToolbox(this.migrateToolbox(clone(input.toolbox)));
      }
      await this.readInternal({ retry, deferInitial: !backupBeforeImport });
      const previous = await this.recover();
      const explicitEdits = !backupBeforeImport && this.hasExplicitUserEdits(input);
      const marker = (await this.storage.local.get(KEYS.schema9Projection))[KEYS.schema9Projection];
      if (retry.quota && (!equal(retry.previous.state, previous.state) ||
        !equal(retry.previous.index, previous.index))) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      const retryUpgrade = Boolean(retry.quota && explicitEdits && record(input.toolbox) &&
        marker === undefined && !previous.conflictPending &&
        (previous.state?.phase !== "COMMITTED" || equal(previous.state.committedIndex, previous.index)));
      if (previous.state?.code && !(retryUpgrade && previous.state.phase === "ABORTED" &&
        previous.state.code === "CONFIGURATION_ABORTED")) {
        throw error(previous.state.code, { conflicts: previous.state.conflicts || [] });
      }
      if (this.dirty && this.lastReadCode && !retryUpgrade &&
        !(marker === undefined && previous.conflictPending && explicitEdits &&
          this.lastReadCode === "CONFIGURATION_EXTERNAL_CONFLICT")) {
        throw error(this.lastReadCode, { conflicts: ["keyboardGeneration"] });
      }
      if (previous.transitionPending) throw error("CONFIGURATION_TRANSITION_PENDING");
      const source = await this.source();
      const committed = await this.loadCommitted(previous.state, previous.index);
      if (this.generationFailure) throw error(this.generationFailure);
      if (!previous.conflictPending && committed && !equal(this.snapshot(source, committed.revision), committed)) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT", { conflicts: ["keyboard", "toolbox"] });
      }
      // 迁移后的快照可能掩盖原始格式差异。重试时同时核对原值和代次，不用页面值覆盖冲突。
      if (retryUpgrade) {
        const physical = this.physicalToolbox(source);
        const current = committed || this.initialQuotaSnapshot(source);
        if (!current?.rawToolbox || !physical || !equal(source.raw, retry.raw) ||
          !equal(current, retry.snapshot) || !equal(current.rawToolbox, retry.snapshot.rawToolbox) ||
          !equal(current.rawToolbox, this.cleanToolbox(physical)) ||
          (!committed && !equal(this.cleanToolbox(input.baseline.toolbox), current.toolbox))) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
      }
      if (
        retry.initial &&
        (committed || previous.state || previous.index || !equal(source.raw, retry.initial))
      ) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      const preferIncoming = explicitEdits && !retryUpgrade;
      if (importSource === "file" && input.toolbox !== undefined) {
        // 文件无权替换或删除存量同名字段。合并前以队列内重读的配置为准，不取页面基线或本机工作区。
        input.toolbox = globalThis.BrowserToolboxSettingsMigrations.prepareImportedSettings(
          input.toolbox,
          source.toolbox,
        );
      }
      const plan = this.planCommit(input, source, { backupBeforeImport, preferIncoming });
      if (retryUpgrade && plan.nextToolbox.general.browserSyncEnabled !== false &&
        itemBytes(KEYS.toolbox, plan.nextToolbox) >= itemBytes(KEYS.toolbox, source.toolbox)) {
        throw error("browser-toolbox-sync-quota", { quota: retry.quota });
      }
      this.assertPhysicalToolboxWritable(source, plan);
      if (marker !== undefined) await this.inspectSchema9Projection(marker);
      // 撤销后页面仍可能提交完整草稿。仅在原代次稳定且没有待恢复事务时跳过空提交。
      if (
        marker === undefined && !backupBeforeImport && !retryUpgrade && !previous.conflictPending &&
        (retry.initial || committed?.rawToolbox) &&
        this.canDeferToolboxVersion(source, committed?.rawToolbox) &&
        equal(plan.nextKeyboard, source.keyboard) && equal(plan.nextToolbox, source.toolbox)
      ) {
        return this.view(committed || this.snapshot(source, 0));
      }
      let archived;
      if (previous.conflictPending || plan.conflicts.length) {
        archived = await this.archiveUserSaveObservations(previous, committed, source, plan);
      }
      try {
        // 仅覆盖用户相对于页面基线修改过的字段，未改字段沿用本次重读的来源。
        const result = await this.commitInternal(input, source, previous, {
          backupBeforeImport,
          restoredCursor,
          preferIncoming,
          upgradeToolbox: retryUpgrade,
          retryQuota: retry.quota,
          beforeSnapshot: retryUpgrade
            ? { ...retry.snapshot, toolbox: clone(retry.snapshot.rawToolbox) }
            : committed?.rawToolbox
            ? { ...committed, toolbox: clone(committed.rawToolbox) }
            : previous.conflictPending ? committed : null,
        });
        if (marker !== undefined) {
          try {
            await this.clearSchema9Projection(marker, result.revision);
          } catch (_) {
            // 设置已提交，标记暂留供下次安全恢复，不得误报为未保存。
            this.dirty = true;
            this.lastReadCode = "CONFIGURATION_EXTERNAL_CONFLICT";
          }
        }
        if (importSource) {
          this.popupCreatedSiteRules.clear();
        } else {
          this.reconcilePopupCreatedSiteRules(result.toolboxSource?.value?.siteRules || []);
        }
        return result;
      } catch (failure) {
        if (archived && !failure?.simulatedTermination) {
          await this.restoreUserSaveObservations(previous, archived.originals, archived.archives);
        }
        throw failure;
      }
    }

    hasPopupCreatedRule(rule) {
      if (!rule || typeof rule.id !== "string") return false;
      const recorded = this.popupCreatedSiteRules.get(rule.id);
      return Boolean(recorded) && equal(recorded, rule);
    }

    reconcilePopupCreatedSiteRules(rules = []) {
      const byId = new Map();
      for (const rule of Array.isArray(rules) ? rules : []) {
        if (rule && typeof rule.id === "string") {
          byId.set(rule.id, (byId.get(rule.id) || []).concat(rule));
        }
      }
      for (const [id, snapshot] of [...this.popupCreatedSiteRules.entries()]) {
        const matches = byId.get(id) || [];
        if (matches.length !== 1 || !equal(matches[0], snapshot)) {
          this.popupCreatedSiteRules.delete(id);
        }
      }
    }

    estimateToolboxSyncBytes(toolbox) {
      // 工具箱整项按浏览器单项配额计费，键盘数据的分块上限仅用于分块。
      const limitBytes = this.syncPreparationLimits().item;
      try {
        const cleaned = this.cleanToolbox(toolbox);
        const bytes = itemBytes(KEYS.toolbox, cleaned);
        return { bytes, limitBytes, remainingBytes: limitBytes - bytes };
      } catch (_) {
        return { bytes: 0, limitBytes, remainingBytes: limitBytes };
      }
    }

    // 受限弹窗持久站点开关：只允许针对已核验原生弹窗来源修改单一精确整站规则。
    setPopupSiteEnabled({
      origin,
      enabled,
      expectedRevision,
      verifySource,
      isSessionPaused = () => false,
    } = {}) {
      if (typeof origin !== "string" || typeof enabled !== "boolean") {
        return Promise.reject(error("INVALID_CONFIGURATION"));
      }
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        return Promise.reject(error("INVALID_CONFIGURATION"));
      }
      if (typeof verifySource !== "function") {
        return Promise.reject(error("SOURCE_CHANGED"));
      }
      return this.enqueue(async () => {
        const matcher = globalThis.BrowserToolboxSiteRuleMatcher;
        const parsedOrigin = matcher?.parseStrictHttpOrigin?.(`${origin}/`);
        if (!parsedOrigin || parsedOrigin.origin !== origin) {
          throw error("INVALID_ORIGIN");
        }
        await this.readInternal();
        const previous = await this.recover();
        const marker =
          (await this.storage.local.get(KEYS.schema9Projection))[KEYS.schema9Projection];
        if (previous.state?.code) {
          throw error(previous.state.code, { conflicts: previous.state.conflicts || [] });
        }
        if (previous.transitionPending || marker !== undefined) {
          throw error("CONFIGURATION_TRANSITION_PENDING");
        }
        // 弹窗无权替用户解决或吸收未决的外部冲突；保留冲突记录与两处原值。
        if (previous.conflictPending || previous.conflictKeys?.length) {
          this.popupCreatedSiteRules.clear();
          throw error("CONFIGURATION_EXTERNAL_CONFLICT", { conflicts: ["configuration"] });
        }
        if (this.dirty && this.lastReadCode) {
          throw error(this.lastReadCode, { conflicts: ["keyboardGeneration"] });
        }
        const source = await this.source();
        const committed = await this.loadCommitted(previous.state, previous.index);
        if (this.generationFailure) throw error(this.generationFailure);
        if (this.hasAmbiguousPhysicalToolbox(source)) {
          throw error("CONFIGURATION_CONFLICT_REVIEW_REQUIRED");
        }
        if (committed && !equal(this.snapshot(source, committed.revision), committed)) {
          this.popupCreatedSiteRules.clear();
          throw error("CONFIGURATION_EXTERNAL_CONFLICT", { conflicts: ["toolbox.siteRules"] });
        }
        const currentRevision = committed?.revision ?? previous.state?.committedIndex?.revision ??
          previous.index?.revision ?? 0;
        if (currentRevision !== expectedRevision) {
          throw error("browser-toolbox-settings-conflict", {
            conflicts: [{ name: "BrowserToolbox", paths: ["toolbox.siteRules"], truncated: false }],
          });
        }
        const verified = await verifySource();
        if (
          verified?.ok !== true || verified.origin !== origin || !verified.url ||
          typeof verified.documentId !== "string" || !verified.documentId ||
          verified.isStillValid?.() !== true
        ) {
          throw error(verified?.code || "SOURCE_CHANGED");
        }
        if (source.toolbox.general?.enabled === false || isSessionPaused()) {
          throw error("LOCKED_BY_SCOPE");
        }
        const rules = Array.isArray(source.toolbox.siteRules) ? source.toolbox.siteRules : [];
        const analysis = matcher.analyzeOriginRules(rules, verified.url, origin);
        if (!analysis.validOrigin) throw error("INVALID_ORIGIN");
        if (analysis.hasComplexRules) {
          throw error("MANAGE_REQUIRED", { reason: analysis.complexReason });
        }
        const exactCount = analysis.exactSiteRules.length;
        const exactEntry = exactCount === 1 ? analysis.exactSiteRules[0] : null;
        if (exactEntry) {
          const ruleId = exactEntry.rule?.id;
          if (typeof ruleId !== "string" || !ruleId.trim()) {
            throw error("MANAGE_REQUIRED", { reason: "MISSING_RULE_ID" });
          }
          const duplicateIdCount = rules.filter((item) => item?.id === ruleId).length;
          if (duplicateIdCount !== 1) {
            throw error("MANAGE_REQUIRED", { reason: "DUPLICATE_RULE_ID" });
          }
        }
        const currentBaseEnabled = exactEntry ? exactEntry.rule.enabled !== false : true;
        if (currentBaseEnabled === enabled) {
          return {
            unchanged: true,
            enabled,
            revision: currentRevision,
            toolbox: clone(source.toolbox),
          };
        }
        const nextToolbox = clone(source.toolbox);
        const nextRules = Array.isArray(nextToolbox.siteRules) ? nextToolbox.siteRules : [];
        nextToolbox.siteRules = nextRules;
        let createdRule = null;
        let removedRuleId = null;

        if (!exactEntry && enabled === false) {
          const ruleId = `popup-site-${crypto.randomUUID()}`;
          createdRule = {
            id: ruleId,
            matchType: "glob",
            pattern: `${origin}/*`,
            enabled: false,
            modules: {},
          };
          nextRules.push(createdRule);
        } else if (
          exactEntry && enabled === true && typeof exactEntry.rule.id === "string" &&
          exactEntry.rule.id.startsWith("popup-site-")
        ) {
          // 自动移除弹窗创建的规则必须同时满足内存创建凭据一致、字段外形完全一致、ID 唯一。
          const idMatches = rules.filter((item) => item?.id === exactEntry.rule.id);
          if (
            idMatches.length !== 1 ||
            !matcher.isExactPopupCreatedRuleShape(exactEntry.rule, origin) ||
            !this.hasPopupCreatedRule(exactEntry.rule)
          ) {
            throw error("MANAGE_REQUIRED", { reason: "CONFIRM_RESTORE_REQUIRED" });
          }
          nextRules.splice(exactEntry.index, 1);
          removedRuleId = exactEntry.rule.id;
        } else if (exactEntry) {
          if (typeof exactEntry.rule.enabled !== "boolean") {
            throw error("MANAGE_REQUIRED", { reason: "NO_EXPLICIT_ENABLED" });
          }
          // 普通用户精确规则仅原位修改 enabled，保留 ID、顺序、模块、配置档、按键、备注和其他全部字段。
          nextRules[exactEntry.index] = {
            ...clone(exactEntry.rule),
            enabled,
          };
        } else {
          return {
            unchanged: true,
            enabled,
            revision: currentRevision,
            toolbox: clone(source.toolbox),
          };
        }

        const input = {
          legacyPatch: {},
          toolbox: nextToolbox,
          baseline: { keyboard: clone(source.keyboard), toolbox: clone(source.toolbox) },
        };
        const plan = this.planCommit(input, source, {
          backupBeforeImport: false,
          preferIncoming: false,
        });
        this.assertPhysicalToolboxWritable(source, plan);
        const result = await this.commitInternal(input, source, previous, {
          preferIncoming: false,
          beforeSnapshot: committed?.rawToolbox
            ? { ...committed, toolbox: clone(committed.rawToolbox) }
            : null,
          verifyBeforeWrite: async () => {
            if (!verified.isStillValid()) {
              return { ok: false, code: "SOURCE_CHANGED" };
            }
            const recheck = await verifySource();
            if (
              recheck?.ok !== true || recheck.origin !== origin || recheck.url !== verified.url ||
              recheck.documentId !== verified.documentId
            ) {
              return { ok: false, code: recheck?.code || "SOURCE_CHANGED" };
            }
            return {
              ok: true,
              assertCurrent() {
                if (!verified.isStillValid() || recheck.isStillValid?.() !== true) {
                  throw error("SOURCE_CHANGED");
                }
                if (isSessionPaused()) throw error("LOCKED_BY_SCOPE");
              },
            };
          },
        });
        if (createdRule) {
          this.popupCreatedSiteRules.set(createdRule.id, clone(createdRule));
        }
        if (removedRuleId) {
          this.popupCreatedSiteRules.delete(removedRuleId);
        }
        this.reconcilePopupCreatedSiteRules(result.toolboxSource?.value?.siteRules || []);
        return {
          unchanged: false,
          enabled,
          revision: result.revision,
          toolbox: clone(result.toolboxSource.value),
          createdRuleId: createdRule?.id || null,
          removedRuleId,
        };
      });
    }

    commit(input) {
      let captured;
      try {
        captured = clone(input);
      } catch (_) {
        return Promise.reject(error("INVALID_CONFIGURATION"));
      }
      return this.enqueue(() => this.commitQueued(captured));
    }

    importConfiguration(input) {
      let captured;
      try {
        captured = clone(input);
      } catch (_) {
        return Promise.reject(error("INVALID_CONFIGURATION"));
      }
      // 仅导入键盘时可以省略设置，显式空值不能被迁移成默认配置覆盖存量。
      if (!record(captured) || (captured.toolbox !== undefined && !record(captured.toolbox))) {
        return Promise.reject(error("INVALID_CONFIGURATION"));
      }
      return this.enqueue(() => this.commitQueued(captured, "file"));
    }

    resolve(choice) {
      return this.enqueue(async () => {
        if (!["incoming", "committed"].includes(choice)) {
          throw error("INVALID_CONFIGURATION_CHOICE");
        }
        const stored = await this.storage.local.get([
          KEYS.state,
          KEYS.index,
          ROLLBACK_JOURNAL_KEY,
          SYNC_PUBLISH_JOURNAL_KEY,
        ]);
        if (
          Object.hasOwn(stored, ROLLBACK_JOURNAL_KEY) ||
          Object.hasOwn(stored, SYNC_PUBLISH_JOURNAL_KEY)
        ) throw error("CONFIGURATION_TRANSITION_PENDING");
        const index = stored[KEYS.index];
        if (index && index.formatVersion !== FORMAT_VERSION) {
          throw error("UNSUPPORTED_CONFIGURATION_FORMAT");
        }
        if (
          index &&
          !equal(
            Object.keys(index.fields || {}).sort(),
            [...this.keyboardKeys, "toolbox"].sort(),
          )
        ) {
          throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
        }
        // 没有原子比较并交换时，读取后的外部更新可能被覆盖；保留记录等待安全协议。
        throw error("CONFIGURATION_CONFLICT_REVIEW_REQUIRED");
      });
    }

    exportCompatibilityConflict() {
      return this.enqueue(async () => {
        const stateKeys = [KEYS.state, KEYS.index, ROLLBACK_JOURNAL_KEY, SYNC_PUBLISH_JOURNAL_KEY];
        const syncKeys = [
          ...this.keyboardKeys,
          "settingsVersion",
          "newTabUrl",
          KEYS.toolbox,
          KEYS.legacyToolbox,
        ];
        const localKeys = [KEYS.toolbox, KEYS.legacyToolbox, KEYS.index];
        const before = await this.storage.local.get(stateKeys);
        const conflictKeys = await this.compatibilityConflictKeys();
        if (
          Object.hasOwn(before, ROLLBACK_JOURNAL_KEY) ||
          Object.hasOwn(before, SYNC_PUBLISH_JOURNAL_KEY)
        ) throw error("CONFIGURATION_TRANSITION_PENDING");
        const state = before[KEYS.state];
        if (!state || !["COMMITTED", "ABORTED"].includes(state.phase)) {
          throw error("CONFIGURATION_CONFLICT_UNAVAILABLE");
        }
        this.assertRecoveryState(state);
        const committed = await this.loadCommitted(state, before[KEYS.index]);
        if (!committed || this.generationFailure) {
          throw error(this.generationFailure || "CONFIGURATION_UNAVAILABLE");
        }
        const observed = {
          sync: await this.storage.sync.get(syncKeys),
          local: await this.storage.local.get(localKeys),
        };
        const oldConflict = state.phase === "ABORTED" &&
          ["CONFIGURATION_EXTERNAL_CONFLICT", "CONFIGURATION_RECOVERY_CONFLICT"].includes(
            state.code,
          );
        if (!oldConflict && !conflictKeys.length) {
          const source = await this.source();
          if (equal(this.snapshot(source, committed.revision), committed)) {
            throw error("CONFIGURATION_CONFLICT_UNAVAILABLE");
          }
        }
        const after = await this.storage.local.get(stateKeys);
        const again = {
          sync: await this.storage.sync.get(syncKeys),
          local: await this.storage.local.get(localKeys),
        };
        if (
          !equal(before, after) || !equal(observed, again) ||
          !equal(conflictKeys, await this.compatibilityConflictKeys())
        ) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        // 两次观察只能发现已发生的部分变化，不能证明原子时点或设备来源。
        return {
          kind: "browser-toolbox-compatibility-conflict-observation",
          formatVersion: 1,
          conflictCode: oldConflict ? state.code : "CONFIGURATION_EXTERNAL_CONFLICT",
          committed: this.view(committed),
          observed,
          writeAllowed: false,
          releaseAllowed: false,
          lineageVerified: false,
          pointInTimeVerified: false,
          includesUnknownTopLevelSyncKeys: false,
          includesSeparateLocalCursorAssets: false,
          restorableAsSettings: false,
        };
      });
    }

    async inspectSchema9Projection(input) {
      if (!record(input) || !equal(Object.keys(input).sort(), [
        "backupDigest", "backupKey", "formatVersion", "integrityDigest", "preparedRevision",
        "projectionDigest", "target",
      ]) || input.formatVersion !== 1 || input.target !== "0603cf00" ||
        typeof input.backupKey !== "string" || !input.backupKey.startsWith(ROLLBACK_BACKUP_PREFIX) ||
        input.backupKey.length > 160 || !Number.isSafeInteger(input.preparedRevision) ||
        ![input.backupDigest, input.projectionDigest, input.integrityDigest].every((value) =>
          typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
        )) throw error("INVALID_CONFIGURATION_RECOVERY");
      const { integrityDigest, ...body } = input;
      if (await digest(body) !== integrityDigest) throw error("CONFIGURATION_DIGEST_MISMATCH");
      const backup = (await this.storage.local.get(input.backupKey))[input.backupKey];
      const inspected = await this.inspectLegacyRollbackBackup(backup);
      if (backup.backupDigest !== input.backupDigest ||
        ![10, 11, 12].includes(inspected.snapshot.toolbox.schemaVersion) ||
        input.preparedRevision !== inspected.revision + 1) {
        throw error("INVALID_CONFIGURATION_RECOVERY");
      }
      if (this.schema9ToolConflicts(inspected.snapshot.toolbox).length) {
        throw error("INVALID_CONFIGURATION_RECOVERY");
      }
      const projection = clone(inspected.snapshot.toolbox);
      projection.schemaVersion = 9;
      if (await digest(projection) !== input.projectionDigest) {
        throw error("CONFIGURATION_DIGEST_MISMATCH");
      }
      const snapshot = this.committedSnapshot(
        inspected.snapshot.keyboard,
        inspected.snapshot.toolbox,
        inspected.revision,
      );
      if (snapshot.area !== inspected.snapshot.area) throw error("INVALID_CONFIGURATION_RECOVERY");
      return { marker: clone(input), backup, projection, snapshot };
    }

    schema9ToolConflicts(settings) {
      return globalThis.BrowserToolboxSettingsMigrations.toolEntryConflicts(
        settings.tools,
        (id) => SCHEMA9_POPUP_TOOLS.has(id),
        (id) => SCHEMA9_MENU_TOOLS.has(id),
      );
    }

    schema9PreservesNewFields(baseline, current) {
      if (this.schema9ToolConflicts(baseline).length || this.schema9ToolConflicts(current).length) {
        return false;
      }
      if (!equal(baseline.tools?.smartSelection, current.tools?.smartSelection)) return false;
      if (!equal(baseline.tools?.tabFullTextSearch, current.tools?.tabFullTextSearch)) return false;
      const baseHasPopup = Object.hasOwn(baseline.tools || {}, "popup");
      const currHasPopup = Object.hasOwn(current.tools || {}, "popup");
      if (baseHasPopup !== currHasPopup || !equal(baseline.tools?.popup, current.tools?.popup)) {
        return false;
      }
      const collect = globalThis.BrowserToolboxSettingsMigrations?.collectSettingsUnknownFields;
      if (typeof collect !== "function") return false;
      const paths = collect(baseline);
      // 报告被截断或路径不能精确定位时，不能猜测遗漏的字段。
      if (paths.length >= 100) return false;
      const field = (object, path) => {
        if (!/^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*|\[\d+\])*$/.test(path)) return null;
        const parts = path.replace(/\[(\d+)\]/g, ".$1").split(".");
        let value = object;
        for (const part of parts) {
          if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) {
            return { present: false };
          }
          value = value[part];
        }
        return { present: true, value };
      };
      return paths.every((path) => {
        const before = field(baseline, path);
        const after = field(current, path);
        return before && after && equal(before, after);
      });
    }

    async clearSchema9Projection(marker, expectedRevision) {
      const guard = await this.inspectSchema9Projection(marker);
      const keys = [KEYS.schema9Projection, KEYS.state, KEYS.index, marker.backupKey];
      const stored = await this.storage.local.get(keys);
      if (!equal(stored[KEYS.schema9Projection], marker) ||
        !equal(stored[marker.backupKey], guard.backup) ||
        stored[KEYS.state]?.phase !== "COMMITTED" || stored[KEYS.state]?.code ||
        stored[KEYS.index]?.revision !== expectedRevision ||
        !equal(stored[KEYS.state].committedIndex, stored[KEYS.index])) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      const snapshot = await this.loadCommitted(stored[KEYS.state], stored[KEYS.index]);
      const source = await this.source();
      const physical = this.physicalToolbox(source);
      if (this.generationFailure || !snapshot || snapshot.rawToolbox ||
        !physical || physical.schemaVersion !== snapshot.toolbox.schemaVersion ||
        !equal(this.snapshot(source, expectedRevision), snapshot) ||
        !equal(this.cleanToolbox(physical), snapshot.toolbox) ||
        (expectedRevision < marker.preparedRevision &&
          (expectedRevision !== marker.preparedRevision - 1 || !equal(snapshot, guard.snapshot))) ||
        (expectedRevision === marker.preparedRevision &&
          !([10, 11].includes(guard.backup.snapshot.toolbox.schemaVersion) &&
            equal(stored[KEYS.state].beforeSnapshot, guard.backup.snapshot))) ||
        !equal((await this.source()).raw, source.raw) ||
        !equal(await this.storage.local.get(keys), stored)) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      await this.storage.local.remove(KEYS.schema9Projection);
    }

    // 只投影旧版能无损读取的字段；任何无法证明的入口保留在当前版本并明确拒绝。
    prepareSchema9Projection(source, current) {
      const conflicts = new Set();
      const physical = this.physicalToolbox(source);
      if (
        !record(physical) || ![9, 10, 11, 12].includes(physical.schemaVersion) ||
        current.toolbox.schemaVersion !== 12 || this.hasAmbiguousPhysicalToolbox(source)
      ) {
        throw error("CONFIGURATION_ROLLBACK_INCOMPATIBLE", { conflicts: ["toolbox"] });
      }
      const settings = current.toolbox;
      const normalizedPhysical = clone(physical);
      normalizedPhysical.schemaVersion = settings.schemaVersion;
      if (!equal(normalizedPhysical, settings)) conflicts.add("toolbox");
      const invocation = globalThis.BrowserToolboxCommandInvocation;
      const definitions = globalThis.BrowserToolboxCommandDefinitions;
      for (const [section, input] of [
        ["mouse", "mouseGesture"], ["superDrag", "superDrag"], ["wheel", "wheel"], ["rocker", "rocker"],
      ]) {
        for (const binding of settings[section]?.bindings || []) {
          const command = definitions?.getCommand?.(binding?.commandName);
          if (!SCHEMA9_COMMANDS.has(binding?.commandName) || !invocation?.validateCommandMetadata ||
            !invocation.validateCommandMetadata(command, {
              source: input,
              contextType: binding.context || null,
              options: binding.options,
            }).ok) conflicts.add(`${section}.bindings`);
        }
      }
      for (const rule of settings.siteRules || []) {
        if (Object.keys(rule.modules || {}).some((name) => !SCHEMA9_SITE_MODULES.has(name))) {
          conflicts.add("siteRules.modules");
        }
      }
      for (const path of this.schema9ToolConflicts(settings)) conflicts.add(path);
      if (/BrowserToolbox\.(?:openSmartSelection|smartSelectionFromDrag|openTabFullTextSearch)\b/.test(current.keyboard.keyMappings)) {
        conflicts.add("keyboard.keyMappings");
      }
      const projection = clone(settings);
      projection.schemaVersion = 9;
      try {
        if (!equal(this.cleanToolbox(this.validateBackupToolbox(projection)), settings)) {
          conflicts.add("toolbox");
        }
      } catch (_) {
        conflicts.add("toolbox");
      }
      if (conflicts.size) {
        throw error("CONFIGURATION_ROLLBACK_INCOMPATIBLE", { conflicts: [...conflicts].sort() });
      }
      return projection;
    }

    rollback() {
      return this.enqueue(async () => {
        const view = await this.readInternal();
        if (this.dirty && this.lastReadCode) {
          throw error(this.lastReadCode, { conflicts: ["keyboardGeneration"] });
        }
        const previous = await this.recover();
        if (previous.state?.code) {
          throw error(previous.state.code, { conflicts: previous.state.conflicts || [] });
        }
        const source = await this.source();
        const current = await this.loadCommitted(previous.state, previous.index);
        if (this.generationFailure) throw error(this.generationFailure);
        if (!current || !equal(this.snapshot(source, current.revision), current)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT", { conflicts: ["keyboard", "toolbox"] });
        }
        const projection = this.prepareSchema9Projection(source, current);
        if (Object.hasOwn(await this.storage.local.get(KEYS.schema9Projection), KEYS.schema9Projection)) {
          throw error("CONFIGURATION_TRANSITION_PENDING");
        }
        const prepared = await this.prepareLegacyRollbackBackupInternal();
        if (!equal(prepared.backup.snapshot, this.generationSnapshot(current))) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        await this.assertPreparationInputs(
          prepared.index,
          prepared.syncBefore,
          prepared.budgetBefore,
        );
        if (Object.hasOwn(await this.storage.local.get(prepared.key), prepared.key)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        // 权威新版快照先独立保存并读回；随后才允许事务写入物理兼容投影。
        await this.storage.local.set({ [prepared.key]: prepared.backup });
        const storedBackup = (await this.storage.local.get(prepared.key))[prepared.key];
        if (!equal(storedBackup, prepared.backup)) throw error("CONFIGURATION_READBACK_FAILED");
        await this.inspectLegacyRollbackBackup(storedBackup);
        await this.assertPreparationInputs(prepared.index, prepared.syncBefore, prepared.budgetBefore);
        const markerBody = {
          formatVersion: 1,
          target: "0603cf00",
          backupKey: prepared.key,
          backupDigest: prepared.backup.backupDigest,
          projectionDigest: await digest(projection),
          preparedRevision: current.revision + 1,
        };
        const marker = { ...markerBody, integrityDigest: await digest(markerBody) };
        const result = await this.commitInternal(
          { legacyPatch: current.keyboard, toolbox: current.toolbox },
          source,
          previous,
          {
            physicalProjection: projection,
            compatibilityMarker: marker,
            beforeSnapshot: this.generationSnapshot(current),
          },
        );
        this.popupCreatedSiteRules.clear();
        if (!equal(result.keyboard, view.keyboard)) {
          throw error("CONFIGURATION_ROLLBACK_READBACK_FAILED");
        }
        return result;
      });
    }

    // 内存视图可能已迁移；原代次的摘要、备份和事务前像必须使用同一份旧值。
    generationSnapshot(current) {
      return current.rawToolbox ? { ...current, toolbox: clone(current.rawToolbox) } : current;
    }

    async readPreparationSnapshot() {
      if ((await this.compatibilityConflictKeys()).length) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      }
      const initial = await this.storage.local.get([KEYS.state, KEYS.index]);
      const state = initial[KEYS.state];
      const index = initial[KEYS.index];
      if (state) this.assertRecoveryState(state);
      if (
        !state || state.phase !== "COMMITTED" || state.code || !index ||
        !equal(index, state.committedIndex)
      ) throw error("CONFIGURATION_ROLLBACK_UNAVAILABLE");
      const current = await this.loadCommitted(state, index);
      if (!current || this.generationFailure) throw error("CONFIGURATION_ROLLBACK_UNAVAILABLE");
      const sourceDigest = await digest({
        keyboard: current.keyboard,
        toolbox: this.generationSnapshot(current).toolbox,
        area: current.area,
      });
      if (sourceDigest !== index.sourceDigest) throw error("CONFIGURATION_DIGEST_MISMATCH");
      return { current, index, sourceDigest };
    }

    async assertPreparationCurrent(index) {
      const latest = await this.storage.local.get([KEYS.state, KEYS.index]);
      if (
        latest[KEYS.state]?.phase !== "COMMITTED" || latest[KEYS.state]?.code ||
        !equal(latest[KEYS.state]?.committedIndex, index) || !equal(latest[KEYS.index], index)
      ) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
    }

    syncPreparationLimits(itemLimit = this.storage.sync.QUOTA_BYTES_PER_ITEM || 8192) {
      return {
        item: itemLimit,
        total: this.storage.sync.QUOTA_BYTES || 102400,
        items: this.storage.sync.MAX_ITEMS || 512,
        minute: this.storage.sync.MAX_WRITE_OPERATIONS_PER_MINUTE || 120,
        hour: this.storage.sync.MAX_WRITE_OPERATIONS_PER_HOUR || 1800,
      };
    }

    async assertPreparationInputs(index, syncBefore, budgetBefore) {
      await this.assertPreparationCurrent(index);
      const [syncAfter, budgetAfter] = await Promise.all([
        this.storage.sync.get(null),
        this.storage.local.get(KEYS.frequency),
      ]);
      if (!equal(syncBefore, syncAfter) || !equal(budgetBefore, budgetAfter)) {
        throw error("CONFIGURATION_EXTERNAL_CONFLICT", { conflicts: ["keyboardGeneration"] });
      }
    }

    // M3 尚未启用；这里只读已提交代次并核验完整性，不备份、写回或切换引擎。
    prepareLegacyRollback() {
      return this.enqueue(async () => {
        const { current, index, sourceDigest } = await this.readPreparationSnapshot();
        const projection = planLegacyKeyboardProjection(current.keyboard, this.defaults());
        assertLegacyProjectionCompatible(current.keyboard);
        const [syncBefore, budgetBefore] = await Promise.all([
          this.storage.sync.get(null),
          this.storage.local.get(KEYS.frequency),
        ]);
        const capacity = estimateSyncCapacity(
          syncBefore,
          [{ put: projection.target, remove: projection.remove }],
          budgetBefore[KEYS.frequency] || [],
          this.syncPreparationLimits(),
        );
        const names = new Set([...Object.keys(projection.target), ...projection.remove]);
        const legacySourceDigest = await digest(Object.fromEntries(
          [...names].map((name) => [name, cell(syncBefore, name)]),
        ));
        await this.assertPreparationInputs(index, syncBefore, budgetBefore);
        return {
          revision: current.revision,
          sourceDigest,
          legacySourceDigest,
          capacity,
          ...projection,
        };
      });
    }

    // 只构造最新快照的独立备份并核算本机容量；没有保留空间，也没有执行回退。
    prepareLegacyRollbackBackup() {
      return this.enqueue(async () => {
        const { key, backup, capacity } = await this.prepareLegacyRollbackBackupInternal();
        return { key, backup, capacity };
      });
    }

    async prepareLegacyRollbackBackupInternal() {
      const { current, index, sourceDigest } = await this.readPreparationSnapshot();
      const [localBefore, syncBefore] = await Promise.all([
        this.storage.local.get(null),
        this.storage.sync.get(null),
      ]);
      const key = `${ROLLBACK_BACKUP_PREFIX}${crypto.randomUUID()}`;
      if (Object.hasOwn(localBefore, key)) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      const body = {
        formatVersion: FORMAT_VERSION,
        kind: "rollback",
        createdAt: new Date().toISOString(),
        sourceDigest,
        snapshot: clone(this.generationSnapshot(current)),
      };
      const backup = { ...body, backupDigest: await digest(body) };
      await this.inspectLegacyRollbackBackup(backup);
      const backupBytes = itemBytes(key, backup);
      const ownedBytes = Object.entries(localBefore).filter(([name]) =>
        name.startsWith(CHUNK_PREFIX) || name.startsWith(ROLLBACK_BACKUP_PREFIX) ||
        name.startsWith(IMPORT_BACKUP_PREFIX) ||
        name.startsWith(TRANSITION_RECORD_PREFIX) ||
        name === ROLLBACK_JOURNAL_KEY || name === SYNC_PUBLISH_JOURNAL_KEY ||
        Object.values(KEYS).includes(name) && name !== KEYS.toolbox
      ).reduce((sum, [name, value]) => sum + itemBytes(name, value), backupBytes);
      if (ownedBytes > MAX_BACKUP_BYTES) throw error("CONFIGURATION_BACKUP_QUOTA");
      const usedBytes = typeof this.storage.local.getBytesInUse === "function"
        ? await this.storage.local.getBytesInUse(null)
        : Object.entries(localBefore).reduce(
          (sum, [name, value]) => sum + itemBytes(name, value),
          0,
        );
      const requiredBytes = usedBytes + backupBytes;
      const limitBytes = this.storage.local.QUOTA_BYTES || 10 * 1024 * 1024;
      if (requiredBytes > limitBytes) {
        throw error("CONFIGURATION_LOCAL_QUOTA", { requiredBytes, limitBytes });
      }
      const budgetBefore = { [KEYS.frequency]: localBefore[KEYS.frequency] };
      await this.assertPreparationInputs(index, syncBefore, budgetBefore);
      const localAfter = await this.storage.local.get(null);
      if (!equal(localBefore, localAfter)) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      return {
        key,
        backup,
        capacity: { backupBytes, ownedBytes, requiredBytes, limitBytes },
        index,
        syncBefore,
        budgetBefore,
      };
    }

    // 只保存并校验本机备份，不写旧字段、同步代次、迁移状态或引擎开关。
    createLegacyRollbackBackup() {
      return this.enqueue(async () => {
        const { key, backup, index, syncBefore, budgetBefore } = await this
          .prepareLegacyRollbackBackupInternal();
        await this.assertPreparationInputs(index, syncBefore, budgetBefore);
        if (Object.hasOwn(await this.storage.local.get(key), key)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        await this.storage.local.set({ [key]: backup });
        const stored = (await this.storage.local.get(key))[key];
        if (!equal(stored, backup)) throw error("CONFIGURATION_READBACK_FAILED");
        await this.inspectLegacyRollbackBackup(stored);
        await this.assertPreparationInputs(index, syncBefore, budgetBefore);
        return {
          key,
          revision: backup.snapshot.revision,
          sourceDigest: backup.sourceDigest,
          backupDigest: backup.backupDigest,
        };
      });
    }

    // 旧备份先校验原始摘要，再仅接受可逐字段还原的 9→10→11→12 增补。
    validateBackupToolbox(input) {
      try {
        return this.checkBackupFields(input);
      } catch (failure) {
        // 校验器抛出的普通字段错误也沿用备份接口的稳定错误码。
        if (failure.code) throw failure;
        throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
      }
    }

    checkBackupFields(input) {
      if (!record(input) || !Number.isSafeInteger(input.schemaVersion)) {
        throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
      }
      const migrate = this.migrateToolbox || globalThis.BrowserToolboxSettingsMigrations?.migrate;
      if (!migrate) return this.validateToolbox(clone(input));
      const version = migrate({}).schemaVersion;
      if (input.schemaVersion === version) {
        const validated = this.validateToolbox(clone(input));
        if (!equal(validated, input)) throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
        return validated;
      }
      if (!(version === 10 && input.schemaVersion === 9) &&
        !(version === 11 && [9, 10].includes(input.schemaVersion)) &&
        !(version === 12 && [9, 10, 11].includes(input.schemaVersion))
      ) {
        throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
      }
      const migrated = migrate(clone(input));
      const restored = clone(migrated);
      restored.schemaVersion = input.schemaVersion;
      if (record(input.tools) && !Object.hasOwn(input.tools, "smartSelection")) {
        delete restored.tools.smartSelection;
      }
      if (record(input.tools) && !Object.hasOwn(input.tools, "tabFullTextSearch")) {
        delete restored.tools.tabFullTextSearch;
      }
      if (record(input.general) && !Object.hasOwn(input.general, "theme")) {
        delete restored.general.theme;
      }
      if (!equal(restored, input)) throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
      const validated = this.validateToolbox(migrated);
      if (!equal(validated, migrated)) throw error("UNSUPPORTED_CONFIGURATION_FIELDS");
      return validated;
    }

    // 只验证备份内容和元数据，不读取或更改存储，也不表示来源经过认证。
    async inspectLegacyRollbackBackup(input) {
      let backup;
      try {
        backup = clone(input);
      } catch (_) {
        throw error("UNSUPPORTED_CONFIGURATION_FORMAT");
      }
      if (
        !record(backup) ||
        !equal(
          Object.keys(backup).sort(),
          [
            "backupDigest",
            "createdAt",
            "formatVersion",
            "kind",
            "snapshot",
            "sourceDigest",
          ].sort(),
        ) || backup.formatVersion !== FORMAT_VERSION || backup.kind !== "rollback" ||
        typeof backup.createdAt !== "string" || !Number.isFinite(Date.parse(backup.createdAt)) ||
        !/^[a-f0-9]{64}$/.test(backup.sourceDigest) ||
        !/^[a-f0-9]{64}$/.test(backup.backupDigest)
      ) throw error("UNSUPPORTED_CONFIGURATION_FORMAT");
      const { backupDigest, ...body } = backup;
      if (await digest(body) !== backupDigest) throw error("CONFIGURATION_DIGEST_MISMATCH");
      const snapshot = backup.snapshot;
      if (
        !record(snapshot) ||
        !equal(Object.keys(snapshot).sort(), ["area", "keyboard", "revision", "toolbox"]) ||
        !["sync", "local"].includes(snapshot.area) ||
        !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
        !record(snapshot.toolbox)
      ) throw error("INVALID_CONFIGURATION");
      if (
        await digest({
          keyboard: snapshot.keyboard,
          toolbox: snapshot.toolbox,
          area: snapshot.area,
        }) !==
          backup.sourceDigest
      ) throw error("CONFIGURATION_DIGEST_MISMATCH");
      this.validateCompleteKeyboard(snapshot.keyboard);
      const toolbox = this.validateBackupToolbox(snapshot.toolbox);
      const expectedArea = toolbox.general?.browserSyncEnabled === false ? "local" : "sync";
      if (snapshot.area !== expectedArea) throw error("INVALID_CONFIGURATION");
      return { revision: snapshot.revision, sourceDigest: backup.sourceDigest, snapshot };
    }

    // 仅检查本机导入前备份，不把摘要或本机版本视为跨设备来源证明。
    async inspectImportBackup(input) {
      let backup;
      try {
        backup = clone(input);
      } catch (_) {
        throw error("INVALID_CONFIGURATION_RECOVERY");
      }
      if (
        !record(backup) || !equal(Object.keys(backup).sort(), [
          "backupDigest",
          "createdAt",
          "cursorAsset",
          "formatVersion",
          "kind",
          "snapshot",
          "sourceDigest",
        ]) || backup.formatVersion !== FORMAT_VERSION || backup.kind !== "before-import" ||
        typeof backup.createdAt !== "string" || !Number.isFinite(Date.parse(backup.createdAt)) ||
        !/^[a-f0-9]{64}$/.test(backup.sourceDigest) ||
        !/^[a-f0-9]{64}$/.test(backup.backupDigest)
      ) throw error("INVALID_CONFIGURATION_RECOVERY");
      const { backupDigest, ...body } = backup;
      if (await digest(body) !== backupDigest) throw error("CONFIGURATION_DIGEST_MISMATCH");
      const snapshot = backup.snapshot;
      if (
        !record(snapshot) ||
        !equal(Object.keys(snapshot).sort(), ["area", "keyboard", "revision", "toolbox"]) ||
        !["sync", "local"].includes(snapshot.area) ||
        !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
        !record(snapshot.toolbox)
      ) throw error("INVALID_CONFIGURATION_RECOVERY");
      if (
        await digest({
          keyboard: snapshot.keyboard,
          toolbox: snapshot.toolbox,
          area: snapshot.area,
        }) !== backup.sourceDigest
      ) throw error("CONFIGURATION_DIGEST_MISMATCH");
      this.validateCompleteKeyboard(snapshot.keyboard);
      const toolbox = this.validateBackupToolbox(snapshot.toolbox);
      const expectedArea = toolbox.general?.browserSyncEnabled === false ? "local" : "sync";
      if (snapshot.area !== expectedArea) throw error("INVALID_CONFIGURATION_RECOVERY");
      const id = snapshot.toolbox.cursor?.localAssetId;
      if (id) {
        const asset = backup.cursorAsset;
        if (
          !record(asset) || asset.id !== id || typeof asset.present !== "boolean" ||
          !equal(
            Object.keys(asset).sort(),
            asset.present ? ["id", "present", "value"] : [
              "id",
              "present",
            ],
          ) ||
          asset.present && (typeof asset.value !== "string" ||
              !asset.value.startsWith("data:image/png;base64,") ||
              asset.value.length > Math.ceil(256 * 1024 * 4 / 3) + 64)
        ) throw error("INVALID_CONFIGURATION_RECOVERY");
      } else if (backup.cursorAsset !== null) throw error("INVALID_CONFIGURATION_RECOVERY");
      return backup;
    }

    readImportBackup(key) {
      if (typeof key !== "string" || !importBackupKeyPattern.test(key)) {
        return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      }
      return this.enqueue(async () =>
        this.inspectImportBackup((await this.storage.local.get(key))[key])
      );
    }

    listImportBackups() {
      return this.enqueue(async () => {
        const values = await this.storage.local.get(null);
        const result = [];
        for (const key of Object.keys(values).filter((name) => importBackupKeyPattern.test(name))) {
          let backup;
          try {
            backup = await this.inspectImportBackup(values[key]);
          } catch (_) {
            result.push({ key, status: "invalid", bytes: itemBytes(key, values[key]) });
            continue;
          }
          if (!equal((await this.storage.local.get(key))[key], backup)) {
            throw error("CONFIGURATION_EXTERNAL_CONFLICT");
          }
          result.push({
            key,
            status: "valid",
            createdAt: backup.createdAt,
            revision: backup.snapshot.revision,
            backupDigest: backup.backupDigest,
            bytes: itemBytes(key, backup),
            cursorAssetPresent: backup.cursorAsset?.present === true,
            cursorAssetMissing: backup.cursorAsset?.present === false,
            cursorAssetInvalid: backup.cursorAsset?.present === true &&
              (typeof globalThis.BrowserToolboxCursorAsset?.isSafeAsset !== "function" ||
                !globalThis.BrowserToolboxCursorAsset.isSafeAsset(backup.cursorAsset.value)),
          });
        }
        return result.sort((a, b) =>
          (b.createdAt || "").localeCompare(a.createdAt || "") || a.key.localeCompare(b.key)
        );
      });
    }

    async readImportBackupQuotaInternal() {
      const values = await this.storage.local.get(null);
      let ownedBytes = 0;
      let importBackupBytes = 0;
      let importBackupCount = 0;
      for (const [name, value] of Object.entries(values)) {
        const size = itemBytes(name, value);
        if (importBackupKeyPattern.test(name)) {
          importBackupBytes += size;
          importBackupCount++;
        }
        if (
          name.startsWith(CHUNK_PREFIX) || name.startsWith(ROLLBACK_BACKUP_PREFIX) ||
          name.startsWith(IMPORT_BACKUP_PREFIX) || name.startsWith(TRANSITION_RECORD_PREFIX) ||
          name.startsWith(M2_CONFLICT_CAPTURE_PREFIX) ||
          name.startsWith(M2_CONFLICT_ARCHIVE_PREFIX) ||
          [KEYS.state, KEYS.index, KEYS.backup, KEYS.legacyBackup, KEYS.frequency].includes(name)
        ) {
          ownedBytes += size;
        }
      }
      return {
        ownedBytes,
        importBackupBytes,
        importBackupCount,
        limitBytes: MAX_BACKUP_BYTES,
        remainingBytes: Math.max(0, MAX_BACKUP_BYTES - ownedBytes),
      };
    }

    getImportBackupQuota() {
      return this.enqueue(() => this.readImportBackupQuotaInternal());
    }

    // 在单队列中按备份 ID 完整恢复配置与本机指针资源；写入前先对当前配置落盘新备份，避免恢复不可逆。
    restoreImportBackup(key, options = {}) {
      if (typeof key !== "string" || !importBackupKeyPattern.test(key) || !record(options)) {
        return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      }
      const expectedBackupDigest = options.expectedBackupDigest ?? null;
      if (expectedBackupDigest !== null && !/^[a-f0-9]{64}$/.test(expectedBackupDigest)) {
        return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      }
      const allowMissingCursor = options.allowMissingCursor === true;
      return this.enqueue(async () => {
        const assertNoTransition = async () => {
          const records = await this.storage.local.get([
            ROLLBACK_JOURNAL_KEY,
            SYNC_PUBLISH_JOURNAL_KEY,
          ]);
          if (
            Object.hasOwn(records, ROLLBACK_JOURNAL_KEY) ||
            Object.hasOwn(records, SYNC_PUBLISH_JOURNAL_KEY)
          ) throw error("CONFIGURATION_TRANSITION_PENDING");
        };
        await assertNoTransition();
        await this.readInternal();
        const previous = await this.recover();
        if (previous.state?.code) {
          throw error(previous.state.code, { conflicts: previous.state.conflicts || [] });
        }
        if (previous.transitionPending) throw error("CONFIGURATION_TRANSITION_PENDING");
        if (previous.conflictPending) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT", { conflicts: ["keyboard", "toolbox"] });
        }
        const backup = await this.inspectImportBackup((await this.storage.local.get(key))[key]);
        if (expectedBackupDigest !== null && backup.backupDigest !== expectedBackupDigest) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        assertLegacyProjectionCompatible(backup.snapshot.keyboard);
        const restoredToolbox = clone(backup.snapshot.toolbox);
        let restoredCursor = null;
        let cursorAssetRestored = false;
        let cursorAssetSkipped = false;
        if (backup.cursorAsset) {
          if (!backup.cursorAsset.present) {
            if (!allowMissingCursor) throw error("CONFIGURATION_CURSOR_ASSET_MISSING");
            restoredToolbox.cursor = {
              ...restoredToolbox.cursor,
              enabled: false,
              localAssetId: null,
            };
            cursorAssetSkipped = true;
          } else {
            const validator = globalThis.BrowserToolboxCursorAsset?.isSafeAsset;
            if (typeof validator !== "function" || !validator(backup.cursorAsset.value)) {
              throw error("INVALID_CURSOR_ASSET");
            }
            const existing = await this.storage.local.get(backup.cursorAsset.id);
            if (
              Object.hasOwn(existing, backup.cursorAsset.id) &&
              existing[backup.cursorAsset.id] === backup.cursorAsset.value
            ) {
              restoredToolbox.cursor.localAssetId = backup.cursorAsset.id;
              cursorAssetRestored = true;
            } else {
              restoredCursor = { operationId: crypto.randomUUID(), value: backup.cursorAsset.value };
              restoredToolbox.cursor.localAssetId = `browserToolboxCursor-${restoredCursor.operationId}`;
              cursorAssetRestored = true;
            }
          }
        }
        await assertNoTransition();
        if (!equal((await this.storage.local.get(key))[key], backup)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        const snapshot = await this.commitQueued(
          {
            legacyPatch: clone(backup.snapshot.keyboard),
            toolbox: restoredToolbox,
          },
          "backup",
          restoredCursor,
        );
        this.popupCreatedSiteRules.clear();
        return {
          snapshot,
          restoredFromKey: key,
          backupDigest: backup.backupDigest,
          cursorAssetRestored,
          cursorAssetSkipped,
          quota: await this.readImportBackupQuotaInternal(),
        };
      });
    }

    // 经用户明确确认后，仅删除单条导入前备份记录，绝不触碰基线、事务日志、冲突观察或本机指针资源。
    deleteImportBackup(key, options = {}) {
      if (typeof key !== "string" || !importBackupKeyPattern.test(key) || !record(options)) {
        return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      }
      const expectedBackupDigest = options.expectedBackupDigest ?? null;
      if (expectedBackupDigest !== null && !/^[a-f0-9]{64}$/.test(expectedBackupDigest)) {
        return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      }
      const confirmInvalid = options.confirmInvalid === true;
      return this.enqueue(async () => {
        const journals = await this.storage.local.get([
          ROLLBACK_JOURNAL_KEY,
          SYNC_PUBLISH_JOURNAL_KEY,
        ]);
        if (
          Object.hasOwn(journals, ROLLBACK_JOURNAL_KEY) ||
          Object.hasOwn(journals, SYNC_PUBLISH_JOURNAL_KEY)
        ) throw error("CONFIGURATION_TRANSITION_PENDING");
        const stored = await this.storage.local.get(key);
        if (!Object.hasOwn(stored, key)) throw error("INVALID_CONFIGURATION_RECOVERY");
        const rawValue = stored[key];
        let valid = false;
        let backup = null;
        try {
          backup = await this.inspectImportBackup(rawValue);
          valid = true;
        } catch (_) {
          valid = false;
        }
        if (valid) {
          if (expectedBackupDigest === null || backup.backupDigest !== expectedBackupDigest) {
            throw error("CONFIGURATION_EXTERNAL_CONFLICT");
          }
          if (!equal((await this.storage.local.get(key))[key], backup)) {
            throw error("CONFIGURATION_EXTERNAL_CONFLICT");
          }
        } else if (!confirmInvalid) {
          throw error("INVALID_CONFIGURATION_RECOVERY");
        }
        const freedBytes = itemBytes(key, rawValue);
        await this.storage.local.remove(key);
        const verify = await this.storage.local.get(key);
        if (Object.hasOwn(verify, key)) throw error("CONFIGURATION_READBACK_FAILED");
        return {
          deletedKey: key,
          freedBytes,
          quota: await this.readImportBackupQuotaInternal(),
        };
      });
    }

    // 经用户确认按保留份数清理较旧的有效导入前备份；至少保留 1 份最新有效备份，不静默清理损坏项。
    pruneImportBackups(options = {}) {
      if (!record(options)) return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      const keepCount = options.keepCount;
      if (!Number.isSafeInteger(keepCount) || keepCount < 1 || keepCount > 50) {
        return Promise.reject(error("INVALID_CONFIGURATION"));
      }
      const expectedKeys = options.expectedKeys ?? null;
      if (
        expectedKeys !== null &&
        (!Array.isArray(expectedKeys) ||
          expectedKeys.some((item) => typeof item !== "string" || !importBackupKeyPattern.test(item)))
      ) {
        return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      }
      return this.enqueue(async () => {
        const journals = await this.storage.local.get([
          ROLLBACK_JOURNAL_KEY,
          SYNC_PUBLISH_JOURNAL_KEY,
        ]);
        if (
          Object.hasOwn(journals, ROLLBACK_JOURNAL_KEY) ||
          Object.hasOwn(journals, SYNC_PUBLISH_JOURNAL_KEY)
        ) throw error("CONFIGURATION_TRANSITION_PENDING");
        const values = await this.storage.local.get(null);
        const validEntries = [];
        for (const key of Object.keys(values).filter((name) => importBackupKeyPattern.test(name))) {
          try {
            const backup = await this.inspectImportBackup(values[key]);
            validEntries.push({
              key,
              createdAt: backup.createdAt,
              backup,
              bytes: itemBytes(key, backup),
            });
          } catch (_) {
            // 损坏备份不在批量保留策略中静默删除，需单独人工确认处理。
          }
        }
        validEntries.sort((a, b) =>
          (b.createdAt || "").localeCompare(a.createdAt || "") || a.key.localeCompare(b.key)
        );
        const toDelete = validEntries.slice(keepCount);
        const deleteKeys = toDelete.map((item) => item.key);
        if (expectedKeys !== null && !equal([...expectedKeys].sort(), [...deleteKeys].sort())) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        if (deleteKeys.length === 0) {
          return {
            deletedKeys: [],
            freedBytes: 0,
            remainingCount: validEntries.length,
            quota: await this.readImportBackupQuotaInternal(),
          };
        }
        const recheck = await this.storage.local.get(deleteKeys);
        for (const item of toDelete) {
          if (!equal(recheck[item.key], item.backup)) {
            throw error("CONFIGURATION_EXTERNAL_CONFLICT");
          }
        }
        const freedBytes = toDelete.reduce((sum, item) => sum + item.bytes, 0);
        await this.storage.local.remove(deleteKeys);
        const verify = await this.storage.local.get(deleteKeys);
        if (deleteKeys.some((key) => Object.hasOwn(verify, key))) {
          throw error("CONFIGURATION_READBACK_FAILED");
        }
        return {
          deletedKeys: deleteKeys,
          freedBytes,
          remainingCount: validEntries.length - deleteKeys.length,
          quota: await this.readImportBackupQuotaInternal(),
        };
      });
    }

    exportImportBackup(key) {
      if (typeof key !== "string" || !importBackupKeyPattern.test(key)) {
        return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      }
      return this.enqueue(async () => {
        const backup = await this.inspectImportBackup((await this.storage.local.get(key))[key]);
        if (!equal((await this.storage.local.get(key))[key], backup)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        let legacyLimitations = [];
        try {
          assertLegacyProjectionCompatible(backup.snapshot.keyboard);
        } catch (failure) {
          if (failure?.code !== "UNSUPPORTED_CONFIGURATION_FIELDS") throw failure;
          legacyLimitations = clone(failure.conflicts);
        }
        return {
          snapshot: this.view(backup.snapshot),
          cursorAssetPresent: backup.cursorAsset?.present === true,
          legacyLimitations: legacyLimitations.slice(0, 20),
          legacyLimitationsTruncated: legacyLimitations.length > 20,
        };
      });
    }

    exportImportBackupCursor(key) {
      if (typeof key !== "string" || !importBackupKeyPattern.test(key)) {
        return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      }
      return this.enqueue(async () => {
        const backup = await this.inspectImportBackup((await this.storage.local.get(key))[key]);
        if (!backup.cursorAsset?.present) throw error("CONFIGURATION_CURSOR_ASSET_MISSING");
        if (!equal((await this.storage.local.get(key))[key], backup)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        const validator = globalThis.BrowserToolboxCursorAsset?.isSafeAsset;
        return {
          dataUrl: backup.cursorAsset.value,
          pngHeaderValid: typeof validator === "function" && validator(backup.cursorAsset.value),
        };
      });
    }

    validLocalCursorKey(key) {
      const validator = globalThis.BrowserToolboxSettingsValidator;
      return typeof key === "string" && Boolean(
        validator?.CURSOR_ASSET_PATTERN?.test(key) ||
          validator?.LEGACY_CURSOR_ASSET_PATTERN?.test(key),
      );
    }

    listLocalCursorAssets(after = null) {
      return this.enqueue(async () => {
        if (after !== null && !this.validLocalCursorKey(after)) {
          throw error("INVALID_CONFIGURATION");
        }
        const area = this.storage.local;
        const names = typeof area.getKeys === "function"
          ? await area.getKeys()
          : Object.keys(await area.get(null));
        const keys = names.filter((key) =>
          this.validLocalCursorKey(key) &&
          (after === null || key > after)
        ).sort();
        const page = keys.slice(0, 100);
        return {
          keys: page,
          next: keys.length > page.length ? page[page.length - 1] : null,
          writeAllowed: false,
          releaseAllowed: false,
          lineageVerified: false,
        };
      });
    }

    readLocalCursorAsset(key) {
      return this.enqueue(async () => {
        if (!this.validLocalCursorKey(key)) throw error("INVALID_CONFIGURATION");
        const source = await this.storage.local.get(key);
        if (!Object.hasOwn(source, key)) throw error("CONFIGURATION_CURSOR_ASSET_MISSING");
        const value = source[key];
        const maxBytes = globalThis.BrowserToolboxCursorAsset?.MAX_BYTES;
        const prefix = "data:image/png;base64,";
        if (
          !Number.isSafeInteger(maxBytes) || typeof value !== "string" ||
          !value.startsWith(prefix) ||
          value.length > prefix.length + Math.ceil(maxBytes * 4 / 3) + 32
        ) throw error("INVALID_CURSOR_ASSET");
        if (!equal(source, await this.storage.local.get(key))) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        return {
          dataUrl: value,
          pngHeaderValid: globalThis.BrowserToolboxCursorAsset.isSafeAsset(value),
          writeAllowed: false,
          releaseAllowed: false,
          lineageVerified: false,
        };
      });
    }

    // 只比较白名单字段和资源状态；不能把本机快照或摘要当作跨设备血缘证明。
    previewImportBackupRestore(key) {
      if (typeof key !== "string" || !importBackupKeyPattern.test(key)) {
        return Promise.reject(error("INVALID_CONFIGURATION_RECOVERY"));
      }
      return this.enqueue(async () => {
        const backup = await this.inspectImportBackup((await this.storage.local.get(key))[key]);
        const assertNoTransition = async () => {
          const records = await this.storage.local.get([
            ROLLBACK_JOURNAL_KEY,
            SYNC_PUBLISH_JOURNAL_KEY,
          ]);
          if (
            Object.hasOwn(records, ROLLBACK_JOURNAL_KEY) ||
            Object.hasOwn(records, SYNC_PUBLISH_JOURNAL_KEY)
          ) throw error("CONFIGURATION_TRANSITION_PENDING");
        };
        await assertNoTransition();
        const { current, index } = await this.readPreparationSnapshot();
        const source = await this.source();
        if (!equal(this.snapshot(source, current.revision), current)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        const currentId = current.toolbox.cursor?.localAssetId;
        const readCurrentCursor = async () =>
          currentId
            ? { id: currentId, ...cell(await this.storage.local.get(currentId), currentId) }
            : null;
        const currentCursor = await readCurrentCursor();
        const targetCursor = backup.cursorAsset;
        const validator = globalThis.BrowserToolboxCursorAsset?.isSafeAsset;
        const cursorStatus = !targetCursor
          ? "none"
          : !targetCursor.present
          ? "missing"
          : typeof validator !== "function"
          ? "unchecked"
          : validator(targetCursor.value)
          ? "header-valid"
          : "invalid";
        let limitations = [];
        try {
          assertLegacyProjectionCompatible(backup.snapshot.keyboard);
        } catch (failure) {
          if (failure?.code !== "UNSUPPORTED_CONFIGURATION_FIELDS") throw failure;
          limitations = clone(failure.conflicts);
        }
        const result = {
          keyboardFields: this.keyboardKeys.filter((name) =>
            !equal(current.keyboard[name], backup.snapshot.keyboard[name])
          ).sort(),
          toolboxChanged: !equal(current.toolbox, backup.snapshot.toolbox),
          cursorChanged: !equal(current.toolbox.cursor, backup.snapshot.toolbox.cursor) ||
            !equal(currentCursor, targetCursor),
          cursorStatus,
          legacyLimitations: limitations.slice(0, 20),
          legacyLimitationsTruncated: limitations.length > 20,
          writeAllowed: false,
          releaseAllowed: false,
          lineageVerified: false,
        };
        if (!equal((await this.storage.local.get(key))[key], backup)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        await this.assertPreparationCurrent(index);
        await assertNoTransition();
        const latestSource = await this.source();
        if (
          !equal(latestSource.raw, source.raw) || !equal(await readCurrentCursor(), currentCursor)
        ) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT");
        }
        return result;
      });
    }

    // 只生成待审阅的同步代次和容量计划；实际写入、备份与权威切换均未启用。
    prepareKeyboardSyncMigration() {
      return this.enqueue(async () => {
        const { current, index, sourceDigest } = await this.readPreparationSnapshot();
        const [syncBefore, budgetBefore] = await Promise.all([
          this.storage.sync.get(null),
          this.storage.local.get(KEYS.frequency),
        ]);
        if (Object.hasOwn(syncBefore, KEYS.index)) {
          throw error("CONFIGURATION_EXTERNAL_CONFLICT", { conflicts: ["keyboardGeneration"] });
        }
        const generation = await createGeneration(
          current.keyboard,
          crypto.randomUUID(),
          current.revision,
        );
        generation.index.kind = "keyboard-sync";
        generation.index.sourceDigest = await digest(current.keyboard);
        const entries = { ...generation.chunks, [KEYS.index]: generation.index };
        for (const key of Object.keys(entries)) {
          if (Object.hasOwn(syncBefore, key)) {
            throw error("CONFIGURATION_EXTERNAL_CONFLICT", { conflicts: ["keyboardGeneration"] });
          }
        }
        const capacity = estimateSyncCapacity(
          syncBefore,
          [{ put: generation.chunks }, { put: { [KEYS.index]: generation.index } }],
          budgetBefore[KEYS.frequency] || [],
          this.syncPreparationLimits(
            Math.min(MAX_CHUNK_BYTES, this.storage.sync.QUOTA_BYTES_PER_ITEM || 8192),
          ),
        );
        const stagedReader = {
          get: (names) =>
            Promise.resolve(
              Object.fromEntries(names.map((name) => [name, generation.chunks[name]])),
            ),
        };
        const verified = await readGeneration(generation.index, stagedReader);
        if (!equal(verified, current.keyboard)) throw error("CONFIGURATION_READBACK_FAILED");
        await this.assertPreparationInputs(index, syncBefore, budgetBefore);
        return {
          revision: current.revision,
          sourceDigest,
          index: generation.index,
          chunks: generation.chunks,
          capacity,
        };
      });
    }

    async readKeyboardSyncCandidate() {
      const before = await this.storage.sync.get(KEYS.index);
      const index = before[KEYS.index];
      if (
        !index || index.kind !== "keyboard-sync" || index.formatVersion !== FORMAT_VERSION ||
        itemBytes(KEYS.index, index) > MAX_CHUNK_BYTES ||
        !equal(Object.keys(index.fields || {}).sort(), [...this.keyboardKeys].sort())
      ) throw error("UNSUPPORTED_CONFIGURATION_FORMAT");
      const fields = await readGeneration(index, this.storage.sync);
      const keyboard = this.validateKeyboard(fields);
      if (await digest(keyboard) !== index.sourceDigest) {
        throw error("CONFIGURATION_DIGEST_MISMATCH");
      }
      const after = await this.storage.sync.get(KEYS.index);
      if (!equal(before, after)) throw error("CONFIGURATION_EXTERNAL_CONFLICT");
      return { revision: index.revision, sourceDigest: index.sourceDigest, keyboard };
    }

    // 远端代次仅作候选读取；不会发布到运行时，也不按本地 revision 推断跨设备先后。
    inspectKeyboardSyncGeneration() {
      return this.enqueue(() => this.readKeyboardSyncCandidate());
    }

    // 两端声明相同摘要只允许生成待审候选，不能证明设备来源或授权写入。
    prepareKeyboardSyncReconciliation(input = {}) {
      let captured;
      try {
        if (!record(input)) throw error("INVALID_CONFIGURATION");
        captured = clone(input);
      } catch (_) {
        return Promise.reject(error("INVALID_CONFIGURATION"));
      }
      return this.enqueue(async () => {
        const { baseline, localBaseDigest, incomingBaseDigest, choices } = captured;
        if (baseline !== undefined && baseline !== null) {
          this.validateCompleteKeyboard(baseline);
        }
        const { current, index } = await this.readPreparationSnapshot();
        const [syncBefore, budgetBefore] = await Promise.all([
          this.storage.sync.get(null),
          this.storage.local.get(KEYS.frequency),
        ]);
        const incoming = await this.readKeyboardSyncCandidate();
        const baselineDigest = baseline == null ? null : await digest(baseline);
        const result = {
          lineageVerified: false,
          localRevision: current.revision,
          incomingRevision: incoming.revision,
          baselineDigest,
          localDigest: await digest(current.keyboard),
          incomingDigest: incoming.sourceDigest,
          sides: { local: clone(current.keyboard), incoming: clone(incoming.keyboard) },
        };
        if (
          !baselineDigest || localBaseDigest !== baselineDigest ||
          incomingBaseDigest !== baselineDigest
        ) {
          if (choices !== undefined) throw error("CONFIGURATION_BASELINE_UNPROVEN");
          await this.assertPreparationInputs(index, syncBefore, budgetBefore);
          return { status: "unproven", ...result };
        }
        const candidate = {};
        const conflicts = [];
        for (const key of this.keyboardKeys) {
          const local = current.keyboard[key];
          const remote = incoming.keyboard[key];
          if (equal(local, baseline[key])) candidate[key] = clone(remote);
          else if (equal(remote, baseline[key]) || equal(local, remote)) {
            candidate[key] = clone(local);
          } else conflicts.push(`keyboard.${key}`);
        }
        conflicts.sort();
        if (choices !== undefined) {
          if (!record(choices) || !equal(Object.keys(choices).sort(), conflicts)) {
            throw error("INVALID_CONFIGURATION_CHOICE");
          }
          for (const path of conflicts) {
            if (!["local", "incoming"].includes(choices[path])) {
              throw error("INVALID_CONFIGURATION_CHOICE");
            }
            const key = path.slice("keyboard.".length);
            candidate[key] = clone(result.sides[choices[path]][key]);
          }
        }
        await this.assertPreparationInputs(index, syncBefore, budgetBefore);
        if (conflicts.length && choices === undefined) {
          return { status: "conflict", conflicts, ...result };
        }
        const verified = this.validateKeyboard(candidate);
        return {
          status: "candidate",
          conflicts,
          ...result,
          candidate: verified,
          candidateDigest: await digest(verified),
        };
      });
    }

    exportConfiguration() {
      return this.enqueue(async () => {
        const previous = await this.recover();
        const committed = await this.loadGuardedCommitted(previous);
        if (committed) return { source: "committed", snapshot: this.view(committed) };
        if (Object.hasOwn(await this.storage.local.get(KEYS.backup), KEYS.backup)) {
          return this.exportBaseline();
        }
        if (
          !previous.state && !previous.index && !previous.transitionPending &&
          !previous.conflictPending &&
          !Object.hasOwn(
            await this.storage.local.get(KEYS.schema9Projection),
            KEYS.schema9Projection,
          )
        ) {
          const source = await this.source();
          if (this.canDeferToolboxVersion(source)) {
            return { source: "baseline", snapshot: this.view(this.snapshot(source, 0)) };
          }
        }
        return this.exportBaseline();
      });
    }

    async exportBaseline() {
      const backup = (await this.storage.local.get(KEYS.backup))[KEYS.backup];
      const baseline = backup?.baseline;
      if (
        backup?.formatVersion !== FORMAT_VERSION || !baseline ||
        !equal(Object.keys(baseline.keyboard || {}).sort(), this.keyboardKeys.sort())
      ) {
        throw error("CONFIGURATION_UNAVAILABLE");
      }
      this.validateKeyboard(baseline.keyboard);
      const actualDigest = await digest({
        keyboard: baseline.keyboard,
        toolbox: baseline.toolbox,
        area: baseline.area,
      });
      if (actualDigest !== backup.sourceDigest) throw error("CONFIGURATION_DIGEST_MISMATCH");
      return {
        source: "baseline",
        snapshot: this.view(this.committedSnapshot(baseline.keyboard, baseline.toolbox, baseline.revision)),
      };
    }
  }

  // 后台启动失败时，维护页只读本机已提交代次；不执行恢复步骤，也不重新读取旧同步来源。
  async function exportStoredConfiguration({ local, defaults, validateToolbox }) {
    const reader = Object.assign(Object.create(ConfigurationWriter.prototype), {
      storage: { local: { get: (keys) => local.get(keys) } },
      defaults: () => defaults,
      validateToolbox,
    });
    const stored = await local.get([KEYS.state, KEYS.index]);
    const state = stored[KEYS.state];
    if (state) reader.assertRecoveryState(state);
    const pending = state && !["COMMITTED", "ABORTED"].includes(state.phase);
    const index = pending ? state.beforeIndex : state?.committedIndex || stored[KEYS.index];
    const evidence = pending
      ? { committedIndex: index, beforeSnapshot: state.beforeSnapshot }
      : state;
    const committed = await reader.loadCommitted(evidence, index);
    if (committed) return { source: "committed", snapshot: reader.view(committed) };
    return reader.exportBaseline();
  }

  globalThis.BrowserToolboxConfigurationStore = Object.freeze({
    FORMAT_VERSION,
    KEYS,
    CHUNK_PREFIX,
    ROLLBACK_BACKUP_PREFIX,
    IMPORT_BACKUP_PREFIX,
    TRANSITION_RECORD_PREFIX,
    M2_CONFLICT_CAPTURE_PREFIX,
    M2_CONFLICT_ARCHIVE_PREFIX,
    ROLLBACK_JOURNAL_KEY,
    SYNC_PUBLISH_JOURNAL_KEY,
    MAX_CHUNK_BYTES,
    MAX_BACKUP_BYTES,
    ConfigurationWriter,
    createGeneration,
    readGeneration,
    exportStoredConfiguration,
    planLegacyKeyboardProjection,
    assertLegacyProjectionCompatible,
    merge,
    digest,
    itemBytes,
  });
})();
