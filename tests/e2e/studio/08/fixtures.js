// SPDX-License-Identifier: GPL-3.0-or-later
// 全为固定虚构样例。编译验证不接受参数、网页内容或外部样例。
export const sample = [
  "{",
  '  "order_id": 1042,',
  '  "buyer": { "name": "小林" },',
  '  "items": [{ "sku": "P01", "qty": 2 }],',
  '  "remark": null,',
  '  "tags": []',
  "}",
].join("\n");
export const multi = [
  '{"order_id":1042,"amount":120,"remark":null,"tags":[],"buyer":{"name":"林"},"items":[{"sku":"P01","qty":2}]}',
  '{"order_id":1048,"amount":"120.50","coupon":"SAVE10","remark":null,"tags":[],"buyer":{"name":"陈"},"items":[{"sku":"P02","qty":1}]}',
].join("\n");
export const unusual = JSON.stringify({
  "typealias": 1,
  "Class": "A",
  "class": true,
  "unknown": 1,
  "never": null,
  "symbol": false,
  "   ": 0,
  "_": 1,
  "___": 2,
  "new__field": 1,
  "x__y": 2,
  "x_y": 3,
  "__proto__x": 4,
  "constructor": "X",
  ['x"\\\n\t\r\b\f\u0000\u001f\u2028' + "$" + "{name}"]: true,
  "left": { "item": { "x": 1 } },
  "right": { "ITEM": { "y": "a" } },
  "rows": [[null, "x"], null],
  "empty": {},
});
export const fixes = {
  amount: ["BigDecimal", false],
  coupon: ["String", true],
  remark: ["String", true],
  tags: ["String", false],
};
