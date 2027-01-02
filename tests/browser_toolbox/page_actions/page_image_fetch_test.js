// SPDX-License-Identifier: GPL-3.0-or-later
// 验证「提取图片」跨源受控拉取服务的 URL 校验、魔数识别、授权绑定、重定向防护与网络审计白名单。
import assert from "node:assert/strict";
import {
  inspectPageImageUrl,
  PAGE_IMAGE_FETCH_LIMITS,
  PageImageFetchService,
  validateImageBytes,
} from "../../../background_scripts/browser_toolbox/page_actions/page_image_fetch.js";
import { auditNetworkLines } from "../../../scripts/release/audit_network_usage.js";

function makeEvent() {
  const listeners = [];
  return {
    addListener(fn) {
      listeners.push(fn);
    },
    emit(...args) {
      for (const fn of listeners) fn(...args);
    },
  };
}

function makeBytes(prefix, totalLength) {
  const out = new Uint8Array(totalLength);
  out.set(prefix, 0);
  return out;
}

const PNG_BYTES = (() => {
  const out = new Uint8Array(40);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  out.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  return out;
})();
const JPEG_BYTES = makeBytes([0xff, 0xd8, 0xff, 0xe0], 16);
const GIF87_BYTES = makeBytes([0x47, 0x49, 0x46, 0x38, 0x37, 0x61], 16);
const GIF89_BYTES = makeBytes([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 16);
const WEBP_BYTES = (() => {
  const out = new Uint8Array(24);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  out.set([0x57, 0x45, 0x42, 0x50], 8);
  return out;
})();
const AVIF_BYTES = (brand = "avif") => {
  const out = new Uint8Array(28);
  out.set([0x66, 0x74, 0x79, 0x70], 4);
  for (let i = 0; i < 4; i++) out[8 + i] = brand.charCodeAt(i);
  return out;
};
const BMP_BYTES = makeBytes([0x42, 0x4d], 28);
const ICO_BYTES = makeBytes([0x00, 0x00, 0x01, 0x00], 24);

function createHarness({
  permittedOrigins = ["https://cdn.photos.org"],
  tabOverrides = {},
  settingsOverrides = {},
  sessionOverrides = {},
  paused = false,
} = {}) {
  const events = {
    onRemoved: makeEvent(),
    onDetached: makeEvent(),
    onReplaced: makeEvent(),
    onUpdated: makeEvent(),
    onBeforeNavigate: makeEvent(),
    onPermissionRemoved: makeEvent(),
  };
  const allowedOrigins = new Set(permittedOrigins.map((origin) => `${origin}/*`));
  let currentTime = 1_000_000;
  const tab = {
    id: 7,
    windowId: 3,
    incognito: false,
    active: true,
    hidden: false,
    discarded: false,
    frozen: false,
    pendingUrl: "",
    url: "https://site.org/article",
    ...tabOverrides,
  };
  const api = {
    runtime: { id: "ext-test-id" },
    tabs: {
      onRemoved: events.onRemoved,
      onDetached: events.onDetached,
      onReplaced: events.onReplaced,
      onUpdated: events.onUpdated,
      get(tabId) {
        if (tabId !== tab.id) return Promise.reject(new Error("No tab"));
        return Promise.resolve({ ...tab });
      },
    },
    webNavigation: {
      onBeforeNavigate: events.onBeforeNavigate,
    },
    permissions: {
      onRemoved: events.onPermissionRemoved,
      contains({ origins = [] }) {
        return Promise.resolve(origins.every((origin) => allowedOrigins.has(origin)));
      },
    },
  };
  const repository = {
    sessionOverrides,
    async ensureLoaded() {},
    getEffectiveSettings() {
      return {
        tools: { enabled: true },
        effectiveModules: { enabled: true },
        ...settingsOverrides,
      };
    },
  };
  const service = new PageImageFetchService({
    api,
    repository,
    isPaused: () => paused,
    now: () => currentTime,
  });
  const ref = {
    tabId: tab.id,
    windowId: tab.windowId,
    documentId: "doc-123",
    url: tab.url,
  };
  const sender = {
    id: "ext-test-id",
    frameId: 0,
    documentId: "doc-123",
    documentLifecycle: "active",
    url: tab.url,
    tab: { id: tab.id, windowId: tab.windowId, incognito: false },
  };
  return {
    service,
    events,
    tab,
    ref,
    sender,
    allowedOrigins,
    advanceTime(ms) {
      currentTime += ms;
    },
  };
}

async function withMockFetch(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

Deno.test("inspectPageImageUrl 允许公开 HTTPS 并保留查询串、去除 hash", () => {
  const info = inspectPageImageUrl(
    "https://cdn.photos.org/a/b.png?w=800&sig=AbC%2B123#fragment",
  );
  assert.deepEqual(info, {
    host: "cdn.photos.org",
    origin: "https://cdn.photos.org",
    requestUrl: "https://cdn.photos.org/a/b.png?w=800&sig=AbC%2B123",
  });
});

Deno.test("inspectPageImageUrl 拒绝非 HTTPS、凭据、端口、IP 与私网/测试后缀", () => {
  const rejected = [
    "",
    null,
    "http://cdn.photos.org/a.png",
    "data:image/png;base64,AAAA",
    "https://user:pass@cdn.photos.org/a.png",
    "https://cdn.photos.org:8443/a.png",
    "https://cdn.photos.org/a.png\n",
    "https://cdn.photos.org/a\\b.png",
    "https://cdn.photos.org/a b.png",
    "https://127.0.0.1/a.png",
    "https://192.168.1.10/a.png",
    "https://127.1/a.png",
    "https://[::1]/a.png",
    "https://localhost/a.png",
    "https://api.localhost/a.png",
    "https://printer.local/a.png",
    "https://img.internal/a.png",
    "https://nas.lan/a.png",
    "https://box.home/a.png",
    "https://box.home.arpa/a.png",
    "https://srv.localdomain/a.png",
    "https://assets.corp/a.png",
    "https://docs.intranet/a.png",
    "https://cdn.test/a.png",
    "https://cdn.invalid/a.png",
    "https://cdn.example/a.png",
    "https://singlelabel/a.png",
    "https://cdn.photos.org./a.png",
    `https://cdn.photos.org/${"a".repeat(8200)}`,
  ];
  for (const url of rejected) {
    assert.equal(inspectPageImageUrl(url), null, `应拒绝: ${String(url)}`);
  }
});

Deno.test("validateImageBytes 识别所有受支持位图魔数并拒绝非位图类型", () => {
  assert.deepEqual(validateImageBytes(PNG_BYTES, "image/png"), {
    mime: "image/png",
    ext: "png",
  });
  assert.deepEqual(validateImageBytes(JPEG_BYTES, "application/octet-stream"), {
    mime: "image/jpeg",
    ext: "jpg",
  });
  assert.deepEqual(validateImageBytes(GIF87_BYTES, "image/gif"), {
    mime: "image/gif",
    ext: "gif",
  });
  assert.deepEqual(validateImageBytes(GIF89_BYTES, "image/gif"), {
    mime: "image/gif",
    ext: "gif",
  });
  assert.deepEqual(validateImageBytes(WEBP_BYTES, "image/webp"), {
    mime: "image/webp",
    ext: "webp",
  });
  for (const brand of ["avif", "avis", "mif1"]) {
    assert.deepEqual(validateImageBytes(AVIF_BYTES(brand), "image/avif"), {
      mime: "image/avif",
      ext: "avif",
    });
  }
  assert.deepEqual(validateImageBytes(BMP_BYTES, "image/bmp"), {
    mime: "image/bmp",
    ext: "bmp",
  });
  assert.deepEqual(validateImageBytes(ICO_BYTES, "image/x-icon"), {
    mime: "image/x-icon",
    ext: "ico",
  });

  // 非位图声明类型即使内容含 PNG 魔数也必须拒绝。
  for (
    const badType of [
      "text/html",
      "text/html; charset=utf-8",
      "application/xhtml+xml",
      "image/svg+xml",
      "text/javascript",
      "application/javascript",
      "text/plain",
      "application/json",
    ]
  ) {
    assert.equal(validateImageBytes(PNG_BYTES, badType), null, `应拒绝 ${badType}`);
  }

  // 伪造字节或长度不足均须拒绝。
  assert.equal(validateImageBytes(new TextEncoder().encode("<svg></svg>"), "image/svg+xml"), null);
  assert.equal(validateImageBytes(new TextEncoder().encode("<html></html>"), "image/png"), null);
  assert.equal(validateImageBytes(PNG_BYTES.subarray(0, 20), "image/png"), null);
  assert.equal(validateImageBytes(new Uint8Array(0), "image/png"), null);
});

Deno.test("grant 绑定 sender、生命周期、上限淘汰、过期与撤销", async () => {
  const h = createHarness();
  const grant = h.service.issue(h.ref);
  assert.ok(grant);

  // 拒绝额外未知字段与非法 maxBytes。
  assert.deepEqual(
    await h.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant,
      url: "https://cdn.photos.org/a.png",
      extra: 1,
    }, h.sender),
    { ok: false, code: "INVALID_OPTIONS" },
  );
  assert.deepEqual(
    await h.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant,
      url: "https://cdn.photos.org/a.png",
      maxBytes: 0,
    }, h.sender),
    { ok: false, code: "INVALID_OPTIONS" },
  );

  // 伪造 sender（扩展 ID、frameId、无痕、documentId、url、生命周期）。
  const badSenders = [
    { ...h.sender, id: "other-ext" },
    { ...h.sender, frameId: 1 },
    { ...h.sender, documentId: "doc-other" },
    { ...h.sender, url: "https://evil.org/" },
    { ...h.sender, documentLifecycle: "prerender" },
    { ...h.sender, tab: { ...h.sender.tab, id: 99 } },
    { ...h.sender, tab: { ...h.sender.tab, windowId: 99 } },
  ];
  for (const bad of badSenders) {
    assert.deepEqual(
      await h.service.fetchImage({
        handler: "browserToolbox.pageImageFetch",
        grant,
        url: "https://cdn.photos.org/a.png",
      }, bad),
      { ok: false, code: "SOURCE_CHANGED" },
    );
  }
  assert.deepEqual(
    await h.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant,
      url: "https://cdn.photos.org/a.png",
    }, { ...h.sender, tab: { ...h.sender.tab, incognito: true } }),
    { ok: false, code: "RESTRICTED_PAGE" },
  );

  // 显式 revoke 生效。
  assert.deepEqual(
    h.service.revoke({ handler: "browserToolbox.pageImageRevoke", grant }, h.sender),
    { ok: true },
  );
  assert.deepEqual(
    await h.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant,
      url: "https://cdn.photos.org/a.png",
    }, h.sender),
    { ok: false, code: "SOURCE_CHANGED" },
  );

  // 超过 MAX_GRANTS 淘汰最老 grant。
  const firstGrant = h.service.issue(h.ref);
  for (let i = 0; i < PAGE_IMAGE_FETCH_LIMITS.MAX_GRANTS; i++) {
    h.service.issue({ ...h.ref, documentId: `doc-${i}` });
  }
  assert.equal(h.service.grants.size, PAGE_IMAGE_FETCH_LIMITS.MAX_GRANTS);
  assert.equal(h.service.grants.has(firstGrant), false);

  // 各类标签与权限事件吊销 grant。
  const cases = [
    () => h.events.onRemoved.emit(h.tab.id),
    () => h.events.onDetached.emit(h.tab.id),
    () => h.events.onReplaced.emit(99, h.tab.id),
    () => h.events.onUpdated.emit(h.tab.id, { url: "https://site.org/next" }),
    () => h.events.onUpdated.emit(h.tab.id, { status: "loading" }),
    () => h.events.onUpdated.emit(h.tab.id, { discarded: true }),
    () => h.events.onUpdated.emit(h.tab.id, { frozen: true }),
    () => h.events.onBeforeNavigate.emit({ tabId: h.tab.id, frameId: 0 }),
    () => h.events.onPermissionRemoved.emit({ origins: ["https://cdn.photos.org/*"] }),
  ];
  for (const trigger of cases) {
    const token = h.service.issue(h.ref);
    assert.equal(h.service.grants.has(token), true);
    trigger();
    assert.equal(h.service.grants.has(token), false);
  }

  // 子 frame 导航不应吊销顶层 grant。
  const childNavToken = h.service.issue(h.ref);
  h.events.onBeforeNavigate.emit({ tabId: h.tab.id, frameId: 2 });
  assert.equal(h.service.grants.has(childNavToken), true);

  // 过期自动失效。
  h.advanceTime(PAGE_IMAGE_FETCH_LIMITS.GRANT_TTL_MS);
  assert.deepEqual(
    await h.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant: childNavToken,
      url: "https://cdn.photos.org/a.png",
    }, h.sender),
    { ok: false, code: "SOURCE_CHANGED" },
  );
});

Deno.test("权限拒绝与工具关闭/暂停拦截", async () => {
  const noPerm = createHarness({ permittedOrigins: [] });
  const grant1 = noPerm.service.issue(noPerm.ref);
  assert.deepEqual(
    await noPerm.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant: grant1,
      url: "https://cdn.photos.org/a.png",
    }, noPerm.sender),
    { ok: false, code: "RESTRICTED_PAGE" },
  );

  const disabled = createHarness({ settingsOverrides: { tools: { enabled: false } } });
  const grant2 = disabled.service.issue(disabled.ref);
  assert.deepEqual(
    await disabled.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant: grant2,
      url: "https://cdn.photos.org/a.png",
    }, disabled.sender),
    { ok: false, code: "TOOLS_DISABLED" },
  );

  const paused = createHarness({ paused: true });
  const grant3 = paused.service.issue(paused.ref);
  assert.deepEqual(
    await paused.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant: grant3,
      url: "https://cdn.photos.org/a.png",
    }, paused.sender),
    { ok: false, code: "TOOLS_DISABLED" },
  );
});

Deno.test("成功拉取图片并返回 base64，校验安全请求选项", async () => {
  const h = createHarness();
  const grant = h.service.issue(h.ref);
  let capturedInit = null;
  let capturedUrl = null;
  const result = await withMockFetch((url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return Promise.resolve(
      new Response(PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
  }, () =>
    h.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant,
      url: "https://cdn.photos.org/photo.png?token=1#skip",
    }, h.sender));

  assert.equal(capturedUrl, "https://cdn.photos.org/photo.png?token=1");
  assert.equal(capturedInit.method, "GET");
  assert.equal(capturedInit.credentials, "omit");
  assert.equal(capturedInit.redirect, "manual");
  assert.equal(capturedInit.referrerPolicy, "no-referrer");
  assert.equal(capturedInit.cache, "no-store");
  assert.equal(result.ok, true);
  assert.equal(result.mime, "image/png");
  assert.equal(result.ext, "png");
  const decoded = Uint8Array.from(atob(result.base64), (c) => c.charCodeAt(0));
  assert.deepEqual(decoded, PNG_BYTES);
});

Deno.test("允许最多 3 跳合法重定向，并拦截第 4 跳与 SSRF/无权限跳转", async () => {
  const h = createHarness({
    permittedOrigins: ["https://cdn.photos.org", "https://edge.photos.org"],
  });
  const grant = h.service.issue(h.ref);

  // 3 跳合法重定向成功。
  const hops = [
    "https://edge.photos.org/hop1.png",
    "https://cdn.photos.org/hop2.png",
    "/hop3.png",
  ];
  let callIndex = 0;
  const okResult = await withMockFetch(() => {
    if (callIndex < hops.length) {
      const location = hops[callIndex++];
      return Promise.resolve(new Response(null, { status: 302, headers: { location } }));
    }
    return Promise.resolve(
      new Response(JPEG_BYTES, {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      }),
    );
  }, () =>
    h.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant,
      url: "https://cdn.photos.org/start.png",
    }, h.sender));
  assert.equal(okResult.ok, true);
  assert.equal(okResult.ext, "jpg");
  assert.equal(callIndex, 3);

  // 第 4 跳必须拦截。
  let tooMany = 0;
  const overResult = await withMockFetch(() => {
    tooMany++;
    return Promise.resolve(
      new Response(null, {
        status: 307,
        headers: { location: `https://cdn.photos.org/hop${tooMany}.png` },
      }),
    );
  }, () =>
    h.service.fetchImage({
      handler: "browserToolbox.pageImageFetch",
      grant,
      url: "https://cdn.photos.org/start.png",
    }, h.sender));
  assert.deepEqual(overResult, { ok: false, code: "RESTRICTED_PAGE" });
  assert.equal(tooMany, 4);

  // 重定向至私网 IP 或无权限域名必须拦截且不再发包。
  for (
    const target of [
      "http://127.0.0.1/secret",
      "https://10.0.0.1/a.png",
      "https://ungranted.org/a.png",
    ]
  ) {
    let calls = 0;
    const blocked = await withMockFetch(() => {
      calls++;
      return Promise.resolve(new Response(null, { status: 301, headers: { location: target } }));
    }, () =>
      h.service.fetchImage({
        handler: "browserToolbox.pageImageFetch",
        grant,
        url: "https://cdn.photos.org/start.png",
      }, h.sender));
    assert.deepEqual(blocked, { ok: false, code: "RESTRICTED_PAGE" }, target);
    assert.equal(calls, 1, target);
  }
});

Deno.test("流式超限中止与非位图响应拒绝", async () => {
  const h = createHarness();
  const grant = h.service.issue(h.ref);

  // Content-Length 超限提前拦截。
  const headerLimit = await withMockFetch(
    () =>
      Promise.resolve(
        new Response(PNG_BYTES, {
          status: 200,
          headers: { "content-type": "image/png", "content-length": "100" },
        }),
      ),
    () =>
      h.service.fetchImage({
        handler: "browserToolbox.pageImageFetch",
        grant,
        url: "https://cdn.photos.org/big.png",
        maxBytes: 20,
      }, h.sender),
  );
  assert.deepEqual(headerLimit, { ok: false, code: "LIMIT_EXCEEDED" });

  // 流式读取累计超限时立即 cancel 并返回 LIMIT_EXCEEDED。
  let canceled = false;
  let sentChunks = 0;
  const stream = new ReadableStream({
    pull(controller) {
      sentChunks++;
      controller.enqueue(new Uint8Array(15));
      if (sentChunks >= 5) controller.close();
    },
    cancel() {
      canceled = true;
    },
  });
  const streamLimit = await withMockFetch(
    () =>
      Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      ),
    () =>
      h.service.fetchImage({
        handler: "browserToolbox.pageImageFetch",
        grant,
        url: "https://cdn.photos.org/stream.png",
        maxBytes: 20,
      }, h.sender),
  );
  assert.deepEqual(streamLimit, { ok: false, code: "LIMIT_EXCEEDED" });
  assert.equal(canceled, true);

  // HTML / SVG 响应拒绝为 INVALID_IMAGE。
  for (
    const [body, type] of [
      ["<!doctype html><h1>blocked</h1>", "text/html"],
      ['<svg xmlns="http://www.w3.org/2000/svg"></svg>', "image/svg+xml"],
    ]
  ) {
    const invalid = await withMockFetch(
      () =>
        Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { "content-type": type },
          }),
        ),
      () =>
        h.service.fetchImage({
          handler: "browserToolbox.pageImageFetch",
          grant,
          url: "https://cdn.photos.org/not-image",
        }, h.sender),
    );
    assert.deepEqual(invalid, { ok: false, code: "INVALID_IMAGE" });
  }
});

Deno.test("auditNetworkLines 精确锁定提取图片唯一 fetch 行并拦截篡改与重复", async () => {
  const file = "background_scripts/browser_toolbox/page_actions/page_image_fetch.js";
  const source = await Deno.readTextFile(file);
  const ok = auditNetworkLines(file, source);
  assert.deepEqual(ok.findings, []);
  assert.equal(ok.pageImageFetchRequests, 1);

  const lockedLine =
    'const response = await fetch(current.requestUrl, { method: "GET", credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", cache: "no-store", signal: controller.signal });';
  assert.ok(
    auditNetworkLines("background_scripts/browser_toolbox/page_actions/page_actions.js", lockedLine).findings
      .length,
  );
  assert.ok(
    auditNetworkLines(file, lockedLine.replace('credentials: "omit"', 'credentials: "include"'))
      .findings.length,
  );
  assert.ok(
    auditNetworkLines(file, lockedLine.replace('redirect: "manual"', 'redirect: "follow"')).findings
      .length,
  );
  assert.ok(auditNetworkLines(file, `${lockedLine}\n${lockedLine}`).findings.length);
  assert.ok(auditNetworkLines(file, `${source}\nfetch("https://evil.org");`).findings.length);
});
