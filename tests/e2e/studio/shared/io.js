// SPDX-License-Identifier: GPL-3.0-or-later
import { ok } from "node:assert/strict";
import { join } from "node:path";
import { waitFor } from "../../helpers/tab_full_text_test_helpers.js";

export function filename(name) {
  ok(
    typeof name === "string" && name && !/[\\/:]/.test(name) &&
      [...name].every((c) => c.charCodeAt(0) >= 32) && name !== "." &&
      name !== "..",
    "输入文件名无效",
  );
  return name;
}

export function isolatedClipboard(os, container, hosted, desktop) {
  ok(os === "linux" && (hosted || (container && !desktop)), "拒绝在未隔离的桌面上访问剪贴板");
}

// 只读取操作后真实出现的 PNG。用分块编码传输，避免大图展开参数溢出。
async function readImage() {
  const items = await navigator.clipboard.read();
  const item = items.find((entry) => entry.types.includes("image/png"));
  if (!item) return null;
  const blob = await item.getType("image/png");
  const bitmap = await createImageBitmap(blob);
  try {
    const { width, height } = bitmap;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    const encode = (data) => {
      let raw = "";
      for (let i = 0; i < data.length; i += 16384) {
        raw += String.fromCharCode(...data.subarray(i, i + 16384));
      }
      return btoa(raw);
    };
    return {
      width,
      height,
      mime: blob.type,
      bytes: encode(new Uint8Array(await blob.arrayBuffer())),
      pixels: encode(ctx.getImageData(0, 0, width, height).data),
    };
  } finally {
    bitmap.close();
  }
}
// 兼容本项目 Linux 队列的容器内 Xvfb。仅凭 DISPLAY 值不能证明隔离。
async function privateDisplay(display) {
  if (!display) return true;
  const id = /^:(\d+)(?:\.0)?$/.exec(display)?.[1];
  if (!id) return false;
  try {
    const pid = (await Deno.readTextFile("/tmp/.X" + id + "-lock")).trim();
    if (!/^\d+$/.test(pid)) return false;
    const args = (await Deno.readTextFile("/proc/" + pid + "/cmdline")).split("\0");
    return /(^|\/)Xvfb$/.test(args[0]) && args.includes(":" + id);
  } catch {
    return false;
  }
}
export async function clipboard(page, action, image = false) {
  const env = Deno.env;
  const hosted = env.get("GITHUB_ACTIONS") === "true" &&
    env.get("RUNNER_ENVIRONMENT") === "github-hosted";
  const container = await Deno.stat("/.dockerenv").then((s) => s.isFile, () => false);
  isolatedClipboard(
    Deno.build.os,
    container,
    hosted,
    env.get("WAYLAND_DISPLAY") || !(await privateDisplay(env.get("DISPLAY"))),
  );
  await page.bringToFront();
  const context = page.browserContext();
  const url = new URL(page.url());
  const origin = url.protocol + "//" + url.host;
  const permissions = ["clipboard-read", "clipboard-write"];
  if (url.protocol === "http:" && url.hostname === "127.0.0.1") {
    // Puppeteer 将读写映射到同一项，覆盖时还要保留原页已有的普通写入能力。
    ok(
      await page.evaluate(async () =>
        isSecureContext && document.hasFocus() && !document.hidden &&
        (await navigator.permissions.query({ name: "clipboard-write" })).state === "granted"
      ),
      "隔离来源页未激活或缺少原生写入权限",
    );
    permissions.push("clipboard-sanitized-write");
  }
  await context.overridePermissions(origin, permissions);
  try {
    const marker = crypto.randomUUID();
    await page.evaluate((value) => navigator.clipboard.writeText(value), marker);
    await action();
    if (image) {
      const result = await waitFor(() => page.evaluate(readImage), "本次复制没有写入 PNG");
      const decode = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
      const bytes = decode(result.bytes), pixels = decode(result.pixels);
      ok(
        result.mime === "image/png" && pixels.length === 4 * result.width * result.height,
        "剪贴板图片格式不符",
      );
      return { ...result, bytes, pixels };
    }
    let value;
    await waitFor(async () => {
      value = await page.evaluate(() => navigator.clipboard.readText());
      return value !== marker;
    }, "本次复制没有更新剪贴板");
    return value;
  } finally {
    await context.clearPermissionOverrides();
  }
}

export async function download(page, action, dir, record) {
  const client = await page.browser().target().createCDPSession();
  const entries = [];
  const states = new Map();
  client.on("Browser.downloadWillBegin", (e) => entries.push(e));
  client.on("Browser.downloadProgress", (e) => states.set(e.guid, e.state));
  try {
    await client.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: dir,
      eventsEnabled: true,
    });
    // 保留实际 Blob 的类型，不改写下载数据。浏览器会在产品释放 URL 前通知下载开始。
    await page.evaluate(() => {
      const original = URL.createObjectURL;
      const types = new Map();
      globalThis.__studioDownloads = { original, types };
      URL.createObjectURL = function (blob) {
        const url = original.call(URL, blob);
        types.set(url, blob.type);
        return url;
      };
    });
    await action();
    await waitFor(() => {
      const state = states.get(entries[0]?.guid);
      if (state === "canceled") throw new Error("下载取消");
      return state === "completed";
    }, "实际下载未完成");
    ok(entries.length === 1, "一次操作须只生成一份下载");
    const [{ guid, suggestedFilename: name, url }] = entries;
    ok(/^[a-f0-9-]+$/i.test(guid), "无效下载标识");
    const bytes = await Deno.readFile(join(dir, guid));
    const mime = await page.evaluate((url) => globalThis.__studioDownloads.types.get(url), url);
    ok(typeof mime === "string", "没有观测到本次下载的 Blob 类型");
    record({
      name,
      mime,
      size: bytes.length,
      sha256: Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (b) => b.toString(16).padStart(2, "0"),
      ).join(""),
    });
    return { name, bytes, mime };
  } finally {
    try {
      await page.evaluate(() => {
        if (globalThis.__studioDownloads) {
          URL.createObjectURL = globalThis.__studioDownloads.original;
          delete globalThis.__studioDownloads;
        }
      });
      await client.send("Browser.setDownloadBehavior", { behavior: "deny" });
    } finally {
      await client.detach();
    }
  }
}
