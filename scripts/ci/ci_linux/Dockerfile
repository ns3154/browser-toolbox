# SPDX-License-Identifier: GPL-3.0-or-later
# 在仓库根目录指定 -f scripts/ci/ci_linux/Dockerfile，构建上下文只用独立的工具目录。
# CI #80 主对照传 --platform linux/amd64，原生补充对照单独传 --platform linux/arm64。
# 固定同一 Ubuntu 清单的两个平台摘要，避免旧镜像存储把两种架构记在同一个索引摘要下。
FROM ubuntu:26.04@sha256:59ece4bf6b7ecc5850550e13c2703fd252715fa4b0108bddb402651f68274c4c AS base-amd64
FROM ubuntu:26.04@sha256:342e1ed93443c2aa3cc044a6aea80973526c163f0944115564890a18de7d2ace AS base-arm64
FROM base-${TARGETARCH} AS base
ARG TARGETOS
ARG TARGETARCH
RUN case "$TARGETOS/$TARGETARCH" in \
      linux/amd64|linux/arm64) test "$(dpkg --print-architecture)" = "$TARGETARCH" ;; \
      *) echo "仅支持 linux/amd64 和 linux/arm64" >&2; exit 1 ;; \
    esac

# 单独校验原件。构建时只读挂载，最终镜像不保留压缩包或宿主文件。
FROM base AS archives
WORKDIR /archives
COPY deno-*-unknown-linux-gnu.zip deno-*-unknown-linux-gnu.zip.sha256sum chrome-linux*.zip ./
RUN set -eu; \
    set -- ./*; test "$#" -eq 3; \
    case "$TARGETARCH" in \
      amd64) deno=deno-x86_64-unknown-linux-gnu.zip; chrome=chrome-linux64.zip; \
        deno_sha=8b010a3b1a4a0188a67cdb8a7a27348b2a501af78aec7fc74f2ace167368d530; \
        chrome_sha=8b592f066af71f054aab2cc80fc26f73c775c6d44ebb99d16ade924b24756c2e ;; \
      arm64) deno=deno-aarch64-unknown-linux-gnu.zip; chrome=chrome-linux-arm64.zip; \
        deno_sha=6b7cae3a8fc4385a59dea3146fcb8bad7fea4230e0ad36a8c692afacbc254be0; \
        chrome_sha=794441f3254273eb30d710b3eaab3cd1c7bbf1c88a40275470f6cee350881ce5 ;; \
    esac; \
    test "$(cat "$deno.sha256sum")" = "$deno_sha  $deno"; \
    sha256sum -c "$deno.sha256sum"; \
    printf '%s  %s\n' "$chrome_sha" "$chrome" | sha256sum -c -

FROM base AS toolchain
ENV HOME=/home/runner \
    LANG=C.UTF-8 \
    DENO_DIR=/home/runner/.cache/deno \
    DENO_NO_UPDATE_CHECK=1 \
    PUPPETEER_EXECUTABLE_PATH=/opt/chrome-linux64/chrome

# 补齐精简 Ubuntu 缺少的 CI 工具。Python 用于归档内容校验，xdpyinfo 用于核对虚拟屏幕。
RUN --mount=type=bind,from=archives,source=/archives,target=/archives \
    set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get -o APT::Update::Error-Mode=any update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl git openssl passwd procps python3 tar unzip zip \
      xauth xvfb x11-utils libnss3 libatk-bridge2.0-0t64 libx11-xcb1 \
      libxcomposite1 libxdamage1 libxrandr2 libgbm1 libasound2t64; \
    unzip -q /archives/deno-*.zip deno -d /usr/local/bin; \
    unzip -q /archives/chrome-linux*.zip -d /opt; \
    if [ "$TARGETARCH" = arm64 ]; then mv /opt/chrome-linux-arm64 /opt/chrome-linux64; fi; \
    test -s /opt/chrome-linux64/deb.deps; \
    deps="$(grep -v '^[[:space:]]*$' /opt/chrome-linux64/deb.deps | paste -sd, -)"; \
    test -n "$deps"; \
    apt-get satisfy -y --no-install-recommends --no-remove "$deps"; \
    rm -rf /var/lib/apt/lists/*

# 固定底图已有 UID/GID 1000。复用该身份，保留默认沙箱和宿主安全策略。
RUN set -eu; \
    test "$(id -u ubuntu)" = 1000; \
    test "$(id -g ubuntu)" = 1000; \
    groupmod -n runner ubuntu; \
    usermod -l runner -d "$HOME" -m ubuntu; \
    install -d -o runner -g runner "$HOME" "$HOME/.cache" "$DENO_DIR"

USER runner
WORKDIR /home/runner
RUN --network=none set -eu; \
    test "$(id -u)" = 1000; \
    test -w "$DENO_DIR"; \
    test -x "$PUPPETEER_EXECUTABLE_PATH"; \
    case "$TARGETARCH" in \
      amd64) cpu=x86_64; cft=152.0.7977.64 ;; \
      arm64) cpu=aarch64; cft=153.0.8010.52 ;; \
    esac; \
    deno_version="$(deno --version)"; \
    printf '%s\n' "$deno_version" | grep -Fx "deno 2.9.5 (stable, release, $cpu-unknown-linux-gnu)"; \
    chrome_version="$("$PUPPETEER_EXECUTABLE_PATH" --version)"; \
    printf 'CFT [%s]\n' "$chrome_version"; \
    test "$(printf '%s\n' "$chrome_version" | sed 's/[[:space:]]*$//')" = "Google Chrome for Testing $cft"

# image-cache.sh 仅导出锁定依赖。预检使用独立容器内的可写缓存，不挂载宿主个人缓存。
FROM toolchain AS ci
# Apple Silicon 转译环境不能用本版 GNU tar 解出嵌套目录。额外的解包工具只在转译时加入 PATH。
USER root
RUN set -eu; \
    if [ "$TARGETARCH" = amd64 ]; then \
      export DEBIAN_FRONTEND=noninteractive; \
      apt-get -o APT::Update::Error-Mode=any update; \
      apt-get install -y --no-install-recommends libarchive-tools; \
      mkdir -p /opt/translated-bin; \
      ln -s /usr/bin/bsdtar /opt/translated-bin/tar; \
      /opt/translated-bin/tar --version; \
      rm -rf /var/lib/apt/lists/*; \
    fi
USER runner
COPY --chown=runner:runner deno-cache/remote/ /home/runner/.cache/deno/remote/
COPY --chown=runner:runner deno-cache/npm/ /home/runner/.cache/deno/npm/
RUN --network=none set -eu; \
    cpu="$TARGETARCH"; if [ "$cpu" = amd64 ]; then cpu=x64; fi; \
    cd "$DENO_DIR/npm/registry.npmjs.org/@esbuild"; \
    set -- *; test "$#" -eq 1; test "$1" = "linux-$cpu"; test -x "$1/0.28.2/bin/esbuild"
