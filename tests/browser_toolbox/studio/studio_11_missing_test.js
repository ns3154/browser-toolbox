// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { review } from "../../../pages/tools/studio/curl_convert/generate.js";
import { parseCurl } from "../../../pages/tools/studio/curl_convert/parse.js";

Deno.test("11 独立环境不加载注册表，正式出口禁止降级", () => {
  assert.equal(globalThis.BrowserToolboxToolRegistry, undefined);
  assert.throws(
    () => review(parseCurl("curl https://example.test"), new Map(), "javascript", false),
    { code: "UNSUPPORTED_TYPE" },
  );
});
