// SPDX-License-Identifier: GPL-3.0-or-later
// 设置页和工作台共享公开目录，来源授权与页面导航由宿主处理。
(function () {
  const registry = globalThis.BrowserToolboxToolRegistry;
  const actions = new Map([
    ["page:tables", "pageActionTables"],
    ["page:images", "pageActionImages"],
    ["page:highlight", "pageActionHighlight"],
  ]);
  const groups = [
    [
      "catalogWriting",
      "markdown.edit",
      "code.format",
      "text.batch",
      "regex.test",
      "cron.expression",
    ],
    [
      "catalogReading",
      "link.extract",
      "page.read",
      "page.outline",
      "page.markdown",
      ...actions.keys(),
    ],
    [
      "catalogData",
      "json.format",
      "json.diff",
      "json.extract",
      "json.entity",
      "table.compare",
      "table.convert",
    ],
    ["catalogImage", "page.capture", "color.pick", "image.compress", "image.ocr", "qr.code"],
    ["catalogLogs", "url.parse", "curl.convert", "log.view", "sql.restore", "data.mask"],
    [
      "catalogCodec",
      "codec.transform",
      "config.convert",
      "text.diff",
      "time.convert",
      "id.generate",
      "password.generate",
    ],
  ];
  const entries = Object.freeze(
    groups.map(([groupId, ...ids]) => Object.freeze({ groupId, ids: Object.freeze(ids) })),
  );
  function mount(container, {
    onOpen,
    signal,
    localize: t,
    mode,
    layout,
    onConfigure,
    search,
    status,
    href,
  }) {
    const doc = container.ownerDocument;
    const element = (tag, className, text) => {
      const node = doc.createElement(tag);
      node.className = className;
      if (text) node.textContent = text;
      if (tag === "button") node.type = "button";
      return node;
    };
    const root = element("div", "bt-catalog");
    const bar = element("div", "bt-catalog-bar");
    const input = search || element("input", "bt-catalog-search");
    if (!search) {
      input.type = "search";
      input.autocomplete = "off";
      input.placeholder = t("catalogHint");
      input.setAttribute("aria-label", t("toolDirectorySearch"));
      bar.append(input);
    }
    const results = element("div", "bt-catalog-grid");
    const summary = status || element("p", "bt-catalog-summary");
    summary.setAttribute("role", "status");
    root.append(bar, results);
    if (!status) root.append(summary);
    container.replaceChildren(root);
    const available = registry.list({ surface: "catalog" }).map(({ id }) => id);
    const filters = new Map([
      ["catalogAll", [...available, ...actions.keys()]],
      ["catalogNew", available.filter((id) => registry.STUDIO_IDS.includes(id))],
      ["catalogActions", [...actions.keys()]],
    ]);
    let filter = "catalogAll";
    const buttons = new Map();
    for (const [key, ids] of filters) {
      const button = element("button", "bt-catalog-filter", t(key) + " " + ids.length);
      button.dataset.filter = key;
      button.addEventListener("click", () => {
        filter = key;
        refresh();
      });
      bar.append(button);
      buttons.set(key, button);
    }

    function row(id, state) {
      const page = actions.has(id);
      const descriptor = registry.get(id);
      const title = t(page ? actions.get(id) : descriptor.titleKey);
      const block = page ? id : "tool:" + id;
      const fresh = registry.STUDIO_IDS.includes(id);
      const item = element("article", "bt-catalog-row");
      item.dataset.catalogId = id;
      if (mode !== "workbench" && !page) {
        item.classList.add("browser-toolbox-tool-directory-item");
        const icon = globalThis.BrowserToolboxToolIcons?.createIcon(descriptor.icon, {
          documentRef: doc,
        });
        if (icon) item.append(icon);
      }
      const link = element(href && !page ? "a" : "button", "bt-catalog-open", title);
      if (href && !page) {
        link.href = href(id);
        link.target = "_blank";
        link.rel = "noopener";
      } else {
        link.addEventListener("click", () => onOpen(id));
      }
      link.title = page ? t("catalogPageHint") : t(descriptor.descriptionKey);
      if (fresh || page) {
        link.append(element("small", "bt-catalog-tag", t(page ? "catalogPage" : "catalogBadge")));
      }
      item.append(link);
      if (onConfigure || mode === "workbench") {
        const zone = ["main", "drawer"].find((z) =>
          state?.[z]?.some((entry) => (entry.id || entry) === block)
        );
        const key = zone === "main"
          ? "catalogInMain"
          : zone
          ? "catalogInDrawer"
          : onConfigure
          ? "catalogAdd"
          : "catalogConfigure";
        const label = t(key) + (state?.pending?.has(block) ? " · " + t("catalogDraftPending") : "");
        const config = element(onConfigure ? "button" : "a", "bt-catalog-config", label);
        config.setAttribute("aria-label", title + " · " + label);
        if (zone) config.dataset.zone = zone;
        if (onConfigure) {
          config.disabled = Boolean(state?.isCorrupt);
          config.addEventListener("click", () => onConfigure(block));
        } else {
          config.href = "../mouse_options.html?toolsTab=tools&catalogBlock=" +
            encodeURIComponent(block) + "#toolsOverview";
          config.target = "_blank";
          config.rel = "noopener";
        }
        item.append(config);
      }
      return item;
    }

    function refresh() {
      const state = layout?.();
      const query = input.value.trim().toLowerCase();
      const ids = filters.get(filter);
      const words = query.split(/\s+/u);
      const matching = registry.search(query, { localize: t }).map(({ id }) => id);
      for (const [id, key] of actions) {
        const text = [id, t(key), t("catalogPage")].join(" ").toLowerCase();
        if (words.every((word) => text.includes(word))) matching.push(id);
      }
      const hits = matching.filter((id) => ids.includes(id));
      for (const [key, button] of buttons) {
        button.textContent = t(key) + " " + filters.get(key).length;
        button.setAttribute("aria-pressed", String(filter === key));
      }
      results.replaceChildren();
      results.classList.toggle("is-searching", Boolean(query));
      for (const [key, ...members] of query ? [["toolDirectory", ...hits]] : groups) {
        const found = members.filter((id) => hits.includes(id));
        if (!found.length) continue;
        const group = element("section", "bt-catalog-group");
        group.dataset.groupId = key;
        const heading = element("h4", "bt-catalog-heading", t(key));
        heading.append(element("span", "", String(found.length)));
        group.append(heading, ...found.map((id) => row(id, state)));
        results.append(group);
      }
      if (query === "sql") {
        const related = registry.search(query, { localize: t, related: true }).filter(({ id }) =>
          ids.includes(id)
        );
        if (related.length) {
          const extra = element("details", "bt-catalog-related");
          extra.append(
            element("summary", "", t("catalogRelated") + " " + related.length),
            ...related.map(({ id }) => row(id, state)),
          );
          results.append(extra);
        }
      }
      summary.textContent =
        (hits.length ? t("toolDirectory") + " · " + hits.length : t("toolCatalogNoResults")) +
        (hits.some((id) => actions.has(id)) ? " · " + t("catalogPageHint") : "");
    }
    function destroy() {
      input.removeEventListener("input", refresh);
      signal?.removeEventListener("abort", destroy);
      root.remove();
    }
    input.addEventListener("input", refresh);
    signal?.addEventListener("abort", destroy, { once: true });
    if (signal?.aborted) destroy();
    else refresh();
    return { refresh, destroy };
  }
  globalThis.BrowserToolboxToolCatalog = Object.freeze({ mount, entries });
})();
