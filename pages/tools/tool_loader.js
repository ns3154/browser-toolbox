// 工具加载器：工具 ID 到本地实现的映射是静态代码，禁止动态 import、eval 和远程资源。
(function () {
  // 视图工厂交给模块工作台按需解析，加载器不接收外部路径或代码。
  const studio = (id) => () => ({
    studio: true,
    mount: (ctx, factories) => factories[id](ctx),
  });
  // 静态名单仅描述可接入的工厂。注册表在实现就绪后开放入口，未登记项不可调用。
  const studioIds = Object.freeze([
    "markdown.edit",
    "code.format",
    "text.batch",
    "regex.test",
    "cron.expression",
    "json.diff",
    "json.extract",
    "json.entity",
    "table.compare",
    "url.parse",
    "curl.convert",
    "log.view",
    "sql.restore",
    "data.mask",
    "link.extract",
    "page.read",
    "page.outline",
    "page.capture",
    "color.pick",
    "image.compress",
    "image.ocr",
  ]);
  const LOADERS = Object.freeze({
    "json.format": () => ({
      run: ({ input, options }) => globalThis.BrowserToolboxJsonTool.run(input, {
        operation: options.operation,
        indent: options.indent === "tab" ? "\t" : undefined,
        indentSize: options.indent === "tab" ? 2 : Number(options.indent),
        sortOrder: options.sortOrder,
        compact: options.compact,
        expandEscaped: options.expandEscaped,
      }),
    }),
    "text.diff": () => ({
      run: ({ input, rightInput }) => globalThis.BrowserToolboxDiffTool.run(input, rightInput),
    }),
    "config.convert": () => ({
      run: ({ input, options }) => globalThis.BrowserToolboxPropertiesYamlTool.runInWorker(input, options),
    }),
    "codec.transform": () => ({
      run: ({ input, options }) => globalThis.BrowserToolboxCodecTool.run(input, options),
    }),
    "time.convert": () => ({
      run: ({ input, options }) => globalThis.BrowserToolboxTimeTool.run(input, options),
    }),
    "id.generate": () => ({
      run: ({ options }) => globalThis.BrowserToolboxGeneratorTools.generateId({
        mode: options.mode,
        count: Number(options.count),
      }),
    }),
    "password.generate": () => ({
      run: ({ options }) => globalThis.BrowserToolboxGeneratorTools.generatePassword({
        length: Number(options.length),
        symbols: options.symbols,
      }),
    }),
    "table.convert": () => ({
      run: ({ input, options }) => globalThis.BrowserToolboxTableTool.run(input, options),
    }),
    ...Object.fromEntries(studioIds.map((id) => [id, studio(id)])),
    "page.markdown": () => ({}),
    "qr.code": () => ({}),
  });

  const loaderIds = Object.keys(LOADERS).sort();
  const registryIds = globalThis.BrowserToolboxToolRegistry.TOOL_IDS.slice().sort();
  if (loaderIds.length !== registryIds.length || loaderIds.some((id, index) => id !== registryIds[index])) {
    throw new Error("工具注册表与静态加载器不一致。");
  }

  function load(toolId) {
    const descriptor = globalThis.BrowserToolboxToolRegistry.get(toolId);
    const loader = descriptor && LOADERS[descriptor.entry];
    const implementation = loader?.();
    if (!implementation) throw new Error("工具实现不存在。");
    return implementation;
  }

  globalThis.BrowserToolboxToolLoader = Object.freeze({ LOADERS, load });
})();
