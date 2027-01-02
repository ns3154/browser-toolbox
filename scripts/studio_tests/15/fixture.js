// SPDX-License-Identifier: GPL-3.0-or-later
export const origin = "https://docs.example.test/api/orders";
export const external = [
  ["RFC 9110 HTTP 语义规范", "https://www.rfc-editor.org/rfc/rfc9110"],
  ["ISO 8601 日期时间格式", "https://www.iso.org/iso-8601-date-and-time-format.html"],
  ["JSON Pointer 标准文档", "https://datatracker.ietf.org/doc/html/rfc6901"],
];
export const markdownText = external.map(([title, url]) => "- [" + title + "](" + url + ")").join(
  "\n",
);
export const orders =
  '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>订单接口接入指南</title><link rel="icon" href="data:,"><body style="padding-top:140px"><h1>订单接口接入指南</h1><h2 id="pagination">分页查询</h2>' +
  '<p id="part" style="padding-inline:16px"><a href="./changelog#v2">变更记录 v2</a> <a href="/guides/auth">鉴权说明</a></p>' +
  '<a href="/errors">错误码</a><a href="/start">开始</a><a href="?limit=10">十项</a><a href="?limit=20">二十项</a>' +
  '<a href="/errors">错误信息</a><a href="/start">再次开始</a>' +
  external.map(([title, url]) => '<a href="' + url + '">' + title + "</a>").join(" ") +
  '<a href="' + external[0][1] + '">规范副本</a></body></html>';
