#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# 从仓库根目录运行。只在宿主离线导出公开依赖，绝不把个人 DENO_DIR 整体交给构建器。
set -euo pipefail
if [[ $# -lt 1 || $# -gt 2 || ! -f deno.lock || ! -f deno.json ]]; then
  echo '请在仓库根目录执行 bash scripts/ci/ci_linux/image-cache.sh <独立工具目录>/deno-cache [目标架构的 esbuild.tgz]' >&2
  exit 2
fi
export DENO_NO_UPDATE_CHECK=1
python3 -IB - "$@" <<'PY'
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile


def checked(file, directory=False, optional=False):
    # 按父目录顺序核对，避免先打开链接目标或阻塞在管道上。普通文件也拒绝硬链接。
    try:
        for parent in reversed(file.absolute().parents):
            if not stat.S_ISDIR(parent.lstat().st_mode):
                sys.exit("输入或输出的父目录不允许链接或异常类型。")
        item = file.lstat()
    except FileNotFoundError:
        if optional:
            return False
        sys.exit("缺少必要的公开依赖文件或目录。")
    except OSError:
        sys.exit("无法核实公开依赖路径。")
    if directory:
        if not stat.S_ISDIR(item.st_mode):
            sys.exit("预期目录，拒绝链接或异常类型。")
    elif not stat.S_ISREG(item.st_mode) or item.st_nlink != 1:
        sys.exit("只接受无链接的普通文件。")
    return True


# 目标与宿主分别决定。只有显式请求原生对照才导出 ARM 包，未知值必须失败。
channel = os.environ.get("BROWSER_TOOLBOX_CI_LINUX_TARGET", "ci-amd64-152")
target = {"ci-amd64-152": "@esbuild/linux-x64",
          "native-arm64-153": "@esbuild/linux-arm64"}.get(channel)
if not target:
    sys.exit("BROWSER_TOOLBOX_CI_LINUX_TARGET 仅支持 ci-amd64-152 和 native-arm64-153。")

output = Path(sys.argv[1])
checked(output.parent, directory=True)
if os.path.lexists(output):
    sys.exit("目标必须是已存在的独立工具目录中的新目录，禁止覆盖旧缓存。")
checked(Path("deno.lock"))
checked(Path("deno.json"))
try:
    info = json.loads(subprocess.check_output(["deno", "info", "--no-config", "--json"],
                                              stderr=subprocess.DEVNULL))
    lock = json.loads(Path("deno.lock").read_bytes())
    deno_build = subprocess.check_output(["deno", "--version"], text=True,
                                         stderr=subprocess.DEVNULL).splitlines()[0]
except (OSError, ValueError, subprocess.CalledProcessError, IndexError):
    sys.exit("无法读取 Deno 信息或锁文件。")
if info["denoVersion"] != "2.9.5" or lock["version"] != "5":
    sys.exit("请使用匹配镜像的 Deno 2.9.5 和第 5 版锁文件。")
source = Path(info["denoDir"])
checked(source, directory=True)
host = {"aarch64-apple-darwin": "@esbuild/darwin-arm64",
        "x86_64-apple-darwin": "@esbuild/darwin-x64",
        "x86_64-unknown-linux-gnu": "@esbuild/linux-x64",
        "aarch64-unknown-linux-gnu": "@esbuild/linux-arm64"}.get(deno_build.split()[-1].rstrip(")"))
if not host:
    sys.exit("宿主 Deno 架构不在离线预热支持范围。")


def copy_module(cache, url, checksum=None):
    # Deno 2.9.5 的远端缓存把 HTTP 响应头附在正文末尾。重新构造最小元数据，丢弃 Cookie 等。
    host, path = url.removeprefix("https://").split("/", 1)
    key = hashlib.sha256(("/" + path).encode()).hexdigest()
    relative = Path("remote/https") / host / key
    file = source / relative
    if not checked(file, optional=True):
        return None
    marker = b"\n// denoCacheMetadata="
    body, _, metadata = file.read_bytes().rpartition(marker)
    if not metadata or json.loads(metadata)["url"] != url:
        sys.exit("Deno 远端缓存格式不匹配。")
    if checksum and hashlib.sha256(body).hexdigest() != checksum:
        sys.exit("远端依赖与锁定摘要不符。")
    if checksum is None:
        # JSR 包索引没有独立摘要，仅保留本锁使用的版本和撤回状态。
        package = path.removesuffix("/meta.json")
        scope, name = package.split("/")
        index = json.loads(body)
        versions = {v: {"yanked": row.get("yanked") is True}
                    for v, row in index["versions"].items() if package + "@" + v in lock["jsr"]}
        clean = {"scope": scope.removeprefix("@"), "name": name, "versions": versions}
        if index.get("latest") in versions:
            clean["latest"] = index["latest"]
        body = json.dumps(clean).encode()
    kind = {"ts": "text/typescript", "js": "text/javascript", "json": "application/json"}
    headers = {"content-type": kind[path.rsplit(".", 1)[-1]]}
    clean = json.dumps({"url": url, "headers": headers, "time": 0}).encode()
    target = cache / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(body + marker + clean)
    return body


def export_remote(cache):
    for url, checksum in lock["remote"].items():
        if not url.startswith("https://deno.land/"):
            sys.exit("锁文件新增远端来源，请先审查。")
        copy_module(cache, url, checksum)
    for package, entry in lock["jsr"].items():
        name, version = package.rsplit("@", 1)
        root = "https://jsr.io/" + name
        body = copy_module(cache, f"{root}/{version}_meta.json", entry["integrity"])
        # 锁文件还包括未使用的原生实现。最后由 Deno 离线解析实际依赖，缺项即失败。
        if body is None:
            continue
        copy_module(cache, f"{root}/meta.json")
        for path, item in json.loads(body)["manifest"].items():
            copy_module(cache, f"{root}/{version}{path}", item["checksum"].removeprefix("sha256-"))


def extract_linux(dest, integrity):
    checked(Path(sys.argv[2]))
    data = Path(sys.argv[2]).read_bytes()
    if "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode() != integrity:
        sys.exit("Linux esbuild 包的 SHA-512 与 deno.lock 不符，拒绝解包。")
    # 原件只含三个常规文件。校验全表之后按白名单写入，禁止链接、重复和路径跳转。
    expected = {"package/bin/esbuild", "package/package.json", "package/README.md"}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        members = archive.getmembers()
        if (len(members) != len(expected) or {m.name for m in members} != expected or
                any(not m.isfile() for m in members)):
            sys.exit("Linux esbuild 包包含意外条目，拒绝解包。")
        for member in members:
            file = dest / member.name.removeprefix("package/")
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(archive.extractfile(member).read())
            file.chmod(0o755 if file.name == "esbuild" else 0o644)


private = re.compile(
    r"^\.|^logs$|\.logs?(?:$|[.-])|\.env(?:$|\.)|\.(?:npmrc|netrc|pem|key|p12|pfx|sqlite|kdbx)$|"
    r"^(?:login data|local state|history|preferences|devtoolsactiveport|id_(?:rsa|ed25519|ecdsa|dsa))$|"
    r"^(?:.*[-_.])?(?:credentials?|cookies|auth|tokens?|secrets?|passwords?|service-account)"
    r"(?:\.(?:json|txt|ini|ya?ml|toml|conf|env))?$", re.I)
package_name = r"(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*"


def copy_npm(files, dest):
    # 父链已核实。逐层看类型，再筛名称，不跟随链接，也不复制宿主扩展属性。
    for file in files.iterdir():
        item = file.lstat()
        directory = stat.S_ISDIR(item.st_mode)
        if not directory and (not stat.S_ISREG(item.st_mode) or item.st_nlink != 1):
            sys.exit("npm 依赖不允许链接或特殊文件。")
        if re.search(r"[\\\x00-\x1f]", file.name):
            sys.exit("npm 文件名异常。")
        if private.search(file.name):
            continue
        target = dest / file.name
        if directory:
            copy_npm(file, target)
        else:
            dest.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file, target)
            target.chmod(0o755 if item.st_mode & 0o111 else 0o644)


def npm_version(name, version, raw, entry):
    # 只重建解析需要的字段。禁止把带认证的下载地址、账号、请求标记或自由文本写入索引。
    url = f"https://registry.npmjs.org/{name}/-/{name.split('/')[-1]}-{version}.tgz"
    dist = raw["dist"]
    if (raw["version"] != version or dist["integrity"] != entry["integrity"] or
            dist["tarball"] != url):
        sys.exit("npm 公开包元数据与锁文件不符。")
    clean = {"version": version, "dist": {"integrity": entry["integrity"], "tarball": url}}
    for key in ("dependencies", "peerDependencies", "optionalDependencies"):
        if key in raw:
            for dep, spec in raw[key].items():
                if not re.fullmatch(package_name, dep) or not re.fullmatch(r"[0-9.xX*~^<>=| +\-]+", spec):
                    sys.exit("npm 出现未审查的依赖来源或版本范围。")
            clean[key] = raw[key]
    if "peerDependenciesMeta" in raw:
        clean["peerDependenciesMeta"] = {
            dep: {"optional": True} for dep, row in raw["peerDependenciesMeta"].items()
            if dep in clean.get("peerDependencies", {}) and row.get("optional") is True}
    if entry.get("bin"):
        for command, file in raw["bin"].items():
            if (not re.fullmatch(r"[\w.-]+", command) or not re.fullmatch(r"[\w./-]+", file) or
                    Path(file).is_absolute() or ".." in Path(file).parts):
                sys.exit("npm 命令入口异常。")
        clean["bin"] = raw["bin"]
    for key in ("os", "cpu"):
        if key in entry:
            clean[key] = entry[key]
    if entry.get("scripts"):
        clean["hasInstallScript"] = True
    return clean


def export_npm(cache):
    public = Path("npm/registry.npmjs.org")
    registries = {}
    for package, entry in lock["npm"].items():
        # peer 依赖组合只影响锁文件中的键，不改变下载目录。Deno 会预读锁定的 esbuild。
        match = re.fullmatch(
            rf"({package_name})@([0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.+-]+)?)(?:_.*)?", package)
        if not match:
            sys.exit("npm 锁文件包名或版本异常。")
        name, version = match.groups()
        if name.startswith("@esbuild/") and name not in (host, target):
            continue
        src = source / public / name
        dest = cache / public / name
        registry = src / "registry.json"
        checked(registry)
        metadata = json.loads(registry.read_bytes())
        if metadata["name"] != name:
            sys.exit("npm 注册表包名不符。")
        clean = registries.setdefault(name, {
            "name": name, "versions": {}, "dist-tags": {}, "_deno.packumentFormat": "full"})
        clean["versions"][version] = npm_version(name, version, metadata["versions"][version], entry)
        if metadata.get("dist-tags", {}).get("latest") == version:
            clean["dist-tags"]["latest"] = version
        if (dest / version).exists():
            continue
        if name == target and len(sys.argv) == 3:
            extract_linux(dest / version, entry["integrity"])
        else:
            files = src / version
            checked(files / "package.json")
            copy_npm(files, dest / version)
        manifest = json.loads((dest / version / "package.json").read_bytes())
        if manifest["name"] != name or manifest["version"] != version:
            sys.exit("npm 展开目录的包名或版本不符。")
        # 不改写第三方清单。发现安装器留下的宿主路径或认证字段时拒绝整个导出。
        local_fields = {"_where", "_resolved", "_auth", "_authtoken", "_password", "_npmrc"}
        if any(key.lower().split(":")[-1] in local_fields for key in manifest):
            sys.exit("npm 包清单含本机安装或认证字段。")
    for name, clean in registries.items():
        (cache / public / name / "registry.json").write_bytes(json.dumps(clean).encode())


def export_cache():
    # 先在构建上下文外解析依赖。只移动公开模块，不移动本机生成的编译缓存和数据库。
    with tempfile.TemporaryDirectory() as scratch:
        cache = Path(scratch) / "public"
        export_remote(cache)
        export_npm(cache)
        # 离线预读会写入 .scripts-warned-* 等文件。使用独立副本，导出物不接收预读写回。
        probe = Path(scratch) / "probe"
        shutil.copytree(cache, probe, copy_function=shutil.copy)
        result = subprocess.run([
            "deno", "test", "--no-run", "--no-check", "--cached-only", "--frozen",
            "make.js", "scripts/ci/verify.js", "scripts/perf/benchmark_browser_toolbox.js",
            "tests/unit_tests/test_helper.js",
        ], env={"PATH": str(Path(shutil.which("deno")).parent), "DENO_DIR": str(probe),
                "DENO_NO_UPDATE_CHECK": "1"}, capture_output=True)
        if result.returncode:
            sys.exit("离线解析失败，未导出缓存。")
        registry = cache / "npm/registry.npmjs.org"
        if host != target:
            shutil.rmtree(registry / host)
        if set((registry / "@esbuild").iterdir()) != {registry / target}:
            sys.exit("缓存未精确包含目标架构的 esbuild 包。")
        output.mkdir(mode=0o700)
        for folder in ["remote", "npm"]:
            shutil.move(cache / folder, output / folder)


try:
    export_cache()
except (OSError, KeyError, ValueError, TypeError, AttributeError, tarfile.TarError) as error:
    sys.exit(f"公开依赖缓存缺失或格式不符（{type(error).__name__}）。")
print(f"已导出 Deno 2.9.5 的公开依赖（{channel}，{target}），通过离线解析，未运行测试。")
PY
