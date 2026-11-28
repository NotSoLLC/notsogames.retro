# notsogames.retro

The ROM player for notsogames.com and the Activity's games half (named notsobot.retro until 2026-11-27). Public:
the cores are GPL/MPL, so this repo is the player's published source.

The ROM loader's emulator side (see `rom-loader-plan.md` at the workspace root). Phase 0 so far: libretro cores
built to WebAssembly with our own small frontend, test games we wrote ourselves, and the checks the plan depends on.

Game files are never read from or written to anywhere but the page's memory: the page hands the bytes to the core,
the core is told its system and save directories are empty (no BIOS is ever found or shipped).

## Layout

- `shim/no_threads.c` — the three threading calls Supafaust links against that single-threaded emscripten lacks
  (never called with the shim's options).
- `shim/shim.c` — the libretro frontend, linked into each core's wasm: load a game, set buttons, run a frame (with or
  without video/audio), RGBA frame, audio, save states, SRAM.
- `player/core.js` — `RetroCore` around a built core (browser and node), `detectSystem` (from the header, never the
  file name), `sha1Hex`, `stateHash`.
- `player/index.html`, `player.js`, `player.css` — the Retro player page (phase 1): one game in a core, canvas with
  whole-pixel scaling, sound, keyboard / gamepad / touch controls, save states and battery saves. It only runs in an
  iframe of NotSoGames' Retro screen and does what that page asks over `postMessage` (protocol in player.js's
  header); the page keeps the games and saves. `./build.sh player` copies it without rebuilding the cores.
- `roms/` — our own test games: `nes/probe.s` (ca65), `snes/probe.s` (ca65 in 65816 mode), `gb/make_probe.py` (a
  small assembler in Python, Debian has no Game Boy one) and `gba/` (C + crt0). No Nintendo logo bitmap in any of
  them. MIT, ours.
- `test/netplay.mjs` — determinism, rollback, "no game bytes in a state", speed.
- `Dockerfile`, `link.sh`, `build.sh` — the build (emsdk 6.0.13, cores pinned by commit).

## Build and test

```sh
./build.sh              # docker build -> dist/, copied to ../activity-test/public/retro/
node test/netplay.mjs
```

The probe page is `activity-test/retro.html` (linked from activity-test's index page, so it opens inside Discord
through the dev app's `/` → tunnel mapping). It reports to `activity-test/retro-reports/`.

## Cores

| Core | Source | Commit | Licence |
|---|---|---|---|
| FCEUmm (NES) | github.com/libretro/libretro-fceumm | `fb919fb6fa881aaa6279b765d480220579e5c606` | GPL-2.0 |
| mGBA (GBA, GB/GBC) | github.com/libretro/mgba | `7a12d6d4b9acb14c0ae62c9166b6a2f3d08007f6` | MPL-2.0 |
| Beetle Supafaust (SNES) | github.com/libretro/supafaust | `642d1d1b6684aa7e306a02a89885f3f5456a5157` | GPL-2.0 |

Supafaust is Mednafen's snes_faust: built for low-end ARM, with DSP-1/2, CX4, SuperFX, SA-1, S-DD1 and MSU1, no BIOS
files. bsnes and Mesen-S were the plan's picks; bsnes runs on libco coroutines, which don't build to wasm without
Asyncify, and Mesen-S is heavier. One change to its source, in the Dockerfile: `retro_load_game` forced the
multithreaded PPU renderer whatever the option said, that line is deleted so the shim's `st` counts.

Each core's licence text is copied next to its build (`dist/<core>.LICENSE.txt`). Our own files (shim, player, test
games, scripts) are separate works linked with the cores; the published player must offer the cores' source.

## What the shim does that a plain frontend wouldn't (netplay needs all of it)

- **`GET_GAME_INFO_EXT`**: FCEUmm takes a game's bytes only from it and otherwise opens the path as a file.
- **Only the console's buttons reach a core** (`NR_BUTTONS`, default B/Select/Start/d-pad/A/L/R). Cores map the
  other libretro buttons to frontend extras whose state isn't in a save state (mGBA's turbo counter on X/Y/L2/R2 and
  its light sensor on L3/R3). With them, a game that rolled back drifted from one that didn't.
- **`NR_CANONICAL_LOAD` (mGBA, Supafaust)**: after a state load, mGBA ends its next frame a few cycles off compared
  with a run that never loaded one (the state is equal, the frame boundary isn't). Supafaust the other way round:
  saving a state changes how the next frames run (one extra save diverged by frame 59). With the flag, every frame
  starts from a freshly saved and loaded state, so every frame takes the same path. ~0.1 ms a frame for mGBA,
  ~0.03 ms for Supafaust.

## Results (2026-11-27, SNES and GB 2026-11-28; this Mac, test games only)

| | FCEUmm (NES) | Supafaust (SNES) | mGBA (GB) | mGBA (GBA) |
|---|---|---|---|---|
| wasm | 1.1 MB | 1.1 MB | 0.9 MB (one core) | |
| save state | 13.7 KB | 262 KB | 198 KB | 516 KB |
| save + load | 0.008 ms | 0.03 ms | 0.04 ms | 0.11 ms |
| node, re-simulating | ~8,300 fps (~140x) | ~1,650 fps (~27x) | ~11,600 fps | ~2,400 fps (~40x) |
| Chrome, 8-frame rollback | 1.3 ms of 16.6 | not measured | not measured | 5.1 ms of 16.7 |
| determinism, 6000 frames | equal | equal (canonical load) | equal | equal |
| rollback vs straight run | equal | equal (canonical load) | equal | equal (with the two fixes) |
| game bytes in a state | no | no | no | no |

The SNES test game draws only the backdrop and makes no sound; a real game with layers, sprites and an SPC700 program
costs more.

Real games cost more than these test games. Phones are untested.
