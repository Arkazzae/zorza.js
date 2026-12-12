#!/bin/sh
# Chrome for tools/shot.ts and tools/bench.ts on Linux where gamescope is not packaged (Ubuntu 24.04): a window on
# a private Xvfb display, so WebGPU runs on the real GPU (Vulkan) and the page is composited by Chrome itself.
#
#   CHROME=tools/chrome-xvfb.sh CHROME_HEADLESS=0 \
#   CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist" \
#   node tools/shot.ts --page examples/viewer/index.html
#
# Needs the xvfb and xauth packages. Xvfb has no DRI3, which Mesa's Vulkan drivers need to present, so
# MESA_VK_WSI_DEBUG=sw makes them present by copying on the CPU: that copy is part of what a launch measures.
#
# Each launch gets its own display, started here and gone with Chrome (-terminate: the server exits when its last
# client disconnects). Its authority file lives in Chrome's profile (--user-data-dir), so the server's command line
# names the profile: tools/bench.ts then counts its CPU as the launch's own, as it does Chrome's helpers, and
# removes it with them. CHROME_BIN names the real browser (default google-chrome-stable); XVFB_SIZE=WxH (default
# 2560x1664, so both benchmark resolutions fit) the screen.
set -eu
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
  exec "${CHROME_BIN:-google-chrome-stable}" --version
fi
size="${XVFB_SIZE:-2560x1664}"
profile=""
for arg in "$@"; do
  case "$arg" in --user-data-dir=*) profile="${arg#--user-data-dir=}" ;; esac
done
if [ -z "$profile" ]; then
  echo "chrome-xvfb.sh: needs --user-data-dir (tools/shot.ts and tools/bench.ts pass it)" >&2
  exit 2
fi
auth="$profile/Xauthority"
n=100
while [ -e "/tmp/.X11-unix/X$n" ] || [ -e "/tmp/.X$n-lock" ]; do n=$((n + 1)); done
xauth -q -f "$auth" add ":$n" . "$(mcookie)"
Xvfb ":$n" -screen 0 "${size}x24" -nolisten tcp -terminate -auth "$auth" >/dev/null 2>&1 &
tries=0
while [ ! -e "/tmp/.X11-unix/X$n" ]; do
  tries=$((tries + 1))
  if [ "$tries" -gt 100 ]; then
    echo "chrome-xvfb.sh: Xvfb :$n did not start" >&2
    exit 1
  fi
  sleep 0.05
done
export DISPLAY=":$n" XAUTHORITY="$auth" MESA_VK_WSI_DEBUG=sw
exec "${CHROME_BIN:-google-chrome-stable}" --ozone-platform=x11 "$@"
