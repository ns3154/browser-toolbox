// SPDX-License-Identifier: GPL-3.0-or-later
// 采集授权只存在后台内存中；同一网址的下一份文档不能继承旧授权。
const fail = (code) => Object.assign(new Error(code), { code });
const READER = "content_scripts/browser_toolbox/markdown/markdown_reader.js";
const IMAGES = "content_scripts/browser_toolbox/markdown/markdown_images.js";

export class MarkdownCapture {
  constructor({ api = chrome, repository, now = Date.now } = {}) {
    this.api = api;
    this.repository = repository;
    this.now = now;
    this.epochs = new Map();
    this.onInvalidated = null;
    const changed = (details) => {
      if (details.frameId === 0) this.invalidate(details.tabId);
    };
    api.webNavigation?.onCommitted?.addListener(changed);
    api.webNavigation?.onHistoryStateUpdated?.addListener(changed);
    api.webNavigation?.onReferenceFragmentUpdated?.addListener(changed);
    api.tabs?.onRemoved?.addListener((tabId) => this.invalidate(tabId, true));
    api.tabs?.onReplaced?.addListener((added, removed) => {
      this.invalidate(added);
      this.invalidate(removed);
    });
  }

  invalidate(tabId, remove = false) {
    if (this.epochs.has(tabId)) {
      if (remove) this.epochs.delete(tabId);
      else this.epochs.set(tabId, crypto.randomUUID());
    }
    this.onInvalidated?.(tabId);
  }

  async current(tabId) {
    const [tab, frame] = await Promise.all([
      this.api.tabs.get(tabId).catch(() => null),
      this.api.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null),
    ]);
    if (!tab || typeof tab.url !== "string") throw fail("SOURCE_CHANGED");
    let url;
    try {
      url = new URL(tab.url);
    } catch (_) {
      throw fail("RESTRICTED_PAGE");
    }
    if (!["http:", "https:"].includes(url.protocol)) throw fail("RESTRICTED_PAGE");
    if (
      !frame || tab.discarded || tab.status === "loading" ||
      frame.documentLifecycle && frame.documentLifecycle !== "active"
    ) throw fail("RESTRICTED_PAGE");
    if (frame.url !== tab.url) throw fail("SOURCE_CHANGED");
    const permitted = await this.api.permissions.contains({
      origins: [`${url.protocol}//${url.hostname}/*`],
    })
      .catch(() => false);
    if (!permitted) throw fail("RESTRICTED_PAGE");
    await this.repository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
    // 空覆盖用于排除临时会话恢复，确保站点禁用始终优先。
    const settings = this.repository.getEffectiveSettings(tab.url, {});
    if (settings.tools?.enabled === false || settings.effectiveModules?.enabled === false) {
      throw fail("TOOLS_DISABLED");
    }
    return { tab, frame };
  }

  target(ref) {
    return ref.documentId
      ? { tabId: ref.tabId, documentIds: [ref.documentId] }
      : { tabId: ref.tabId, frameIds: [0] };
  }

  async execute(ref, input) {
    const result = await this.api.scripting.executeScript({ target: this.target(ref), ...input });
    if (
      !Array.isArray(result) || result.length !== 1 || result[0].frameId !== 0 ||
      ref.documentId && result[0].documentId && result[0].documentId !== ref.documentId
    ) {
      throw fail("SOURCE_CHANGED");
    }
    return result[0].result;
  }

  async bind(tabId, expected = {}) {
    if (!Number.isInteger(tabId)) throw fail("RESTRICTED_PAGE");
    if (!this.epochs.has(tabId)) {
      if (this.epochs.size >= 512) {
        const oldest = this.epochs.keys().next().value;
        this.epochs.delete(oldest);
        this.onInvalidated?.(oldest);
      }
      this.epochs.set(tabId, crypto.randomUUID());
    }
    const epoch = this.epochs.get(tabId);
    const { tab, frame } = await this.current(tabId);
    if (
      expected.url != null && expected.url !== tab.url ||
      expected.windowId != null && expected.windowId !== tab.windowId ||
      expected.incognito != null && expected.incognito !== Boolean(tab.incognito) ||
      expected.documentId && expected.documentId !== frame.documentId
    ) throw fail("SOURCE_CHANGED");
    const ref = {
      tabId,
      windowId: tab.windowId,
      incognito: Boolean(tab.incognito),
      url: tab.url,
      documentId: frame.documentId || null,
      epoch,
      marker: null,
      selectionToken: null,
    };
    const identity = await this.execute(ref, {
      func: (selectionText) => {
        const key = Symbol.for("BrowserToolbox.markdownDocumentIdentity.v1");
        if (!globalThis[key]) {
          const bytes = new Uint8Array(16);
          crypto.getRandomValues(bytes);
          globalThis[key] = {
            document,
            root: document.documentElement,
            value: Array.from(bytes, (part) => part.toString(16).padStart(2, "0")).join(""),
            selections: new Map(),
          };
        }
        const value = globalThis[key];
        if (value.document !== document || value.root !== document.documentElement) return null;
        if (selectionText == null) return { marker: value.value, selectionToken: null };
        const normalize = (text) =>
          String(text).replace(/\r\n?/g, "\n").replace(/[\u00a0\s]+/gu, " ").trim();
        const selection = getSelection();
        if (
          !selection || selection.isCollapsed || selection.rangeCount !== 1 ||
          !normalize(selectionText) || normalize(selection.toString()) !== normalize(selectionText)
        ) {
          return { error: "SELECTION_LOST" };
        }
        const range = selection.getRangeAt(0);
        const token = crypto.randomUUID();
        if (value.selections.size >= 20) {
          value.selections.delete(value.selections.keys().next().value);
        }
        value.selections.set(token, {
          start: new WeakRef(range.startContainer),
          startOffset: range.startOffset,
          end: new WeakRef(range.endContainer),
          endOffset: range.endOffset,
          deadline: Date.now() + 60000,
        });
        return { marker: value.value, selectionToken: token };
      },
      args: [typeof expected.selectionText === "string" ? expected.selectionText : null],
    });
    if (identity?.error) throw fail(identity.error);
    ref.marker = identity?.marker;
    ref.selectionToken = identity?.selectionToken || null;
    if (typeof ref.marker !== "string" || !ref.marker) throw fail("SOURCE_CHANGED");
    await this.verify(ref);
    return Object.freeze(ref);
  }

  async verify(ref) {
    if (!ref || this.epochs.get(ref.tabId) !== ref.epoch) throw fail("SOURCE_CHANGED");
    const { tab, frame } = await this.current(ref.tabId);
    if (
      tab.windowId !== ref.windowId || Boolean(tab.incognito) !== ref.incognito ||
      tab.url !== ref.url || ref.documentId && frame.documentId !== ref.documentId ||
      this.epochs.get(ref.tabId) !== ref.epoch
    ) throw fail("SOURCE_CHANGED");
    const marker = await this.execute(ref, {
      func: () => {
        const value = globalThis[Symbol.for("BrowserToolbox.markdownDocumentIdentity.v1")];
        return value?.document === document && value.root === document.documentElement
          ? value.value
          : null;
      },
    });
    if (marker !== ref.marker || this.epochs.get(ref.tabId) !== ref.epoch) {
      throw fail("SOURCE_CHANGED");
    }
    return tab;
  }

  async capture(ref, { scope = "page", selectionText, rejectSelection = false } = {}) {
    if (
      !["page", "selection"].includes(scope) || scope === "selection" &&
        (typeof selectionText !== "string" || !selectionText || !ref?.selectionToken)
    ) throw fail("SELECTION_LOST");
    await this.verify(ref);
    await this.execute(ref, { files: [READER] });
    await this.verify(ref);
    const readerMarker = await this.execute(ref, {
      func: () => globalThis.BrowserToolboxMarkdownReader.documentMarker({ create: true }),
    });
    if (typeof readerMarker !== "string" || !readerMarker) throw fail("SOURCE_CHANGED");
    await this.verify(ref);
    const templates = globalThis.BrowserToolboxMarkdownTemplates;
    const saved =
      await globalThis.BrowserToolboxConfigurationWriterInstance?.readMarkdownPresets?.() ||
      { items: [] };
    const url = new URL(ref.url);
    const template = templates.matchTemplate(saved.items, {
      host: url.hostname,
      path: url.pathname,
    });
    const rules = template.rules;
    const response = await this.execute(ref, {
      func: async (options, selectionToken) => {
        if (options.scope === "selection") {
          const identity = globalThis[Symbol.for("BrowserToolbox.markdownDocumentIdentity.v1")];
          const saved = identity?.selections?.get(selectionToken);
          identity?.selections?.delete(selectionToken);
          const selection = getSelection();
          if (
            !saved || saved.deadline < Date.now() || !selection || selection.isCollapsed ||
            selection.rangeCount !== 1
          ) return { error: "SELECTION_LOST" };
          const range = selection.getRangeAt(0);
          if (
            saved.start.deref() !== range.startContainer ||
            saved.end.deref() !== range.endContainer ||
            saved.startOffset !== range.startOffset || saved.endOffset !== range.endOffset
          ) {
            return { error: "SELECTION_LOST" };
          }
        }
        try {
          return { result: await globalThis.BrowserToolboxMarkdownReader.capture(options) };
        } catch (error) {
          return { error: error?.code || "SOURCE_CHANGED" };
        }
      },
      args: [
        { scope, selectionText, rejectSelection, expectedDocumentMarker: readerMarker, rules },
        ref.selectionToken,
      ],
    });
    if (response?.error) throw fail(response.error);
    const result = response?.result;
    try {
      await this.verify(ref);
      const contract = globalThis.BrowserToolboxMarkdownContract;
      const validation = contract?.validateSnapshot(result?.snapshot, result?.targets);
      if (
        !validation?.ok || result?.snapshot?.scope !== scope || !Array.isArray(result?.targets) ||
        typeof result?.captureId !== "string" || !/^[a-f0-9]{32}$/.test(result.captureId)
      ) {
        throw fail(
          validation?.errors?.includes("LIMIT_EXCEEDED") ? "LIMIT_EXCEEDED" : "INVALID_SNAPSHOT",
        );
      }
      return { ...result, readerMarker, template, capturedRules: rules };
    } catch (error) {
      if (typeof result?.captureId === "string" && /^[a-f0-9]{32}$/.test(result.captureId)) {
        this.release(ref, result.captureId).catch(() => {});
      }
      throw error;
    }
  }

  async image(ref, captureId, assetId, readerMarker) {
    if (
      !Number.isInteger(assetId) || assetId < 0 || typeof captureId !== "string" ||
      typeof readerMarker !== "string"
    ) {
      throw fail("INVALID_OPTIONS");
    }
    await this.verify(ref);
    await this.execute(ref, { files: [IMAGES] });
    await this.verify(ref);
    const response = await this.execute(ref, {
      func: async (id, asset, marker) => {
        try {
          return {
            result: await globalThis.BrowserToolboxMarkdownImages.capture({
              captureId: id,
              assetId: asset,
              expectedDocumentMarker: marker,
            }),
          };
        } catch (error) {
          return { error: error?.code || "IMAGE_UNAVAILABLE" };
        }
      },
      args: [captureId, assetId, readerMarker],
    });
    if (response?.error) {
      await this.verify(ref);
      throw fail(response.error);
    }
    const result = response?.result;
    await this.verify(ref);
    const chunks = result?.chunks;
    let bytes = 0;
    if (Array.isArray(chunks)) {
      for (const chunk of chunks) {
        if (
          typeof chunk !== "string" || chunk.length > 87384 || chunk.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(chunk)
        ) throw fail("IMAGE_UNAVAILABLE");
        bytes += chunk.length / 4 * 3 - (chunk.endsWith("==") ? 2 : chunk.endsWith("=") ? 1 : 0);
      }
    }
    if (
      !result ||
      Object.keys(result).some((key) =>
        !["mime", "width", "height", "chunks", "static"].includes(key)
      ) ||
      result.mime !== "image/png" || result.static !== true ||
      !Number.isSafeInteger(result.width) ||
      !Number.isSafeInteger(result.height) || result.width < 1 || result.height < 1 ||
      result.width * result.height > 4000000 || !Array.isArray(chunks) || chunks.length < 1 ||
      chunks.length > 64 || bytes < 1 || bytes > 4 * 1024 * 1024
    ) throw fail("IMAGE_UNAVAILABLE");
    return result;
  }

  async previewRules(ref, captureId, readerMarker, input) {
    if (
      !ref || typeof captureId !== "string" || typeof readerMarker !== "string" ||
      !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !["rules", "excludeRuleIds"].includes(key))
    ) {
      throw fail("INVALID_OPTIONS");
    }
    let template;
    try {
      template = globalThis.BrowserToolboxMarkdownTemplates.normalizeTemplate({
        id: "preview",
        name: "preview",
        rules: input.rules,
        excludeRuleIds: input.excludeRuleIds,
      });
    } catch (_) {
      throw fail("INVALID_OPTIONS");
    }
    await this.verify(ref);
    const response = await this.execute(ref, {
      func: async (id, marker, rules, excludeRuleIds) => {
        try {
          return {
            result: await globalThis.BrowserToolboxMarkdownReader.previewRules({
              captureId: id,
              expectedDocumentMarker: marker,
              rules,
              excludeRuleIds,
            }),
          };
        } catch (error) {
          return { error: error?.code || "SOURCE_CHANGED" };
        }
      },
      args: [captureId, readerMarker, template.rules, template.excludeRuleIds],
    });
    if (response?.error) throw fail(response.error);
    await this.verify(ref);
    const result = response?.result;
    const validCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 50000;
    if (
      !result || Object.keys(result).some((key) => !["rules", "excludedBlocks"].includes(key)) ||
      !Array.isArray(result.rules) || result.rules.length !== template.rules.length ||
      !validCount(result.excludedBlocks) ||
      result.rules.some((entry, index) =>
        !entry || Object.keys(entry).some((key) =>
          !["id", "count", "affectedBlocks"].includes(key)
        ) ||
        entry.id !== template.rules[index].id || !validCount(entry.count) ||
        !validCount(entry.affectedBlocks)
      )
    ) {
      throw fail("INVALID_SNAPSHOT");
    }
    return result;
  }

  async release(ref, captureId) {
    if (!ref || typeof ref.marker !== "string" || typeof captureId !== "string") return;
    // 即使同一文档的地址发生变化，也只在原文档标识仍匹配时清理旧会话。
    await this.execute(ref, {
      func: (id, marker) => {
        const value = globalThis[Symbol.for("BrowserToolbox.markdownDocumentIdentity.v1")];
        if (
          value?.document === document && value.root === document.documentElement &&
          value.value === marker
        ) globalThis.BrowserToolboxMarkdownReader?.release(id);
      },
      args: [captureId, ref.marker],
    });
  }
}
