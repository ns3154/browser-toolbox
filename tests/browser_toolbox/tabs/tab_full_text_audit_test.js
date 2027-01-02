// SPDX-License-Identifier: GPL-3.0-or-later
// 确保扩展审计只放行既有固定本地资源，不放行任意路径或额外调用。
import assert from "node:assert/strict";
import { auditNetworkLines } from "../../../scripts/release/audit_network_usage.js";

Deno.test("命令面板的固定本地模板仅允许一个指定调用点", () => {
  const file = "pages/command_center/command_panel_page.js";
  const line =
    'fetch(chrome.runtime.getURL("pages/command_center.html")).then((response) => response.text()),';
  assert.equal(auditNetworkLines(file, line).findings.length, 0);
  assert.ok(auditNetworkLines("pages/popup/action.js", line).findings.length);
  assert.ok(
    auditNetworkLines(file, line.replace("pages/command_center.html", "other.html")).findings
      .length,
  );
  assert.ok(auditNetworkLines(file, `${line} fetch(other);`).findings.length);
  assert.ok(auditNetworkLines(file, `${line}\n${line}`).findings.length);
});

Deno.test("既有静态帮助链接不允许变形或附带额外请求", () => {
  const file = "pages/popup/popup_renderer.js";
  const line = 'link.href = "https://github.com/ns3154/browser-toolbox/blob/main/docs/permissions.md";';
  assert.equal(auditNetworkLines(file, line).findings.length, 0);
  assert.ok(auditNetworkLines("pages/tab_list.html", line).findings.length);
  assert.ok(auditNetworkLines(file, line.replace("ns3154/browser-toolbox", "other/repo")).findings.length);
  assert.ok(auditNetworkLines(file, `${line} fetch(other);`).findings.length);
});

Deno.test("全文搜索页和扫描器不得绕过网络审计", () => {
  for (
    const file of [
      "pages/tab_full_text_search/tab_full_text_search.js",
      "content_scripts/browser_toolbox/tabs/tab_full_text_scanner.js",
    ]
  ) {
    for (
      const line of [
        'fetch("https://example.invalid")',
        'new WebSocket("wss://example.invalid")',
        'navigator.sendBeacon("/endpoint")',
      ]
    ) {
      assert.ok(auditNetworkLines(file, line).findings.length);
    }
  }
});
