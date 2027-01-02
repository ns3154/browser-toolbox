// SPDX-License-Identifier: GPL-3.0-or-later
// 仅在合成仓库执行候选脚本。PATH 中只有 Python 和假 Deno，不查询真实 DENO_DIR。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../scripts/ci/ci_linux/image-cache.sh", import.meta.url));
const registry = "npm/registry.npmjs.org";
const sentinel = "SYNTHETIC_PRIVATE_MARKER";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const integrity = (bytes) => "sha512-" + createHash("sha512").update(bytes).digest("base64");
const get = (file) => JSON.parse(Deno.readTextFileSync(file));
const list = (dir) => Array.from(Deno.readDirSync(dir), (item) => item.name).sort();

function put(file, value) {
  Deno.mkdirSync(dirname(file), { recursive: true });
  Deno.writeTextFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

// 故意向预读副本写入文件并修改原文件。任何一项写回导出物都应被检出。
const stub = String.raw`#!/bin/sh
set -eu
case "$*" in
  "info --no-config --json") printf '%s\n' "$FAKE_INFO" ;;
  "--version") echo 'deno 2.9.5 (stable, release, aarch64-apple-darwin)' ;;
  "test --no-run --no-check --cached-only --frozen make.js scripts/ci/verify.js scripts/perf/benchmark_browser_toolbox.js tests/unit_tests/test_helper.js")
    dir="$DENO_DIR/npm/registry.npmjs.org"
    test -f "$dir/@esbuild/darwin-arm64/1.0.0/package.json"
    pkg="$dir/@demo/sample/1.0.0"
    test -f "$pkg/index.js"
    test ! -e "$pkg/.netrc"
    test ! -e "$pkg/.scripts-warned-source"
    echo SYNTHETIC_PRIVATE_MARKER > "$pkg/.scripts-warned-offline"
    echo SYNTHETIC_PRIVATE_MARKER > "$pkg/lint.log"
    echo SYNTHETIC_PRIVATE_MARKER > "$pkg/index.js"
    echo SYNTHETIC_PRIVATE_MARKER > "$DENO_DIR/remote/generated"
    echo yes > probe-ran
    if test -f fail-probe; then
      echo "$PWD SYNTHETIC_PRIVATE_MARKER" >&2
      exit 12
    fi ;;
  *) exit 13 ;;
esac
`;

function fixture(test) {
  const root = Deno.realPathSync(Deno.makeTempDirSync({ prefix: "bt-cache-test-" }));
  const source = join(root, "host");
  const bin = join(root, "bin");
  const output = join(root, "assets", "deno-cache");
  const pkg = join(source, registry, "@demo/sample");
  const version = join(pkg, "1.0.0");
  const tgz = join(root, "tool.tgz");
  try {
    Deno.mkdirSync(dirname(output));
    put(join(bin, "deno"), stub);
    Deno.chmodSync(join(bin, "deno"), 0o700);
    // 使用原脚本已有的 Python 标准库生成三个普通文件的合成压缩包及管道。
    const setup = new Deno.Command("python3", {
      cwd: root,
      args: [
        "-IB",
        "-c",
        `
import io, os, sys, tarfile
os.symlink(sys.executable, "bin/python3")
os.mkfifo("pipe")
with tarfile.open("tool.tgz", "w:gz") as archive:
    for name, data in {
        "package.json": b'{"name":"@esbuild/linux-x64","version":"1.0.0"}',
        "README.md": b"fixture",
        "bin/esbuild": b"fixture"
    }.items():
        item = tarfile.TarInfo("package/" + name)
        item.size = len(data)
        archive.addfile(item, io.BytesIO(data))
`,
      ],
    }).outputSync();
    assert.equal(setup.code, 0);
    const lock = { version: "5", npm: {}, jsr: {}, remote: {} };
    const hosts = ["@esbuild/darwin-arm64", "@esbuild/linux-x64", "@esbuild/linux-arm64"];
    for (const name of [...hosts, "@demo/sample", "js-tokens"]) {
      const base = join(source, registry, name);
      const versions = { "9.0.0": { description: sentinel } };
      const numbers = name === "@demo/sample" ? ["1.0.0", "2.0.0"] : ["1.0.0"];
      for (const number of numbers) {
        const linux = name === "@esbuild/linux-x64";
        const hash = integrity(linux ? Deno.readFileSync(tgz) : name + number);
        const peer = name === "@demo/sample" && number === "1.0.0" ? "_peer@1.0.0" : "";
        lock.npm[name + "@" + number + peer] = { integrity: hash };
        const tarball = "https://registry.npmjs.org/" + name + "/-/" +
          name.split("/").at(-1) + "-" + number + ".tgz";
        versions[number] = {
          version: number,
          dist: { integrity: hash, tarball, extra: sentinel },
          _npmUser: { email: sentinel },
          description: sentinel,
        };
        if (peer) {
          lock.npm[name + "@" + number + "_peer@2.0.0"] = { integrity: hash };
          versions[number].peerDependencies = { peer: ">=1.0.0 <3.0.0" };
          versions[number].peerDependenciesMeta = { peer: { optional: true, extra: sentinel } };
        }
        if (!linux) {
          put(join(base, number, "package.json"), { name, version: number });
          put(join(base, number, "index.js"), "export const value = 1;");
        }
      }
      put(join(base, "registry.json"), {
        name,
        versions,
        "dist-tags": { latest: "9.0.0", extra: sentinel },
        "_deno.etag": sentinel,
        time: { extra: sentinel },
        author: sentinel,
      });
    }
    const remote = (host, path, body) => {
      const url = "https://" + host + path;
      const meta = { url, headers: { cookie: sentinel }, time: 42 };
      const file = join(source, "remote/https", host, sha256(path));
      put(file, body + "\n// denoCacheMetadata=" + JSON.stringify(meta));
      return file;
    };
    const code = "export const value = 1;";
    remote("deno.land", "/public.js", code);
    lock.remote["https://deno.land/public.js"] = sha256(code);
    const index = remote(
      "jsr.io",
      "/@demo/lib/meta.json",
      JSON.stringify({
        versions: { "1.0.0": { extra: sentinel }, "9.0.0": {} },
        latest: "9.0.0",
        extra: sentinel,
      }),
    );
    remote("jsr.io", "/@demo/lib/1.0.0/mod.ts", code);
    const body = JSON.stringify({
      exports: { ".": "./mod.ts" },
      manifest: { "/mod.ts": { size: code.length, checksum: "sha256-" + sha256(code) } },
    });
    remote("jsr.io", "/@demo/lib/1.0.0_meta.json", body);
    lock.jsr["@demo/lib@1.0.0"] = { integrity: sha256(body) };
    put(join(root, "deno.lock"), lock);
    put(join(root, "deno.json"), {});
    const run = (error, arm = false) => {
      const result = new Deno.Command("/bin/bash", {
        args: [script, output, ...(arm ? [] : [tgz])],
        cwd: root,
        clearEnv: true,
        env: {
          PATH: bin,
          TMPDIR: root,
          HOME: root,
          FAKE_INFO: JSON.stringify({ denoVersion: "2.9.5", denoDir: source }),
          ...(arm ? { BROWSER_TOOLBOX_CI_LINUX_TARGET: "native-arm64-153" } : {}),
        },
      }).outputSync();
      const text = new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr);
      assert(!text.includes(sentinel) && !text.includes(root));
      if (error) {
        assert.notEqual(result.code, 0);
        assert.match(text, error);
      } else {
        assert.equal(result.code, 0, text);
        assert.equal(Deno.readTextFileSync(join(root, "probe-ran")).trim(), "yes");
      }
    };
    test({ root, source, output, pkg, version, tgz, index, run, lock });
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
}

function checkPublic(dir, root) {
  for (const item of Deno.readDirSync(dir)) {
    const file = join(dir, item.name);
    assert(!item.name.startsWith(".") && !item.isSymlink);
    if (item.isDirectory) checkPublic(file, root);
    else {
      assert(item.isFile);
      const text = Deno.readTextFileSync(file);
      assert(!text.includes(sentinel) && !text.includes(root));
    }
  }
}

Deno.test("只导出锁中版本、目标架构和公开文件，隔离预读写回及未锁索引字段", () => {
  fixture(({ root, output, version, index, run }) => {
    for (
      const file of [
        ".netrc",
        ".env.private",
        ".npmrc",
        "local.npmrc",
        "private.env.local",
        ".git/config",
        ".scripts-warned-source",
        "deep/.config/private.txt",
        "deep/.ssh/id_ed25519",
        "deep/.hidden",
        "credentials.json",
        "auth.json",
        "private.pem",
        "user.key",
        "bundle.p12",
        "token.txt",
        "id_rsa",
        "debug.log",
        "deep/lint.LOG",
        "deep/logs/run.txt",
        "npm-debug.log.1",
        "trace.log.gz",
        "reports.logs/output.json",
      ]
    ) put(join(version, file), sentinel);
    put(join(version, "lib/log/index.js"), "export const log = 1;");
    run();
    checkPublic(output, root);
    assert.deepEqual(list(output), ["npm", "remote"]);
    const npm = join(output, registry);
    assert.deepEqual(list(join(npm, "@esbuild")), ["linux-x64"]);
    // 锁定包名不参与包内文件名筛选。
    assert.equal(get(join(npm, "js-tokens/1.0.0/package.json")).name, "js-tokens");
    const tool = join(npm, "@esbuild/linux-x64/1.0.0/bin/esbuild");
    assert.equal(Deno.readTextFileSync(tool), "fixture");
    assert.equal(Deno.statSync(tool).mode & 0o777, 0o755);
    const pkg = join(npm, "@demo/sample");
    assert.deepEqual(list(pkg), ["1.0.0", "2.0.0", "registry.json"]);
    assert.deepEqual(list(join(pkg, "1.0.0")), ["index.js", "lib", "package.json"]);
    const metadata = get(join(pkg, "registry.json"));
    assert.deepEqual(Object.keys(metadata.versions).sort(), ["1.0.0", "2.0.0"]);
    assert.deepEqual(metadata["dist-tags"], {});
    assert.deepEqual(metadata.versions["1.0.0"].peerDependenciesMeta, { peer: { optional: true } });
    assert.equal(Deno.readTextFileSync(join(pkg, "1.0.0/index.js")), "export const value = 1;");
    assert.equal(
      Deno.readTextFileSync(join(pkg, "1.0.0/lib/log/index.js")),
      "export const log = 1;",
    );
    assert.equal(Deno.readTextFileSync(join(version, ".netrc")), sentinel);
    const jsr = join(output, "remote/https/jsr.io", index.split("/").at(-1));
    const [body, headers] = Deno.readTextFileSync(jsr).split("\n// denoCacheMetadata=");
    assert.deepEqual(JSON.parse(body).versions, { "1.0.0": { yanked: false } });
    assert.deepEqual(JSON.parse(headers).headers, { "content-type": "application/json" });
    run(/禁止覆盖/);
    assert.equal(Deno.readTextFileSync(tool), "fixture");
  });
});

Deno.test("显式 ARM 对照可使用一个参数，原生包和宿主包不混用", () => {
  fixture(({ output, run }) => {
    run(undefined, true);
    assert.deepEqual(list(join(output, registry, "@esbuild")), ["linux-arm64"]);
  });
});

Deno.test("拒绝输入父链、注册表、文件和输出父目录的链接，不跟随到合成外部目录", () => {
  fixture(({ root, source, pkg, version, tgz, index, output, run }) => {
    const outside = join(root, "outside");
    for (
      const file of [
        source,
        join(source, "npm"),
        dirname(pkg),
        pkg,
        join(pkg, "registry.json"),
        version,
        join(version, "index.js"),
        dirname(index),
        tgz,
        dirname(output),
      ]
    ) {
      Deno.renameSync(file, outside);
      Deno.symlinkSync(outside, file);
      run(/链接/);
      assert.throws(() => Deno.lstatSync(output), Deno.errors.NotFound);
      Deno.removeSync(file);
      Deno.renameSync(outside, file);
    }
  });
});

Deno.test("拒绝硬链接和命名管道，普通文件筛选不能先读取它们", () => {
  fixture(({ root, version, output, run }) => {
    const file = join(version, "fixture.txt");
    Deno.linkSync(join(root, "deno.json"), file);
    run(/链接/);
    Deno.removeSync(file);
    Deno.renameSync(join(root, "pipe"), file);
    run(/特殊文件/);
    assert.throws(() => Deno.lstatSync(output), Deno.errors.NotFound);
  });
});

Deno.test("拒绝带认证地址、摘要错配、非公开依赖和伪造的展开清单", () => {
  fixture(({ pkg, version, run, output }) => {
    const file = join(pkg, "registry.json");
    const original = get(file);
    for (
      const change of [
        (item) => item.dist.tarball = "https://" + sentinel + "@registry.npmjs.org/pkg.tgz",
        (item) => item.dist.integrity = "sha512-wrong",
        (item) => item.dependencies = { local: "file:///" + sentinel },
      ]
    ) {
      const modified = structuredClone(original);
      change(modified.versions["1.0.0"]);
      put(file, modified);
      run(/元数据|依赖来源/);
    }
    put(file, original);
    for (const key of ["_where", "//registry.npmjs.org/:_authToken"]) {
      put(join(version, "package.json"), {
        name: "@demo/sample",
        version: "1.0.0",
        [key]: sentinel,
      });
      run(/本机安装或认证字段/);
    }
    put(join(version, "package.json"), { name: "@demo/sample", version: "9.0.0" });
    run(/展开目录/);
    assert.throws(() => Deno.lstatSync(output), Deno.errors.NotFound);
  });
});

Deno.test("预读失败不回显私有路径和原文，不发布部分输出，保留目标压缩包摘要断言", () => {
  fixture(({ root, tgz, output, run }) => {
    put(join(root, "fail-probe"), sentinel);
    run(/离线解析失败/);
    assert.throws(() => Deno.lstatSync(output), Deno.errors.NotFound);
    put(tgz, sentinel);
    run(/SHA-512/);
    assert.throws(() => Deno.lstatSync(output), Deno.errors.NotFound);
  });
});
