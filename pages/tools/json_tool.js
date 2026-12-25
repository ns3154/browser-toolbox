// JSON 工具：高级操作只作用于本地输入，不改变共享文档格式化器的原始快照。
(function () {
  const formatter = globalThis.BrowserToolboxDocumentFormatters;
  const treeCountFields = [
    "nodes",
    "strings",
    "numbers",
    "booleans",
    "nulls",
    "unsafeNumbers",
    "stringCharacters",
    "objects",
    "arrays",
    "keys",
    "duplicateKeys",
  ];

  function expandEscapedNode(node, metadata, depth = 0, treeDepth = 0) {
    if (depth > 8) return node;
    if (node.kind === "string") {
      let value;
      try {
        value = JSON.parse(node.raw);
      } catch (_) {
        return node;
      }
      if (typeof value !== "string" || !/^[\[{]/.test(value.trim())) return node;
      let parsed;
      try {
        parsed = formatter.parseJsonDocument(value);
      } catch (_) {
        return node;
      }
      // 字符串节点被解析出的树替代；输入字节数及原文重复键偏移仍属于原始输入。
      metadata.nodes--;
      metadata.strings--;
      metadata.stringCharacters -= Array.from(value).length;
      for (const field of treeCountFields) metadata[field] += parsed.metadata[field];
      metadata.maxDepth = Math.max(metadata.maxDepth, treeDepth + parsed.metadata.maxDepth);
      return expandEscapedNode(parsed.root, metadata, depth + 1, treeDepth);
    }
    if (node.kind === "array") {
      return {
        ...node,
        items: node.items.map((item) =>
          expandEscapedNode(item, metadata, depth + 1, treeDepth + 1)
        ),
      };
    }
    if (node.kind === "object") {
      return {
        ...node,
        entries: node.entries.map((entry) => ({
          ...entry,
          value: expandEscapedNode(entry.value, metadata, depth + 1, treeDepth + 1),
        })),
      };
    }
    return node;
  }

  function run(input, options = {}) {
    const source = String(input);
    if (options.operation === "validate") {
      const parsed = formatter.parseJsonDocument(source);
      return {
        output: source,
        metadata: { ...parsed.metadata, operation: "validate", valid: true },
        root: parsed.root,
      };
    }
    const sortOrder = options.operation === "sort"
      ? (options.sortOrder === "descending" ? "descending" : "ascending")
      : options.sortOrder || (options.sortKeys ? "ascending" : "original");
    const result = formatter.formatJsonDocument(source, {
      allowUnquotedKeys: true,
      allowLineContinuations: true,
      allowSingleQuotedStrings: true,
      allowTrailingCommas: true,
      allowComments: true,
      indentSize: options.indentSize,
      indent: options.indent,
      sortKeys: options.sortKeys === true,
      sortOrder,
      collapseDepth: options.collapseDepth,
      compact: options.compact === true || options.operation === "compact",
    });
    const metadata = { ...result.metadata };
    const root = options.expandEscaped ? expandEscapedNode(result.root, metadata) : result.root;
    metadata.rootType = root.kind;
    const formatted = options.expandEscaped
      ? formatter.renderJsonNode(root, 0, {
        indent: options.indent === "\t" ? "\t" : " ".repeat(
          Math.min(8, Math.max(0, Number(options.indentSize ?? 2))),
        ),
        sortOrder,
        collapseDepth: options.collapseDepth,
        compact: options.compact === true || options.operation === "compact",
      })
      : result.formatted;
    return {
      output: formatted,
      metadata: {
        ...metadata,
        operation: options.operation || "format",
        expandedEscaped: options.expandEscaped === true,
      },
      root,
    };
  }

  globalThis.BrowserToolboxJsonTool = Object.freeze({ run });
})();
