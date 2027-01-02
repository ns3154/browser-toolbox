// SPDX-License-Identifier: GPL-3.0-or-later
// 独立无头浏览器配合合成响应，不访问真实附件站点。
import puppeteer from "npm:puppeteer";
import assert from "node:assert/strict";

const png64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const greenPng64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/wHwAEAQH/cetH5QAAAABJRU5ErkJggg==";
const html =
  `<!doctype html><html><head><meta charset="utf-8"></head><body><button id="original">open</button><main id="root"></main>
<script type="module">
import { mountArchiveView } from '/pages/tools/markdown/archive_view.js';
window.mountArchiveView = mountArchiveView; window.fixturePng = '${png64}';
const bytes = Uint8Array.from(atob('${png64}'), c => c.charCodeAt(0));
const greenBytes = Uint8Array.from(atob('${greenPng64}'), c => c.charCodeAt(0));
window.requests = []; window.staticReads = 0; window.nativeFetch = window.fetch.bind(window);
Object.defineProperty(window, 'chrome', { configurable:true, value: { permissions: { contains: async () => true } } });
window.fetch = async (url, options) => {
  requests.push({ url, method:options.method, credentials:options.credentials, redirect:options.redirect, referrerPolicy:options.referrerPolicy, cache:options.cache, headers:options.headers || null });
  if (url.endsWith('/bad') && requests.filter(x => x.url.endsWith('/bad')).length === 1) return new Response('<html>login</html>', {status:200,headers:{'Content-Type':'text/html'}});
  if (url.endsWith('/static')) return new Response('', {status:403});
  if (url.endsWith('/shared') && requests.filter(x => x.url.endsWith('/shared')).length === 1) return new Response('', {status:403});
  if (url.endsWith('/green/same.png')) return new Response(greenBytes, {status:200,headers:{'Content-Type':'image/png'}});
  return new Response(bytes, {status:200,headers:{'Content-Type':'image/png'}});
};
const assets = [1,2,3,4,5,6,7,8,9,10].map(id => ({id,kind:id===4||id===5?'attachment':'image',access:id===4?'blocked':id===8||id===9?'temporary':'public',label:'asset '+id,publicHref:'https://cdn.example.com/'+id}));
const targets = [
 {id:1,kind:'image',access:'public',href:'https://cdn.example.com/red/same.png',loaded:true},
 {id:2,kind:'image',access:'public',href:'https://cdn.example.com/bad',loaded:true},
 {id:3,kind:'image',access:'public',href:'https://cdn.example.com/static',loaded:true},
 {id:5,kind:'attachment',access:'public',href:'https://cdn.example.com/unselected.pdf',loaded:false},
 {id:6,kind:'image',access:'public',href:'https://cdn.example.com/shared',loaded:true},
 {id:7,kind:'image',access:'public',href:'https://cdn.example.com/shared',loaded:true},
 {id:8,kind:'image',access:'temporary',href:'https://cdn.example.com/pic.png?signature=ONE&expires=1',loaded:true},
 {id:9,kind:'image',access:'temporary',href:'https://cdn.example.com/pic.png?signature=TWO&expires=1',loaded:true},
 {id:10,kind:'image',access:'public',href:'https://cdn.example.com/green/same.png',loaded:true}
];
const parts = ['# 文档\\n', ...assets.flatMap(a => [{type:'asset',id:a.id,kind:a.kind,label:a.label,access:a.access,href:a.publicHref},'\\n'])];
window.panel = mountArchiveView({container:document.querySelector('#root'),docs:[{itemId:1,snapshot:{title:'归档',source:'https://source.example.com/',assets},targets,result:{parts,usedAssetIds:[1,2,3,4,5,6,7,8,9,10]}}],
 readPageImage:async()=>{staticReads++;return {mime:'image/png',width:1,height:1,chunks:['${png64}'],static:true}},
 onSave:async(blob)=>{const data=new Uint8Array(await blob.arrayBuffer());window.archive64=btoa(Array.from(data,b=>String.fromCharCode(b)).join(''));}
});
window.ready=true;
</script></body></html>`;
const allowed = new Set([
  "/pages/tools/markdown/archive_view.js",
  "/pages/tools/markdown/edited_archive.js",
  "/pages/tools/markdown/attachments.js",
  "/pages/tools/markdown/archive.js",
  "/pages/tools/markdown/archive_worker.js",
  "/pages/tools/markdown/serialize.js",
  "/pages/tools/markdown/scope.js",
  "/pages/tools/markdown/tables.js",
  "/pages/tools/markdown/templates.js",
  "/pages/tools/markdown/strings.js",
  "/lib/browser_toolbox/tools/markdown_contract.js",
  "/lib/browser_toolbox/tools/zip.js",
]);
const abort = new AbortController();
const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, signal: abort.signal, onListen() {} },
  async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/") {
      return new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (!allowed.has(path)) return new Response("not found", { status: 404 });
    try {
      return new Response(await Deno.readTextFile(`.${path}`), {
        headers: { "content-type": "text/javascript; charset=utf-8" },
      });
    } catch (_) {
      return new Response("not found", { status: 404 });
    }
  },
);
const profile = await Deno.makeTempDir({ prefix: "markdown-archive-headless-" });
let browser;
try {
  browser = await puppeteer.launch({
    executablePath: Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath(),
    headless: true,
    userDataDir: profile,
    args: ["--no-first-run", "--no-default-browser-check", "--disable-background-networking"],
  });
  const page = await browser.newPage();
  let blockedOutside = 0;
  let redirectMode = false;
  let redirectResponseCount = 0;
  let redirectFollowCount = 0;
  let redirectHeaders;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.hostname === "127.0.0.1" && Number(url.port) === server.addr.port) {
      void request.continue();
    } else if (
      redirectMode && url.hostname === "cdn.example.com" && url.pathname === "/red/same.png"
    ) {
      redirectResponseCount++;
      redirectHeaders = request.headers();
      void request.respond({
        status: 302,
        headers: {
          Location: "https://other.example.com/landing",
          "Access-Control-Allow-Origin": "*",
        },
      });
    } else {
      if (redirectMode && url.hostname === "other.example.com") redirectFollowCount++;
      blockedOutside++;
      void request.abort();
    }
  });
  await page.setRequestInterception(true);
  await page.goto(`http://127.0.0.1:${server.addr.port}/`);
  await page.waitForFunction(() => window.ready === true);
  const readSummary = () => page.$eval(".markdown-archive-summary", (node) => node.textContent);
  assert.equal(await readSummary(), "Selected 6/9 · Excluded 3 · Unavailable 1");
  await page.$eval("#markdown-zip-start", (element) => element.click());
  assert.equal(await page.evaluate(() => requests.length), 0, "脚本合成点击不得请求");
  await page.click('[data-asset-id="8"] input');
  await page.click('[data-asset-id="9"] input');
  assert.equal(await readSummary(), "Selected 8/9 · Excluded 1 · Unavailable 1");
  assert.equal(await page.evaluate(() => requests.length), 0, "选择附件不得启动请求");
  await page.click("#markdown-zip-start");
  await page.waitForFunction(() =>
    document.querySelector('[data-asset-id="3"]').dataset.state === "missing" &&
    !document.querySelector("#markdown-zip-save").hidden
  );
  assert.equal(await page.evaluate(() => requests.length), 7);
  assert.equal(
    await page.$eval('[data-asset-id="2"]', (element) => element.dataset.state),
    "missing",
  );
  assert.equal(
    await page.$eval('[data-asset-id="4"]', (element) => element.dataset.state),
    "missing",
  );
  const summary = await page.$eval(".markdown-archive-summary", (element) => element.textContent);
  assert.match(summary, /Saved 4\/8/);
  assert.match(summary, /Not saved 4/);
  assert.match(summary, /Excluded 1/);
  assert.match(summary, /Unavailable 1/);
  assert.match(
    await page.$eval('[data-asset-id="5"]', (element) => element.textContent),
    /File \(PDF\)/,
  );
  assert.equal(await page.evaluate(() => staticReads), 0, "失败后不能自动读取原页像素");
  await page.click('[data-asset-id="3"] button');
  await page.waitForFunction(() =>
    document.querySelector('[data-asset-id="3"]').dataset.state === "saved"
  );
  assert.equal(await page.evaluate(() => staticReads), 1);
  await page.click("#markdown-zip-retry");
  await page.waitForFunction(() =>
    document.querySelector('[data-asset-id="2"]').dataset.state === "saved" &&
    !document.querySelector("#markdown-zip-save").hidden
  );
  const requests = await page.evaluate(() => window.requests);
  assert.equal(requests.length, 9);
  assert.equal(requests.filter((item) => item.url.endsWith("/red/same.png")).length, 1);
  assert.equal(requests.filter((item) => item.url.endsWith("/bad")).length, 2);
  assert.equal(
    requests.filter((item) => item.url.endsWith("/shared")).length,
    2,
    "相同 URL 的失败项每轮只请求一次",
  );
  assert.equal(requests.filter((item) => item.url.includes("signature=")).length, 2);
  assert.equal(requests.some((item) => item.url.endsWith("/unselected.pdf")), false);
  for (const request of requests) {
    assert.deepEqual([
      request.method,
      request.credentials,
      request.redirect,
      request.referrerPolicy,
      request.cache,
      request.headers,
    ], ["GET", "omit", "error", "no-referrer", "no-store", null]);
  }
  assert.equal(blockedOutside, 0);
  await page.click("#markdown-zip-save");
  await page.waitForFunction(() => typeof window.archive64 === "string");
  const encoded = await page.evaluate(() => window.archive64);
  const zip = `${profile}/result.zip`;
  await Deno.writeFile(zip, Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)));
  const python =
    `import sys,zipfile,json,re\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n names=z.namelist(); m=json.loads(z.read('manifest.json')); s=z.read('归档.md').decode()\n assert not m['complete']; assert sum(x['state']=='saved' for x in m['assets'])==8\n assert sum(bool(x.get('static')) for x in m['assets'])==1\n assert len([x for x in names if x.startswith('assets/')])==2\n a={x['id']:x for x in m['assets']}; assert a[1]['path']!=a[10]['path']; assert a[8]['path']==a[9]['path']\n assert all(x[2:] in names for x in re.findall(r'!\\[[^]]*\\]\\((\\./assets/[^)]+)\\)',s))\n assert not re.search(r'!\\[[^]]*\\]\\(https?://',s)\n assert 'https:' not in json.dumps(m) and 'signature=' not in s`;
  const check = await new Deno.Command("python3", {
    args: ["-c", python, zip],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert.equal(check.code, 0, new TextDecoder().decode(check.stderr));
  await page.reload();
  await page.waitForFunction(() => window.ready === true);
  await page.evaluate(() => {
    window.requests = [];
    window.fetch = async (url, options) => {
      window.requests.push(url);
      return new Response(
        new ReadableStream({
          start(controller) {
            window.streamWaiting = true;
            options.signal.addEventListener("abort", () => {
              window.signalAborted = true;
              controller.error(new DOMException("canceled", "AbortError"));
            }, { once: true });
          },
        }),
        { headers: { "Content-Type": "image/png" } },
      );
    };
  });
  await page.click("#markdown-zip-start");
  await page.waitForFunction(() => window.streamWaiting === true);
  assert.match(await readSummary(), /^Saved 0\/6 · Not saved 0/);
  await page.click("#markdown-zip-cancel");
  await page.waitForFunction(() =>
    window.signalAborted === true && document.querySelector("#markdown-zip-cancel").hidden
  );
  assert.equal(await page.evaluate(() => window.requests.length), 1, "取消后不得继续队列");
  assert.match(await readSummary(), /^Saved 0\/6 · Not saved 6/);
  assert.equal(
    await page.$eval('[data-asset-id="1"]', (element) => element.dataset.state),
    "canceled",
  );

  await page.reload();
  await page.waitForFunction(() => window.ready === true);
  await page.click('[data-asset-id="2"] input');
  await page.click('[data-asset-id="3"] input');
  await page.click('[data-asset-id="6"] input');
  await page.click('[data-asset-id="7"] input');
  await page.click('[data-asset-id="10"] input');
  await page.evaluate(() => {
    window.fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1));
          },
          cancel() {
            window.oversizeStreamCanceled = true;
          },
        }),
        { headers: { "Content-Type": "image/png" } },
      );
  });
  await page.click("#markdown-zip-start");
  await page.waitForFunction(() =>
    document.querySelector('[data-asset-id="1"]').dataset.state === "missing"
  );
  assert.equal(await page.evaluate(() => window.oversizeStreamCanceled), true);
  assert.match(
    await page.$eval('[data-asset-id="1"]', (element) => element.textContent),
    /exceeds the size limit/,
  );

  await page.reload();
  await page.waitForFunction(() => window.ready === true);
  for (const id of [2, 3, 6, 7, 10]) await page.click(`[data-asset-id="${id}"] input`);
  await page.evaluate(() => {
    window.fetch = window.nativeFetch;
  });
  redirectMode = true;
  await page.click("#markdown-zip-start");
  await page.waitForFunction(() =>
    document.querySelector('[data-asset-id="1"]').dataset.state === "missing"
  );
  assert.equal(redirectResponseCount, 1, "应收到合成的重定向响应");
  assert.equal(redirectFollowCount, 0, "不应访问重定向目标");
  assert.equal(blockedOutside, 0);
  assert.equal(redirectHeaders.cookie, undefined);
  assert.ok(!redirectHeaders.referer);
  assert.equal(redirectHeaders.authorization, undefined);
  redirectMode = false;

  await page.reload();
  await page.waitForFunction(() => window.ready === true);
  await page.evaluate(() => {
    window.panel.destroy();
    const ids = Array.from({ length: 12 }, (_, index) => index + 1);
    const assets = ids.map((id) => ({ id, kind: "image", access: "public", label: `图${id}` }));
    const targets = ids.map((id) => ({
      id,
      kind: "image",
      access: "public",
      loaded: true,
      href: `https://cdn.example.com/${id}.png`,
    }));
    const parts = assets.map((item) => ({ type: "asset", ...item }));
    const png = Uint8Array.from(atob(window.fixturePng), (char) => char.charCodeAt(0));
    window.fetch = async (url) =>
      /\/(?:11|12)\.png$/.test(url)
        ? new Response("", { status: 403 })
        : new Response(png, { headers: { "content-type": "image/png" } });
    window.panel = window.mountArchiveView({
      container: document.querySelector("#root"),
      docs: [{ itemId: 1, snapshot: { assets }, targets, result: { parts, usedAssetIds: ids } }],
      onSave() {},
    });
  });
  await page.click("#markdown-zip-start");
  await page.waitForFunction(() => !document.querySelector("#markdown-zip-save").hidden);
  const twelve = await page.$eval(".markdown-archive-summary", (node) => node.textContent);
  assert.match(twelve, /Saved 10\/12/);
  assert.match(twelve, /Not saved 2/);
  assert.match(await page.$eval("#markdown-zip-save", (node) => node.textContent), /partial/i);

  await page.reload();
  await page.waitForFunction(() => window.ready === true);
  await page.evaluate(() => {
    window.panel.destroy();
    const ids = [1, 2, 3, 4, 5];
    const assets = ids.map((id) => ({
      id,
      kind: "attachment",
      access: "public",
      label: `文件${id}`,
    }));
    const targets = ids.map((id) => ({
      id,
      kind: "attachment",
      access: "public",
      loaded: false,
      href: `https://cdn.example.com/${id}.txt`,
    }));
    const parts = assets.map((item) => ({ type: "asset", ...item }));
    window.fetch = async () => {
      let count = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (count++ < 4) controller.enqueue(new Uint8Array(4 * 1024 * 1024).fill(97));
            else controller.close();
          },
          cancel() {
            window.totalLimitCanceled = true;
          },
        }),
        { headers: { "content-type": "text/plain" } },
      );
    };
    window.panel = window.mountArchiveView({
      container: document.querySelector("#root"),
      docs: [{ itemId: 1, snapshot: { assets }, targets, result: { parts, usedAssetIds: ids } }],
      onSave() {},
    });
  });
  for (const id of [1, 2, 3, 4, 5]) await page.click(`[data-asset-id="${id}"] input`);
  await page.click("#markdown-zip-start");
  await page.waitForFunction(
    () => document.querySelector('[data-asset-id="5"]').dataset.state === "missing",
    { timeout: 30000 },
  );
  assert.match(
    await page.$eval(".markdown-archive-summary", (node) => node.textContent),
    /Saved 4\/5/,
  );
  assert.match(
    await page.$eval('[data-asset-id="5"]', (node) => node.textContent),
    /download limit was reached/,
  );
  assert.equal(await page.evaluate(() => window.totalLimitCanceled), true);
  console.log(
    "网页附件无头专项通过：确认、取消、流式超限、重复地址失败重试、签名地址同字节去重、禁止跟随跳转及独立 ZIP 校验。",
  );
} finally {
  await browser?.close();
  abort.abort();
  await server.finished.catch(() => {});
  await Deno.remove(profile, { recursive: true });
}
