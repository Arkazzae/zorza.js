#!/bin/sh
# Chrome for tools/shot.ts and tools/bench.ts on Linux: a window inside a headless
# gamescope session, so WebGPU runs on the real GPU and the canvas is composited,
# with nothing shown on the desktop (see tools/chrome.ts for what plain headless does).
#
#   CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0 \
#   CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist" \
#   node tools/shot.ts --page examples/viewer/index.html
#
# CHROME_BIN names the real browser (default google-chrome-stable). The session is
# 2560x1664 at 60 Hz so both benchmark resolutions fit; GAMESCOPE_SIZE=WxH changes it.
set -eu
size="${GAMESCOPE_SIZE:-2560x1664}"
w="${size%x*}"
h="${size#*x}"
exec gamescope --backend headless -W "$w" -H "$h" -w "$w" -h "$h" -r 60 -- "${CHROME_BIN:-google-chrome-stable}" --ozone-platform=x11 "$@"
