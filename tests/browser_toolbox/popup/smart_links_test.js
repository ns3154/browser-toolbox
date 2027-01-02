// SPDX-License-Identifier: GPL-3.0-or-later
// 测试数据均为自包含的虚构网址，不依赖本机资料或浏览器。
import assert from "node:assert/strict";
import { buildLinkOutput, inspectDisplayLink } from "../../../lib/browser_toolbox/links/smart_links.js";

Deno.test("清理说明只返回跟踪键名和安全保留片段，不返回删除的值", () => {
  const result = buildLinkOutput([{
    title: "资料",
    url:
      "https://example.test/p?session=FAKE_SECRET&utm_source=FAKE_TRACKING&state=open&x=%2b#part",
  }], { format: "markdown", stripTracking: true, includeReviewDetails: true });
  const row = result.rows[0];
  assert.deepEqual(row.removedKeys, ["utm_source"]);
  assert.deepEqual(row.keptParts, ["state=open", "x=%2b", "#part"]);
  assert.equal(
    result.text.slice(row.urlStart, row.urlEnd),
    "https://example.test/p?state=open&amp;x=%2b#part",
  );
  assert.doesNotMatch(JSON.stringify(result), /FAKE_SECRET|FAKE_TRACKING/);
  const ordinary = buildLinkOutput([{
    title: "资料",
    url: "https://example.test/?utm_source=demo",
  }], {
    format: "url",
    stripTracking: true,
  });
  assert.equal(Object.hasOwn(ordinary.rows[0], "keptParts"), false);
});

const cases = [
  [
    "N01",
    "https://example.test/articles/how-we-repair-a-longstanding-cache-invalidation-bug",
    "长文章",
    false,
    "url",
    "https://example.test/articles/how-we-repair-a-longstanding-cache-invalidation-bug",
  ],
  [
    "N02",
    "https://example.test/manual#chapter-12-a-long-introduction-to-practical-web-testing",
    "手册",
    false,
    "url",
    "https://example.test/manual#chapter-12-a-long-introduction-to-practical-web-testing",
  ],
  [
    "N03",
    "https://example.test/issues?state=open&x=a%20b",
    "公开问题",
    false,
    "url",
    "https://example.test/issues?state=open&x=a%20b",
  ],
  [
    "N04",
    "https://example.test/issues?key=PROJ-123",
    "公开工单",
    false,
    "url",
    "https://example.test/issues?key=PROJ-123",
  ],
  [
    "N05",
    "https://example.test/regions?code=CN",
    "地区",
    false,
    "url",
    "https://example.test/regions?code=CN",
  ],
  [
    "N06",
    "https://example.test/docs/status",
    "HTTP code: 200",
    false,
    "title",
    "HTTP code: 200\nhttps://example.test/docs/status",
  ],
  [
    "E01",
    "https://example.test/p?q=a%20b+c&utm_source=sample&x=%2b",
    "编码",
    true,
    "url",
    "https://example.test/p?q=a%20b+c&x=%2b",
    "tracking",
    1,
  ],
  [
    "E02",
    "https://example.test/p?item=1&item=2&empty=&utm_medium=email&item=3#part",
    "重复键",
    true,
    "url",
    "https://example.test/p?item=1&item=2&empty=&item=3#part",
    "tracking",
    1,
  ],
  [
    "E03",
    "https://example.test/p?x=&flag&x=0&utm_id=sample",
    "空值",
    true,
    "url",
    "https://example.test/p?x=&flag&x=0",
    "tracking",
    1,
  ],
  [
    "E04",
    "https://example.test/%E4%B8%AD%E6%96%87?lang=%e4%b8%ad&utm_campaign=sample#%E7%AC%AC1%E7%AB%A0",
    "中文路径",
    true,
    "url",
    "https://example.test/%E4%B8%AD%E6%96%87?lang=%e4%b8%ad#%E7%AC%AC1%E7%AB%A0",
    "tracking",
    1,
  ],
  [
    "E05",
    "https://xn--fsqu00a.xn--0zwm56d/%E8%B7%AF%E5%BE%84?lang=zh",
    "国际化域名",
    false,
    "url",
    "https://xn--fsqu00a.xn--0zwm56d/%E8%B7%AF%E5%BE%84?lang=zh",
  ],
  [
    "E06",
    "https://example.test/a(b)?x=1&copy=2&notin;=x",
    "技术 [A] & B",
    false,
    "markdown",
    "[技术 \\[A\\] &amp; B](https://example.test/a\\(b\\)?x=1&amp;copy=2&amp;notin;=x)",
  ],
  [
    "E07",
    "https://example.test/p?x=%2f&x=%2F&utm_source=sample",
    "大小写",
    true,
    "url",
    "https://example.test/p?x=%2f&x=%2F",
    "tracking",
    1,
  ],
  [
    "E08",
    "https://example.test:8443/path/?q=a%20b#section",
    "端口",
    false,
    "url",
    "https://example.test:8443/path/?q=a%20b#section",
  ],
  [
    "T01",
    "https://example.test/article?utm_source=news&ref=partner",
    "文章",
    false,
    "url",
    "https://example.test/article?utm_source=news&ref=partner",
  ],
  [
    "T02",
    "https://example.test/p?utm_source=mail&UTM_SOURCE=upper&utm_Source=mixed",
    "键名大小写",
    true,
    "url",
    "https://example.test/p?UTM_SOURCE=upper&utm_Source=mixed",
    "tracking",
    1,
  ],
  [
    "T03",
    "https://www.bilibili.com/video/BV1example?spm_id_from=sample",
    "视频",
    true,
    "url",
    "https://www.bilibili.com/video/BV1example?spm_id_from=sample",
  ],
  [
    "T04",
    "https://www.bilibili.com.evil.test/video/BV1example?spm_id_from=sample",
    "仿冒后缀",
    true,
    "url",
    "https://www.bilibili.com.evil.test/video/BV1example?spm_id_from=sample",
  ],
  [
    "T05",
    "https://example.test/p?ref=doc&from=home&source=app&utm_content=sample",
    "业务来源",
    true,
    "url",
    "https://example.test/p?ref=doc&from=home&source=app",
    "tracking",
    1,
  ],
  [
    "T06",
    "https://example.test/app?utm_term=sample#/orders/123?tab=detail",
    "路由",
    true,
    "url",
    "https://example.test/app#/orders/123?tab=detail",
    "tracking",
    1,
  ],
  [
    "T07",
    "https://example.test/p?utm_source=one&x=1&utm_source=two&gclid=three",
    "重复跟踪",
    true,
    "url",
    "https://example.test/p?x=1",
    "tracking",
    3,
  ],
  [
    "T08",
    "https://www.youtube.com/watch?v=abc123&si=sample",
    "视频",
    true,
    "url",
    "https://www.youtube.com/watch?v=abc123&si=sample",
  ],
  [
    "S01",
    "https://example.test/oauth/callback?code=FAKE-CODE-ONE&state=open",
    "回调",
    false,
    "url",
    "",
    "callback",
  ],
  [
    "S02",
    "https://example.test/download?X-Amz-Algorithm=FAKE-ALGORITHM&X-Amz-Signature=FAKE-SIGNATURE",
    "下载",
    false,
    "url",
    "",
    "signature",
  ],
  ["S03", "https://example.test/private-key/FAKE-KEY-MATERIAL", "材料", false, "url", "", "path"],
  [
    "S04",
    "https://example.test/go?redirect=https%3A%2F%2Fexample.test%2Foauth%2Fcallback%3Fcode%3DFAKE-CODE",
    "跳转",
    false,
    "url",
    "",
    "nested",
  ],
  ["S05", "https://example.test/p?value=%E0%A4%A", "坏编码", false, "url", "", "malformed"],
  [
    "S06",
    "https://example.test/article?token=FAKE-TOKEN-ONE&lang=zh",
    "分享 FAKE-TOKEN-ONE",
    false,
    "title",
    "example.test\nhttps://example.test/article?lang=zh",
    "session",
  ],
  [
    "S07",
    "https://FAKE_USER:FAKE_PASSWORD@example.test/articles?x=1",
    "登录资料 FAKE_PASSWORD",
    false,
    "title",
    "example.test\nhttps://example.test/articles?x=1",
    "credentials",
  ],
  [
    "S08",
    "https://example.test/oauth/callback?code=CN&state=open",
    "短回调码",
    false,
    "url",
    "",
    "callback",
  ],
  ["S09", "javascript:alert(1)", "脚本链接", false, "url", "", "restricted"],
  ["S10", "chrome://settings/", "内部设置", false, "url", "", "restricted"],
];

assert.equal(cases.length, 32);
Deno.test("列表展示与完整单条复核的安全字段一致，不返回内部检查数据", () => {
  const checks = [
    ...cases.map(([, url, title]) => ({ url, title })),
    { title: "标题 token=SAMPLE_98765", url: "https://safe.test/docs" },
    { title: "标题\u200b", url: "https://safe.test/%E4%B8%AD" },
    { title: "回显", url: "https://safe.test/p?sid=SAMPLE_98765&next=SAMPLE_98765" },
    { title: "回调", url: "https://safe.test/#/callback?state=SAMPLE_98765" },
    { title: "媒体", url: "https://safe.test/p?newsid=1&goodsId=2#post" },
    { title: "不可用", url: "" },
  ];
  for (const item of checks) {
    const { title, url, status, reason } = buildLinkOutput([item], { format: "url" }).rows[0];
    assert.deepEqual(inspectDisplayLink(item), { title, url, status, reason });
  }
});

for (const [id, url, title, stripTracking, format, expected, reason = "", removed = 0] of cases) {
  Deno.test(`智能链接样例 ${id}`, () => {
    const result = buildLinkOutput([{ title, url }], { format, stripTracking });
    const row = result.rows[0];
    const isExcluded = !expected;
    const isReview = reason === "session" || reason === "credentials";
    assert.equal(result.text, expected);
    assert.equal(row.reason, reason);
    assert.equal(
      row.status,
      isExcluded ? "excluded" : isReview ? "review" : removed ? "cleaned" : "kept",
    );
    assert.equal(result.count, isExcluded ? 0 : 1);
    assert.equal(result.excluded, isExcluded ? 1 : 0);
    assert.equal(result.cleaned, removed ? 1 : 0);
    assert.equal(result.removed, removed);
    assert.equal(result.review, isReview);
    assert.equal(result.tooLarge, false);
    assert.equal(row.index, 0);
    assert.equal(row.start, isExcluded ? null : 0);
    assert.equal(row.end, isExcluded ? null : expected.length);
    if (isExcluded) assert.deepEqual([row.title, row.host, row.url], ["", "", ""]);
  });
}

Deno.test("业务编号保留大小写、编码、标题和全部输出格式", () => {
  const names = [
    "goodsId",
    "newsId",
    "businessId",
    "classId",
    "addressId",
    "processId",
    "goods_id",
    "news_id",
    "business_id",
    "class_id",
    "address_id",
    "process_id",
    "statusId",
    "analysisId",
    "axisId",
    "assessId",
    "assess_id",
    "ASSESS_ID",
    "business_Id",
    "BUSINESS_ID",
    "goods_Id",
    "status_id",
    "goodsID",
    "GOODS_ID",
    "goods.id",
    "goods-id",
    "good%73Id",
    "goods%49d",
    "goods%5Fid",
    "goods%255Fid",
  ];
  for (const name of names) {
    const title = `业务 ${name}=123`;
    const original =
      `https://shop.example.test/item?${name}=123&empty=&x=%2f&x=%2F&utm_source=campaign#details`;
    for (const stripTracking of [false, true]) {
      const expected = stripTracking ? original.replace("&utm_source=campaign", "") : original;
      for (const format of ["url", "title", "markdown"]) {
        const result = buildLinkOutput([{ title, url: original }], {
          format,
          stripTracking,
          includeReviewDetails: true,
        });
        const message = `${name} / ${format} / ${stripTracking}`;
        assert.equal(result.rows[0].url, expected, message);
        assert.equal(result.rows[0].title, title, message);
        assert.equal(result.rows[0].status, stripTracking ? "cleaned" : "kept", message);
        assert.equal(result.rows[0].reason, stripTracking ? "tracking" : "", message);
        const outputUrl = format === "markdown" ? expected.replaceAll("&", "&amp;") : expected;
        assert.equal(result.text.slice(result.rows[0].urlStart, result.rows[0].urlEnd), outputUrl);
        if (format === "title") assert.equal(result.text, `${title}\n${expected}`, message);
        if (format === "url") assert.equal(result.text, expected, message);
        if (stripTracking) {
          assert.deepEqual(result.rows[0].keptParts, [
            `${name}=123`,
            "empty=",
            "x=%2f",
            "x=%2F",
            "#details",
          ], message);
        }
        assert.deepEqual(
          [result.count, result.merged, result.excluded, result.removed, result.review],
          [1, 0, 0, stripTracking ? 1 : 0, false],
          message,
        );
      }
    }
  }
});

Deno.test("典型新闻、商品链接及不同商品编号不应错误合并", () => {
  // 使用合成域名和编号，保留新闻及商品链接的典型结构。
  const items = [
    {
      title: "新闻报道",
      url: "https://news.example.test/shares/tuwen.html?newsId=101",
    },
    {
      title: "分类新闻报道",
      url: "https://paper.example.test/xcq/NewsDetail?classId=3&newsId=202",
    },
    {
      title: "商品",
      url: "https://mall.example.test/goods1.html?goods_id=303",
    },
    { title: "商品甲", url: "https://shop.example.test/detail?goodsId=101&utm_source=one" },
    { title: "商品乙", url: "https://shop.example.test/detail?goodsId=102&utm_source=two" },
    { title: "商品甲副本", url: "https://shop.example.test/detail?goodsId=101&utm_source=three" },
  ];
  const result = buildLinkOutput(items, { format: "title", stripTracking: true, merge: true });
  assert.deepEqual(result.rows.map((row) => [row.title, row.url, row.status]), [
    [items[0].title, items[0].url, "kept"],
    [items[1].title, items[1].url, "kept"],
    [items[2].title, items[2].url, "kept"],
    [items[3].title, "https://shop.example.test/detail?goodsId=101", "cleaned"],
    [items[4].title, "https://shop.example.test/detail?goodsId=102", "cleaned"],
    [items[5].title, "https://shop.example.test/detail?goodsId=101", "merged"],
  ]);
  assert.deepEqual([result.count, result.merged, result.excluded, result.review], [5, 1, 0, false]);
  assert.equal(result.text.includes("商品甲\nhttps://shop.example.test/detail?goodsId=101"), true);
  assert.equal(result.text.includes("商品乙\nhttps://shop.example.test/detail?goodsId=102"), true);
});

Deno.test("会话字段及其前缀和编码变体仍受保护", () => {
  const names = [
    "sid",
    "SID",
    "sId",
    "%73id",
    "%2573id",
    "sessionId",
    "session_id",
    "appSessionId",
    "app.sessionId",
    "app_session_id",
    "JSESSIONID",
    "PHPSESSID",
    "appSid",
    "appSID",
    "appsid",
    "app_sid",
    "app-sid",
    "app.sid",
    "app_sId",
    "app_sess_id",
    "appSessId",
    "appSESS_ID",
    "appSESSId",
    "phpsessId",
    "phpsess_id",
    "phpSESS_ID",
    "app_s_id",
    "app_s_Id",
    "appS_Id",
    "%61pp%53id",
    "app%2553id",
    "app%5Fsid",
    "app%5Fsess%5Fid",
    "app%53ESS%5FID",
    "php%73ess%49d",
    "php%73ess%5Fid",
    "php%53ESS%255FID",
    "app%5Fs%5Fid",
    "app%255Fs%255FId",
    "appS%5FId",
  ];
  for (const name of names) {
    const secret = "FAKE_SESSION_98765";
    for (const location of ["query", "fragment", "callback", "nested"]) {
      const inner = `https://example.test/p?${name}=${secret}`;
      const url = location === "fragment"
        ? `https://example.test/p#${name}=${secret}`
        : location === "callback"
        ? `https://example.test/oauth/callback?${name}=${secret}`
        : location === "nested"
        ? `https://example.test/go?next=${encodeURIComponent(inner)}`
        : inner;
      for (const format of ["url", "title", "markdown"]) {
        const result = buildLinkOutput([{ title: `秘密 ${secret}`, url }], { format });
        const message = `${name} / ${location} / ${format}`;
        assert.equal(JSON.stringify(result).includes(secret), false, message);
        if (location === "callback" || location === "nested") {
          assert.equal(result.rows[0].status, "excluded", message);
          assert.equal(result.rows[0].reason, location, message);
        } else {
          assert.equal(result.rows[0].status, "review", message);
          assert.equal(result.rows[0].reason, "session", message);
          assert.equal(result.rows[0].title, "example.test", message);
          assert.equal(result.rows[0].url, "https://example.test/p", message);
        }
      }
    }
  }
});

Deno.test("业务编号在片段、回调路径和嵌套链接中一致保留", () => {
  const urls = [
    "https://example.test/goodsId/101",
    "https://example.test/p#goodsId=101&news_id=202",
    "https://example.test/oauth/callback?goodsId=101&news_id=202",
    "https://example.test/go?next=https%3A%2F%2Fshop.example.test%2Fp%3FgoodsId%3D101",
  ];
  for (const url of urls) {
    const result = buildLinkOutput([{ title: "业务页面", url }], { format: "title" });
    assert.equal(result.text, `业务页面\n${url}`, url);
    assert.equal(result.rows[0].status, "kept", url);
    assert.equal(result.review, false, url);
  }
  for (const name of ["app_sid", "app_s_id", "appS_Id", "phpsess_id"]) {
    const mixed = buildLinkOutput([{
      title: "商品",
      url: `https://example.test/item?goodsId=101&${name}=FAKE_SECRET_123&news_id=202`,
    }], { format: "url" });
    assert.equal(mixed.rows[0].url, "https://example.test/item?goodsId=101&news_id=202", name);
    assert.equal(mixed.rows[0].reason, "session", name);
    assert.equal(JSON.stringify(mixed).includes("FAKE_SECRET_123"), false, name);
  }
});

Deno.test("常见业务编号连写按完整词识别，大小写、编码和位置一致", () => {
  const names = [
    "newsid", "NEWSID", "NeWsId", "goodsid", "GOODSID", "goodsID", "businessid",
    "BUSINESSID", "BusinessId", "classid", "CLASSID", "ClassId", "addressid", "processid",
    "statusid", "analysisid", "axisid", "assessid", "ASSESSID", "AssEss_Id", "ASSESS_ID",
    "new%73id", "goods%2569d", "business%49D", "class%255fid",
  ];
  for (const name of names) {
    const inner = `https://shop.example.test/item?${name}=101`;
    const urls = [
      inner,
      `https://shop.example.test/item#${name}=101`,
      `https://shop.example.test/oauth/callback?${name}=101`,
      `https://example.test/go?next=${encodeURIComponent(inner)}`,
    ];
    for (const url of urls) {
      for (const format of ["url", "title", "markdown"]) {
        const title = `业务 ${name}=101`;
        const result = buildLinkOutput([{ title, url }], { format });
        const message = `${name} / ${url} / ${format}`;
        assert.equal(result.rows[0].url, url, message);
        assert.equal(result.rows[0].title, title, message);
        assert.equal(result.rows[0].status, "kept", message);
        assert.equal(result.review, false, message);
      }
    }
  }
});

Deno.test("不同连写业务编号不会被清理或合并", () => {
  for (const name of ["newsid", "GOODSID", "BusinessID", "classid", "AsSeSsId"]) {
    const base = `https://example.test/item?${name}=`;
    const result = buildLinkOutput([
      { title: "甲", url: `${base}101&utm_source=a` },
      { title: "乙", url: `${base}102&utm_source=b` },
      { title: "甲副本", url: `${base}101&utm_source=c` },
    ], { format: "url", stripTracking: true, merge: true });
    assert.deepEqual(result.rows.map((row) => [row.status, row.url]), [
      ["cleaned", `${base}101`],
      ["cleaned", `${base}102`],
      ["merged", `${base}101`],
    ], name);
    assert.deepEqual([result.count, result.merged, result.review], [2, 1, false], name);
  }
});

Deno.test("会话和含糊连写在标题、路径和嵌套赋值中统一识别", () => {
  const names = [
    "sid", "Sid", "SID", "sess", "SESS", "appSid", "PHPSESSID", "app_s_Id", "appSESSId",
    "newsSid", "newSid", "newSID", "goodSid", "goodSID", "mySID", "mysid", "mysId",
    "appsid", "xyzsId", "new_sid", "as_sess_id",
    "%6dysId", "my%2553Id", "app%5Fs%255FId",
  ];
  const secret = "FAKE_NAME_SECRET_97531";
  for (const name of names) {
    const assignment = `${name}=${secret}`;
    const inner = `https://inner.test/p?${assignment}`;
    const cases = [
      [`https://example.test/p?${assignment}`, "review", "session"],
      [`https://example.test/p#${assignment}`, "review", "session"],
      [`https://example.test/oauth/callback?${assignment}`, "excluded", "callback"],
      [`https://example.test/go?next=${encodeURIComponent(inner)}`, "excluded", "nested"],
      [`https://example.test/p?data=${encodeURIComponent(assignment)}`, "excluded", "session"],
      [`https://example.test/p#data=${encodeURIComponent(assignment)}`, "excluded", "session"],
      [`https://example.test/p/${assignment}`, "excluded", "path"],
    ];
    for (const [url, status, reason] of cases) {
      const result = buildLinkOutput([{ title: "安全标题", url }], {
        format: "title",
        includeReviewDetails: true,
      });
      assert.equal(result.rows[0].status, status, `${name} / ${url}`);
      assert.equal(result.rows[0].reason, reason, `${name} / ${url}`);
      assert.doesNotMatch(JSON.stringify(result), /FAKE_NAME_SECRET_97531/, `${name} / ${url}`);
    }
    for (const title of [
      `说明 ${assignment}`,
      `说明 ${encodeURIComponent(assignment)}`,
      `说明 data=${assignment}`,
      `来源 https://other.test/p?${assignment}`,
    ]) {
      const result = buildLinkOutput([{ title, url: "https://example.test/safe" }], {
        format: "title",
      });
      assert.equal(result.rows[0].title, "example.test", `${name} / ${title}`);
      assert.equal(result.rows[0].reason, "title", `${name} / ${title}`);
      assert.equal(result.review, true, `${name} / ${title}`);
      assert.doesNotMatch(JSON.stringify(result), /FAKE_NAME_SECRET_97531/, `${name} / ${title}`);
    }
  }
});

Deno.test("REST 风格路径及片段使用相同编号边界，不扩大无关后缀", () => {
  const secret = "FAKE_PATH_SECRET_13579";
  for (const name of ["mysId", "my%73Id", "appsid", "xyzsId", "newSid", "sess", "app_s_Id"]) {
    for (const separator of ["/", "#"]) {
      const url = `https://example.test/p${separator}${name}/${secret}`;
      for (const format of ["url", "title", "markdown"]) {
        const result = buildLinkOutput([{ title: "页面", url }], { format });
        assert.equal(result.rows[0].status, "excluded", url);
        assert.equal(result.rows[0].reason, "path", url);
        assert.doesNotMatch(JSON.stringify(result), /FAKE_PATH_SECRET_13579/, url);
      }
    }
  }
  for (
    const name of [
      "newsid", "newsId", "NEWSID", "new%73id", "goodsid", "good%2573id", "assess_id",
      "sales_id", "nonsecret",
    ]
  ) {
    for (const separator of ["/", "#"]) {
      const url = `https://example.test/p${separator}${name}/101`;
      const result = buildLinkOutput([{ title: "业务页面", url }], { format: "title" });
      assert.equal(result.rows[0].url, url, url);
      assert.equal(result.rows[0].status, "kept", url);
      assert.equal(result.review, false, url);
    }
  }
  for (const source of [
    `https://origin.test/p/mysId/${secret}`,
    `https://origin.test/p#mysId/${secret}`,
  ]) {
    const result = buildLinkOutput([
      { title: "来源", url: source },
      { title: "复用", url: `https://other.test/p?ref=${secret}` },
      { title: `说明 ${secret}`, url: "https://safe.test/p" },
    ], { format: "title" });
    assert.equal(result.rows[0].status, "excluded", source);
    assert.equal(result.rows[1].status, "excluded", source);
    assert.equal(result.rows[2].title, "safe.test", source);
    assert.doesNotMatch(JSON.stringify(result), /FAKE_PATH_SECRET_13579/, source);
  }
  const encoded = "FAKE_PATH%25VALUE";
  const result = buildLinkOutput([
    { title: "来源", url: `https://origin.test/p/mysId/${encoded}` },
    { title: "复用", url: `https://other.test/p?ref=${encoded}` },
  ], { format: "url" });
  assert.deepEqual(result.rows.map((row) => row.reason), ["path", "session"]);
  assert.doesNotMatch(JSON.stringify(result), /FAKE_PATH/);
});

Deno.test("含糊编号只在显式合并时按最终网址去重并保留复核", () => {
  for (const name of ["mysId", "appsid", "xyzsId", "mySID"]) {
    for (const merge of [false, true]) {
      const result = buildLinkOutput([
        { title: "甲", url: `https://example.test/p?${name}=FAKE_FIRST_12345` },
        { title: "乙", url: `https://example.test/p?${name}=FAKE_SECOND_12345` },
      ], { format: "url", merge, includeReviewDetails: true });
      assert.deepEqual(result.rows.map((row) => [row.status, row.reason]), [
        ["review", "session"], merge ? ["merged", "merged"] : ["review", "session"],
      ], name);
      assert.deepEqual(
        [result.count, result.merged, result.review],
        merge ? [1, 1, true] : [2, 0, true],
        name,
      );
      assert.doesNotMatch(JSON.stringify(result), /FAKE_(FIRST|SECOND)_12345/, name);
    }
  }
});

Deno.test("嵌套含糊赋值的值不会经同批网址和标题回流", () => {
  for (const name of ["mysId", "appsid", "xyzsId", "appSESSId", "PHPSESSID"]) {
    const secret = "FAKE_NESTED_NAME_24680";
    for (const source of [
      `https://origin.test/p?data=${encodeURIComponent(`${name}=${secret}`)}`,
      `https://origin.test/p#data=${encodeURIComponent(`${name}=${secret}`)}`,
      `https://origin.test/p?data=${encodeURIComponent(`more=${name}=${secret}`)}`,
      `https://origin.test/p?next=${encodeURIComponent(`https://inner.test/p?${name}=${secret}`)}`,
      `https://origin.test/oauth/callback?${name}=${secret}`,
      `https://origin.test/p/${name}=${secret}`,
    ]) {
      const result = buildLinkOutput([
        { title: "来源", url: source },
        { title: "复用", url: `https://other.test/p?ref=${secret}` },
        { title: `说明 ${secret}`, url: "https://safe.test/p" },
      ], { format: "title", includeReviewDetails: true });
      assert.equal(result.rows[0].status, "excluded", source);
      assert.equal(result.rows[1].status, "excluded", source);
      assert.equal(result.rows[2].title, "safe.test", source);
      assert.doesNotMatch(JSON.stringify(result), /FAKE_NESTED_NAME_24680/, source);
    }
  }
});

Deno.test("14 个通用跟踪键逐一删除，大小写及未经验证的站点键原样保留", () => {
  for (
    const key of [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "utm_id",
      "gclid",
      "fbclid",
      "msclkid",
      "yclid",
      "ttclid",
      "twclid",
      "mc_cid",
      "mc_eid",
    ]
  ) {
    const url = `https://example.test/p?${key}=test&${key.toUpperCase()}=kept&x=%2f`;
    const result = buildLinkOutput([{ title: "页面", url }], {
      format: "url",
      stripTracking: true,
    });
    assert.equal(result.text, `https://example.test/p?${key.toUpperCase()}=kept&x=%2f`, key);
    assert.equal(result.cleaned, 1, key);
    assert.equal(result.removed, 1, key);
  }
  const raw = "https://www.zhihu.com/p?utm_psn=1&%75tm_source=2&ref=3&source=4";
  assert.equal(
    buildLinkOutput([{ title: "页面", url: raw }], { format: "url", stripTracking: true }).text,
    raw,
  );
});

Deno.test("风险先于跟踪处理：会话值、凭据和失效项不从任何返回字段回流", () => {
  const items = [
    {
      title: "前缀 SECRET-SESSION 后缀",
      url: "https://example.test/?token=SECRET-SESSION&utm_source=n&x=1",
    },
    { title: "USER-SECRET", url: "https://USER-SECRET:PASS-SECRET@example.test/p" },
    { title: "INVALID-SECRET", url: "https://example.test/INVALID-SECRET", invalid: true },
  ];
  const result = buildLinkOutput(items, { format: "title", stripTracking: true });
  const returned = JSON.stringify(result);
  for (const marker of ["SECRET-SESSION", "USER-SECRET", "PASS-SECRET", "INVALID-SECRET"]) {
    assert.equal(returned.includes(marker), false, marker);
  }
  assert.deepEqual(result.rows.map((row) => [row.status, row.reason]), [
    ["review", "session"],
    ["review", "credentials"],
    ["excluded", "invalid"],
  ]);
  assert.equal(result.review, true);
  assert.equal(result.excluded, 1);
  assert.equal(result.cleaned, 1);
  assert.equal(result.removed, 1);
});

Deno.test("剔除的敏感值在保留地址或说明中重现时，三种格式均跳过整项", () => {
  const cases = [
    [
      "https://example.test/p?token=FAKE_PRIVATE_VALUE_12345&ref=FAKE_PRIVATE_VALUE_12345&utm_source=mail",
      "session",
    ],
    [
      "https://example.test/p?token=FAKE_PRIVATE_VALUE_12345&ref=%46%41%4b%45_PRIVATE_VALUE_12345",
      "session",
    ],
    ["https://example.test/p?token=%46%41%4B%45_12345&ref=%2546%2541%254b%2545_12345", "session"],
    ["https://example.test/p?token=A%2BB123&ref=%41%2b%42%31%32%33", "session"],
    ["https://example.test/p?token=A%20B123&ref=A+B123", "session"],
    ["https://example.test/p/FAKE_PRIVATE_VALUE_12345?token=FAKE_PRIVATE_VALUE_12345", "session"],
    [
      "https://example.test/p?token=FAKE_PRIVATE_VALUE_12345#section-FAKE_PRIVATE_VALUE_12345",
      "session",
    ],
    [
      "https://example.test/p?token=FAKE_PRIVATE_VALUE_12345&FAKE_PRIVATE_VALUE_12345=public",
      "session",
    ],
    ["https://example.test/p?token=utm_source&utm_source=mail&x=1", "session"],
    ["https://name:FAKE_PASSWORD_12345@example.test/p?ref=FAKE_PASSWORD_12345", "credentials"],
    ["https://FAKE_USER_12345:pass@example.test/p#FAKE_USER_12345", "credentials"],
    ["https://example.test/p?ref=FAKE_FRAGMENT_12345#token=FAKE_FRAGMENT_12345", "session"],
    ["https://example.test/p?ref=%46AKE_FRAGMENT_12345#%74oken=FAKE_FRAGMENT_12345", "session"],
    ["https://example.test/p?data=token%3DFAKE_EMBEDDED_12345&ref=FAKE_EMBEDDED_12345", "session"],
    [
      "https://example.test/p?token=FAKE_SEMICOLON_12345;other=1&ref=FAKE_SEMICOLON_12345",
      "session",
    ],
    [
      "https://example.test/p?ref=FAKE_SEMICOLON_12345#token=FAKE_SEMICOLON_12345;other=1",
      "session",
    ],
    ["https://example.test/p?token=A%2BB123#A+B123", "session"],
  ];
  for (const [url, reason] of cases) {
    for (const format of ["url", "title", "markdown"]) {
      for (const includeReviewDetails of [false, true]) {
        const result = buildLinkOutput([{ title: "测试页面", url }], {
          format,
          stripTracking: true,
          includeReviewDetails,
        });
        assert.equal(result.text, "", `${format}: ${url}`);
        assert.equal(result.rows[0].status, "excluded", url);
        assert.equal(result.rows[0].reason, reason, url);
        assert.deepEqual([result.rows[0].title, result.rows[0].host, result.rows[0].url], [
          "",
          "",
          "",
        ]);
        assert.equal(result.count, 0);
        assert.equal(result.excluded, 1);
        assert.doesNotMatch(JSON.stringify(result), /FAKE_|A%2BB123|A\+B123|A%20B123/);
      }
    }
  }
});

Deno.test("同批中已剔除的敏感值不会经其他项的网址、说明或标题回流", () => {
  const input = [
    { title: "来源", url: "https://origin.test/p?token=FAKE_BATCH_SECRET_98765" },
    { title: "正常项目", url: "https://other.test/p?ref=FAKE_BATCH_SECRET_98765&utm_source=mail" },
    { title: "说明 FAKE_BATCH_SECRET_98765", url: "https://safe.test/p?state=open" },
    { title: "可分享", url: "https://safe.test/p?state=open&code=CN&key=PROJ-123" },
  ];
  for (const format of ["url", "title", "markdown"]) {
    const result = buildLinkOutput(input, {
      format,
      stripTracking: true,
      includeReviewDetails: true,
    });
    assert.equal(result.rows[1].status, "excluded");
    assert.equal(result.rows[1].reason, "session");
    assert.equal(result.rows[2].title, "safe.test");
    assert.equal(result.rows[2].reason, "title");
    assert.equal(result.rows[3].url, input[3].url);
    assert.doesNotMatch(JSON.stringify(result), /FAKE_BATCH_SECRET_98765/);
  }
});

Deno.test("整项排除的直接嵌套敏感赋值仍阻止同批网址与标题回流", () => {
  const secret = "FAKE_SECRET_12345";
  for (
    const source of [
      `https://origin.test/p?data=token%3D${secret}`,
      `https://origin.test/p?data=access_token%253D${secret}`,
      `https://origin.test/p#data=token%3D${secret}`,
    ]
  ) {
    const input = [
      { title: "来源", url: source },
      { title: "重复值", url: `https://other.test/p?ref=%46AKE_SECRET_12345&utm_source=mail` },
      { title: `标题 ${secret}`, url: "https://safe.test/title?state=open" },
      { title: "正常业务页", url: "https://safe.test/p?state=open&code=CN&q=a%20b+c&x=%2f" },
    ];
    for (const format of ["url", "title", "markdown"]) {
      for (const stripTracking of [false, true]) {
        for (const ordered of [input, [...input].reverse()]) {
          const result = buildLinkOutput(ordered, {
            format,
            stripTracking,
            includeReviewDetails: true,
          });
          const row = (url) => result.rows[ordered.findIndex((item) => item.url === url)];
          assert.equal(row(source).status, "excluded", source);
          assert.equal(row(input[1].url).status, "excluded", source);
          assert.equal(row(input[1].url).reason, "session", source);
          assert.equal(row(input[2].url).title, "safe.test", source);
          assert.equal(row(input[2].url).reason, "title", source);
          assert.equal(row(input[3].url).url, input[3].url, source);
          assert.equal(row(input[3].url).status, "kept", source);
          assert.doesNotMatch(JSON.stringify(result), /FAKE_SECRET_12345|%46AKE_SECRET_12345/);
        }
      }
    }
  }
});

Deno.test("嵌套赋值的批次敏感值数量沿用原有上界", () => {
  for (const count of [256, 257]) {
    const fields = Array.from(
      { length: count },
      (_, index) => `data${index}=token%3DNESTED_SECRET_${index}`,
    ).join("&");
    const result = buildLinkOutput([
      { title: "来源", url: `https://origin.test/p?${fields}` },
      { title: "普通页", url: "https://safe.test/p?state=open" },
    ], { format: "url", includeReviewDetails: true });
    assert.equal(result.rows[0].status, "excluded");
    assert.equal(result.rows[1].status, count === 256 ? "kept" : "excluded");
    assert.doesNotMatch(JSON.stringify(result), /NESTED_SECRET_/);
  }
});

Deno.test("嵌套赋值只记录已识别的敏感值，普通赋值及短词边界不受影响", () => {
  const input = [
    {
      title: "来源",
      url: "https://origin.test/p?data=token%3Dmail&more=password%3DFAKE_SECOND_12345",
    },
    { title: "短值重复", url: "https://other.test/p?ref=mail" },
    { title: "长值重复", url: "https://other.test/p?ref=FAKE_SECOND_12345" },
    { title: "Email 文档", url: "https://safe.test/p?ref=mailing&data=state%3Dopen&x=%2f" },
    { title: "普通赋值", url: "https://safe.test/p?ref=open" },
  ];
  const result = buildLinkOutput(input, { format: "url", includeReviewDetails: true });
  assert.deepEqual(result.rows.map((row) => row.status), [
    "excluded",
    "excluded",
    "excluded",
    "kept",
    "kept",
  ]);
  assert.equal(result.rows[3].title, input[3].title);
  assert.equal(result.rows[3].url, input[3].url);
  assert.equal(result.rows[4].url, input[4].url);
  assert.doesNotMatch(JSON.stringify(result), /FAKE_SECOND_12345|ref=mail"/);
});

Deno.test("独立敏感字段安全移除后，正常业务参数和原始编码保持不变", () => {
  const url =
    "https://example.test/p?session=FAKE_SECRET_98765&state=open&code=CN&key=PROJ-123&q=a%20b+c&x=%2f&x=%2F&empty=&utm_source=mail#part";
  const expected =
    "https://example.test/p?state=open&code=CN&key=PROJ-123&q=a%20b+c&x=%2f&x=%2F&empty=#part";
  const result = buildLinkOutput([{ title: "普通标题", url }], {
    format: "url",
    stripTracking: true,
    includeReviewDetails: true,
  });
  assert.equal(result.text, expected);
  assert.equal(result.rows[0].status, "review");
  assert.equal(result.rows[0].reason, "session");
  assert.deepEqual(result.rows[0].keptParts, [
    "state=open",
    "code=CN",
    "key=PROJ-123",
    "q=a%20b+c",
    "x=%2f",
    "x=%2F",
    "empty=",
    "#part",
  ]);
  assert.doesNotMatch(JSON.stringify(result), /FAKE_SECRET_98765/);
});

Deno.test("短敏感值只匹配完整语义片段，不误伤混合批次中的常见字符", () => {
  for (
    const [secret, normalUrl, normalTitle, repeated] of [
      ["t", "https://safe.test/path?state=open&note=important", "Testing", "ref=t"],
      ["1", "https://safe.test/v1?state=open&code=CN&page=20261", "版本 20261", "ref=1"],
      ["mail", "https://safe.test/p?ref=mailing&state=open", "Email 文档", "ref=mail"],
    ]
  ) {
    const input = [
      { title: "来源", url: `https://origin.test/p?token=${secret}&state=open` },
      { title: normalTitle, url: normalUrl },
      { title: "重复值", url: `https://other.test/p?${repeated}` },
    ];
    for (const format of ["url", "title", "markdown"]) {
      const result = buildLinkOutput(input, { format, includeReviewDetails: true });
      assert.equal(result.rows[0].status, "review", secret);
      assert.equal(result.rows[1].status, "kept", secret);
      assert.equal(result.rows[1].url, normalUrl, secret);
      assert.equal(result.rows[1].title, normalTitle, secret);
      assert.equal(result.rows[2].status, "excluded", secret);
      assert.equal(result.rows[2].reason, "session", secret);
    }
  }
  const embedded = buildLinkOutput([
    { title: "来源", url: "https://origin.test/p?token=secretlowercase" },
    { title: "页面", url: "https://safe.test/p?ref=prefixsecretlowercasesuffix" },
  ], { format: "url" });
  assert.equal(embedded.rows[1].status, "excluded");
  assert.equal(embedded.rows[1].reason, "session");
});

Deno.test("查询中的加号和编码加号语义不同，普通百分号标题不受影响", () => {
  const input = [
    {
      title: "来源",
      url: "https://origin.test/p?token=A%2BB123&ref=A+B123&state=open",
    },
    { title: "100% 完成", url: "https://safe.test/p?q=A+B123&x=%2f" },
  ];
  for (const format of ["url", "title", "markdown"]) {
    const result = buildLinkOutput(input, { format, includeReviewDetails: true });
    assert.equal(result.rows[0].status, "review");
    assert.equal(result.rows[0].url, "https://origin.test/p?ref=A+B123&state=open");
    assert.equal(result.rows[1].status, "kept");
    assert.equal(result.rows[1].url, input[1].url);
    assert.equal(result.rows[1].title, input[1].title);
  }
});

Deno.test("短符号值不与网址结构符号混淆，完整业务参数重复时仍拦截", () => {
  for (const encoded of ["%2F", "%2B", "."]) {
    const input = [
      { title: "来源", url: `https://origin.test/p?token=${encoded}&state=open` },
      { title: "普通网址", url: "https://safe.test/path?ref=a+b&state=open" },
      { title: "重复值", url: `https://other.test/p?ref=${encoded}` },
    ];
    const result = buildLinkOutput(input, { format: "url", includeReviewDetails: true });
    assert.equal(result.rows[0].status, "review", encoded);
    assert.equal(result.rows[1].status, "kept", encoded);
    assert.equal(result.rows[1].url, input[1].url, encoded);
    assert.equal(result.rows[2].status, "excluded", encoded);
    assert.equal(result.rows[2].reason, "session", encoded);
  }
});

Deno.test("敏感值数量超过比较预算时保守停止输出", () => {
  const fields = Array.from({ length: 257 }, (_, index) => `token=FAKE_SECRET_${index}`)
    .join("&");
  const result = buildLinkOutput([
    { title: "来源", url: `https://origin.test/p?${fields}` },
    { title: "其他", url: "https://safe.test/p?state=open" },
  ], { format: "url", includeReviewDetails: true });
  assert.equal(result.text, "");
  assert.deepEqual(result.rows.map((row) => [row.status, row.reason]), [
    ["excluded", "session"],
    ["excluded", "session"],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /FAKE_SECRET_/);
});

Deno.test("单项超过比较工作量时只跳过该项，仍检查并保留其他可分享项", () => {
  const fields = Array.from({ length: 20 }, (_, index) => `token=FAKE_SECRET_${index}`).join("&");
  const result = buildLinkOutput([
    { title: "来源", url: `https://origin.test/p?${fields}` },
    { title: "大地址", url: `https://large.test/${"a".repeat(600_000)}` },
    { title: "正常项目", url: "https://safe.test/p?state=open&code=CN" },
  ], { format: "url", includeReviewDetails: true });
  assert.deepEqual(result.rows.map((row) => [row.status, row.reason]), [
    ["review", "session"],
    ["excluded", "session"],
    ["kept", ""],
  ]);
  assert.equal(result.rows[2].url, "https://safe.test/p?state=open&code=CN");
  assert.doesNotMatch(JSON.stringify(result), /FAKE_SECRET_/);
});

Deno.test("相对嵌套、片段、授权字段和其他标题地址不会泄漏凭据", () => {
  const paths = [
    ["/go?redirect=/oauth/callback?code=FAKE-RELATIVE", "nested"],
    ["/go?redirect=%2Foauth%2Fcallback%3Fcode%3DFAKE-RELATIVE", "nested"],
    ["/go?next=oauth/callback?code=FAKE-RELATIVE", "nested"],
    ["/oauth/callback#code=FAKE-CODE", "callback"],
    ["/oauth/callback#%63ode%3DFAKE-CODE", "callback"],
    ["/oauth/callback?code%3DFAKE-CODE", "callback"],
    ["/p#access_token=FAKE-ACCESS", "session"],
    ["/p#%61ccess_token%3DFAKE-ACCESS", "session"],
    ["/p?auth=FAKE-AUTH", "session"],
    ["/p?access=FAKE-ACCESS", "session"],
    ["/p?session=FAKE-SESSION", "session"],
    ["/p?id_token=FAKE-ID", "session"],
    ["/p?data=token%3DFAKE-EMBEDDED", "session"],
    ["/path/token%3DFAKE-PATH", "path"],
    ["/path/auth/FAKE-PATH", "path"],
    ["/path/access/FAKE-PATH", "path"],
    ["/path/session/FAKE-PATH", "path"],
    ["/path/id_token/FAKE-PATH", "path"],
  ];
  for (const [path, reason] of paths) {
    const result = buildLinkOutput([{ title: "安全标题", url: `https://example.test${path}` }], {
      format: "title",
    });
    assert.equal(result.rows[0].reason, reason, path);
    assert.equal(JSON.stringify(result).includes("FAKE-"), false, path);
    assert.ok(result.review || result.excluded, path);
  }
  for (
    const title of [
      "来源 https://other.test/oauth/callback?code=FAKE-OTHER-CODE",
      "来源 https://other.test/file?X-Amz-Signature=FAKE-OTHER-SIGNATURE",
      "来源 https://other.test/a'b/oauth/callback?code=FAKE-OTHER-CODE",
      "来源 https://other.test/a<b>/oauth/callback?code=FAKE-OTHER-CODE",
    ]
  ) {
    const result = buildLinkOutput([{ title, url: "https://example.test/public" }], {
      format: "title",
    });
    assert.equal(result.rows[0].reason, "title");
    assert.equal(result.rows[0].title, "example.test");
    assert.equal(result.review, true);
    assert.equal(JSON.stringify(result).includes("FAKE-"), false);
  }
});

Deno.test("跟踪短值不会命中普通标题，完整值与原网址回流会被处理", () => {
  const url = "https://example.test/p?utm_source=a&x=1";
  const normal = buildLinkOutput([{ title: "Java", url }], {
    format: "title",
    stripTracking: true,
  });
  assert.equal(normal.text, "Java\nhttps://example.test/p?x=1");
  assert.equal(normal.review, false);
  const reflected = buildLinkOutput([{ title: "来源 a", url }], {
    format: "title",
    stripTracking: true,
  });
  assert.equal(reflected.rows[0].title, "example.test");
  assert.equal(reflected.rows[0].reason, "title");
  const withUrl = buildLinkOutput([{ title: `查看 ${url}`, url }], {
    format: "title",
    stripTracking: true,
  });
  assert.equal(withUrl.text, "查看 https://example.test/p?x=1\nhttps://example.test/p?x=1");
  assert.equal(withUrl.text.includes("utm_source"), false);
});

Deno.test("高辨识度跟踪值嵌入标题时覆盖原始值和编码值，不误伤常见短值", () => {
  for (
    const [value, title] of [
      ["ABC123", "prefixABC123suffix"],
      ["ABC123", "prefix%41%42%43%31%32%33suffix"],
      ["%41%42%43%31%32%33", "prefixABC123suffix"],
      ["A%2BB123", "prefixA+B123suffix"],
      ["A+B123", "prefixA+B123suffix"],
      ["AbCdEfGh", "prefixAbCdEfGhsuffix"],
      ["ABCDEFGH", "prefixABCDEFGHsuffix"],
      ["987654321098", "prefix987654321098suffix"],
    ]
  ) {
    const url = `https://example.test/p?utm_source=${value}&state=open&code=CN&key=PROJ-123`;
    const result = buildLinkOutput([{ title, url }], { format: "title", stripTracking: true });
    assert.equal(result.rows[0].title, "example.test", title);
    assert.equal(result.rows[0].reason, "title", title);
    assert.equal(result.rows[0].url, "https://example.test/p?state=open&code=CN&key=PROJ-123");
    assert.equal(JSON.stringify(result).includes("ABC123"), false, title);
  }
  for (
    const [value, title] of [
      ["a", "Java"],
      ["mail", "Email 收件箱"],
      ["news", "newsletter"],
      ["2026", "20261220"],
    ]
  ) {
    const url = `https://example.test/p?utm_source=${value}&page=2`;
    const result = buildLinkOutput([{ title, url }], { format: "title", stripTracking: true });
    assert.equal(result.rows[0].title, title);
    assert.equal(result.rows[0].url, "https://example.test/p?page=2");
    assert.equal(result.review, false);
  }
  const original = buildLinkOutput([{
    title: "prefixABC123suffix",
    url: "https://example.test/p?utm_source=ABC123&page=2",
  }], { format: "title", stripTracking: false });
  assert.equal(original.rows[0].title, "prefixABC123suffix");
  assert.equal(original.rows[0].url, "https://example.test/p?utm_source=ABC123&page=2");
});

Deno.test("合并后统计保留顺序、清理数、删除数及 UTF-16 位置", () => {
  const result = buildLinkOutput([
    { title: "😀 第一", url: "https://example.test/p?utm_source=one&x=1" },
    { title: "第二", url: "https://example.test/p?utm_source=two&x=1" },
    { title: "第三", url: "https://example.test/q?utm_medium=mail" },
    { title: "失效", url: "https://example.test/invalid", invalid: true },
  ], { format: "markdown", stripTracking: true, merge: true });
  assert.equal(
    result.text,
    "- [😀 第一](https://example.test/p?x=1)\n- [第三](https://example.test/q)",
  );
  assert.deepEqual([result.count, result.cleaned, result.removed, result.excluded, result.merged], [
    2,
    2,
    2,
    1,
    1,
  ]);
  assert.deepEqual(result.rows.map((row) => row.status), [
    "cleaned",
    "merged",
    "cleaned",
    "excluded",
  ]);
  assert.equal(result.rows[1].reason, "merged");
  assert.equal(result.rows[1].start, null);
  for (const row of [result.rows[0], result.rows[2]]) {
    assert.ok(result.text.slice(row.start, row.end).includes(row.title));
  }
  assert.equal(result.text.slice(result.rows[0].end, result.rows[2].start), "\n");
});

Deno.test("合并不能抹去原项需复核状态", () => {
  const result = buildLinkOutput([
    { title: "公开", url: "https://example.test/p" },
    { title: "会话", url: "https://example.test/p?session=FAKE-SESSION" },
  ], { format: "url", merge: true });
  assert.equal(result.text, "https://example.test/p");
  assert.equal(result.rows[1].reason, "merged");
  assert.equal(result.review, true);
  assert.equal(JSON.stringify(result).includes("FAKE-SESSION"), false);
});

Deno.test("Markdown 转义目标中的括号、实体和反斜线语法", () => {
  const url = "https://example.test/a(b)?x=1&copy=2&notin;=x";
  const result = buildLinkOutput([{ title: "A [B] & C", url }], { format: "markdown" });
  assert.equal(
    result.text,
    "[A \\[B\\] &amp; C](https://example.test/a\\(b\\)?x=1&amp;copy=2&amp;notin;=x)",
  );
  // 独立检查目标的 Markdown 标点和 HTML 实体还原，真实解析器另行验证。
  const destination = result.text.slice(result.text.indexOf("](") + 2, -1)
    .replace(/\\([()\\])/g, "$1").replace(/&amp;/g, "&");
  assert.equal(destination, url);
});

Deno.test("Markdown 解析可能改写目标的符号时保守排除，其他格式保留", () => {
  for (
    const url of [
      "https://[2001:db8::1]/p",
      "https://example.test/p[x]",
      "https://example.test/p^x|y",
      "https://example.test/p?q={x}`y",
      "https://example.test/p#x[y]",
    ]
  ) {
    const markdown = buildLinkOutput([{ title: "页面", url }], { format: "markdown" });
    assert.equal(markdown.text, "", url);
    assert.equal(markdown.rows[0].reason, "malformed", url);
    assert.equal(markdown.excluded, 1, url);
    assert.equal(buildLinkOutput([{ title: "页面", url }], { format: "url" }).text, url);
    assert.equal(
      buildLinkOutput([{ title: "页面", url }], { format: "title" }).text,
      `页面\n${url}`,
    );
  }
  const encoded = "https://example.test/p%5Bx%5D?q=%7By%7D";
  const safe = buildLinkOutput([{ title: "页面", url: encoded }], { format: "markdown" });
  assert.equal(safe.text, `[页面](${encoded})`);
  assert.equal(safe.excluded, 0);
});

Deno.test("1 MiB 按 UTF-8 精确判断，不截断合格结果", () => {
  const prefix = "https://example.test/";
  for (const [bytes, tooLarge] of [[1024 * 1024, false], [1024 * 1024 + 1, true]]) {
    const url = prefix + "a".repeat(bytes - prefix.length);
    const result = buildLinkOutput([{ title: "页面", url }], { format: "url" });
    assert.equal(result.tooLarge, tooLarge);
    assert.equal(result.text, url);
    assert.equal(new TextEncoder().encode(result.text).length, bytes);
  }
  const wide = buildLinkOutput([{ title: "😀", url: prefix }], { format: "title" });
  assert.ok(new TextEncoder().encode(wide.text).length > wide.text.length);
  const widePrefix = `${prefix}${"中".repeat(100)}`;
  const padding = "a".repeat(1024 * 1024 - new TextEncoder().encode(widePrefix).length);
  for (const [suffix, tooLarge] of [["", false], ["a", true]]) {
    const url = widePrefix + padding + suffix;
    const result = buildLinkOutput([{ title: "页面", url }], { format: "url" });
    assert.equal(result.tooLarge, tooLarge);
    assert.equal(result.text, url);
  }
});

Deno.test("资源上界拒绝过大网址、过多字段及过长标题，不回显内容", () => {
  const huge = buildLinkOutput([{
    title: "页面",
    url: `https://example.test/${"x".repeat(4 * 1024 * 1024)}`,
  }], { format: "url" });
  assert.equal(huge.tooLarge, true);
  assert.equal(huge.rows[0].status, "excluded");
  assert.equal(huge.text, "");
  const fields = buildLinkOutput([{
    title: "页面",
    url: `https://example.test/?${"x=&".repeat(4096)}x=`,
  }], { format: "url" });
  assert.equal(fields.rows[0].reason, "malformed");
  assert.equal(fields.text, "");
  const title = buildLinkOutput([{ title: "SECRET".repeat(3000), url: "https://example.test/" }], {
    format: "title",
  });
  assert.equal(title.rows[0].reason, "title");
  assert.equal(title.review, true);
  assert.equal(title.text.includes("SECRET"), false);
});

Deno.test("超长路径和字段名仍受总量约束，不能把大小超限当作可直拷", () => {
  const longField = "a".repeat(1024 * 1024);
  for (
    const url of [
      `https://example.test/${longField}`,
      `https://example.test/?${longField}=public`,
    ]
  ) {
    const result = buildLinkOutput([{ title: "页面", url }], { format: "url" });
    assert.equal(result.text, url);
    assert.equal(result.tooLarge, true);
  }
  const longUrl = `https://example.test/${"b".repeat(3 * 1024 * 1024)}`;
  const batch = buildLinkOutput([
    { title: "甲", url: longUrl },
    { title: "乙", url: longUrl },
    { title: "丙", url: longUrl },
  ], { format: "url" });
  assert.equal(batch.tooLarge, true);
  assert.equal(batch.rows.length, 3);
  assert.equal(batch.rows[2].status, "excluded");
  assert.equal(batch.rows[2].reason, "invalid");
  assert.equal(batch.excluded, 1);
});

Deno.test("排除的回调、签名与组合来源不能通过同批标题、地址或清理说明回流", () => {
  const marker = "SAMPLE_VALUE_82642";
  const paths = [
    "/oauth/callback?code=",
    "/oauth/callback#state=",
    "/oauth/callback?code%3D",
    `/callback?data=%22code%22%3A%22${marker}%22&extra=`,
    "/callback?data=state%3A",
    "/p#%2Fcallback%3Fcode%3D",
    "/files?X-Amz-Signature=",
    "/files#sig=",
    "/files?data=signature%3D",
    "/go?next=%2Foauth%2Fcallback%3Fcode%3D",
    "/go?next=callback?code=",
    "/go?next=./login?code=",
    "/go?next=../authorization?state=",
    "/go?next=accounts/callback?code=",
    "/go?next=../session/",
    "/go?next=accounts/session/",
    "/go?next=%2Fsession%2F",
    "/go?next=https%3A%2F%2Ffile.test%2Fdownload%3Fsignature%3D",
    "/session/OTHER_ID_23456?token=",
    "/files?signature=OTHER_ID_23456#token=",
    `/files?token=${marker}#/session/OTHER_ID_`,
    `/go?next=https%3A%2F%2Fname%3A${marker}%40example.test%2F`,
    `/p?data=token%3D%22${marker}%22&extra=`,
    `/p?data=token%3D${marker}%23section&extra=`,
    `/p?data=token%3D${marker}%2Cfoo%3Dok&extra=`,
    `/files?token=${marker}%3Bversion%3D`,
    `/files#token=${marker}%3Bversion%3D`,
  ];
  for (const path of paths) {
    const input = [
      { title: "已排除来源", url: `https://origin.test${path}${marker}` },
      { title: "重复", url: "https://other.test/?ref=%53AMPLE_VALUE_82642&utm_source=mail" },
      { title: `标题 ${marker}`, url: "https://safe.test/p" },
      { title: "地区与工单", url: "https://safe.test/p?code=CN&state=open&goodsId=42" },
    ];
    for (const format of ["url", "title", "markdown"]) {
      for (const ordered of [input, [...input].reverse()]) {
        const result = buildLinkOutput(ordered, {
          format,
          stripTracking: true,
          includeReviewDetails: true,
        });
        const row = (index) => result.rows[ordered.indexOf(input[index])];
        assert.equal(row(0).status, "excluded", path);
        assert.equal(row(1).status, "excluded", path);
        assert.equal(row(2).title, "safe.test", path);
        assert.equal(row(3).url, input[3].url, path);
        assert.doesNotMatch(JSON.stringify(result), /SAMPLE_VALUE_82642|%53AMPLE_VALUE_82642/);
      }
    }
  }
});

Deno.test("移除带引号、空白或片段查询的会话参数，其他项不能带回实际值", () => {
  for (const field of [
    "?token=%22DEMO_VALUE_17362%22",
    "#session=%27DEMO_VALUE_17362%27",
    "?token=%20%22DEMO_VALUE_17362%22",
    "#token=DEMO_VALUE_17362?q=1",
  ]) {
    const output = buildLinkOutput([
      { title: "来源", url: "https://origin.test/p" + field },
      { title: "其他", url: "https://other.test/?ref=DEMO_VALUE_17362" },
      { title: "标题 DEMO_VALUE_17362", url: "https://safe.test/" },
    ], { format: "title", includeReviewDetails: true });
    assert.equal(output.rows[0].url, "https://origin.test/p");
    assert.equal(output.rows[1].status, "excluded");
    assert.equal(output.rows[2].title, "safe.test");
    assert.doesNotMatch(JSON.stringify(output), /DEMO_VALUE_17362/);
  }
});

Deno.test("跳转超过递归检查上限时，不能从批次其他条目继续输出未经核实的值", () => {
  for (const tail of ["/callback?code=DEMO_END_123", "/session/DEMO_END_123"]) {
    const output = buildLinkOutput([
      { title: "来源", url: "https://origin.test" + "/go?next=".repeat(5) + tail },
      { title: "其他", url: "https://echo.test/?ref=DEMO_END_123" },
    ]);
    assert.equal(output.rows[0].reason, "nested");
    assert.equal(output.text, "");
    assert.doesNotMatch(JSON.stringify(output), /DEMO_END_123/);
  }
});

Deno.test("同一长路径下大量相对跳转共享检查预算，不能遗漏尾部来源后继续输出", () => {
  const base = "https://origin.test/" + "a".repeat(32 * 1024);
  const redirects = "next=%3Fp%3D1&".repeat(260);
  const result = buildLinkOutput([
    { title: "来源", url: base + "?sig=DEMO_FST_123&" + redirects + "next=%2Fsession%2FDEMO_END_123" },
    { title: "其他", url: "https://other.test/?ref=DEMO_END_123" },
    { title: "无法核实", url: "https://safe.test/" },
  ], { format: "title" });
  assert.equal(result.text, "");
  assert.equal(result.excluded, 3);
  assert.doesNotMatch(JSON.stringify(result), /DEMO_END_123|DEMO_FST_123/);
  const ordinary = buildLinkOutput([{ title: "正常", url: base + "?next=%3Fp%3D1&next=%3Fp%3D2" }]);
  assert.equal(ordinary.count, 1);
});

Deno.test("业务状态和地区码只在回调中按凭据核对，不波及其他普通链接", () => {
  const input = [
    { title: "签名来源", url: "https://origin.test/p?sig=DEMO_SIG_987654&code=CN&state=open" },
    { title: "地区 CN", url: "https://safe.test/p?code=CN&state=open" },
    { title: "普通片段", url: "https://safe.test/#/list?state=open&code=CN" },
    { title: "新闻", url: "https://safe.test/p?newsid=123&goodsId=456" },
  ];
  const output = buildLinkOutput(input, { format: "title", includeReviewDetails: true });
  assert.equal(output.rows[0].status, "excluded");
  for (const [index, row] of output.rows.entries()) {
    if (!index) continue;
    assert.equal(row.status, "kept");
    assert.equal(row.url, input[index].url);
    assert.equal(row.title, input[index].title);
  }
  assert.doesNotMatch(JSON.stringify(output), /DEMO_SIG_987654/);
});
