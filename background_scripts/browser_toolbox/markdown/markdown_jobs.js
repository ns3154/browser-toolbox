// SPDX-License-Identifier: GPL-3.0-or-later
// 每份快照只在创建它的工作台中领取一次，不使用扩展存储中转正文。
import { buildLinkOutput } from "../../../lib/browser_toolbox/links/smart_links.js";

const PORT = "BrowserToolbox.markdown.v1";
const ERROR_CODES = new Set([
  "SOURCE_CHANGED",
  "SELECTION_LOST",
  "RESTRICTED_PAGE",
  "TOOLS_DISABLED",
  "LIMIT_EXCEEDED",
  "TIMEOUT",
  "JOB_EXPIRED",
  "INVALID_SNAPSHOT",
  "CANCELLED",
  "NO_JOB",
  "INVALID_OPTIONS",
  "IMAGE_UNAVAILABLE",
  "IMAGE_CROSS_ORIGIN",
  "PERMISSION_DENIED",
  "INVALID_RULES",
]);
const codeOf = (error) => ERROR_CODES.has(error?.code) ? error.code : "SOURCE_CHANGED";
const retryable = (item) =>
  Boolean(
    item.ref && item.scope === "page" &&
      ["TIMEOUT", "JOB_EXPIRED"].includes(item.code),
  );

function safeBatchMetadata(title, url) {
  const { rows } = buildLinkOutput([{ title, url }], { format: "url" });
  return { title: rows[0]?.title || "", url: rows[0]?.url || "" };
}

function safeBatchSnapshot(snapshot, sourceUrl) {
  const safe = { ...snapshot };
  if (typeof snapshot.title === "string" && snapshot.title) {
    safe.title = safeBatchMetadata(snapshot.title, sourceUrl).title;
  }
  if (typeof snapshot.source === "string") {
    const source = safeBatchMetadata("", snapshot.source).url;
    if (source) safe.source = source;
    else delete safe.source;
  }
  return safe;
}

export class MarkdownJobs {
  constructor({ api = chrome, capture, now = Date.now } = {}) {
    this.api = api;
    this.capture = capture;
    this.now = now;
    this.jobs = new Map();
    this.initializingJobs = new Set();
    this.waiting = new Map();
    this.previews = new Map();
    this.actionBindings = new Map();
    this.panelBindings = new Map();
    this.firstDocuments = new Map();
    this.requests = new Map();
    capture.onInvalidated = (tabId) => this.invalidateSource(tabId);
    api.tabs?.onUpdated?.addListener((tabId, change) => {
      if (typeof change?.title === "string") this.invalidateSource(tabId, true);
    });
    api.tabs?.onRemoved?.addListener((tabId) => {
      const job = this.jobs.get(tabId);
      if (job) this.dispose(job);
      this.firstDocuments.delete(tabId);
    });
    api.webNavigation?.onCommitted?.addListener((details) => {
      if (details.frameId !== 0) return;
      const known = this.firstDocuments.get(details.tabId);
      const job = this.jobs.get(details.tabId);
      if (known) {
        known.changed = true;
        if (job) this.dispose(job);
      } else if (
        typeof details.url === "string" &&
        details.url.startsWith(
          this.api.runtime.getURL("pages/tools/index.html?tool=page.markdown&source="),
        )
      ) {
        if (this.firstDocuments.size >= 256) {
          this.firstDocuments.delete(this.firstDocuments.keys().next().value);
        }
        this.firstDocuments.set(details.tabId, {
          documentId: details.documentId || null,
          changed: false,
        });
      } else if (job && details.url !== "about:blank") this.dispose(job);
    });
  }

  remember(map, key, entry, duration = 120000, limit = 128) {
    this.forget(map, key);
    while (map.size >= limit) this.forget(map, map.keys().next().value);
    entry.deadline = this.now() + duration;
    map.set(key, entry);
    entry.timer = setTimeout(() => {
      if (map.get(key) === entry) map.delete(key);
    }, duration);
    entry.timer?.unref?.();
  }

  forget(map, key) {
    const entry = map.get(key);
    if (entry?.timer) clearTimeout(entry.timer);
    map.delete(key);
  }

  invalidateSource(tabId, titleOnly = false) {
    if (!titleOnly) {
      for (const [key, entry] of this.actionBindings) {
        if (entry.ref.tabId === tabId) this.forget(this.actionBindings, key);
      }
      for (const [key, entry] of this.panelBindings) {
        if (entry.ref.tabId === tabId) this.forget(this.panelBindings, key);
      }
    }
    for (const preview of this.previews.values()) {
      if (preview.tabIds?.has(tabId) || preview.rows.some((row) => row.ref?.tabId === tabId)) {
        preview.changed = true;
      }
    }
    for (const job of [...this.jobs.values(), ...this.initializingJobs]) {
      if (titleOnly && job.mode !== "batch") continue;
      for (const item of job.items) {
        if (item.ref?.tabId !== tabId) continue;
        if (titleOnly && !["pending", "ready", "claiming"].includes(item.state)) continue;
        this.releaseItem(item);
        if (["pending", "ready", "claiming"].includes(item.state)) {
          const claiming = item.state === "claiming";
          item.state = "failed";
          item.code = "SOURCE_CHANGED";
          if (item.timer) clearTimeout(item.timer);
          if (claiming && job.port) {
            item.reported = true;
            this.post(job.port, {
              type: "FAILED",
              itemId: item.itemId,
              generation: item.generation,
              code: item.code,
              retryable: false,
            });
            this.maybeDone(job, job.port);
          }
        }
      }
    }
  }

  workspaceUrl(source) {
    const url = new URL(this.api.runtime.getURL("pages/tools/index.html"));
    url.searchParams.set("tool", "page.markdown");
    url.searchParams.set("source", source);
    return url.href;
  }

  validWorkspace(sender, { templates = false } = {}) {
    if (
      sender?.id !== this.api.runtime.id || !Number.isInteger(sender?.tab?.id) ||
      sender.frameId !== 0
    ) return false;
    try {
      const url = new URL(sender.url);
      const root = new URL(this.api.runtime.getURL("pages/tools/index.html"));
      const sources = url.searchParams.getAll("source");
      const allowed = templates
        ? ["action", "command", "page", "selection", "settings"]
        : ["action", "command", "page", "selection"];
      return url.protocol === root.protocol && url.host === root.host &&
        url.pathname === root.pathname && !url.hash &&
        [...url.searchParams.keys()].every((key) => ["tool", "source"].includes(key)) &&
        url.searchParams.getAll("tool").length === 1 &&
        url.searchParams.get("tool") === "page.markdown" &&
        (sources.length === 1 && allowed.includes(sources[0]) || templates && sources.length === 0);
    } catch (_) {
      return false;
    }
  }

  validTabList(sender) {
    return sender?.id === this.api.runtime.id && Number.isInteger(sender?.tab?.id) &&
      sender.frameId === 0 && sender.url === this.api.runtime.getURL("pages/tab_list.html");
  }

  senderKey(sender) {
    return `${sender.tab?.id ?? "popup"}:${sender.documentId || ""}:${sender.frameId ?? 0}`;
  }

  validAction(sender) {
    return sender?.id === this.api.runtime.id && (sender.frameId == null || sender.frameId === 0) &&
      sender.url?.split(/[?#]/, 1)[0] === this.api.runtime.getURL("pages/action.html");
  }

  async bindAction(sender) {
    if (!this.validAction(sender)) return { ok: false, code: "PERMISSION_DENIED" };
    const [tab] = await this.api.tabs.query({ active: true, currentWindow: true });
    if (!tab) return { ok: false, code: "RESTRICTED_PAGE" };
    try {
      const ref = await this.capture.bind(tab.id, tab);
      for (const [key, entry] of this.actionBindings) {
        if (entry.ref.windowId === ref.windowId || entry.deadline < this.now()) {
          this.forget(this.actionBindings, key);
        }
      }
      this.remember(this.actionBindings, ref.windowId, { ref, key: this.senderKey(sender) });
      return { ok: true };
    } catch (error) {
      return { ok: false, code: codeOf(error) };
    }
  }

  async takeAction(sender, allowPanel = false) {
    const allowed = this.validAction(sender) || allowPanel &&
        !sender?.tab && sender?.id === this.api.runtime.id &&
        (sender.frameId == null || sender.frameId === 0) &&
        sender.url?.split(/[?#]/, 1)[0] === this.api.runtime.getURL("pages/command_center.html");
    if (!allowed) return null;
    const [tab] = await this.api.tabs.query({ active: true, currentWindow: true });
    const binding = tab ? this.actionBindings.get(tab.windowId) : null;
    if (!allowed || !binding || binding.deadline < this.now()) return null;
    if (!allowPanel && binding.key !== this.senderKey(sender)) return null;
    if (tab.id !== binding.ref.tabId) return null;
    this.forget(this.actionBindings, tab.windowId);
    return binding.ref;
  }

  async bindPanel(sender, current, _actionToken, embedded) {
    let ref = null;
    if (embedded && current?.frameId === 0) {
      try {
        ref = await this.capture.bind(current.tab.id, {
          url: current.url,
          windowId: current.tab.windowId,
          incognito: Boolean(current.tab.incognito),
          documentId: current.documentId,
        });
      } catch (_) { /* 来源不可读取时保留普通命令面板。 */ }
    } else ref = await this.takeAction(sender, true);
    if (!ref) return null;
    const token = crypto.randomUUID();
    this.remember(this.panelBindings, token, { ref, key: this.senderKey(sender) });
    return token;
  }

  takePanel(sender, token) {
    const binding = typeof token === "string" ? this.panelBindings.get(token) : null;
    if (!binding || binding.key !== this.senderKey(sender) || binding.deadline < this.now()) {
      return null;
    }
    this.forget(this.panelBindings, token);
    return binding.ref;
  }

  async previewBatch(sender, items, scope) {
    if (!this.validTabList(sender)) return { ok: false, code: "PERMISSION_DENIED" };
    const key = this.senderKey(sender);
    this.forget(this.previews, key);
    if (
      !Array.isArray(items) || !items.length || items.length > 20 ||
      !["page", "article"].includes(scope) ||
      new Set(items.map((item) => item?.tabId)).size !== items.length ||
      items.some((item) =>
        !Number.isInteger(item?.tabId) || typeof item.url !== "string" ||
        typeof item.title !== "string" || !Number.isInteger(item.windowId) ||
        typeof item.incognito !== "boolean" || item.incognito !== Boolean(sender.tab.incognito)
      )
    ) {
      return { ok: false, code: "INVALID_OPTIONS" };
    }
    // 新请求先占用预览，旧请求完成后不能重新覆盖已确认的范围。
    const preview = {
      rows: [],
      scope,
      tabIds: new Set(items.map((item) => item.tabId)),
      pending: true,
      changed: false,
    };
    this.remember(this.previews, key, preview, 120000, 64);
    for (const item of items) {
      let ref = null;
      let code = null;
      try {
        const tab = await this.api.tabs.get(item.tabId);
        if ((tab.title || "") !== item.title) {
          throw Object.assign(new Error(), { code: "SOURCE_CHANGED" });
        }
        ref = await this.capture.bind(item.tabId, item);
      } catch (error) {
        code = codeOf(error);
      }
      if (this.previews.get(key) !== preview) return { ok: false, code: "SOURCE_CHANGED" };
      preview.rows.push({ ref, code, title: item.title, url: item.url, tabId: item.tabId });
    }
    if (preview.changed) {
      this.forget(this.previews, key);
      return { ok: false, code: "SOURCE_CHANGED" };
    }
    preview.pending = false;
    return {
      ok: true,
      items: preview.rows.map(({ tabId, title, url, code }) => ({
        tabId, ...safeBatchMetadata(title, url), code,
      })),
    };
  }

  async startBatch(sender) {
    if (!this.validTabList(sender)) return { ok: false, code: "PERMISSION_DENIED" };
    const key = this.senderKey(sender);
    const preview = this.previews.get(key);
    if (preview?.starting) return { ok: false, code: "SOURCE_CHANGED" };
    const abandon = () => {
      if (this.previews.get(key) === preview) this.forget(this.previews, key);
      return { ok: false, code: "SOURCE_CHANGED" };
    };
    if (
      !preview || preview.pending || preview.changed || preview.deadline < this.now() ||
      preview.rows.some((row) => row.code === "SOURCE_CHANGED")
    ) return abandon();
    // 复核期间保留预览登记，来源变化或新预览都可使旧确认失效。
    preview.starting = true;
    const current = () => this.previews.get(key) === preview && !preview.changed &&
      preview.deadline >= this.now();
    for (const row of preview.rows) {
      if (!row.ref) continue;
      try {
        const tab = await this.capture.verify(row.ref);
        if (!current() || (tab.title || "") !== row.title) return abandon();
      } catch (_) {
        return abandon();
      }
    }
    if (!current()) return abandon();
    this.forget(this.previews, key);
    const items = preview.rows.map((row, itemId) => ({
      itemId,
      generation: 1,
      ref: row.ref,
      code: row.code,
      state: row.code ? "failed" : "pending",
      scope: "page",
      title: safeBatchMetadata(row.title, row.url).title,
      expectedTitle: row.title,
      sourceUrl: row.url,
    }));
    return this.openJob({
      mode: "batch",
      scope: preview.scope,
      items,
      source: "command",
      windowId: sender.tab.windowId,
      incognito: Boolean(sender.tab.incognito),
    });
  }

  async openSingle(
    ref,
    {
      scope = "page",
      selectionText,
      rejectSelection = false,
      source,
      tab,
      failure = "NO_JOB",
      requestId = null,
    } = {},
  ) {
    if (requestId != null) {
      if (typeof requestId !== "string" || !/^[A-Za-z0-9-]{8,128}$/.test(requestId)) {
        return { ok: false, code: "INVALID_OPTIONS" };
      }
      const key = requestId;
      if (this.requests.has(key)) return { ok: false, code: "DUPLICATE_REQUEST" };
      this.remember(this.requests, key, {}, 120000, 256);
    }
    let data = null;
    let code = null;
    if (ref) {
      try {
        data = await this.captureWithDeadline(ref, { scope, selectionText, rejectSelection });
      } catch (error) {
        code = codeOf(error);
      }
    } else code = ERROR_CODES.has(failure) ? failure : "SOURCE_CHANGED";
    return this.openJob({
      mode: "single",
      scope,
      source,
      windowId: tab?.windowId ?? ref?.windowId,
      index: tab?.index,
      incognito: ref?.incognito ?? Boolean(tab?.incognito),
      items: [{
        itemId: 0,
        generation: 1,
        ref,
        scope,
        selectionText: null,
        rejectSelection,
        state: code ? "failed" : "ready",
        code,
        data,
        deadline: this.now() + 60000,
      }],
    });
  }

  async captureWithDeadline(ref, options) {
    let timer;
    let expired = false;
    const work = this.capture.capture(ref, options);
    work.then((result) => {
      if (expired && result?.captureId) this.capture.release(ref, result.captureId).catch(() => {});
    }).catch(() => {});
    try {
      return await Promise.race([
        work,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            expired = true;
            reject(Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" }));
          }, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async openJob({ mode, scope, items, source, windowId, index, incognito }) {
    const job = {
      id: crypto.randomUUID(),
      mode,
      scope,
      items,
      source,
      incognito,
      cancelled: false,
      port: null,
      createdAt: this.now(),
      initializing: true,
    };
    if (mode === "batch") this.initializingJobs.add(job);
    let tab;
    try {
      tab = await this.api.tabs.create({
        url: this.workspaceUrl(source),
        active: true,
        windowId,
        index: index == null ? undefined : index + 1,
      });
    } catch (_) {
      this.initializingJobs.delete(job);
      this.dispose(job);
      return { ok: false, code: "RESTRICTED_PAGE" };
    }
    this.initializingJobs.delete(job);
    if (!Number.isInteger(tab?.id) || Boolean(tab.incognito) !== incognito) {
      this.dispose(job);
      return { ok: false, code: "SOURCE_CHANGED" };
    }
    job.tabId = tab.id;
    this.jobs.set(tab.id, job);
    job.timer = setTimeout(() => {
      if (!job.port) this.dispose(job);
    }, 60000);
    job.timer?.unref?.();
    for (const item of job.items) {
      if (item.state !== "ready") continue;
      try {
        await this.capture.verify(item.ref);
      } catch (_) {
        this.releaseItem(item);
        item.state = "failed";
        item.code = "SOURCE_CHANGED";
      }
      if (item.state === "ready") this.expireItem(job, item);
    }
    job.initializing = false;
    const waiting = this.waiting.get(tab.id);
    if (waiting) this.attach(job, waiting);
    return { ok: true, code: "OK", tabId: tab.id, toolId: "page.markdown" };
  }

  connect(port) {
    if (port.name !== PORT) return false;
    if (!this.validWorkspace(port.sender)) {
      port.disconnect();
      return true;
    }
    const state = { port, sender: port.sender, hello: false, dead: false, timer: null };
    port.onMessage.addListener((message) => this.message(state, message));
    port.onDisconnect.addListener(() => {
      state.dead = true;
      clearTimeout(state.timer);
      if (this.waiting.get(state.sender.tab.id) === state) this.waiting.delete(state.sender.tab.id);
      const job = this.jobs.get(state.sender.tab.id);
      if (job?.port === state) this.dispose(job);
    });
    return true;
  }

  post(state, message) {
    if (!state.dead) {
      try {
        state.port.postMessage(message);
      } catch (_) {
        state.dead = true;
      }
    }
  }

  attach(job, state) {
    const first = this.firstDocuments.get(job.tabId);
    if (
      !state.hello || state.dead || job.port || job.cancelled || job.initializing ||
      first?.changed ||
      first?.documentId && first.documentId !== state.sender.documentId ||
      job.incognito !== Boolean(state.sender.tab.incognito) ||
      state.sender.url !== this.workspaceUrl(job.source)
    ) return;
    clearTimeout(state.timer);
    if (this.waiting.get(job.tabId) === state) this.waiting.delete(job.tabId);
    job.port = state;
    clearTimeout(job.timer);
    state.job = job;
    this.post(state, {
      type: "READY",
      jobId: job.id,
      mode: job.mode,
      scope: job.scope,
      total: job.items.length,
      items: job.items.map(({ itemId, generation, state, code, title }) => ({
        itemId,
        generation,
        state,
        code,
        title,
      })),
    });
  }

  message(state, message) {
    if (!message || typeof message !== "object") return;
    if (message.type === "HELLO") {
      if (
        state.hello || message.version !== 1 || typeof message.instanceId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(message.instanceId)
      ) {
        state.port.disconnect();
        return;
      }
      state.hello = true;
      const tabId = state.sender.tab.id;
      const job = this.jobs.get(tabId);
      if (this.waiting.has(tabId)) {
        state.port.disconnect();
        return;
      }
      this.waiting.set(tabId, state);
      state.timer = setTimeout(() => {
        if (this.waiting.get(tabId) !== state) return;
        this.waiting.delete(tabId);
        this.post(state, { type: "FAILED", code: "NO_JOB", retryable: false });
      }, 3000);
      state.timer?.unref?.();
      if (job) this.attach(job, state);
      return;
    }
    const job = state.job;
    if (!job || job.port !== state || job.cancelled || message.jobId !== job.id) return;
    const item = job.items.find((entry) => entry.itemId === message.itemId);
    if (message.type === "CANCEL") {
      this.dispose(job);
      this.post(state, { type: "DONE", cancelled: true });
      return;
    }
    if (!item || item.generation !== message.generation) return;
    if (message.type === "CLAIM") {
      if (!["pending", "ready", "failed"].includes(item.state)) return;
      // 首次异步等待前占用该代次，重复领取不能清除或取走快照。
      const previous = item.state;
      item.state = "claiming";
      this.claim(job, state, item, previous);
    } else if (message.type === "ACK" && item.state === "delivered") {
      item.state = "complete";
      item.data = null;
      if (item.timer) clearTimeout(item.timer);
      this.post(state, {
        type: "PROGRESS",
        itemId: item.itemId,
        generation: item.generation,
        completed: job.items.filter((entry) => ["complete", "failed"].includes(entry.state)).length,
        total: job.items.length,
      });
      this.maybeDone(job, state);
    } else if (message.type === "RETRY" && item.state === "failed") {
      if (!retryable(item)) {
        this.post(state, {
          type: "FAILED",
          itemId: item.itemId,
          generation: item.generation,
          code: item.scope === "selection" ? "SELECTION_LOST" : item.code || "SOURCE_CHANGED",
          retryable: false,
        });
      } else {
        item.generation++;
        item.code = null;
        item.reported = false;
        clearTimeout(item.timer);
        item.deadline = null;
        item.state = "pending";
        this.post(state, { type: "ITEM_READY", itemId: item.itemId, generation: item.generation });
      }
    } else if (message.type === "IMAGES") this.image(job, state, item, message);
    else if (message.type === "PREVIEW_RULES") this.previewRules(job, state, item, message);
    else if (message.type === "FOCUS_SOURCE") this.focus(job, state, item, message);
  }

  async claim(job, state, item, previous) {
    const generation = item.generation;
    const ref = item.ref;
    try {
      if (previous === "failed") throw Object.assign(new Error(item.code), { code: item.code });
      if (item.deadline && item.deadline < this.now()) {
        throw Object.assign(new Error(), { code: "JOB_EXPIRED" });
      }
      if (previous === "pending") {
        const before = await this.capture.verify(ref);
        // 等待来源复核时可能已经失效，不能再发起正文读取。
        if (
          job.cancelled || state.dead || item.generation !== generation || item.state !== "claiming"
        ) return;
        if (
          job.mode === "batch" && (before.title || "") !== (item.expectedTitle ?? item.title ?? "")
        ) {
          throw Object.assign(new Error("SOURCE_CHANGED"), { code: "SOURCE_CHANGED" });
        }
        const result = await this.captureWithDeadline(ref, {
          scope: item.scope,
          selectionText: item.selectionText,
          rejectSelection: item.rejectSelection,
        });
        if (
          job.cancelled || state.dead || item.generation !== generation || item.state !== "claiming"
        ) {
          if (result.captureId) this.capture.release(ref, result.captureId).catch(() => {});
          return;
        }
        item.data = result;
        item.deadline = this.now() + 60000;
        this.expireItem(job, item);
      }
      const current = await this.capture.verify(item.ref);
      if (
        job.mode === "batch" && (current.title || "") !== (item.expectedTitle ?? item.title ?? "")
      ) {
        throw Object.assign(new Error("SOURCE_CHANGED"), { code: "SOURCE_CHANGED" });
      }
      if (
        job.cancelled || state.dead || item.generation !== generation || item.state !== "claiming"
      ) return;
      if (item.deadline < this.now()) throw Object.assign(new Error(), { code: "JOB_EXPIRED" });
      item.captureId = item.data.captureId;
      item.readerMarker = item.data.readerMarker;
      item.imageIds = new Set(
        item.data.snapshot.assets.filter((entry) => entry.kind === "image").map((entry) =>
          entry.id
        ),
      );
      item.state = "delivered";
      this.post(state, {
        type: "SNAPSHOT",
        jobId: job.id,
        itemId: item.itemId,
        generation,
        snapshot: job.mode === "batch"
          ? safeBatchSnapshot(item.data.snapshot, item.sourceUrl || ref.url)
          : item.data.snapshot,
        targets: item.data.targets,
        template: item.data.template,
        capturedRules: item.data.capturedRules,
      });
    } catch (error) {
      if (
        job.cancelled || state.dead || item.generation !== generation || item.state !== "claiming"
      ) return;
      this.releaseItem(item);
      clearTimeout(item.timer);
      item.state = "failed";
      item.code = codeOf(error);
      item.reported = true;
      this.post(state, {
        type: "FAILED",
        itemId: item.itemId,
        generation,
        code: item.code,
        retryable: retryable(item),
      });
      this.maybeDone(job, state);
    }
  }

  maybeDone(job, state) {
    if (
      job.items.every((item) =>
        item.state === "complete" || item.state === "failed" && item.reported
      )
    ) {
      this.post(state, {
        type: "DONE",
        total: job.items.length,
        completed: job.items.filter((item) => item.state === "complete").length,
      });
    }
  }

  async image(job, state, item, message) {
    const id = message.assetId;
    const requestId = message.requestId;
    if (typeof requestId !== "string") return;
    if (
      item.state !== "complete" || !item.captureId || !item.readerMarker ||
      !item.imageIds?.has(id)
    ) {
      const sourceChanged = item.code === "SOURCE_CHANGED" ||
        ["delivered", "complete"].includes(item.state) && !item.captureId;
      this.post(state, {
        type: "IMAGE",
        itemId: item.itemId,
        generation: item.generation,
        requestId,
        code: sourceChanged ? "SOURCE_CHANGED" : "IMAGE_UNAVAILABLE",
      });
      return;
    }
    const generation = item.generation;
    const captureId = item.captureId;
    try {
      const data = await this.capture.image(item.ref, captureId, id, item.readerMarker);
      if (job.cancelled || state.dead || item.generation !== generation) return;
      if (item.captureId !== captureId) {
        throw Object.assign(new Error("SOURCE_CHANGED"), { code: "SOURCE_CHANGED" });
      }
      this.post(state, { type: "IMAGE", itemId: item.itemId, generation, requestId, data });
    } catch (error) {
      if (!job.cancelled && !state.dead) {
        this.post(state, {
          type: "IMAGE",
          itemId: item.itemId,
          generation,
          requestId,
          code: item.captureId === captureId ? codeOf(error) : "SOURCE_CHANGED",
        });
      }
    }
  }

  async previewRules(job, state, item, message) {
    const requestId = message.requestId;
    if (typeof requestId !== "string") return;
    if (
      job.mode !== "single" || item.scope !== "page" || item.state !== "complete" ||
      !item.ref || !item.captureId || !item.readerMarker || item.previewing
    ) {
      this.post(state, { type: "RULE_PREVIEW", requestId, code: "PERMISSION_DENIED" });
      return;
    }
    item.previewing = true;
    const generation = item.generation;
    const captureId = item.captureId;
    try {
      const data = await this.capture.previewRules(item.ref, captureId, item.readerMarker, {
        rules: message.rules,
        excludeRuleIds: message.excludeRuleIds,
      });
      if (item.captureId !== captureId) {
        throw Object.assign(new Error("SOURCE_CHANGED"), { code: "SOURCE_CHANGED" });
      }
      if (
        !job.cancelled && !state.dead && item.generation === generation && item.state === "complete"
      ) {
        this.post(state, { type: "RULE_PREVIEW", requestId, data });
      }
    } catch (error) {
      if (!job.cancelled && !state.dead) {
        this.post(state, { type: "RULE_PREVIEW", requestId, code: codeOf(error) });
      }
    } finally {
      item.previewing = false;
    }
  }

  async focus(job, state, item, message) {
    try {
      const tab = await this.capture.verify(item.ref);
      if (job.cancelled || state.dead) return;
      await this.api.windows.update(tab.windowId, { focused: true });
      await this.api.tabs.update(tab.id, { active: true });
      this.post(state, { type: "FOCUSED", requestId: message.requestId });
    } catch (error) {
      this.post(state, { type: "FOCUSED", requestId: message.requestId, code: codeOf(error) });
    }
  }

  dispose(job) {
    job.cancelled = true;
    clearTimeout(job.timer);
    for (const item of job.items) {
      clearTimeout(item.timer);
      this.releaseItem(item);
      item.ref = null;
    }
    if (job.port) job.port.job = null;
    job.port = null;
    if (this.jobs.get(job.tabId) === job) this.jobs.delete(job.tabId);
  }

  releaseItem(item) {
    const captureId = item.captureId || item.data?.captureId;
    if (captureId && item.ref) this.capture.release(item.ref, captureId).catch(() => {});
    item.data = null;
    item.captureId = null;
    item.readerMarker = null;
    item.imageIds = null;
  }

  expireItem(job, item) {
    clearTimeout(item.timer);
    const generation = item.generation;
    item.timer = setTimeout(() => {
      if (
        job.cancelled || item.generation !== generation ||
        !["ready", "claiming", "delivered"].includes(item.state)
      ) return;
      this.releaseItem(item);
      item.state = "failed";
      item.code = "JOB_EXPIRED";
      if (job.port) {
        item.reported = true;
        this.post(job.port, {
          type: "FAILED",
          itemId: item.itemId,
          generation,
          code: item.code,
          retryable: retryable(item),
        });
        this.maybeDone(job, job.port);
      }
    }, Math.max(0, item.deadline - this.now()));
    item.timer?.unref?.();
  }
}

export const MARKDOWN_PORT = PORT;
