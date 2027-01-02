// SPDX-License-Identifier: GPL-3.0-or-later
export const selection = "推荐使用游标分页（cursor）";
export const orders =
  `<!doctype html><meta charset="utf-8"><title>订单接口接入指南</title><link rel="icon" href="data:,">
<nav>无关导航</nav><article><h1>订单接口接入指南</h1><p>作者：接口平台组</p><p>更新于 2026-12-18</p>
<h2 id="pagination">分页查询</h2><p>查询历史订单时推荐使用游标分页（cursor），避免深翻页导致排序抖动。</p>
<blockquote>游标仅保证同一次筛选条件下的连续读取，请勿跨筛选复用。</blockquote>
<figure><img alt="游标翻页示意图" src="/images/cursor.png"></figure>
<table><tr><th>参数</th><th>类型</th><th>必填</th><th>说明</th></tr>
<tr><td>cursor</td><td>string</td><td>否</td><td>上一页返回的游标，首页留空</td></tr>
<tr><td>limit</td><td>integer</td><td>否</td><td>每页数量，1–100，默认 20</td></tr>
<tr><td>status</td><td>string</td><td>否</td><td>PAID / PENDING / REFUND</td></tr></table>
<h3>请求示例（GET）</h3><pre><code class="language-http">GET /v2/orders?limit=20&amp;status=PAID HTTP/1.1
Accept: application/json</code></pre>
<h3>响应示例（200 OK）</h3><pre><code class="language-json">{
  "items": [{ "id": 1042, "amount": 120.00 }],
  "next_cursor": "eyJpZCI6MTA0Mn0="
}</code></pre>
<h2 id="error-codes">错误码</h2><p>ORD_4001</p></article><aside>无关推荐</aside>`;
