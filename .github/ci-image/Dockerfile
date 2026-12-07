# The image CI runs WebKit and the screenshots in (ci.yml, screenshots.yml): Playwright's Chromium headless shell and
# WebKit, the system libraries they load and the fonts the screenshots render their text with. Nothing else: a runner
# pulls it in ~20 s, where the official Playwright image (3.6 GB, every browser, Node) took 20-40 s. Jobs mount the
# runner's Node into it.
#
# ci-image.yml builds it with zstd layers and pushes it to ghcr.io, with both browsers and with WebKit alone; CI_IMAGE
# and CI_IMAGE_WEBKIT in ci.yml name the digests the workflows use.
# PLAYWRIGHT_VERSION picks the browser revisions; ci-image.yml passes the one @e2e-dev/web resolves to.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

ARG PLAYWRIGHT_VERSION=1.65.1
# Both, or webkit alone for the jobs that run nothing else (a smaller image to pull).
ARG BROWSERS="chromium webkit"
ARG NODE_VERSION=22.23.4
ARG NODE_SHA256=1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Node only while each step below runs, never in the image: `playwright install-deps` and `install` are Node programs.
COPY --chmod=755 <<'SH' /usr/local/bin/with-node
#!/bin/sh
set -eu
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils > /dev/null
curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"
echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -
mkdir -p /tmp/node && tar -xJf /tmp/node.tar.xz -C /tmp/node --strip-components=1
PATH="/tmp/node/bin:$PATH" "$@"
apt-get purge -y -qq --auto-remove curl xz-utils > /dev/null
rm -rf /tmp/* /root/.npm /root/.cache /var/lib/apt/lists/*
SH

# Three layers of similar size, as a runner downloads three at once: the largest libraries and the fonts (Mesa, which
# brings LLVM, ICU, flite), every other library WebKit and Chromium load, then the browsers.
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends mesa-libgallium libicu74 libflite1 fonts-unifont fonts-wqy-zenhei \
    fonts-freefont-ttf fonts-ipafont-gothic fonts-noto-color-emoji > /dev/null \
 && rm -rf /var/lib/apt/lists/*
RUN with-node npx -y "playwright@${PLAYWRIGHT_VERSION}" install-deps ${BROWSERS}
RUN with-node npx -y "playwright@${PLAYWRIGHT_VERSION}" install --only-shell ${BROWSERS} \
 && chmod -R a+rX /ms-playwright \
 && rm /usr/local/bin/with-node
