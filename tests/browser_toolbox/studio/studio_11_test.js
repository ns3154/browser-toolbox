// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import assert from "node:assert/strict";
import { parseCurl } from "../../../pages/tools/studio/curl_convert/parse.js";
import { edited, generate, MASK, reconcile, rows } from "../../../pages/tools/studio/curl_convert/generate.js";
import { generatePython, reflowPython } from "../../../pages/tools/studio/code_format/python.js";
import { prepareTransfer } from "../../../pages/tools/studio/shared/handoff/slice.js";
const languages = ["javascript", "python", "java"];
const run = (s, lang = "javascript") => generate(parseCurl(s), new Map(), lang);
const base = "curl https://example.test/";
const sample = String
  .raw`curl 'https://Z9m5Q6:Z9m5Q6@example.test/orders?limit=2&ApI%2DkEy=Z9m5Q6&tag=a&tag=b#Z9m5Q6' \
 -H 'Cookie: sid=Z9m5Q6; sid=Z9m5Q6' -b 'z=Z9m5Q6' \
 -H 'aUtHoRiZaTiOn: Bearer Z9m5Q6' -H 'Accept: text/plain' -H 'Accept: application/json' \
 -H 'Content-Type: application/json' -H 'X-Api-Key: Z9m5Q6' \
 --data-raw '{"status":"PAID","list":[{"密钥":"Z9m5Q6","t\u006fKen":"Z9m5Q6","paSS-word":"Z9m5Q6","nested":[true,2,null]}]}'`;
Deno.test("11 三种代码按真实注册状态检查 B 和 02 专用生成器，顺序、嵌套、占位与重复项", () => {
  const parsed = parseCurl(sample);
  assert(!JSON.stringify(parsed).includes("Z9m5Q6"));
  const changes = new Map([[rows(parsed.request)[2].id, "20"]]);
  for (const lang of languages) {
    const { slice, notes } = generate(parsed, changes, lang);
    const transfer = () =>
      prepareTransfer("curl.convert", "code.format", {
        ...slice,
        sourceRevision: 4,
        selectionRevision: 7,
      });
    const registry = globalThis.BrowserToolboxToolRegistry;
    const active = registry.isActive("curl.convert") && registry.isActive("code.format");
    if (!active) assert.throws(transfer, { code: "UNSUPPORTED_TYPE" });
    if (active) {
      const checked = transfer();
      assert.equal(checked.sourceTool, "curl.convert");
      assert.deepEqual(checked.request, slice.request);
      assert.equal(checked.text, slice.text);
    }
    const message = slice;
    assert(!JSON.stringify(message).includes("Z9m5Q6"));
    const r = message.request;
    assert.equal(r.url, "https://example.test/orders");
    assert.equal(r.method, "POST");
    assert.deepEqual(r.params, [["limit", "20"], ["ApI-kEy", MASK], ["tag", "a"], ["tag", "b"]]);
    assert.deepEqual(r.cookies, [["sid", MASK], ["sid", MASK], ["z", MASK]]);
    assert.deepEqual(r.json, {
      status: "PAID",
      list: [{ "密钥": MASK, toKen: MASK, "paSS-word": MASK, nested: [true, 2, null] }],
    });
    assert.equal(r.headers[0][1], "Bearer " + MASK);
    assert.equal((message.text.match(/limit/g) || []).length, 1);
    if (lang === "python") {
      assert.equal(generatePython(r), message.text);
      assert.match(reflowPython(r, message.text, "2"), / {2}method="POST"/);
      assert.equal(notes.filter((n) => n.key === "Dict").length, 2);
      assert.throws(() => reflowPython(r, message.text + "x", "4"));
    } else assert.match(message.text, /limit=20&ApI-kEy=%3CREDACTED%3E&tag=a&tag=b/);
  }
});
Deno.test("11 表单、百分号、中文、Cookie、GET、JSON 中的疑似正文", () => {
  for (const lang of languages) {
    const { slice } = run(
      base +
        " -d 'status=PAID&format=csv&%E5%AF%86%E7%A0%81=Z9m5Q6&%2561pi_key=Z9m5Q6' --data-urlencode 'q=a+b&c' -b 'id=Z9m5Q6'",
      lang,
    );
    assert(!JSON.stringify(slice).includes("Z9m5Q6"));
    assert.deepEqual(slice.request.data.slice(0, 2), [["status", "PAID"], ["format", "csv"]]);
    assert.deepEqual(slice.request.data.at(-1), ["q", "a+b&c"]);
    assert.equal(slice.request.method, "POST");
    const get = run(
      "curl 'https://example.test/?limit=2' -H \"Accept: application/json\" -G -d 'a=b' --compressed",
      lang,
    );
    assert.deepEqual(get.slice.request.params, [["limit", "2"], ["a", "b"]]);
    assert.equal(get.slice.request.method, "GET");
    assert(get.slice.text.includes("application/json"));
    for (
      const body of [
        "@Z9m5Q6",
        "authorization bearer Z9m5Q6",
        "hello world",
        '{"x":"Bearer Z9m5Q6"}',
      ]
    ) {
      assert(
        !JSON.stringify(run(base + " --data-raw '" + body + "'", lang)).includes("Z9m5Q6"),
      );
    }
  }
});
Deno.test("11 拒绝展开、文件、重定向、重复键、精度损失与歧义", () => {
  for (
    const part of [
      "; whoami",
      " | x",
      " > out",
      " $(cmd)",
      " -d @a",
      " -b file",
      " -F 'x=@a'",
      " --data-urlencode 'n@file'",
      ' -d \'{"a":1,"a":2}\'',
      " -d '[9007199254740993]'",
      " --data-raw '{\"a\":1}' --data-urlencode x=y",
      " -d 'x=%zz'",
      " -d '[1.00000000000000001]'",
      " -H 'A: x\nFoo: z'",
      "\ncurl https://b.test",
    ]
  ) {
    assert.throws(() => parseCurl(base + part), undefined, part);
  }
  for (const opt of [" -F 'x=abc'", " --strange=Z9m5Q6"]) {
    const p = parseCurl(base + opt);
    assert.throws(() => generate(p, new Map(), "java"));
    assert(!JSON.stringify(generate(p, new Map(), "java", true)).includes("Z9m5Q6"));
  }
  assert.throws(() => parseCurl(base + "a".repeat(2 * 1024 * 1024)), { code: "LIMIT_EXCEEDED" });
});
Deno.test("11 重名行的冲突位置、修订和恢复", () => {
  const old = parseCurl("curl 'https://example.test/?limit=2&limit=3'").request;
  const row = rows(old)[3], changes = new Map([[row.id, "20"]]);
  assert.equal(
    reconcile(old, changes, parseCurl("curl 'https://example.test/?limit=2&limit=5'").request)
      .conflicts[0].now.value,
    "5",
  );
  assert.equal(reconcile(old, changes, old).kept.get(row.id), "20");
  assert.equal(reconcile(old, changes, parseCurl(base + "?limit=2").request).conflicts.length, 1);
  assert.equal(edited(row, "Bearer Z9m5Q6"), MASK);
  assert.throws(() => edited(rows(old)[1], "https://a:b@x.test/?limit=20"));
});

import { checkedCode } from "../../../pages/tools/studio/shared/handoff/slice.js";
import { review } from "../../../pages/tools/studio/curl_convert/generate.js";
import { runFormat } from "../../../pages/tools/studio/code_format/format.js";
Deno.test("11 同一份完整请求通过 B 独立检查及 02 真实排版，改坏任何出口拒绝", () => {
  for (const language of languages) {
    const parsed = parseCurl(sample);
    const slice = { ...generate(parsed, new Map(), language).slice, sourceTool: "curl.convert" };
    checkedCode(slice);
    for (
      const mutate of [
        (s) => s.redacted = false,
        (s) => s.sourceTool = "text.batch",
        (s) => s.request.cookies[0][1] = "Z9m5Q6",
        (s) => s.request.params[1][1] = "Z9m5Q6",
        (s) => s.request.headers[0][1] = "Z9m5Q6",
        (s) => s.request.json.list.push({ access_token: "Z9m5Q6" }),
        (s) => s.request.url = "https://Z9m5Q6:pw@example.test/",
        (s) => s.text += '\n"Authorization": "Bearer Z9m5Q6"',
        (s) => s.text += '\n"API_KEY" : "Z9m5Q6"',
        (s) => s.text += "\n" + JSON.stringify('{"Token":"Z9m5Q6"}'),
      ]
    ) {
      const copy = structuredClone(slice);
      mutate(copy);
      assert.throws(() => checkedCode(copy));
    }
    assert.throws(() => review(parsed, new Map(), language, false, { ...slice, text: "BAD" }), {
      code: "Confirm",
    });
    if (language === "python") {
      assert.equal(reflowPython(slice.request, slice.text, "4"), slice.text);
    } else {
      const formatted = runFormat(slice.text, { language, indent: "4" });
      assert.ok(formatted.output, JSON.stringify(formatted));
      assert(!formatted.output.includes("Z9m5Q6"));
      assert.match(formatted.output, /PAID/);
    }
  }
});
Deno.test("11 常见 session Cookie、转义值、大小写及敏感名称归一化", () => {
  const sample =
    'curl \'https://x.test/?%61Pi%2DkEy=Z9m5Q6&status=PAID\' -H \'Cookie: session=Z9m5Q6; id=Z9m5Q6\' -H \'X-%41uth: Z9m5Q6\' -d \'{"服务密码":"Z9m5Q6","a.p_i-KEY":"Z9m5Q6","n":[{"PASSWORD":"Z9m5Q6","s":"ok"}]}\'';
  const parsed = parseCurl(sample);
  assert(!JSON.stringify(parsed).includes("Z9m5Q6"));
  for (const language of languages) {
    const { slice } = generate(parsed, new Map(), language);
    assert(!JSON.stringify(slice).includes("Z9m5Q6"));
    assert.equal(slice.request.json.n[0].s, "ok");
  }
});
Deno.test("11 常见头、双敏感 Cookie 名、重名有序合并及分号滥用", () => {
  const parsed = parseCurl(
    base +
      " -H 'Accept: application/json' -H 'Accept-Encoding: gzip' -H 'Cookie: session_id=Z9m5Q6; access_token=Z9m5Q6' -b 'session_id=Z9m5Q6' -H 'Accept: text/plain' -H 'Authorization: Basic Z9m5Q6' -H 'Host: example.test'",
  );
  for (const language of languages) {
    const { slice, notes } = generate(parsed, new Map(), language);
    assert.deepEqual(slice.request.cookies, [["session_id", MASK], ["access_token", MASK], [
      "session_id",
      MASK,
    ]]);
    assert(!JSON.stringify(slice).includes("Z9m5Q6"));
    assert(slice.text.includes("Basic <REDACTED>"));
    if (language === "java") {
      assert(
        slice.text.includes(
          'String.join("; ", "session_id=<REDACTED>", "access_token=<REDACTED>", "session_id=<REDACTED>")',
        ),
      );
      assert(!slice.text.includes('.header("Host"'));
    }
    if (language === "python") {
      assert.deepEqual(notes.filter((x) => x.key === "Dict").map((x) => x.arg), [
        "Accept",
        "session_id",
      ]);
      assert.equal(reflowPython(slice.request, slice.text, "4"), slice.text);
    } else {
      const result = runFormat(slice.text, { language, indent: "4" });
      assert.ok(result.output, JSON.stringify(result));
      assert(result.output.includes("application/json"));
    }
    if (language === "javascript") {
      assert(!slice.text.includes("session_id"));
      assert(!slice.text.includes("Accept-Encoding"));
      assert(notes.find((x) => x.arg === "Cookie"));
    }
    for (
      const bad of [
        "session_id=Z9m5Q6",
        "access_token=<REDACTED>;Z9m5Q6",
        "session_id=<REDACTED>; token=Z9m5Q6",
      ]
    ) {
      assert.throws(
        () =>
          checkedCode({
            ...slice,
            sourceTool: "curl.convert",
            text: slice.text + '\n"' + bad + '"',
          }),
        { code: "REVIEW_REQUIRED" },
      );
    }
    const tampered = structuredClone(slice);
    tampered.request.cookies[1][1] = MASK + "; id=Z9m5Q6";
    assert.throws(() => checkedCode({ ...tampered, sourceTool: "curl.convert" }), {
      code: "REVIEW_REQUIRED",
    });
  }
  for (const cookie of ["id=x; Z9m5Q6", "id=x; a:b=x", "id=x; y=1\nX-Injected: 2"]) {
    assert.throws(() => parseCurl(base + " -H 'Cookie: " + cookie + "'"));
  }
});
Deno.test("11 三语占位请求按 02 真实模块 Worker 消息格式排版，拒绝 Python 改稿", async () => {
  const worker = new Worker(new URL("../../../pages/tools/studio/code_format/worker.js", import.meta.url), {
    type: "module",
  });
  function format(slice) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("02 超时")), 3000);
      worker.onmessage = (e) => {
        clearTimeout(timer);
        resolve(e.data);
      };
      worker.onerror = worker.onmessageerror = () => {
        clearTimeout(timer);
        reject(new Error("02 异常"));
      };
      worker.postMessage({
        text: slice.text,
        request: slice.language === "python" ? slice.request : null,
        options: { language: slice.language === "python" ? "auto" : slice.language, indent: "2" },
      });
    });
  }
  try {
    for (const language of languages) {
      for (
        const command of [
          sample.replace(
            "sid=Z9m5Q6; sid=Z9m5Q6",
            "session_id=Z9m5Q6; access_token=Z9m5Q6; session_id=Z9m5Q6",
          ),
          base + " -d 'status=PAID&format=csv&token=Z9m5Q6'",
        ]
      ) {
        const { slice } = run(command, language);
        const result = await format(slice);
        assert.equal(result.language, language);
        assert(result.output.includes("PAID"));
        assert(!result.output.includes("Z9m5Q6"));
        if (language === "python") {
          assert.equal(result.output, generatePython(slice.request, "  "));
          assert.equal(
            (await format({ ...slice, text: slice.text + "\nprint(1)" })).error,
            "PythonOnly",
          );
        }
      }
    }
  } finally {
    worker.terminate();
  }
});
Deno.test("11 原始正文与编码表单的边界，不自动发出认证术语或文件引用", () => {
  for (
    const cmd of [
      "--data-raw '@local'",
      "--data-raw 'Authorization: Basic Z9m5Q6=='",
      "--data-raw 'Bearer Z9m5Q6'",
      "-H 'Content-Type: text/plain' -d 'status=PAID'",
    ]
  ) {
    const parsed = parseCurl(base + " " + cmd);
    assert.equal(parsed.request.body, MASK);
    assert(!parsed.masked.includes("Z9m5Q6"));
    assert(parsed.notes.some((n) => n.key === "Opaque"));
  }
  const encoded = parseCurl(
    base + " --data-urlencode 'q=a+b&c=d' --data-raw 'format=csv&status=PAID'",
  );
  assert.deepEqual(encoded.request.data, [["q", "a+b&c=d"], ["format", "csv"], ["status", "PAID"]]);
  for (
    const command of [
      "--data-urlencode name@file",
      "--data-urlencode @file",
      "-F 'name=<file'",
      "-d @file",
      "--data-raw 'q=hello world' --data-urlencode page=2",
    ]
  ) {
    assert.throws(() => parseCurl(base + " " + command));
  }
});

import {
  covered,
  difference,
  offsets,
  retained,
  translate,
} from "../../../pages/tools/studio/curl_convert/source.js";
Deno.test("11V 前后多处遮盖、换行、不同长度与选区差量", () => {
  const raw =
    "curl 'https://example.test/?token=abc&limit=2&password=123456789012345' \\\n -H 'Authorization: Bearer xyz'";
  let spans;
  const { masked } = parseCurl(raw, (...args) => spans = offsets(...args));
  for (const key of ["limit", "Authorization", ""]) {
    const pos = key ? masked.indexOf(key) : masked.length;
    const original = key ? raw.indexOf(key) : raw.length;
    assert.equal(translate(spans, pos, true), original);
    assert.equal(translate(spans, original), pos);
  }
  assert(covered(retained(spans, 0, 0, 0), spans));
  assert(!covered(retained(spans, 0, 0, 0), []));
  assert.deepEqual(difference("aaa", "aa", { start: 2, end: 2 }, 1), {
    start: 1,
    end: 2,
    insert: "",
  });
  assert.deepEqual(difference("aaa", "aa", { start: 1, end: 1 }, 1), {
    start: 1,
    end: 2,
    insert: "",
  });
});

Deno.test("11V 没有输入前通知也保留修改区域外的前缀和后缀", () => {
  const old = "limit=2&token=" + MASK;
  assert.deepEqual(difference(old, old.replace("2", "20"), null, old.length + 1), {
    start: 7,
    end: 7,
    insert: "0",
  });
});

import { applyKeyEdit, keyEdit } from "../../../pages/tools/studio/curl_convert/source.js";
Deno.test("11W 只用数字和布尔坐标往返公开键，拒绝跨入新旧任一遮盖段", () => {
  const before = "curl 'https://example.test/?limit=20&token=abc='";
  const at = before.indexOf("limit");
  const after = before.slice(0, at) + "页码" + before.slice(at);
  function map(raw) {
    let spans;
    const { masked } = parseCurl(raw, (...args) => spans = offsets(...args));
    return { masked, spans };
  }
  const a = map(before), b = map(after);
  const coords = keyEdit(before, a.masked, a.spans, after, b.masked, b.spans, [at, at, at + 2]);
  assert(coords && coords.flat().every((v) => typeof v === "number" || typeof v === "boolean"));
  assert(applyKeyEdit(after, a.masked, coords, false) === before);
  assert(applyKeyEdit(before, b.masked, coords, true) === after);
  assert.equal(translate(b.spans, at + 2), b.masked.indexOf("limit"));
  const hidden = b.spans.find(([, , x, y]) => b.masked.slice(x, y) === MASK);
  assert(hidden && hidden[0] === after.indexOf("20"));
  for (const pos of [before.indexOf("abc="), before.indexOf("abc=") + 1, before.length - 1]) {
    const changed = before.slice(0, pos) + "R" + before.slice(pos);
    const c = map(changed);
    assert(!keyEdit(before, a.masked, a.spans, changed, c.masked, c.spans, [pos, pos, pos + 1]));
  }
});
