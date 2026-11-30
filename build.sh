#!/bin/sh
# Builds dist/ (cores + test games) in docker, then copies it and the player where the sites serve them as /retro/:
# notsogames.com-web's public/retro (notsogames.com and the Activity's games half: the player page at
# /retro/player/, the probe) and activity-test's (the tunnel probe). `./build.sh player` copies without rebuilding
# the cores (a change to player/ only)
set -eu
cd "$(dirname "$0")"
if [ "${1:-}" != "player" ]; then
  docker build --target dist --output type=local,dest=dist .
fi
for target in ../notsogames.com-web/public/retro ../activity-test/public/retro; do
  mkdir -p "$target"
  cp dist/* player/core.js "$target/"
done
# the player page only where people play (activity-test has the probe alone)
mkdir -p ../notsogames.com-web/public/retro/player
cp player/index.html player/player.js player/netplay.js player/crowd.js player/player.css ../notsogames.com-web/public/retro/player/
ls -la dist
