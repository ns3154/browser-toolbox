// SPDX-License-Identifier: GPL-3.0-or-later
// 使用同一组虚构地址核对引文、快照、文稿和实际附件请求入口的边界。
import assert from "node:assert/strict";
import "../../../lib/browser_toolbox/tools/markdown_contract.js";
import "../../../lib/browser_toolbox/tools/selection_quote.js";
import "../../../lib/browser_toolbox/tools/smart_selection.js";
import { safeHref } from "../../../pages/tools/markdown/serialize.js";
import {
  attachmentLimits,
  createAttachmentSession,
  createPreviewImageSession,
  inspectAttachmentUrl,
} from "../../../pages/tools/markdown/attachments.js";

const site = "https://docs.example.com";
const quote = globalThis.BrowserToolboxSelectionQuote;
const core = globalThis.BrowserToolboxSmartSelectionCore;
const contract = globalThis.BrowserToolboxMarkdownContract;
const marker = "sampleOnly";

Deno.test("智能划词和全文摘录不带出片段路由中的会话标识", () => {
  for (
    const path of [
      "/session/",
      "/#/session/",
      "/#%2Fsession%2F",
      "/#%252Fsession%252F",
      "/accessToken/",
      "/access%2554oken/",
      "/#/access_token/",
      "/?app.sessionId=",
      "/?Policy=",
      "/?Pol%2569cy=",
      "/#!/settings/SessionId/",
      "/#/auth/accessToken/",
      "/#/settings?session_id=",
    ]
  ) {
    const url = site + path + marker;
    const source = quote.cleanSource(marker, url);
    assert.equal(core.isSensitive(url), true, path);
    assert.equal(core.classifyLocalSearch(url).mode, "blocked", path);
    assert.equal(quote.create("正文", source).text.includes(marker), false, path);
    assert.equal(quote.create("正文", { title: marker, url }).text.includes(marker), false, path);
  }
});

Deno.test("来源标题单独包含签名策略时仅保留主机名", () => {
  const title = "图片 ?Policy=" + marker;
  assert.equal(quote.cleanSource(title, site + "/read").title, "docs.example.com");
  assert.equal(quote.cleanSource("Privacy Policy", site + "/read").title, "Privacy Policy");
});

Deno.test("私人链接不能作为公开的 Markdown 来源、图片或预览请求", () => {
  for (
    const path of [
      "/session/",
      "/#/session/",
      "/#%2Fsession%2F",
      "/accessToken/",
      "/access%2554oken/",
      "/#/access_token/",
      "/?app.sessionId=",
      "/?Policy=",
      "/?Pol%2569cy=",
      "/?accessToken=",
      "/?refreshToken=",
      "/?authToken=",
      "/?idToken=",
      "/?sessionId=",
      "/?session_id=",
      "/?clientSecret=",
      "/?APISecret=",
      "/?access_token=",
      "/?access%54oken=",
      "/?access%2554oken=",
      "/#/read?sessionId=",
    ]
  ) {
    const url = site + path + marker;
    assert.equal(contract.publicUrl(url), false, path);
    assert.equal(safeHref(url), "", path);
    assert.equal(inspectAttachmentUrl(url, "public"), null, path);
  }
  assert.equal(
    inspectAttachmentUrl(site + "/?sig=sample&expires=30&accessToken=sample", "temporary"),
    null,
  );
});

Deno.test("普通章节和图片参数不被误删，临时签名资源仍仅允许手动授权", () => {
  for (
    const path of [
      "/#/chapter/7",
      "/?width=320&height=480#section",
      "/policy/privacy?privacy-policy=compact",
      "/session-notes",
      "/session-notes/diagram.png",
      "/claude-code/issues/1",
      "/#/session-notes/diagram.png",
      "/#/claude-code/issues/1",
    ]
  ) {
    const url = site + path;
    assert.equal(quote.cleanSource("文章", url).url, url);
    assert.equal(core.isSensitive(url), false);
    assert.equal(contract.publicUrl(url), true);
    assert.equal(safeHref(url), url);
    assert.equal(inspectAttachmentUrl(url, "public")?.requestUrl, url.split("#")[0]);
  }
  const signed = site + "/1.png?sig=sample&expires=30";
  assert.equal(inspectAttachmentUrl(signed, "public"), null);
  assert.equal(inspectAttachmentUrl(signed, "temporary")?.requestUrl, signed);
});

Deno.test("签名配套字段只随有效的临时资源供 ZIP 手动选择", () => {
  const base = site + "/signed.png?Key-Pair-Id=sample";
  const url = base + "&Expires=30&Signature=demo";
  assert.equal(inspectAttachmentUrl(url, "temporary")?.requestUrl, url);
  const withPolicy = url + "&Policy=samplePolicy";
  assert.equal(inspectAttachmentUrl(withPolicy, "temporary")?.requestUrl, withPolicy);
  assert.equal(inspectAttachmentUrl(url, "public"), null);
  for (
    const invalid of [
      base + "&Expires=30",
      base + "&Signature=demo",
      base + "&Expires=30&Signature=",
      base + "&Expires=&Signature=demo",
      url + "&sessionId=private",
      url + "&accessToken=private",
    ]
  ) assert.equal(inspectAttachmentUrl(invalid, "temporary"), null, invalid);
  const asset = { id: 1, kind: "image", access: "temporary" };
  const doc = {
    itemId: 1,
    snapshot: { assets: [asset] },
    targets: [{ ...asset, href: url, loaded: true }],
    result: { usedAssetIds: [1] },
  };
  const archive = createAttachmentSession([doc]);
  try {
    assert.equal(archive.plan()[0].allowed, true);
    assert.equal(archive.plan()[0].selected, false);
  } finally {
    archive.destroy();
  }
});

Deno.test("预览只向公开图片请求数据，不信任上游误标为公开的私人地址", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const originalFetch = globalThis.fetch;
  const requests = [];
  const paths = [
    "/a.png?accessToken=sample",
    "/b.png?sessionId=sample",
    "/c.png?width=320",
    "/d.png?Expires=30&Signature=demo&Key-Pair-Id=sample",
  ];
  const assets = paths.map((_, i) => ({
    id: i + 1,
    kind: "image",
    access: i === 3 ? "temporary" : "public",
    label: ["accessToken=sample", "#/session/sample", "图示", "临时图片"][i],
  }));
  const session = createPreviewImageSession({
    itemId: 1,
    snapshot: { assets },
    targets: assets.map(({ id, kind, access }, i) => ({
      id,
      kind,
      access,
      href: site + paths[i],
      loaded: true,
    })),
    result: { usedAssetIds: [1, 2, 3, 4] },
  }, {
    readPageImage: () => Promise.reject({ code: "IMAGE_CROSS_ORIGIN" }),
    shouldPreviewImage: () => true,
  });
  try {
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: { permissions: { contains: () => Promise.resolve(true) } },
    });
    globalThis.fetch = (url) => {
      requests.push(url);
      throw new Error("本地拦截");
    };
    await session.startPreview();
    assert.deepEqual(requests, [site + paths[2]]);
    assert.deepEqual(session.plan().map((item) => item.label), ["", "", "图示", "临时图片"]);
  } finally {
    session.destroy();
    globalThis.fetch = originalFetch;
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else delete globalThis.chrome;
  }
});

Deno.test("权限查询不返回时，超时继续下张图片，关闭后立即结束并忽略迟到的授权", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const originalTimer = globalThis.setTimeout;
  const originalFetch = globalThis.fetch;
  const permissions = [];
  let fireTimeout, requests = 0;
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const assets = [1, 2].map((id) => ({ id, kind: "image", access: "public" }));
  const session = createPreviewImageSession({
    itemId: 1,
    snapshot: { assets },
    targets: assets.map((a) => ({ ...a, href: site + "/" + a.id + ".png", loaded: true })),
    result: { usedAssetIds: [1, 2] },
  }, {
    readPageImage: () => Promise.reject({ code: "IMAGE_CROSS_ORIGIN" }),
    shouldPreviewImage: () => true,
  });
  let watchdog;
  try {
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (delay === attachmentLimits.TIMEOUT_MS) fireTimeout = callback;
      return originalTimer(callback, delay, ...args);
    };
    globalThis.fetch = () => {
      requests++;
      throw new Error("禁止请求");
    };
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        permissions: {
          contains: () =>
            new Promise((resolve) => {
              permissions.push(resolve);
              (permissions.length === 1 ? first : second).resolve();
            }),
        },
      },
    });
    const limit = new Promise((_, reject) => {
      watchdog = originalTimer(() => reject(new Error("仍在等待权限接口")), 1000);
    });
    const running = session.startPreview();
    await Promise.race([first.promise, limit]);
    fireTimeout();
    await Promise.race([second.promise, limit]);
    assert.equal(session.plan()[0].reason, "TIMEOUT");
    session.destroy();
    assert.equal(await Promise.race([running, limit]), false);
    for (const allow of permissions) allow(true);
    await new Promise((resolve) => originalTimer(resolve, 0));
    assert.equal(requests, 0);
  } finally {
    clearTimeout(watchdog);
    session.destroy();
    for (const allow of permissions) allow(false);
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalTimer;
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else delete globalThis.chrome;
  }
});
