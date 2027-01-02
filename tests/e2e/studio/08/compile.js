// SPDX-License-Identifier: GPL-3.0-or-later
// 仅供 Q 单独排队。本机已审定的固定路径，无安装、无用户输入、无生成代码执行。
import assert from "node:assert/strict";
import { generate, version } from "../../../../pages/tools/studio/json_entity/generate.js";
import { infer } from "../../../../pages/tools/studio/json_entity/infer.js";
import { fixes, multi, unusual } from "./fixtures.js";

if (import.meta.main) {
  assert.equal(Deno.args.length, 0);
  const jdk = Deno.env.get("STUDIO08_JDK");
  const kotlin = Deno.env.get("STUDIO08_KOTLINC");
  const jar = Deno.env.get("STUDIO08_JACKSON");
  assert(jdk && kotlin && jar, "缺少经审核的编译环境配置");
  assert(/[/\\]kotlinc$/.test(kotlin) && /[/\\]jackson-annotations-[0-9.]+\.jar$/.test(jar));
  for (const path of [jdk + "/bin/javac", kotlin, jar]) assert(Deno.statSync(path).isFile);
  const temp = await Deno.makeTempDir({ prefix: "studio08-" });
  let failed = 0;
  try {
    for (const lang of ["java", "ts", "kt"]) {
      for (const root of ["unknown", "never", "symbol", "typealias", "_", "   "]) {
        assert.throws(() => generate(infer(multi), { lang, root }), /NAME/);
      }
      for (
        const [test, text, single, camel] of [
          ["three", multi, false, lang !== "ts"],
          ["nested", multi, true, true],
          ["escape", unusual, false, false],
          ["escapeNested", unusual, true, true],
        ]
      ) {
        try {
          const model = infer(text);
          const edits = new Map(
            generate(model, { lang, camel }).pending.map((row) => {
              const [kind, nullable] = fixes[row.key] instanceof Array
                ? fixes[row.key]
                : [row.kind, row.nullable];
              return [row.id, {
                version: version(row),
                kind,
                nullable,
                confirmed: true,
                confirmedProposal: row.proposal,
              }];
            }),
          );
          const result = generate(model, { lang, camel, edits, single, accessors: true });
          assert.deepEqual(result.errors, []);
          assert.equal(result.pending.length, 0);
          if (test === "three") assert.equal(result.files.length, 3);
          if (single) assert.equal(result.files.length, 1);
          if (lang === "java" && test === "nested") {
            assert.match(result.all, /public static class Buyer/);
          }
          if (lang !== "ts" && camel) assert.match(result.all, /JsonProperty/);
          const cwd = temp + "/" + lang + "-" + test;
          await Deno.mkdir(cwd);
          for (const file of result.files) {
            await Deno.writeTextFile(cwd + "/" + file.name, file.text);
          }
          const files = result.files.map((f) => f.name);
          // 映射只引用当前组合刚生成的同目录文件，保留源码的无扩展名导入。
          if (lang === "ts") {
            const imports = Object.fromEntries(
              files.map((name) => ["./" + name.slice(0, -3), "./" + name]),
            );
            await Deno.writeTextFile(cwd + "/imports.json", JSON.stringify({ imports }));
          }
          const [cmd, ...args] = lang === "java"
            ? [jdk + "/bin/javac", "-encoding", "UTF-8", "-proc:none", "-classpath", jar, ...files]
            : lang === "kt"
            ? [kotlin, "-classpath", jar, "-d", "out", ...files]
            : [
              Deno.execPath(),
              "check",
              "--no-config",
              "--no-lock",
              "--no-remote",
              "--no-npm",
              "--import-map=imports.json",
              ...files,
            ];
          const status = await new Deno.Command(cmd, {
            args,
            cwd,
            clearEnv: true,
            env: {
              JAVA_HOME: jdk,
              PATH: jdk + "/bin:/usr/bin:/bin",
              HOME: temp,
              LANG: "en_US.UTF-8",
              DENO_NO_UPDATE_CHECK: "1",
            },
            stdout: "inherit",
            stderr: "inherit",
          }).spawn().status;
          console.log(lang, test, files.join(","), "退出码", status.code);
          if (!status.success) failed++;
        } catch (e) {
          failed++;
          console.error(lang, test, "组合失败", e);
        }
      }
    }
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
  assert.equal(failed, 0);
}
