// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import {
  createAttachmentSession,
  createPreviewImageSession,
  inspectAttachmentUrl,
  validateAttachmentBytes,
} from "../../../pages/tools/markdown/attachments.js";
import { buildArchive, safeDocumentName, writeZip } from "../../../pages/tools/markdown/archive.js";
import { auditNetworkLines } from "../../../scripts/release/audit_network_usage.js";

const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);
const publicUrl = "https://cdn.example.com/picture.png";

Deno.test("附件目标限制和完整性检查拒绝危险地址、残缺文件及伪装类型", () => {
  for (
    const value of [
      "http://cdn.example.com/a",
      "https://user:pass@cdn.example.com/a",
      "https://127.1/a",
      "https://[::1]/a",
      "https://foo.local/a",
      "https://cdn.example.com:8443/a",
      "https://cdn.example.com/a?api_key=private",
    ]
  ) {
    assert.equal(inspectAttachmentUrl(value, "public"), null, value);
  }
  assert.ok(inspectAttachmentUrl(publicUrl, "public"));
  assert.equal(
    inspectAttachmentUrl("https://cdn.example.com/a?signature=temporary", "public"),
    null,
  );
  assert.ok(
    inspectAttachmentUrl("https://cdn.example.com/a?signature=temporary&expires=1", "temporary"),
  );
  assert.equal(inspectAttachmentUrl("https://cdn.example.test/a", "public"), null);
  assert.equal(inspectAttachmentUrl("https://cdn.example.com/a?token=unknown", "temporary"), null);
  assert.equal(validateAttachmentBytes(png, "image/png", "image")?.extension, "png");
  assert.equal(validateAttachmentBytes(png.subarray(0, 33), "image/png", "image"), null);
  const broken = png.slice();
  broken[45] ^= 1;
  assert.equal(validateAttachmentBytes(broken, "image/png", "image"), null);
  assert.equal(
    validateAttachmentBytes(new TextEncoder().encode("<html>login</html>"), "image/png", "image"),
    null,
  );
  assert.equal(
    validateAttachmentBytes(
      new TextEncoder().encode("%PDF-1.7\ntruncated"),
      "application/pdf",
      "attachment",
    ),
    null,
  );
  assert.ok(
    validateAttachmentBytes(
      new TextEncoder().encode("%PDF-1.7\n%%EOF\n"),
      "application/pdf",
      "attachment",
    ),
  );
  assert.equal(
    validateAttachmentBytes(
      new TextEncoder().encode("<script>bad</script>"),
      "text/plain",
      "attachment",
    ),
    null,
  );
});

Deno.test("未确认不会联网，缺失受限目标不阻断其他附件", async () => {
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = () => {
    requests++;
    throw new Error("不应请求");
  };
  try {
    const docs = [{
      itemId: 1,
      snapshot: {
        source: "https://cdn.example.com/page",
        assets: [
          { id: 1, kind: "image", access: "public", label: "正常" },
          { id: 2, kind: "image", access: "blocked", label: "缺失" },
        ],
      },
      targets: [{ id: 1, kind: "image", access: "public", href: publicUrl, loaded: true }],
      result: { usedAssetIds: [1, 2] },
    }];
    const session = createAttachmentSession(docs);
    const plan = session.plan();
    assert.equal(plan.length, 2);
    assert.equal(plan[0].selected, true);
    assert.equal(plan[1].state, "missing");
    assert.equal(plan[1].allowed, false);
    assert.equal(JSON.stringify(plan).includes(publicUrl), false);
    assert.equal(await session.run(new Event("click")), false);
    assert.equal(await session.startPreview(), false);
    assert.equal(requests, 0);
    session.destroy();
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("自动预览仅加载已绑定且已加载的原图，不请求其他目标", async () => {
  const oldFetch = globalThis.fetch;
  const chromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const requests = [], displayed = [], reads = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(png, { headers: { "content-type": "image/png" } });
  };
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { permissions: { contains: async () => true } },
  });
  const assets = [
    { id: 1, kind: "image", access: "public" },
    { id: 2, kind: "image", access: "public" },
    { id: 3, kind: "image", access: "temporary" },
    { id: 4, kind: "image", access: "public" },
    { id: 5, kind: "image", access: "blocked" },
    { id: 6, kind: "attachment", access: "public" },
    { id: 7, kind: "image", access: "public" },
    { id: 8, kind: "image", access: "page" },
    { id: 9, kind: "image", access: "public" },
    { id: 10, kind: "image", access: "public" },
  ];
  const targets = [
    { id: 1, kind: "image", access: "public", href: publicUrl, loaded: true },
    {
      id: 2,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/unloaded.png",
      loaded: false,
    },
    {
      id: 3,
      kind: "image",
      access: "temporary",
      href: "https://cdn.example.com/signed.png?signature=SECRET&expires=1",
      loaded: true,
    },
    { id: 4, kind: "image", access: "public", href: "https://127.0.0.1/private.png", loaded: true },
    {
      id: 6,
      kind: "attachment",
      access: "public",
      href: "https://cdn.example.com/file.pdf",
      loaded: true,
    },
    {
      id: 7,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/canvas.png",
      loaded: true,
    },
    {
      id: 8,
      kind: "image",
      access: "page",
      href: `data:image/png;base64,${btoa(String.fromCharCode(...png))}`,
      loaded: true,
    },
    {
      id: 9,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/old.png",
      loaded: true,
    },
    {
      id: 10,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/removed.png",
      loaded: true,
    },
  ];
  const doc = {
    itemId: 10,
    snapshot: { assets },
    targets,
    result: { usedAssetIds: assets.map((item) => item.id) },
  };
  const session = createPreviewImageSession(doc, {
    readPageImage: async (_itemId, id) => {
      reads.push(id);
      if (id === 7) {
        return {
          mime: "image/png",
          width: 1,
          height: 1,
          chunks: [btoa(String.fromCharCode(...png))],
          static: true,
        };
      }
      const code = id === 9 ? "SOURCE_CHANGED" : "IMAGE_CROSS_ORIGIN";
      throw Object.assign(new Error(code), { code });
    },
    onPreviewImage: ({ id }) => displayed.push(id),
    shouldPreviewImage: ({ id }) => id !== 10,
  });
  try {
    assert.equal(session.select(10, 2, true), false);
    assert.equal(await session.startPreview(), true);
    assert.deepEqual(displayed, [1, 7, 8]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, publicUrl);
    assert.equal(requests[0].options.credentials, "omit");
    assert.equal(requests[0].options.referrerPolicy, "no-referrer");
    assert.equal(requests[0].options.redirect, "error");
    assert.equal(reads.includes(10), false);
    assert.equal(session.plan().some((entry) => entry.id === 6), false);
    assert.equal(session.plan().find((entry) => entry.id === 2).selected, false);
  } finally {
    session.destroy();
    globalThis.fetch = oldFetch;
    if (chromeDescriptor) Object.defineProperty(globalThis, "chrome", chromeDescriptor);
    else delete globalThis.chrome;
  }
});

Deno.test("关闭图片预览时中止请求，不发布迟到结果", async () => {
  const oldFetch = globalThis.fetch;
  const chromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  let started, signal, displayed = 0;
  const pending = new Promise((resolve) => started = resolve);
  globalThis.fetch = (_url, options) => {
    signal = options.signal;
    started();
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("CANCELED")), { once: true });
    });
  };
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { permissions: { contains: async () => true } },
  });
  const doc = {
    itemId: 1,
    snapshot: { assets: [{ id: 1, kind: "image", access: "public" }] },
    targets: [{ id: 1, kind: "image", access: "public", href: publicUrl, loaded: true }],
    result: { usedAssetIds: [1] },
  };
  const session = createPreviewImageSession(doc, {
    readPageImage: async () => {
      throw Object.assign(new Error("IMAGE_CROSS_ORIGIN"), { code: "IMAGE_CROSS_ORIGIN" });
    },
    shouldPreviewImage: () => true,
    onPreviewImage: () => displayed++,
  });
  try {
    const running = session.startPreview();
    await pending;
    session.destroy();
    assert.equal(await running, false);
    assert.equal(signal.aborted, true);
    assert.equal(displayed, 0);
  } finally {
    session.destroy();
    globalThis.fetch = oldFetch;
    if (chromeDescriptor) Object.defineProperty(globalThis, "chrome", chromeDescriptor);
    else delete globalThis.chrome;
  }
});

Deno.test("同一地址的页面像素各自读取，不能把一张静态图当作另一张原图", async () => {
  const oldFetch = globalThis.fetch;
  const chromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  let requests = 0;
  const displayed = [];
  globalThis.fetch = async () => {
    requests++;
    return new Response(png, { headers: { "content-type": "image/png" } });
  };
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { permissions: { contains: async () => true } },
  });
  const doc = {
    itemId: 1,
    snapshot: { assets: [1, 2].map((id) => ({ id, kind: "image", access: "public" })) },
    targets: [1, 2].map((id) => ({
      id,
      kind: "image",
      access: "public",
      href: publicUrl,
      loaded: true,
    })),
    result: { usedAssetIds: [1, 2] },
  };
  const session = createPreviewImageSession(doc, {
    readPageImage: async (_itemId, id) => {
      if (id === 2) {
        throw Object.assign(new Error("IMAGE_CROSS_ORIGIN"), { code: "IMAGE_CROSS_ORIGIN" });
      }
      return {
        mime: "image/png",
        width: 1,
        height: 1,
        chunks: [btoa(String.fromCharCode(...png))],
        static: true,
      };
    },
    shouldPreviewImage: () => true,
    onPreviewImage: ({ id }) => displayed.push(id),
  });
  try {
    assert.equal(await session.startPreview(), true);
    assert.deepEqual(displayed, [1, 2]);
    assert.equal(requests, 1);
    assert.deepEqual(session.plan().map((item) => item.static), [true, false]);
  } finally {
    session.destroy();
    globalThis.fetch = oldFetch;
    if (chromeDescriptor) Object.defineProperty(globalThis, "chrome", chromeDescriptor);
    else delete globalThis.chrome;
  }
});

Deno.test("单张原图的画布读取失败不阻断同地址其他原图的公开回退", async () => {
  const oldFetch = globalThis.fetch;
  const chromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  let requests = 0;
  const displayed = [];
  globalThis.fetch = async () => {
    requests++;
    return new Response(png, { headers: { "content-type": "image/png" } });
  };
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { permissions: { contains: async () => true } },
  });
  const doc = {
    itemId: 1,
    snapshot: { assets: [1, 2].map((id) => ({ id, kind: "image", access: "public" })) },
    targets: [1, 2].map((id) => ({
      id,
      kind: "image",
      access: "public",
      href: publicUrl,
      loaded: true,
    })),
    result: { usedAssetIds: [1, 2] },
  };
  const session = createPreviewImageSession(doc, {
    readPageImage: async (_itemId, id) => {
      const code = id === 1 ? "SOURCE_CHANGED" : "IMAGE_CROSS_ORIGIN";
      throw Object.assign(new Error(code), { code });
    },
    shouldPreviewImage: () => true,
    onPreviewImage: ({ id }) => displayed.push(id),
  });
  try {
    assert.equal(await session.startPreview(), true);
    assert.equal(requests, 1);
    assert.deepEqual(displayed, [2]);
    assert.deepEqual(session.plan().map(({ state }) => state), ["missing", "saved"]);
  } finally {
    session.destroy();
    globalThis.fetch = oldFetch;
    if (chromeDescriptor) Object.defineProperty(globalThis, "chrome", chromeDescriptor);
    else delete globalThis.chrome;
  }
});

Deno.test("同一地址的不同资源类型分别校验，不重复请求且失败不影响合法图片", async () => {
  const oldFetch = globalThis.fetch;
  const chromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(png, { headers: { "content-type": "image/png" } });
  };
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { permissions: { contains: async () => true } },
  });
  const session = createAttachmentSession([{
    itemId: 1,
    snapshot: {
      assets: [
        { id: 1, kind: "attachment", access: "public" },
        { id: 2, kind: "image", access: "public" },
      ],
    },
    targets: [
      { id: 1, kind: "attachment", access: "public", href: publicUrl, loaded: false },
      { id: 2, kind: "image", access: "public", href: publicUrl, loaded: true },
    ],
    result: { usedAssetIds: [1, 2] },
  }]);
  try {
    assert.equal(session.select(1, 1, true), true);
    const click = new Event("click");
    Object.defineProperty(click, "isTrusted", { value: true });
    assert.equal(await session.run(click), true);
    assert.equal(requests, 1);
    assert.deepEqual(session.plan().map(({ state, reason }) => ({ state, reason })), [
      { state: "missing", reason: "TYPE_MISMATCH" },
      { state: "saved", reason: "" },
    ]);
  } finally {
    session.destroy();
    globalThis.fetch = oldFetch;
    if (chromeDescriptor) Object.defineProperty(globalThis, "chrome", chromeDescriptor);
    else delete globalThis.chrome;
  }
});

Deno.test("响应头显示超出大小限制时中止请求并保留超限原因", async () => {
  const oldFetch = globalThis.fetch;
  const chromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  let signal;
  globalThis.fetch = async (_url, options) => {
    signal = options.signal;
    return new Response(new ReadableStream({ start() {} }), {
      headers: { "content-type": "image/png", "content-length": String(16 * 1024 * 1024 + 1) },
    });
  };
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { permissions: { contains: async () => true } },
  });
  const session = createAttachmentSession([{
    itemId: 1,
    snapshot: { assets: [{ id: 1, kind: "image", access: "public" }] },
    targets: [{ id: 1, kind: "image", access: "public", href: publicUrl, loaded: true }],
    result: { usedAssetIds: [1] },
  }]);
  try {
    const click = new Event("click");
    Object.defineProperty(click, "isTrusted", { value: true });
    assert.equal(await session.run(click), true);
    assert.equal(session.plan()[0].reason, "ITEM_LIMIT");
    assert.equal(signal.aborted, true);
  } finally {
    session.destroy();
    globalThis.fetch = oldFetch;
    if (chromeDescriptor) Object.defineProperty(globalThis, "chrome", chromeDescriptor);
    else delete globalThis.chrome;
  }
});

Deno.test("取消响应流无需等待对方结束，超限后立即中止", async () => {
  const oldFetch = globalThis.fetch;
  const chromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  let signal, finishCancel, running, notifyCancel, finished = false;
  const cancelStarted = new Promise((resolve) => notifyCancel = resolve);
  globalThis.fetch = async (_url, options) => {
    signal = options.signal;
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1));
        },
        cancel() {
          notifyCancel();
          return new Promise((resolve) => finishCancel = resolve);
        },
      }),
      { headers: { "content-type": "image/png" } },
    );
  };
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { permissions: { contains: async () => true } },
  });
  const session = createAttachmentSession([{
    itemId: 1,
    snapshot: { assets: [{ id: 1, kind: "image", access: "public" }] },
    targets: [{ id: 1, kind: "image", access: "public", href: publicUrl, loaded: true }],
    result: { usedAssetIds: [1] },
  }]);
  try {
    const click = new Event("click");
    Object.defineProperty(click, "isTrusted", { value: true });
    running = session.run(click).then((value) => {
      finished = true;
      return value;
    });
    await cancelStarted;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(finished, true);
    assert.equal(session.plan()[0].reason, "ITEM_LIMIT");
    assert.equal(signal.aborted, true);
  } finally {
    finishCancel?.();
    await running;
    session.destroy();
    globalThis.fetch = oldFetch;
    if (chromeDescriptor) Object.defineProperty(globalThis, "chrome", chromeDescriptor);
    else delete globalThis.chrome;
  }
});

Deno.test("静态补救超过总预算时报告总量限制", async () => {
  const oldFetch = globalThis.fetch;
  const chromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const bytes = new Uint8Array(16 * 1024 * 1024);
  globalThis.fetch = async () => new Response(bytes, { headers: { "content-type": "image/png" } });
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { permissions: { contains: async () => true } },
  });
  const ids = [1, 2, 3, 4];
  const session = createAttachmentSession([{
    itemId: 1,
    snapshot: { assets: ids.map((id) => ({ id, kind: "image", access: "public" })) },
    targets: ids.map((id) => ({
      id,
      kind: "image",
      access: "public",
      href: `https://cdn.example.com/${id}.png`,
      loaded: true,
    })),
    result: { usedAssetIds: ids },
  }], {
    readPageImage: async () => ({
      mime: "image/png",
      width: 1,
      height: 1,
      chunks: [btoa(String.fromCharCode(...png))],
      static: true,
    }),
  });
  try {
    const click = new Event("click");
    Object.defineProperty(click, "isTrusted", { value: true });
    assert.equal(await session.run(click), true);
    assert.ok(session.plan().every((item) => item.reason === "TYPE_MISMATCH"));
    assert.equal(await session.useStatic(click, 1, 1), false);
    assert.equal(session.plan()[0].reason, "TOTAL_LIMIT");
  } finally {
    session.destroy();
    globalThis.fetch = oldFetch;
    if (chromeDescriptor) Object.defineProperty(globalThis, "chrome", chromeDescriptor);
    else delete globalThis.chrome;
  }
});

Deno.test("取消进行中的静态补救后保留取消状态，迟到结果不能覆盖", async () => {
  const oldFetch = globalThis.fetch;
  const chromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  let finish, notifyStart;
  const started = new Promise((resolve) => notifyStart = resolve);
  globalThis.fetch = async () => new Response(null, { status: 403 });
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { permissions: { contains: async () => true } },
  });
  const session = createAttachmentSession([{
    itemId: 1,
    snapshot: { assets: [{ id: 1, kind: "image", access: "public" }] },
    targets: [{ id: 1, kind: "image", access: "public", href: publicUrl, loaded: true }],
    result: { usedAssetIds: [1] },
  }], {
    readPageImage: () =>
      new Promise((resolve) => {
        finish = resolve;
        notifyStart();
      }),
  });
  try {
    const click = new Event("click");
    Object.defineProperty(click, "isTrusted", { value: true });
    assert.equal(await session.run(click), true);
    assert.equal(session.plan()[0].reason, "HTTP_403");
    const running = session.useStatic(click, 1, 1);
    await started;
    session.cancel();
    finish({
      mime: "image/png",
      width: 1,
      height: 1,
      chunks: [btoa(String.fromCharCode(...png))],
      static: true,
    });
    assert.equal(await running, false);
    assert.equal(session.plan()[0].state, "canceled");
    assert.equal(session.plan()[0].reason, "CANCELED");
    assert.equal(session.results()[0].bytes, undefined);
  } finally {
    session.destroy();
    globalThis.fetch = oldFetch;
    if (chromeDescriptor) Object.defineProperty(globalThis, "chrome", chromeDescriptor);
    else delete globalThis.chrome;
  }
});

Deno.test("清单只展示当前范围中的可读标题与允许的文件类型", () => {
  const docs = [{
    itemId: 1,
    snapshot: {
      assets: [
        { id: 1, kind: "attachment", access: "temporary", label: "附件" },
        { id: 2, kind: "attachment", access: "public", label: "附件" },
        { id: 3, kind: "image", access: "blocked", label: "图片" },
      ],
    },
    targets: [
      {
        id: 1,
        kind: "attachment",
        access: "temporary",
        href: "https://cdn.example.com/a.pdf?signature=SECRET&expires=1",
        loaded: false,
      },
      {
        id: 2,
        kind: "attachment",
        access: "public",
        href: "https://cdn.example.com/b.csv",
        loaded: false,
      },
    ],
    result: {
      usedAssetIds: [1, 2, 3],
      parts: [
        { type: "asset", id: 1, label: "字段说明" },
        { type: "asset", id: 2, label: "https:" },
        { type: "asset", id: 2, label: "//cdn.example.com/b.csv?token=SECRET" },
        { type: "asset", id: 3, label: "截图" },
      ],
    },
  }];
  const session = createAttachmentSession(docs, { readPageImage: () => {} });
  const plan = session.plan();
  assert.equal(plan[0].label, "字段说明");
  assert.equal(plan[0].fileType, "PDF");
  assert.equal(plan[1].label, "");
  assert.equal(plan[1].fileType, "CSV");
  assert.equal(plan[2].allowed, true);
  assert.equal(plan[2].selected, false);
  assert.equal(plan[2].canUseStatic, true);
  assert.ok(!JSON.stringify(plan).includes("SECRET"));
  session.destroy();
});

Deno.test("附件数量和 ZIP 大小在超过预算时提前拒绝", () => {
  const assets = Array.from({ length: 201 }, (_, index) => ({
    id: index + 1,
    kind: "attachment",
    access: "blocked",
    label: "附件",
  }));
  assert.throws(() =>
    createAttachmentSession([{
      itemId: 1,
      snapshot: { assets },
      targets: [],
      result: { usedAssetIds: assets.map((asset) => asset.id) },
    }]), /ASSET_LIMIT/);
  assert.throws(
    () => writeZip([{ path: "large.bin", bytes: new Uint8Array(96 * 1024 * 1024) }]),
    /ZIP_LIMIT/,
  );
});

Deno.test("网络审计只允许一个固定位置，阻止其他文件和第二个调用", async () => {
  const source = await Deno.readTextFile("pages/tools/markdown/attachments.js");
  const line = source.split("\n").find((value) => value.includes("await fetch("));
  assert.ok(line);
  assert.deepEqual(auditNetworkLines("pages/tools/markdown/attachments.js", line).findings, []);
  assert.ok(auditNetworkLines("pages/tools/markdown/other.js", line).findings.length);
  assert.ok(
    auditNetworkLines("pages/tools/markdown/attachments.js", `${line}\n${line}`).findings.length,
  );
  assert.ok(
    auditNetworkLines("pages/tools/markdown/attachments.js", `${line}\nfetch(other);`).findings
      .length,
  );
  assert.ok(
    auditNetworkLines("pages/tools/markdown/attachments.js", `${line} fetch(other);`).findings
      .length,
  );
  const cssSource = 'const url = chrome.runtime.getURL("content_scripts/vimium.css");';
  const cssRequest = "fetch(url).then(async (response) => {";
  assert.deepEqual(
    auditNetworkLines("background_scripts/main.js", `${cssSource}\n${cssRequest}`).findings,
    [],
  );
  assert.ok(
    auditNetworkLines("background_scripts/main.js", `const url = arbitrary;\n${cssRequest}`)
      .findings.length,
  );
  assert.ok(auditNetworkLines("pages/popup/action.js", `${cssSource}\n${cssRequest}`).findings.length);
  assert.ok(
    auditNetworkLines(
      "background_scripts/main.js",
      `${cssSource}\n${cssRequest}\n${cssSource}\n${cssRequest}`,
    ).findings.length,
  );
  const oldLine =
    'const response = await fetch(chrome.runtime.getURL("content_scripts/vimium.css"));';
  assert.deepEqual(auditNetworkLines("content_scripts/ui_component.js", oldLine).findings, []);
  assert.ok(
    auditNetworkLines("content_scripts/ui_component.js", `${oldLine} fetch(other);`).findings
      .length,
  );
  const namespace = 'const SVG_NS = "http://www.w3.org/2000/svg";';
  assert.deepEqual(auditNetworkLines("pages/tools/markdown_workspace.js", namespace).findings, []);
  assert.ok(auditNetworkLines("pages/tools/other.js", namespace).findings.length);
  assert.ok(
    auditNetworkLines("pages/tools/markdown_workspace.js", `${namespace} fetch(other);`).findings
      .length,
  );
  const workspaceCss = await Deno.readTextFile("pages/tools/markdown_workspace.css");
  const inlineSvg = workspaceCss.split("\n").find((line) =>
    line.includes('url("data:image/svg+xml,')
  );
  assert.ok(inlineSvg);
  assert.deepEqual(auditNetworkLines("pages/tools/markdown_workspace.css", inlineSvg).findings, []);
  assert.ok(auditNetworkLines("pages/tools/other.css", inlineSvg).findings.length);
  assert.ok(
    auditNetworkLines("pages/tools/markdown_workspace.css", `${inlineSvg} fetch(other);`).findings
      .length,
  );
});

Deno.test("ZIP 独立解压校验 CRC、去重、断网相对路径和失败清单", async () => {
  const sha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", png)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const part = (id, kind = "image") => ({
    type: "asset",
    id,
    kind,
    label: `项目${id}`,
    access: "public",
    href: publicUrl,
  });
  const result = (id) => ({
    itemId: 7,
    id,
    state: "saved",
    bytes: png,
    sha256,
    mime: "image/png",
    extension: "png",
    static: false,
  });
  const archive = buildArchive({
    docs: [{
      itemId: 7,
      title: "你好",
      usedAssetIds: [1, 2, 3, 4],
      parts: [
        "# 测试\n",
        part(1),
        "\n",
        part(2),
        "\n",
        part(3),
        "\n",
        part(4, "attachment"),
        `\n代码：\`${publicUrl}\`\n`,
      ],
    }],
    results: [result(1), result(2), { itemId: 7, id: 3, state: "missing", reason: "HTTP_403" }, {
      itemId: 7,
      id: 4,
      state: "excluded",
    }],
  });
  assert.equal(archive.manifest.complete, false);
  assert.equal(archive.manifest.assets[0].path, archive.manifest.assets[1].path);
  assert.equal(safeDocumentName("../CON").includes("/"), false);
  assert.throws(() => writeZip([{ path: "../outside", bytes: png }]));
  const temp = await Deno.makeTempDir();
  try {
    const file = `${temp}/archive.zip`;
    await Deno.writeFile(file, new Uint8Array(await new Blob(archive.chunks).arrayBuffer()));
    const python =
      `import zipfile,json,sys,re,pathlib,shutil\np=sys.argv[1]; root=pathlib.Path(sys.argv[2]); moved=root/'moved'\nwith zipfile.ZipFile(p) as z:\n assert z.testzip() is None\n names=z.namelist(); assert len(names)==len(set(names)); assert all(not x.startswith('/') and '..' not in x.split('/') for x in names)\n z.extractall(root/'unpacked')\nshutil.move(root/'unpacked',moved)\nmd=(moved/'你好.md').read_text()\nfor rel in re.findall(r'!\\[[^]]*\\]\\((\\./assets/[^)]+)\\)',md): assert (moved/rel).is_file()\nprint(json.dumps({'names':names,'md':md,'manifest':json.loads((moved/'manifest.json').read_text())},ensure_ascii=False))`;
    const run = await new Deno.Command("python3", {
      args: ["-c", python, file, temp],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(run.code, 0, new TextDecoder().decode(run.stderr));
    const unpacked = JSON.parse(new TextDecoder().decode(run.stdout));
    assert.equal(unpacked.names.filter((name) => name.startsWith("assets/")).length, 1);
    assert.equal((unpacked.md.match(/!\[/g) || []).length, 2);
    assert.ok(unpacked.md.includes(`\`${publicUrl}\``));
    assert.ok(!JSON.stringify(unpacked.manifest).includes("https:"));
    assert.equal(unpacked.manifest.assets[2].state, "missing");
    assert.equal(unpacked.manifest.assets[3].state, "excluded");
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});
