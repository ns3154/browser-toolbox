// SPDX-License-Identifier: GPL-3.0-or-later
import { runImageTask } from "../../../pages/tools/studio/shared/image/budget.js";
import {
  forget,
  fromPage,
  lifetime,
  remember,
  scopes,
  SourceAuthority,
  uid,
} from "./tool_page_source_authority.js";
import {
  base64,
  check,
  CHUNK,
  dimensions,
  encode,
  error,
  frame,
  MAX_JSON,
  MAX_PNG,
  parse,
  Parts,
  PORT,
  record,
  snapshotDigest,
} from "../../../pages/tools/studio/shared/page/wire.js";
import { captureScreen } from "./tool_page_source_capture.js";
import { ExportBridge } from "./tool_page_source_export.js";
import { indexSnapshot, selectScope } from "../../../pages/tools/markdown/scope.js";
import * as actions from "./page_actions.js";

const actionNames = {
  "link.extract": "Links",
  "url.parse": "Url",
  "page.read": "Reader",
  "page.outline": "Outline",
  "page.capture": "Capture",
  "color.pick": "Color",
  "table.compare": "PullTable",
  "image.compress": "PullImage",
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const keyOf = (sender) => sender.tab.id + ":" + sender.documentId;
// 独立核对来源与范围，禁止把内容端的任意字段、权限或定位句柄转发到工具页。
export function readingInfo(result, scope, url) {
  const { snapshot, reading, chapterUrl, chapterTitle, blockId } = result;
  const contract = globalThis.BrowserToolboxMarkdownContract;
  const chapter = scope === "outline", page = scope === "page";
  check(
    (chapter || page || scope === "selection") && result.scope === (chapter ? "chapter" : scope),
  );
  const index = indexSnapshot(snapshot);
  check(
    snapshot.scope === (page ? "page" : "selection") &&
      snapshot.assets.every((a) => a.access === "blocked") &&
      (!snapshot.source || snapshot.source === url),
  );
  check(
    typeof result.complete === "boolean" && typeof result.fullPage === "boolean" &&
      (!result.fullPage || page && result.complete),
  );
  const first = snapshot.blocks[0];
  check(
    chapter
      ? first?.kind === "heading" && blockId === first.id &&
        !snapshot.blocks.slice(1).some((b) => b.kind === "heading" && b.level <= first.level)
      : blockId === undefined,
  );
  const text = (value, max = 256) => {
    check(
      typeof value === "string" && value.length <= max && value.trim() === value && value.length,
    );
    let decoded = value;
    try {
      for (let i = 0; i < 2 && /%[a-f\d]{2}/i.test(decoded); i++) {
        decoded = decodeURIComponent(decoded);
      }
    } catch {
      throw error("INVALID_OPTIONS");
    }
    check(
      !/(?:token|secret|password|passwd|authorization|api[-_ ]?key|bearer|credential|session|signature|密码|密钥|令牌|[a-z0-9_-]{32,}|[?&=@\p{Cc}\u202a-\u202e\u2066-\u2069]|:\/\/)/iu
        .test(decoded),
    );
    for (const value of new URL(url).searchParams.values()) {
      check(value.length < 3 || !decoded.includes(value));
    }
    return value;
  };
  const info = { scope: result.scope, complete: result.complete && !snapshot.warnings.length };
  if (page && snapshot.title !== undefined) text(snapshot.title, 4096);
  if (page) info.complete &&= !selectScope(snapshot, index, { kind: "article" }).warnings.length;
  if (reading !== undefined) {
    check(
      (page || chapter) && record(reading, ["author", "date", "folded", "anchors"]) &&
        encode(reading).length <= 73728,
    );
    const clean = info.reading = {};
    for (const key of ["author", "date"]) {
      if (Object.hasOwn(reading, key)) {
        check(page);
        clean[key] = text(reading[key]);
      }
    }
    if (Object.hasOwn(reading, "folded")) {
      check(typeof reading.folded === "boolean");
      clean.folded = reading.folded;
      if (clean.folded) info.complete = false;
    }
    if (reading.anchors !== undefined) {
      const anchors = reading.anchors;
      check(
        anchors && typeof anchors === "object" && !Array.isArray(anchors) &&
          contract.publicUrl(url),
      );
      clean.anchors = {};
      const seen = new Set();
      for (const [key, href] of Object.entries(anchors)) {
        const block = index.byId.get(Number(key));
        check(
          block?.kind === "heading" && String(block.id) === key && block.run?.some((p) =>
            p.text.trim()
          ) &&
            contract.publicUrl(href) && href.split("#")[0] === url.split("#")[0] && !seen.has(href),
        );
        const hash = new URL(href).hash;
        let fragment;
        try {
          fragment = decodeURIComponent(hash.slice(1));
        } catch {
          throw error("INVALID_OPTIONS");
        }
        check(
          hash === "#" + encodeURIComponent(text(fragment)) && href === url.split("#")[0] + hash,
        );
        seen.add(href);
        clean.anchors[key] = href;
      }
    }
  }
  if (chapterUrl !== undefined || chapterTitle !== undefined) {
    check(chapter && chapterUrl && chapterUrl === info.reading?.anchors?.[blockId]);
    info.chapterUrl = chapterUrl;
    if (chapterTitle !== undefined) info.chapterTitle = text(chapterTitle, 4096);
  }
  info.fullPage = page && info.complete && result.fullPage;
  return info;
}
function send(port, message) {
  port.postMessage(frame(message));
}
function ack(port, seq, signal) {
  return new Promise((resolve, reject) => {
    const end = (e) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      port.onMessage.removeListener(receive);
      if (e) reject(e);
      else resolve();
    };
    const receive = (m) =>
      end(m?.type === "ack" && m.seq === seq ? null : error("INVALID_OPTIONS"));
    const abort = () => end(error("CANCELLED"));
    const timer = setTimeout(() => end(error("TIMEOUT")), 8000);
    port.onMessage.addListener(receive);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
async function output(port, value, signal, deferEnd = false) {
  const png = value?.bytes instanceof Uint8Array;
  const bytes = png ? value.bytes : encode(value);
  check(bytes.length <= (png ? MAX_PNG : MAX_JSON), "LIMIT_EXCEEDED");
  const total = Math.ceil(bytes.length / CHUNK);
  send(port, { type: "begin", size: bytes.length, total, png, meta: png ? value.meta : undefined });
  for (let seq = 0; seq < total; seq++) {
    signal.throwIfAborted();
    send(port, {
      type: "chunk",
      seq,
      data: base64(bytes.subarray(seq * CHUNK, (seq + 1) * CHUNK)),
    });
    await ack(port, seq, signal);
  }
  await value?.finalize?.();
  if (!deferEnd) send(port, { type: "end" });
}

// 只有原页确认后才排队。等待期间仍响应原页停止，拿到锁后由逐帧检查接管。
async function authorizedCapture(job, options) {
  let waiting = true, timer;
  const poll = async () => {
    try {
      check((await options.call("status")).authorized === true, "CANCELLED");
      if (waiting) timer = setTimeout(poll, 220);
    } catch (e) {
      if (waiting) job.abort(e?.code || "SOURCE_CHANGED");
    }
  };
  timer = setTimeout(poll, 220);
  try {
    return await runImageTask(async () => {
      waiting = false;
      clearTimeout(timer);
      check((await options.call("status")).authorized === true, "CANCELLED");
      const result = await captureScreen(options);
      await options.verify();
      if (result.meta.code !== "SOURCE_CHANGED") {
        check((await options.call("status")).authorized === true, "CANCELLED");
      }
      return result;
    }, { signal: job.signal });
  } catch (e) {
    job.check();
    if (waiting) throw error("IMAGE_LOCK_UNAVAILABLE");
    throw e;
  } finally {
    waiting = false;
    clearTimeout(timer);
  }
}

export class ToolPageSource extends SourceAuthority {
  constructor(params) {
    super(params);
    this.candidates = new Map();
    this.readings = new Map();
    this.resumes = new Map();
    this.exports = new ExportBridge(this);
    this.api.permissions?.onRemoved?.addListener(() => {
      for (const map of [this.candidates, this.readings, this.resumes, this.incoming]) {
        for (const key of map.keys()) forget(map, key);
      }
    });
  }
  grantExport(action, ref) {
    return this.exports.grant(action, ref);
  }
  connect(port) {
    if (port.name !== PORT) return;
    const c = new AbortController();
    const close = () => {
      if (c.signal.aborted) return;
      clearTimeout(timeout);
      c.abort();
      port.disconnect();
    };
    const timeout = setTimeout(close, lifetime);
    port.onDisconnect.addListener(() => {
      clearTimeout(timeout);
      c.abort();
    });
    const start = async (m) => {
      port.onMessage.removeListener(start);
      if (c.signal.aborted) return;
      try {
        frame(m);
        if (m.op === "register") return await this.exports.register(port, m, c.signal, close);
        check(
          record(m, [
            "toolId",
            "op",
            "sourceId",
            "scope",
            "resumeId",
            "blockId",
            "assetId",
            "digest",
          ]),
        );
        const value = await this.handle(
          port.sender,
          m,
          c.signal,
          (value) => send(port, { type: "progress", value }),
          (data, signal = c.signal) => output(port, data, signal, true),
          () => send(port, { type: "end" }),
        );
        c.signal.throwIfAborted();
        if (m.op === "receive" && value === undefined) return;
        if (m.op === "pull") send(port, { type: "end" });
        else await output(port, value, c.signal);
      } catch (e) {
        if (!c.signal.aborted) {
          send(port, {
            type: "error",
            code: typeof e?.code === "string" ? e.code : "SOURCE_CHANGED",
          });
          if (m?.op === "register") close();
        }
      }
    };
    port.onMessage.addListener(start);
    c.signal.addEventListener("abort", () => port.onMessage.removeListener(start), { once: true });
  }
  async list(sender, toolId, owner) {
    const tabs = await this.api.tabs.query({ windowId: owner.windowId });
    const launch = this.launches.get(owner.id);
    const results = [];
    for (const tab of tabs) {
      if (results.length >= 64) break;
      try {
        const item = await this.candidate(tab, owner.windowId);
        const grant = fromPage[toolId] ? this.exports.find(fromPage[toolId], item) : null;
        if (fromPage[toolId] && !grant) continue;
        const preferred = launch?.toolId === toolId && launch.expires > Date.now() &&
          launch.ref.tabId === tab.id && launch.ref.documentId === item.documentId;
        const sourceId = uid();
        const ref = preferred ? launch.ref : item.documentId ? item : await this.bind(item);
        remember(this.candidates, sourceId, { owner: keyOf(sender), ref, toolId, grant });
        results.push({
          sourceId,
          title: (tab.title || "").slice(0, 512),
          url: tab.url,
          preferred: !!preferred,
        });
      } catch { /* 当前不可用的来源不进入选择器。 */ }
    }
    await this.owner(sender, toolId);
    check(!fromPage[toolId] || results.length, "NO_EXTRACTION");
    return results.sort((a, b) => Number(b.preferred) - Number(a.preferred));
  }
  async invoke(ref, op, data) {
    const result = await this.capture.execute(ref, {
      func: (op, data) => globalThis.BrowserToolboxPageSourceSession?.(op, data),
      args: [op, data],
    });
    check(result?.ok, result?.code || "SOURCE_CHANGED");
    return result.value;
  }
  async handle(sender, m, signal, progress, stage, finish) {
    const { op, toolId, sourceId, resumeId, blockId, assetId } = m;
    if (op === "receive") {
      check(Object.hasOwn(fromPage, toolId));
      return await this.exports.receive(sender, toolId, signal, stage, finish);
    }
    const owner = await this.owner(sender, toolId);
    if (op === "list") return await this.list(sender, toolId, owner);
    const reading = ["attach", "image", "locate"].includes(op);
    const entry = (reading ? this.readings : this.candidates).get(sourceId);
    check(
      entry && entry.owner === keyOf(sender) && entry.expires > Date.now() &&
        (entry.toolId === toolId || entry.scope === "chapter" && toolId === "page.read"),
      "TRANSFER_EXPIRED",
    );
    const scope = op === "pull" ? fromPage[toolId] : m.scope;
    const screen = op === "request" && ["visible", "region", "full"].includes(scope);
    const reselect = op === "reselect";
    if (reselect) {
      check(
        toolId === "link.extract" && entry.toolId === toolId &&
          record(m, ["toolId", "op", "sourceId"]),
      );
    } else if (reading) {
      check(["page.read", "page.outline"].includes(toolId));
      if (op === "attach") {
        check(entry.scope === "chapter" && entry.digest === m.digest, "SOURCE_CHANGED");
      }
    } else {
      check(op === (fromPage[toolId] ? "pull" : "request") && scopes[toolId].includes(scope));
    }
    const ref = entry.ref.marker ? entry.ref : await this.bind(entry.ref);
    check(ref.windowId === owner.windowId, "SOURCE_CHANGED");
    const job = this.job(owner, ref, owner.id);
    const key = reading ? entry.key : uid();
    const abort = () => job.abort("CANCELLED");
    signal.addEventListener("abort", abort, { once: true });
    let retain = reading, started = false, stay = false;
    const verify = async () => {
      job.check();
      signal.throwIfAborted();
      const settings = await this.verifyPage(ref, job.active === ref.tabId);
      await this.owner(sender, toolId, job.active === owner.id);
      job.check();
      if (screen) {
        // 本扩展没有 activeTab。单站点可注入不等于可以截取窗口。
        let permitted = false;
        try {
          permitted = await this.api.permissions?.contains?.({ origins: ["<all_urls>"] });
        } catch { /* 无法核实权限时停止。 */ }
        job.check();
        check(permitted === true, "RESTRICTED_PAGE");
      }
      if (reselect || screen) {
        signal.throwIfAborted();
        check(
          entry.expires > Date.now() && this.candidates.get(sourceId) === entry,
          "TRANSFER_EXPIRED",
        );
      }
      if (reading) {
        check(
          entry.expires > Date.now() && this.readings.get(sourceId) === entry,
          "TRANSFER_EXPIRED",
        );
      }
      return settings;
    };
    const stop = () => {
      const grant = this.grants.get(entry.grant);
      this.exports.release(grant, job);
      if (started && !retain) this.invoke(ref, "close", { key }).catch(() => {});
    };
    job.signal.addEventListener("abort", stop, { once: true });
    const call = async (op, data = {}) => {
      await verify();
      const result = await this.invoke(ref, op, { ...data, key });
      await verify();
      return result;
    };
    const collect = async (size, limit) => {
      const parts = new Parts(size, Math.ceil(size / CHUNK), limit);
      for (let seq = 0; seq < parts.total; seq++) {
        parts.add({ seq, data: await call("part", { seq }) });
      }
      await call("clear");
      return parts.finish();
    };
    const activate = async (id) => {
      await verify();
      job.active = id;
      await this.api.tabs.update(id, { active: true });
      await verify();
    };
    try {
      await verify();
      // 重选只切回已核验文档。消耗短期候选，不启动读取会话，后续必须重新选页确认。
      if (reselect) {
        await activate(ref.tabId);
        check(forget(this.candidates, sourceId) === entry, "TRANSFER_EXPIRED");
        stay = true;
        return { focused: true };
      }
      if (op === "attach") return entry.info;
      if (op === "image") {
        check(Number.isSafeInteger(assetId) && entry.assets.has(assetId), "IMAGE_UNAVAILABLE");
        const { size } = await call("image", { assetId });
        const bytes = await collect(size, 4194304);
        const { width, height } = dimensions(bytes);
        check(width * height <= 4000000, "LIMIT_EXCEEDED");
        return { bytes, finalize: verify };
      }
      if (op === "pull") {
        const grant = this.exports.get(entry.grant);
        check(!grant.reserved && !grant.job && !grant.pull, "BUSY");
        check(
          grant.ready && grant.port && forget(this.candidates, sourceId) === entry,
          "TRANSFER_EXPIRED",
        );
        grant.reserved = job;
        grant.permit = null;
        grant.port.postMessage({ type: "route", route: ++grant.route, key });
        job.confirmed = async () => started && (await call("status")).authorized === true;
      }
      if (op === "locate") check(blockId == null || entry.blocks?.has(blockId));
      await activate(ref.tabId);
      if (op === "locate") {
        const value = await call("locate", { blockId: blockId ?? null });
        stay = true;
        return value;
      }
      const resume = resumeId ? forget(this.resumes, resumeId) : null;
      check(
        !resumeId ||
          scope === "full" && resume?.sourceId === sourceId && entry.ref === resume.ref,
        "SOURCE_CHANGED",
      );
      const files = [
        "content_scripts/browser_toolbox/page_actions/tool_page_source_read.js",
        "content_scripts/browser_toolbox/page_actions/tool_page_source_session.js",
      ];
      if (screen) {
        files.push("content_scripts/browser_toolbox/page_actions/tool_page_source_screen.js");
      }
      if (toolId === "page.read" || scope === "outline") {
        files.unshift(
          "lib/browser_toolbox/tools/markdown_contract.js",
          "content_scripts/browser_toolbox/markdown/markdown_reader.js",
        );
        if (scope === "outline") {
          files.push("content_scripts/browser_toolbox/page_actions/studio_outline.js");
        }
      }
      if (screen) {
        check(typeof this.api.tabs.captureVisibleTab === "function", "RESTRICTED_PAGE");
      }
      await this.capture.execute(ref, { files });
      const settings = await verify();
      const texts = (prefix) =>
        globalThis.BrowserToolboxI18n.pageMessages(prefix, settings.language);
      const until = Date.now() + lifetime;
      started = true;
      await call("begin", {
        scope,
        previous: resume?.key || null,
        url: ref.url,
        until,
        theme: settings.theme || "auto",
        action: actionNames[toolId] || "Open",
        messages: texts("studioPageSource"),
        outline: scope === "outline" ? texts("studio17") : null,
      });
      const wait = async (field) => {
        while (!(await call("status"))[field]) await pause(220);
      };
      await wait("authorized");
      if (scope === "url") return { url: ref.url };
      if (op === "pull") {
        const value = await this.exports.pull(entry.grant, job, verify, stage);
        // 分片仍是暂存。返回原工作台并再次核验两端后，才允许向目标发结束帧。
        await this.invoke(ref, "close", { key });
        started = false;
        await activate(owner.id);
        this.exports.get(entry.grant);
        return value;
      }
      if (toolId.startsWith("page:")) {
        const result = await actions.openConfirmedPageAction(scope, {
          ref,
          capture: this.capture,
          repository: this.repository,
          verify,
          grantExport: (a, r) => this.grantExport(a, r),
        });
        check(result?.ok, result?.code || "SOURCE_CHANGED");
        await verify();
        stay = true;
        return { ok: true };
      }
      if (screen) {
        const result = await authorizedCapture(job, {
          api: this.api,
          ref,
          scope,
          call,
          verify,
          progress,
          resume,
        });
        result.meta.sourceId = sourceId;
        if (result.boundary) {
          try {
            await call("checkpoint");
          } catch (e) {
            job.check();
            if (e?.code !== "SOURCE_CHANGED") throw e;
            result.meta.code = "SOURCE_CHANGED";
            return result;
          }
          const id = result.meta.resumeId = uid();
          entry.ref = ref;
          remember(this.candidates, sourceId, entry);
          remember(this.resumes, id, { ...result.boundary, ref, sourceId, key });
        }
        return result;
      }
      if (scope === "outline") {
        await call("outline");
        await wait("chapter");
      }
      const { size } = await call("read");
      const result = parse(await collect(size, MAX_JSON));
      if (toolId === "link.extract") return result;
      const { snapshot } = result;
      const info = { ...readingInfo(result, scope, ref.url), sourceId: uid(), expiresAt: until };
      const digest = await snapshotDigest(snapshot);
      await call("retain");
      remember(this.readings, info.sourceId, {
        owner: keyOf(sender),
        toolId,
        ref,
        key,
        digest,
        info,
        scope: info.scope,
        blocks: new Set(snapshot.blocks.map((b) => b.id)),
        assets: new Set(snapshot.assets.filter((a) => a.kind === "image").map((a) => a.id)),
      }).expires = until;
      retain = true;
      return {
        snapshot,
        ...info,
        ...(result.blockId ? { blockId: result.blockId } : {}),
      };
    } finally {
      const grant = this.grants.get(entry.grant);
      this.exports.release(grant, job);
      if (started && !retain) await this.invoke(ref, "close", { key }).catch(() => {});
      if (
        !stay && job.active === ref.tabId &&
        !["SOURCE_CHANGED", "RESTRICTED_PAGE"].includes(job.signal.reason?.code)
      ) {
        try {
          await this.verifyPage(ref);
          await this.owner(sender, toolId, false);
          if (!["SOURCE_CHANGED", "RESTRICTED_PAGE"].includes(job.signal.reason?.code)) {
            job.active = owner.id;
            await this.api.tabs.update(owner.id, { active: true });
          }
        } catch { /* 已切走时不得抢回焦点。 */ }
      }
      job.signal.removeEventListener("abort", stop);
      signal.removeEventListener("abort", abort);
      job.close();
    }
  }
}
