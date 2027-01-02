// SPDX-License-Identifier: GPL-3.0-or-later
import { ok } from "node:assert/strict";

export const orders = "https://docs.example.test/api/orders";
const cursor = "https://docs.example.test/images/cursor.png";

// 每张来源页各自消耗一次声明。只允许主框架的文档与图片，加载完成即封口。
export function docsRoutes(html, cursorPng, pagination = false) {
  ok(typeof html === "string" && html.trim(), "缺少合成文档");
  const pending = new Map([[orders, {
    type: "document",
    contentType: "text/html; charset=utf-8",
    body: html,
  }]]);
  if (cursorPng !== undefined) {
    ok(
      cursorPng instanceof Uint8Array &&
        [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => cursorPng[i] === b),
      "游标图必须是 PNG 字节",
    );
    pending.set(cursor, { type: "image", contentType: "image/png", body: cursorPng });
  }
  const served = [];
  return {
    served,
    finished: false,
    take(url, method, type, main) {
      // 协议层可能剥离片段，页面地址仍须由调用方逐字校验。
      if (pagination && url === orders + "#pagination") url = orders;
      const response = pending.get(url);
      if (
        method !== "GET" || !main || response?.type !== type || !response ||
        (!served.length && url !== orders)
      ) return null;
      pending.delete(url);
      served.push(url);
      return {
        status: 200,
        contentType: response.contentType,
        body: response.body,
        headers: { "cache-control": "no-store" },
      };
    },
    finish() {
      const missing = [...pending.keys()];
      pending.clear();
      this.finished = true;
      ok(!missing.length, "未加载声明的资源 " + missing.join(","));
    },
  };
}

// 只输出固定枚举。未知路径、查询、片段、发起栈及请求头均不进入报告。
export function docsDiagnostic(target, request) {
  if (target.origin !== "https://docs.example.test") return null;
  const category = new Map([
    [orders, "文档"],
    [orders + "#pagination", "章节"],
    [cursor, "游标图"],
    [orders + "?limit=10", "分页链接"],
    [orders + "?limit=20", "分页链接"],
    ...["/api/changelog", "/api/changelog#v2", "/guides/auth", "/errors", "/start"].map(
      (path) => [target.origin + path, "站内链接"],
    ),
    [target.origin + "/favicon.ico", "默认图标"],
  ]).get(target.href) ?? "未声明地址";
  const type = request.initiator()?.type;
  const initiator = ["parser", "script", "preload", "preflight", "other"].includes(type)
    ? type
    : "未知";
  return { category, initiator };
}
