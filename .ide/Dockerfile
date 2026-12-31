# oh-my-pi 云原生开发镜像：只装工具链，不编译项目
# 由 .cnb.yml 的 vscode 事件中 docker.build 自动构建。
# 镜像只提供 Bun / Rust / 编译依赖 / code-server / SSH；启动时只安装依赖，不编译。

FROM debian:bookworm-slim

ARG BUN_VERSION=1.5.0

ENV DEBIAN_FRONTEND=noninteractive \
    BUN_INSTALL=/opt/bun \
    CARGO_HOME=/usr/local/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    PATH=/opt/bun/bin:/usr/local/cargo/bin:/usr/local/bun-node-fallback-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    LANG=C.UTF-8 \
    LANGUAGE=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    CARGO_TERM_COLOR=never

# 1. 编译与开发依赖：
#    clang/libclang -> bindgen；cmake/ninja -> opusic-sys 等 bundled C++ 依赖；
#    openssh-server -> VSCode / Cursor / CodeBuddy 客户端 Remote-SSH。
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl wget git zip unzip \
        build-essential pkg-config libssl-dev \
        clang libclang-dev cmake ninja-build \
        python3 python3-pip sqlite3 \
        openssh-server \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /run/sshd

# 2. Bun（项目要求 >= 1.4.4）
# 给 #!/usr/bin/env node 的包脚本（oxlint/oxfmt 等）提供 node 兜底。
RUN curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}" \
    && /opt/bun/bin/bun --version \
    && mkdir -p /usr/local/bun-node-fallback-bin \
    && ln -sf /opt/bun/bin/bun /usr/local/bun-node-fallback-bin/node

# 3. Rust：channel 读取仓库的 rust-toolchain.toml；镜像预装的组件和目标见下方安装命令。
COPY rust-toolchain.toml /opt/omp-toolchain/
RUN curl -fsSL https://sh.rustup.rs -o /tmp/rustup-init.sh \
    && sh /tmp/rustup-init.sh -y --no-modify-path --default-toolchain none --profile minimal \
    && rm -f /tmp/rustup-init.sh \
    && cd /opt/omp-toolchain \
    && channel="$(sed -n 's/^channel = "\([^"]*\)".*/\1/p' rust-toolchain.toml)" \
    && rustup toolchain install "$channel" --profile minimal \
        --component rustfmt --component clippy --component rust-analyzer \
        --target x86_64-unknown-linux-gnu \
        --target x86_64-pc-windows-msvc \
        --target aarch64-pc-windows-msvc \
    && rustup default "$channel" \
    && rustc --version

# 4. code-server（单容器模式）与常用插件
RUN curl -fsSL https://code-server.dev/install.sh | sh \
    && code-server --install-extension cnbcool.cnb-welcome \
    && code-server --install-extension redhat.vscode-yaml \
    && code-server --install-extension dbaeumer.vscode-eslint \
    && code-server --install-extension mhutchie.git-graph

# 5. CodeBuddy Web 所需的 codebuddy 命令（要求 >= 2.137.0）
RUN bun add -g @tencent-ai/codebuddy-code

WORKDIR /workspace
