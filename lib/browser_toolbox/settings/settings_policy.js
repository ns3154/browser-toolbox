// BrowserToolbox 有效设置策略：只计算运行时状态，不读取或写入浏览器存储。
/**
 * 运行时各模块的有效开关。
 * @typedef {Object} BrowserToolboxEffectiveModules
 * @property {boolean} enabled 全局开关。
 * @property {boolean} keyboard 键盘模块。
 * @property {boolean} mouse 鼠标轨迹模块。
 * @property {boolean} superDrag 超级拖拽模块。
 * @property {boolean} wheel 滚轮模块。
 * @property {boolean} rocker 摇杆模块。
 * @property {boolean} cursor 自定义指针模块。
 */
(function () {
  const schema = globalThis.BrowserToolboxSettingsSchema;
  const matcher = globalThis.BrowserToolboxSiteRuleMatcher;
  const moduleRegistry = globalThis.BrowserToolboxModuleRegistry;

  /**
   * 校验会话级模块覆盖。
   * @param {unknown} overrides 待校验覆盖映射。
   * @param {Object} [options] 是否严格拒绝未知键。
   * @returns {Object<string, boolean>} 有效覆盖映射。
   */
  function validateSessionOverrides(overrides, { strict = false } = {}) {
    const allowed = new Set(moduleRegistry.SESSION_OVERRIDE_KEYS);
    if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
      throw new Error("Session overrides must contain only module booleans.");
    }
    const next = {};
    for (const [key, value] of Object.entries(overrides)) {
      if (!allowed.has(key)) {
        if (strict) throw new Error("Session overrides must contain only module booleans.");
        continue;
      }
      if (typeof value !== "boolean") {
        throw new Error("Session overrides must contain only module booleans.");
      }
      next[key] = value;
    }
    return schema.clone(next);
  }

  // 只在增强开关的本次本机消息内比较地址，不把网页路径、查询或凭证带入请求。
  async function sessionSourceKey(url) {
    const bytes = new TextEncoder().encode(url);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return btoa(String.fromCharCode(...new Uint8Array(digest)));
  }

  /**
   * 把当前 URL 命中的站点配置档覆盖到模块设置上。
   * 配置档只保存显式覆盖字段，未出现的字段继续继承全局设置。
   * @param {Object} settings 待应用覆盖的设置副本。
   * @param {string} url 顶层页面 URL。
   * @returns {Object|null} 当前生效的配置档。
   */
  function applyProfileOverrides(settings, url = "", matches = matcher.matchingRules(settings.siteRules, url)) {
    const profile = matcher.applyMatchedProfiles(matches);
    if (!profile) return null;
    for (const sectionName of ["mouse", "superDrag", "wheel", "rocker"]) {
      const overrides = profile[sectionName];
      if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) continue;
      settings[sectionName] = Object.assign({}, settings[sectionName] || {}, overrides);
    }
    return profile;
  }

  /**
   * 按全局设置、站点规则、Vimium 排除规则和会话覆盖合成最终状态。
   * @param {Object} settings BrowserToolbox 设置。
   * @param {string} [url] 顶层页面 URL。
   * @param {Object} [options] 外部排除规则和会话覆盖。
   * @returns {BrowserToolboxEffectiveModules} 有效模块状态。
   */
  function resolveEffectiveModules(
    settings,
    url = "",
    { exclusionRules = null, sessionOverrides = {} } = {},
  ) {
    // 覆盖只替换顶层模块对象；只读合成无需克隆整份绑定、工具配置和站点规则。
    const source = { ...(settings || schema.DEFAULT_SETTINGS) };
    const matches = matcher.matchingRules(source.siteRules, url);
    applyProfileOverrides(source, url, matches);
    return resolveProfiledModules(source, url, matches, { exclusionRules, sessionOverrides });
  }

  function resolveProfiledModules(source, url, matches, { exclusionRules = null, sessionOverrides = {} }) {
    const modules = matcher.applyMatchedRules(matches, {
      enabled: source.general.enabled,
      ...moduleRegistry.enabledDefaults(source),
    });
    const siteEnabled = modules.enabled;
    const rules = exclusionRules == null ? source.exclusionRules : exclusionRules;
    if (matcher.exclusionState(rules, url).disabled) modules.keyboard = false;
    for (const [key, value] of Object.entries(sessionOverrides || {})) {
      if (moduleRegistry.SESSION_OVERRIDE_KEYS.includes(key) && typeof value === "boolean") {
        modules[key] = value;
      }
    }
    // 站点只能关闭智能划词，不能重新开启已全局关闭的工具或划词。
    if (source.tools?.enabled === false || source.tools?.smartSelection?.enabled === false) {
      modules.smartSelection = false;
    }
    // 站点允许不能覆盖工具总开关或全文搜索自身的全局关闭。
    if (source.tools?.enabled === false || source.tools?.tabFullTextSearch?.enabled === false) {
      modules.tabFullTextSearch = false;
    }
    // 即使旧会话同时保存了总开关和单项启用，整站停用也不能被绕过。
    if (!source.general.enabled || !siteEnabled || modules.enabled === false) {
      modules.enabled = false;
      moduleRegistry.disableAll(modules);
    }
    return modules;
  }

  /**
   * 返回带有效模块状态的防御性设置副本。
   * @param {Object} settings BrowserToolbox 设置。
   * @param {string} [url] 顶层页面 URL。
   * @param {Object} [options] 状态合成选项。
   * @returns {Object} 带 effectiveModules 的设置。
   */
  function withEffectiveSettings(settings, url = "", options = {}) {
    const value = schema.clone(settings || schema.DEFAULT_SETTINGS);
    const matches = matcher.matchingRules(value.siteRules, url);
    value.effectiveRulePatterns = matches.map(({ rule }) => rule.pattern);
    value.effectiveSiteProfile = applyProfileOverrides(value, url, matches);
    value.effectiveModules = resolveProfiledModules(value, url, matches, options);
    return value;
  }

  globalThis.BrowserToolboxSettingsPolicy = Object.freeze({
    validateSessionOverrides,
    sessionSourceKey,
    applyProfileOverrides,
    resolveEffectiveModules,
    withEffectiveSettings,
  });
})();
