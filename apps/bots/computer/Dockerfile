# The user's computer (spec section 7): Ubuntu with the knightcode-env daemon (built here from packages/env/daemon),
# Xvfb, an XFCE desktop (panel, files, terminal), Chrome, VNC, git, gh, Node, Python with uv, document tools and ffmpeg
# (the bot's tab videos). The
# same image is the E2B template and the Docker computer, so it stays single-stage (E2B builds no multi-stage
# Dockerfiles). The build context is the repository root; Dockerfile.dockerignore keeps
# it to the files used below, and the daemon's files are copied one by one so its local target/ never ships.
FROM ubuntu:24.04@sha256:fe81560990fae86dc4743202b2cb4d3df98d0bcf949173cecef15ce1127ef852
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
		ca-certificates curl gnupg unzip xz-utils tar procps psmisc sudo locales tzdata gcc libc6-dev \
		xvfb xauth x11vnc xdotool imagemagick novnc \
		dbus-x11 xfwm4 xfce4-panel xfdesktop4 xfce4-settings xfce4-terminal thunar adwaita-icon-theme \
		fonts-dejavu fonts-liberation fonts-noto-color-emoji \
		git python3 python3-venv nodejs npm poppler-utils pandoc ffmpeg \
	&& rm -rf /var/lib/apt/lists/*
# Chrome (Ubuntu ships Chromium only as a snap, which does not run in a container).
RUN curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google.gpg \
	&& echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
		> /etc/apt/sources.list.d/google-chrome.list \
	&& curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli.gpg \
	&& echo "deb [arch=amd64 signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
		> /etc/apt/sources.list.d/github-cli.list \
	&& apt-get update && apt-get install -y --no-install-recommends google-chrome-stable gh \
	&& rm -rf /var/lib/apt/lists/* \
	&& mkdir -p /etc/opt/chrome/policies/managed \
	&& echo '{"BrowserSignin":0,"SyncDisabled":true,"PromotionsEnabled":false,"DefaultBrowserSettingEnabled":false,"MetricsReportingEnabled":false}' \
		> /etc/opt/chrome/policies/managed/knightcode.json
# (The policy above: no "Sign in to Chrome?" prompts or promotions; sites can still be signed in to as usual.)
# uv and Bun (the bridge's runtime), pinned.
RUN curl -fsSL https://github.com/astral-sh/uv/releases/download/0.8.22/uv-x86_64-unknown-linux-gnu.tar.gz \
		| tar -xz -C /usr/local/bin --strip-components=1 \
	&& curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.3.3/bun-linux-x64-baseline.zip \
	&& unzip -q /tmp/bun.zip -d /tmp && mv /tmp/bun-linux-x64-baseline/bun /usr/local/bin/bun && rm -rf /tmp/bun* \
	&& bun build /usr/share/novnc/core/rfb.js --outfile /usr/share/novnc/core/rfb-bundle.js --format esm --minify
# (The screen viewer loads noVNC as that one bundle: one fetch through the Worker instead of dozens of small modules.)
# Coding runs: Node 24 (Ubuntu's is too old for KnightCode) and KnightCode itself, pinned and checksummed, at the paths
# the run script looks in first (packages/bots-core/src/runs/run-script.ts keeps the same versions). Not on PATH: only runs use
# them.
RUN curl -fsSL -o /tmp/node.tar.xz https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz \
	&& echo "6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6  /tmp/node.tar.xz" | sha256sum -c - \
	&& mkdir -p /opt/knightcode-cloud/node && tar -xJf /tmp/node.tar.xz -C /opt/knightcode-cloud/node --strip-components=1 \
	&& rm /tmp/node.tar.xz \
	&& PATH=/opt/knightcode-cloud/node/bin:$PATH npm install -g --prefix /opt/knightcode-cloud/cli-0.23.10 --no-fund --no-audit @knightcodeai/cli@0.23.10

# knightcode-env and the connect() guard, built with the daemon's pinned toolchain, which is then removed.
COPY packages/env/package.json /src/env/package.json
COPY packages/env/daemon/Cargo.toml packages/env/daemon/Cargo.lock packages/env/daemon/build.rs packages/env/daemon/rust-toolchain.toml /src/env/daemon/
COPY packages/env/daemon/src /src/env/daemon/src
COPY apps/bots/computer/netguard/netguard.c /src/netguard.c
RUN export RUSTUP_HOME=/tmp/rustup CARGO_HOME=/tmp/cargo CARGO_BUILD_JOBS=4 \
	&& curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none --no-modify-path \
	&& cd /src/env/daemon && /tmp/cargo/bin/rustup toolchain install --profile minimal "$(sed -n 's/^channel = "\(.*\)"/\1/p' rust-toolchain.toml)" \
	&& /tmp/cargo/bin/cargo build --release --locked \
	&& install -m 755 target/release/knightcode-env /usr/local/bin/knightcode-env \
	&& gcc -shared -fPIC -O2 -Wall -o /usr/local/lib/libnetguard.so /src/netguard.c -ldl -lpthread \
	&& rm -rf /tmp/rustup /tmp/cargo /src
RUN echo /usr/local/lib/libnetguard.so > /etc/ld.so.preload \
	&& groupadd botshare && mkdir -p /home/shared /var/lib/kb && chgrp botshare /home/shared && chmod 2775 /home/shared

# The bridge imports the abuse rules and the screen's assets from packages/bots-core by their repository path; from
# /opt/computer/bridge that path resolves to /packages/bots-core, so the two files are copied there.
COPY packages/bots-core/src/computers/abuse.ts /packages/bots-core/src/computers/abuse.ts
COPY packages/bots-core/src/computers/screen-assets.ts /packages/bots-core/src/computers/screen-assets.ts
COPY apps/bots/computer/bridge /opt/computer/bridge
COPY apps/bots/computer/desktop /opt/computer/desktop
COPY apps/bots/computer/setup.sh /opt/computer/setup.sh
# Chrome from the desktop starts as the bot's own browser (kb-chrome reads the flags the bridge wrote).
RUN sed -i 's/\r$//' /opt/computer/setup.sh /opt/computer/desktop/session.sh /opt/computer/desktop/kb-chrome \
	&& chmod 755 /opt/computer/setup.sh /opt/computer/desktop/session.sh /opt/computer/desktop/kb-chrome \
	&& ln -sf /opt/computer/desktop/kb-chrome /usr/local/bin/kb-chrome \
	&& sed -i 's#^Exec=/usr/bin/google-chrome-stable#Exec=/usr/local/bin/kb-chrome#' /usr/share/applications/google-chrome.desktop

# The bridge runs as root (it creates each bot's user and display); E2B otherwise defaults to its own user.
USER root
WORKDIR /
EXPOSE 8080
CMD ["bun", "/opt/computer/bridge/server.ts"]
