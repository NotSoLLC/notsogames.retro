#!/bin/sh
# Builds dist/ (cores + test games) in docker, then copies it where the probe pages serve it: notsogames.com-web's
# /retro/ (the owner-only probe on notsogames.com and in the Activity's games half) and activity-test's (the tunnel probe)
set -eu
cd "$(dirname "$0")"
docker build --target dist --output type=local,dest=dist .
for target in ../notsogames.com-web/public/retro ../activity-test/public/retro; do
  mkdir -p "$target"
  cp dist/* player/core.js "$target/"
done
ls -la dist
