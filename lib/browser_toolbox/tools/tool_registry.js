// BrowserToolbox 静态工具注册表：注册项是代码的一部分，不从 URL、配置或网络动态加载。
(function () {
  const contract = globalThis.BrowserToolboxToolContract;
  // 静态身份与默认固定项在所有上下文直接可用，避免普通网页启动时构建和冻结全部 31 份描述符。
  const TOOL_IDS = Object.freeze([
    "json.format", "config.convert", "text.diff", "codec.transform", "time.convert",
    "id.generate", "password.generate", "table.convert", "page.markdown", "qr.code",
    "markdown.edit", "code.format", "text.batch", "regex.test", "cron.expression",
    "json.diff", "json.extract", "json.entity", "table.compare", "url.parse",
    "curl.convert", "log.view", "sql.restore", "data.mask", "link.extract",
    "page.read", "page.outline", "page.capture", "color.pick", "image.compress", "image.ocr",
  ]);
  const STUDIO_IDS = Object.freeze([
    "markdown.edit", "code.format", "text.batch", "regex.test", "cron.expression",
    "json.diff", "json.extract", "json.entity", "table.compare", "url.parse",
    "curl.convert", "log.view", "sql.restore", "data.mask", "link.extract",
    "page.read", "page.outline", "page.capture", "color.pick", "image.compress", "image.ocr",
  ]);
  const SQL_PRIMARY = Object.freeze(["sql.restore", "code.format", "text.batch"]);
  // 默认固定项独立于目录顺序，新增工具不会替换既有快捷入口。
  const DEFAULT_ACTION_TOOL_IDS = Object.freeze([
    "json.format", "text.diff", "codec.transform", "time.convert", "id.generate", "password.generate",
  ]);
  const DEFAULT_CONTEXT_MENU_TOOL_IDS = Object.freeze(["json.format", "text.diff", "codec.transform", "page.markdown"]);
  // 静态目录只在测试、后台或扩展页自检；普通网页内容脚本延迟构建完整描述符与 ID 集合，减少 document_start 耗时。
  const isContentWebPage = typeof chrome !== "undefined" && Boolean(chrome.runtime?.id) &&
    ["http:", "https:", "file:"].includes(globalThis.location?.protocol) &&
    !globalThis.isUnitTests && !globalThis.vimiumDomTestsAreRunning;

  // 延迟初始化状态机：null（未构建）-> 已构建并冻结的集合/完整注册表对象。
  let toolIdSet = isContentWebPage ? null : new Set(TOOL_IDS);
  let fullRegistry = null;

  function buildFullRegistry() {
    const descriptors = [
    {
      schemaVersion: 1,
      id: "json.format",
      categoryId: "developer",
      route: "json",
      titleKey: "toolJsonFormat",
      descriptionKey: "toolJsonFormatDescription",
      category: "format",
      keywordKeys: ["toolKeywordJson", "toolKeywordFormat", "toolKeywordValidate"],
      icon: "braces",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "single",
      localOnly: true,
      capabilities: [
        "format",
        "sort",
        "repairMojibake",
        "metadata",
        "collapse",
        "copy",
        "download",
      ],
      maxInputBytes: 10 * 1024 * 1024,
      allowedSources: ["action", "selection", "page", "command"],
      entry: "json.format",
      controls: [
        { key: "operation", labelKey: "toolJsonOperation", type: "select", defaultValue: "format", options: [
          ["format", "toolJsonFormatOperation"], ["compact", "toolJsonCompactOperation"],
          ["validate", "toolJsonValidateOperation"], ["sort", "toolJsonSortOperation"],
        ] },
        { key: "indent", labelKey: "toolIndent", type: "select", defaultValue: "2", options: [
          ["2", "toolIndent2"], ["4", "toolIndent4"], ["8", "toolIndent8"], ["tab", "toolIndentTab"],
        ] },
        { key: "sortOrder", labelKey: "toolSort", type: "select", defaultValue: "original", options: [
          ["original", "toolKeepOrder"], ["ascending", "toolSortAscending"], ["descending", "toolSortDescending"],
        ] },
        { key: "compact", labelKey: "toolCompact", type: "checkbox", defaultValue: false },
        { key: "expandEscaped", labelKey: "toolExpandEscaped", type: "checkbox", defaultValue: false },
        { key: "repair", labelKey: "toolRepair", type: "checkbox", defaultValue: false },
      ],
    },
    {
      schemaVersion: 1,
      id: "config.convert",
      categoryId: "developer",
      route: "config",
      titleKey: "toolConfigConvert",
      descriptionKey: "toolConfigConvertDescription",
      category: "format",
      keywordKeys: ["toolKeywordProperties", "toolKeywordYaml", "toolKeywordConfig"],
      icon: "braces",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "single",
      localOnly: true,
      capabilities: ["convert", "copy", "download"],
      maxInputBytes: 1024 * 1024,
      allowedSources: ["action", "selection", "command"],
      entry: "config.convert",
      controls: [],
    },
    {
      schemaVersion: 1,
      id: "text.diff",
      categoryId: "text",
      route: "diff",
      titleKey: "toolTextDiff",
      descriptionKey: "toolTextDiffDescription",
      category: "text",
      keywordKeys: ["toolKeywordDiff", "toolKeywordText"],
      icon: "diff",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "dual",
      localOnly: true,
      capabilities: ["diff", "copy"],
      maxInputBytes: 10 * 1024 * 1024,
      allowedSources: ["action", "selection", "command"],
      entry: "text.diff",
      controls: [],
    },
    {
      schemaVersion: 1,
      id: "codec.transform",
      categoryId: "developer",
      route: "codec",
      titleKey: "toolCodecTransform",
      descriptionKey: "toolCodecTransformDescription",
      category: "codec",
      keywordKeys: ["toolKeywordCodec", "toolKeywordBase64"],
      icon: "code",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "single",
      localOnly: true,
      capabilities: ["encode", "decode", "convert", "copy"],
      maxInputBytes: 5 * 1024 * 1024,
      allowedSources: ["action", "selection", "command"],
      entry: "codec.transform",
      controls: [{ key: "mode", labelKey: "toolMode", type: "select", defaultValue: "base64Encode", options: [
        ["unicodeEncode", "toolUnicodeEncode"], ["unicodeDecode", "toolUnicodeDecode"],
        ["base64Encode", "toolBase64Encode"], ["base64Decode", "toolBase64Decode"],
        ["urlEncode", "toolUrlEncode"], ["urlDecode", "toolUrlDecode"],
        ["uriEncode", "toolUriEncode"], ["uriDecode", "toolUriDecode"],
        ["unicodeEscapeEncode", "toolUnicodeEscapeEncode"], ["unicodeEscapeDecode", "toolUnicodeEscapeDecode"],
        ["jsonStringEncode", "toolJsonStringEncode"], ["jsonStringDecode", "toolJsonStringDecode"],
        ["xmlEncode", "toolXmlEncode"], ["xmlDecode", "toolXmlDecode"],
        ["binaryEncode", "toolBinaryEncode"], ["binaryDecode", "toolBinaryDecode"],
        ["octalEncode", "toolOctalEncode"], ["octalDecode", "toolOctalDecode"],
        ["decimalEncode", "toolDecimalEncode"], ["decimalDecode", "toolDecimalDecode"],
        ["asciiEncode", "toolAsciiEncode"], ["asciiDecode", "toolAsciiDecode"],
        ["dataUrlEncode", "toolDataUrlEncode"], ["dataUrlDecode", "toolDataUrlDecode"],
        ["md5", "toolMd5"],
      ] }],
    },
    {
      schemaVersion: 1,
      id: "time.convert",
      categoryId: "developer",
      route: "time",
      titleKey: "toolTimeConvert",
      descriptionKey: "toolTimeConvertDescription",
      category: "time",
      keywordKeys: ["toolKeywordTime", "toolKeywordUnix", "toolKeywordTimezone"],
      icon: "clock",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "single",
      localOnly: true,
      capabilities: ["convert", "copy"],
      maxInputBytes: 64 * 1024,
      allowedSources: ["action", "selection", "command"],
      entry: "time.convert",
      controls: [
        { key: "mode", labelKey: "toolMode", type: "select", defaultValue: "isoToUnixSeconds", options: [
          ["isoToUnixSeconds", "toolIsoToUnixSeconds"], ["isoToUnixMilliseconds", "toolIsoToUnixMilliseconds"],
          ["unixSecondsToIso", "toolUnixSecondsToIso"], ["unixMillisecondsToIso", "toolUnixMillisecondsToIso"],
          ["isoToTimezone", "toolIsoToTimezone"], ["unixToFiletime", "toolUnixToFiletime"],
          ["filetimeToUnix", "toolFiletimeToUnix"],
        ] },
        { key: "timezone", labelKey: "toolTimezone", type: "text", defaultValue: "UTC" },
      ],
    },
    {
      schemaVersion: 1,
      id: "id.generate",
      categoryId: "generate",
      route: "id",
      titleKey: "toolIdGenerate",
      descriptionKey: "toolIdGenerateDescription",
      category: "generate",
      keywordKeys: ["toolKeywordId", "toolKeywordUuid", "toolKeywordSnowflake"],
      icon: "hash",
      surfaces: { catalog: true, popup: true, contextMenu: false, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "none",
      localOnly: true,
      capabilities: ["generate", "copy"],
      maxInputBytes: 0,
      allowedSources: ["action", "command"],
      entry: "id.generate",
      controls: [
        { key: "mode", labelKey: "toolMode", type: "select", defaultValue: "uuid", options: [
          ["uuid", "toolUuid"], ["ulid", "toolUlid"], ["snowflake", "toolSnowflake"], ["nanoid", "toolNanoid"],
        ] },
        { key: "count", labelKey: "toolCount", type: "select", defaultValue: "5", options: [
          ["1", "toolCount1"], ["5", "toolCount5"], ["10", "toolCount10"], ["20", "toolCount20"],
        ] },
      ],
    },
    {
      schemaVersion: 1,
      id: "password.generate",
      categoryId: "generate",
      route: "password",
      titleKey: "toolPasswordGenerate",
      descriptionKey: "toolPasswordGenerateDescription",
      category: "generate",
      keywordKeys: ["toolKeywordPassword", "toolKeywordRandom"],
      icon: "key",
      surfaces: { catalog: true, popup: true, contextMenu: false, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "none",
      localOnly: true,
      capabilities: ["generate", "password", "copy"],
      maxInputBytes: 0,
      allowedSources: ["action", "command"],
      entry: "password.generate",
      controls: [
        { key: "length", labelKey: "toolLength", type: "select", defaultValue: "20", options: [
          ["12", "toolLength12"], ["20", "toolLength20"], ["32", "toolLength32"], ["64", "toolLength64"],
        ] },
        { key: "symbols", labelKey: "toolSymbols", type: "checkbox", defaultValue: true },
      ],
    },
    {
      schemaVersion: 1,
      id: "table.convert",
      exactSearchAliases: ["mysql", "csv", "tsv"],
      categoryId: "data",
      route: "table",
      titleKey: "toolTableConvert",
      descriptionKey: "toolTableConvertDescription",
      category: "table",
      keywordKeys: ["toolKeywordCsv", "toolKeywordTsv", "toolKeywordSql"],
      icon: "table",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "single",
      localOnly: true,
      capabilities: ["convert", "table", "copy", "download"],
      maxInputBytes: 5 * 1024 * 1024,
      allowedSources: ["action", "selection", "command"],
      entry: "table.convert",
      controls: [{ key: "mode", labelKey: "toolMode", type: "select", defaultValue: "csvToMarkdown", options: [
        ["csvToMarkdown", "toolCsvToMarkdown"], ["tsvToMarkdown", "toolTsvToMarkdown"],
        ["csvToTsv", "toolCsvToTsv"], ["tsvToCsv", "toolTsvToCsv"],
        ["csvToJson", "toolCsvToJson"], ["tsvToJson", "toolTsvToJson"],
        ["csvToXml", "toolCsvToXml"], ["tsvToXml", "toolTsvToXml"],
        ["csvToMysql", "toolCsvToMysql"], ["tsvToMysql", "toolTsvToMysql"],
        ["csvToPhp", "toolCsvToPhp"], ["tsvToPhp", "toolTsvToPhp"],
      ] }],
    },
    {
      schemaVersion: 1,
      id: "page.markdown",
      categoryId: "text",
      route: "pageMarkdown",
      titleKey: "toolPageMarkdown",
      descriptionKey: "toolPageMarkdownDescription",
      category: "text",
      keywordKeys: ["toolKeywordMarkdown", "toolKeywordWebpage", "toolKeywordArticle", "toolKeywordClip"],
      exactSearchAliases: ["md"],
      icon: "markdown",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "single",
      localOnly: false,
      networkPolicy: "preview-original-images-and-confirmed-archive",
      capabilities: ["convert", "table", "copy", "download"],
      maxInputBytes: 2 * 1024 * 1024,
      allowedSources: ["action", "command", "page", "selection"],
      entry: "page.markdown",
      controls: [],
    },
    {
      schemaVersion: 1,
      id: "qr.code",
      categoryId: "generate",
      route: "qr",
      titleKey: "toolQrCode",
      descriptionKey: "toolQrCodeDescription",
      category: "generate",
      keywordKeys: ["toolKeywordQr", "toolKeywordText"],
      exactSearchAliases: ["qr", "qrcode"],
      icon: "qr",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "single",
      localOnly: true,
      capabilities: ["generate", "decode", "copy", "download"],
      maxInputBytes: 2330,
      allowedSources: ["action", "selection", "command"],
      entry: "qr.code",
      controls: [],
    },
    {
      schemaVersion: 1,
      id: "markdown.edit",
      categoryId: "text",
      category: "edit",
      titleKey: "toolMarkdownEdit",
      descriptionKey: "toolMarkdownEditDescription",
      keywordKeys: ["toolMarkdownEditKeywords"],
      exactSearchAliases: ["md", "markdown"],
      route: "markdownEdit",
      icon: "markdownEdit",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "single",
      localOnly: true,
      capabilities: ["edit", "preview", "copy", "download"],
      maxInputBytes: 5 * 1024 * 1024,
      allowedSources: ["action", "selection", "command"],
      entry: "markdown.edit",
      controls: [],
    },
    {
      schemaVersion: 1,
      id: "code.format",
      categoryId: "developer",
      category: "format",
      titleKey: "toolCodeFormat",
      descriptionKey: "toolCodeFormatDescription",
      keywordKeys: ["toolKeywordFormat", "toolCodeFormatKeywords"],
      exactSearchAliases: ["sql", "mysql", "js", "javascript", "css", "java", "xml"],
      route: "codeFormat",
      icon: "codeFormat",
      surfaces: { catalog: true, popup: true, contextMenu: true, settings: true },
      executionContexts: ["extension-page"],
      inputMode: "single",
      localOnly: true,
      capabilities: ["format", "copy", "download"],
      maxInputBytes: 10 * 1024 * 1024,
      allowedSources: ["action", "selection", "command"],
      entry: "code.format",
      controls: [],
    },
  ];
    // 静态身份参与配置兼容与集合校验。所有注册项均开放入口，按来源和展示位置筛选。
    const studio = [
      ["text.batch", "text", "sort", "dual", 10240, ["edit", "sort", "diff", "generate"], ["sql", "dedup", "unique"]],
      ["regex.test", "developer", "search", "dual", 2048, ["match", "extract"], ["regex", "regexp"]],
      ["cron.expression", "developer", "clock", "single", 4, ["schedulePreview", "generate"], ["cron"]],
      ["json.diff", "data", "diff", "dual", 10240, ["diff"], ["jsondiff"]],
      ["json.extract", "data", "braces", "single", 10240, ["extract", "table"], ["jsonpath"]],
      ["json.entity", "developer", "code", "single", 10240, ["generate"], ["pojo", "dto"]],
      ["table.compare", "data", "table", "dual", 10240, ["table", "diff"], ["csv", "tsv"]],
      ["url.parse", "developer", "external", "single", 256, ["inspect"], ["url", "uri"]],
      ["curl.convert", "developer", "command", "single", 2048, ["convert"], ["curl"]],
      ["log.view", "developer", "document", "single", 10240, ["inspect"], ["log"]],
      ["sql.restore", "developer", "restore", "single", 10240, ["convert"], ["sql", "mybatis"]],
      ["data.mask", "data", "key", "single", 2048, ["mask"], ["mask", "redact"]],
      ["link.extract", "text", "external", "none", 0, ["extract"], ["links"]],
      ["page.read", "text", "document", "none", 0, ["read"], ["reader"]],
      ["page.outline", "text", "alignLeft", "none", 0, ["outline"], ["toc"]],
      ["page.capture", "data", "capture", "none", 0, ["capture"], ["screenshot"]],
      ["color.pick", "data", "pipette", "none", 0, ["sampleColor"], ["rgb", "hex"]],
      ["image.compress", "data", "compress", "none", 0, ["compress", "convert"], ["webp", "png", "jpeg"]],
      ["image.ocr", "text", "ocr", "none", 0, ["ocr"], ["ocr"]],
    ];
    for (const [id, categoryId, icon, inputMode, kib, capabilities, exactSearchAliases] of studio) {
      const route = id.replace(/\.([a-z])/g, (_, letter) => letter.toUpperCase());
      const titleKey = "tool" + route[0].toUpperCase() + route.slice(1);
      const selection = inputMode !== "none";
      descriptors.push({
        schemaVersion: 1, id, entry: id, categoryId, category: categoryId, route, icon, titleKey,
        descriptionKey: titleKey + "Description", keywordKeys: [titleKey + "Keywords"], exactSearchAliases,
        inputMode, maxInputBytes: kib * 1024, localOnly: true, controls: [],
        capabilities, executionContexts: ["extension-page"],
        surfaces: { catalog: true, popup: true, settings: true, contextMenu: selection },
        allowedSources: ["action", "command", ...(selection ? ["selection"] : []),
          ...(["table.compare", "image.compress"].includes(id) ? ["page"] : [])],
      });
    }
    const categories = Object.freeze([
      Object.freeze({ id: "developer", labelKey: "toolCategoryDeveloper" }),
      Object.freeze({ id: "text", labelKey: "toolCategoryText" }),
      Object.freeze({ id: "generate", labelKey: "toolCategoryGenerate" }),
      Object.freeze({ id: "data", labelKey: "toolCategoryData" }),
    ]);
    if (!isContentWebPage) {
      const errors = contract.validateRegistry(descriptors);
      if (errors.length > 0) throw new Error(`工具注册表无效：${errors.join("；")}`);
      // 校验顶层静态清单与描述符一致，防止后续增删工具时出现漂移。
      const descriptorIds = descriptors.map((descriptor) => descriptor.id);
      const expectedStudioIds = ["markdown.edit", "code.format", ...studio.map(([id]) => id)];
      if (
        descriptorIds.length !== TOOL_IDS.length ||
        descriptorIds.some((id, index) => id !== TOOL_IDS[index]) ||
        expectedStudioIds.length !== STUDIO_IDS.length ||
        expectedStudioIds.some((id, index) => id !== STUDIO_IDS[index])
      ) {
        throw new Error("工具注册表静态 ID 清单与描述符不一致。");
      }
    }
    for (const descriptor of descriptors) {
      Object.freeze(descriptor.capabilities);
      Object.freeze(descriptor.allowedSources);
      Object.freeze(descriptor.keywordKeys);
      if (descriptor.exactSearchAliases) Object.freeze(descriptor.exactSearchAliases);
      Object.freeze(descriptor.executionContexts);
      Object.freeze(descriptor.surfaces);
      for (const control of descriptor.controls) {
        if (control.options) {
          for (const option of control.options) Object.freeze(option);
          Object.freeze(control.options);
        }
        Object.freeze(control);
      }
      Object.freeze(descriptor.controls);
      Object.freeze(descriptor);
    }
    const entries = Object.freeze(descriptors);
    const byId = new Map(entries.map((descriptor) => [descriptor.id, descriptor]));
    // 不随界面语言切换的检索词，同时供命令中心和目录使用。
    const synonyms = new Map([
      ["text.batch", "去重 去重複 集合运算 交集 差集 并集 名单 deduplicate"],
      ["sql.restore", "日志还原 参数 參數 MyBatis"],
      ["code.format", "美化 格式化 代码 代碼"],
      ["image.ocr", "识别文字 識別文字 图片转文字 圖片轉文字"],
      ["regex.test", "正则 正規式 regexp"],
      ["json.extract", "字段提取 欄位擷取 JSONPath"],
    ]);
    return { entries, categories, byId, synonyms };
  }

  function ensureFull() {
    fullRegistry ||= buildFullRegistry();
    return fullRegistry;
  }

  function get(id) {
    return ensureFull().byId.get(id) || null;
  }

  function has(id) {
    toolIdSet ||= new Set(TOOL_IDS);
    return toolIdSet.has(id);
  }

  function list({ source = null, surface = null } = {}) {
    return ensureFull().entries.filter((descriptor) =>
      (!source || descriptor.allowedSources.includes(source)) &&
      (!surface || descriptor.surfaces[surface] === true)
    );
  }

  function searchTerms(descriptor, localize = (key) => key) {
    const { synonyms } = ensureFull();
    return [
      descriptor.id,
      descriptor.categoryId,
      synonyms.get(descriptor.id) || "",
      ...(descriptor.exactSearchAliases || []),
      ...[descriptor.titleKey, descriptor.descriptionKey, ...(descriptor.keywordKeys || [])]
        .filter(Boolean).map((key) => localize(key) || key),
    ];
  }

  function search(query = "", { source = null, localize = (key) => key, related = false } = {}) {
    const normalized = String(query).trim().toLowerCase();
    const words = normalized.split(/\s+/u);
    const available = list({ source });
    if (!normalized) return available;
    if (normalized === "sql" && !related) {
      return SQL_PRIMARY.flatMap((id) => available.filter((item) => item.id === id));
    }
    return available.map((item) => {
      const terms = searchTerms(item, localize).map((value) => String(value).toLowerCase());
      const title = String(localize(item.titleKey)).toLowerCase();
      const rank = normalized === "markdown" && item.id === "page.markdown" ? -1
        : item.exactSearchAliases?.includes(normalized) ? 0 : title === normalized ? 1
        : title.includes(normalized) ? 2 : 3;
      return { item, rank, match: words.every((word) => terms.some((term) => term.includes(word))) };
    }).filter(({ item, match }) => match && (normalized !== "sql" || !SQL_PRIMARY.includes(item.id)))
      .sort((a, b) => a.rank - b.rank).map(({ item }) => item);
  }

  function validateToolIds(ids, { max = Infinity, source = null, surface = null } = {}) {
    if (!Array.isArray(ids) || ids.length > max) return false;
    const seen = new Set();
    return ids.every((id) => {
      if (seen.has(id) || !has(id)) return false;
      seen.add(id);
      return (!source || get(id).allowedSources.includes(source)) &&
        (!surface || get(id).surfaces[surface] === true);
    });
  }

  if (isContentWebPage) {
    // 冻结对象上的可枚举访问器保持 API 形状一致，仅在首次访问时构造完整描述符。
    globalThis.BrowserToolboxToolRegistry = Object.freeze({
      get entries() { return ensureFull().entries; },
      TOOL_IDS,
      STUDIO_IDS,
      SQL_PRIMARY,
      isActive: has,
      DEFAULT_ACTION_TOOL_IDS,
      DEFAULT_CONTEXT_MENU_TOOL_IDS,
      get categories() { return ensureFull().categories; },
      get,
      has,
      list,
      search,
      searchTerms,
      validateToolIds,
    });
  } else {
    const built = ensureFull();
    globalThis.BrowserToolboxToolRegistry = Object.freeze({
      entries: built.entries,
      TOOL_IDS,
      STUDIO_IDS,
      SQL_PRIMARY,
      isActive: has,
      DEFAULT_ACTION_TOOL_IDS,
      DEFAULT_CONTEXT_MENU_TOOL_IDS,
      categories: built.categories,
      get,
      has,
      list,
      search,
      searchTerms,
      validateToolIds,
    });
  }
})();
