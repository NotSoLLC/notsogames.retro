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
  file name), `sha1Hex`, `stateHash`, and `gameHash` (the rooms' desync hash: `stateHash` less the bytes of a state
  that aren't the game's).
- `player/index.html`, `player.js`, `player.css` — the Retro player page (phase 1): one game in a core, canvas with
  whole-pixel scaling, sound, keyboard / gamepad / touch controls, save states and battery saves. It only runs in an
  iframe of NotSoGames' Retro screen and does what that page asks over `postMessage` (protocol `nsg-retro` v3 in
  player.js's header); the page keeps the games and saves. `./build.sh player` copies it without rebuilding the cores.
- `player/netplay.js` — the rollback engine for room games (phase 2, `retro-netplay.md` at the workspace root). Pure
  (no DOM, no socket, no clock of its own): player.js ticks it once per frame and moves its messages to and from the
  page, the test harness drives several over a fake link. See "Netplay" below.
- `player/crowd.js` — the lockstep engine for crowd rooms (phase 2b): runs the api's merged ticks, no guessing. Pure
  like `netplay.js`. See "Crowd rooms" below.
- `roms/` — our own test games: `nes/probe.s` (ca65), `snes/probe.s` (ca65 in 65816 mode), `gb/make_probe.py` (a
  small assembler in Python, Debian has no Game Boy one) and `gba/` (C + crt0). No Nintendo logo bitmap in any of
  them. MIT, ours.
- `test/netplay.mjs` — per core: determinism, rollback, "no game bytes in a state", speed. Then the room engine:
  two to four engines (and a watcher) over a fake link with latency, jitter and drops, checked against a straight run
  (NES, SNES, GBA). Then the crowd engine per system: three engines on one jittered, reordered tick stream, a
  mid-game joiner and a forced desync, checked against a straight run of the ticks.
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
| FCEUmm (NES) | github.com/libretro/libretro-fceumm | `fb919fb6fa881aaa6279b765d480220579e5c606` | GPL-2.0-or-later |
| mGBA (GBA, GB/GBC) | github.com/libretro/mgba | `7a12d6d4b9acb14c0ae62c9166b6a2f3d08007f6` | MPL-2.0 |
| Beetle Supafaust (SNES) | github.com/libretro/supafaust | `642d1d1b6684aa7e306a02a89885f3f5456a5157` | GPL-2.0-or-later |

Supafaust is Mednafen's snes_faust: built for low-end ARM, with DSP-1/2, CX4, SuperFX, SA-1, S-DD1 and MSU1, no BIOS
files. bsnes and Mesen-S were the plan's picks; bsnes runs on libco coroutines, which don't build to wasm without
Asyncify, and Mesen-S is heavier. One change to its source, in the Dockerfile: `retro_load_game` forced the
multithreaded PPU renderer whatever the option said, that line is deleted so the shim's `st` counts.

Each core's licence text is copied next to its build (`dist/<core>.LICENSE.txt`). "Or later" is from the source files'
own notices at the pinned commits (checked 2026-11-29). Our own files (shim, player, test games, scripts) are MIT
(`LICENSE`); a built core is the core plus the shim and goes out under the core's licence, with this repo as its
source.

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

## Netplay (room games, protocol v3)

The page joins a room over its socket and only moves messages; the player runs the room. Protocol `nsg-retro` v3 (no
v2: the page and the player ship together; v2 added versus, v3 crowd rooms), on top of v1's messages:

- page → player: `netplay_start {ports, local: port | null, host: port | null, delay, closed: {port: after}, join}`
  after `load` (a new game starts from the loaded game's power-on; a watcher with `join` waits for a state),
  `netplay_input {port, f, inputs, ack, hash?}`, `netplay_closed {port, after}`, `netplay_host {host}`,
  `netplay_state {f, data, pending}`, `netplay_state_wanted {to}`, `netplay_stop`.
- player → page: `netplay_send {f, inputs, ack, hash?}`, `netplay_want_state {}`, `netplay_state_out {to, f, data,
  pending}`, `netplay_status {frame, confirmed, stalled, waiting, ping, desyncs}` about twice a second.
- `data` is base64 both ways (the socket's form). `ports` is how many ports the round uses (its players, 0..n-1).
- In a room the game never pauses: `pause`/`resume` take the player's buttons off and back (the page's menu), `reset`
  and save states are refused (`room`), and the room game's battery save never reaches the page.

The engine (`netplay.js`): a player plays its own port `delay` frames ahead (2, then half the measured round trip in
frames, up to 6), guesses the others as their last known buttons, saves a state every frame and, when a batch
disagrees with a guess, loads the state at the first wrong frame and re-runs up to now without video or audio. It
waits ("Waiting for P<n>") when a port is more than 10 frames behind. Batches go out every 3 frames with every input
not yet acked by all the others (≤ 16), so a lost message costs nothing; when it's more than 2 frames ahead of the
slowest player it skips one tick in 20. Every 60 confirmed frames it hashes the state; a player whose hash differs
from the host's asks for the host's newest confirmed state (at most once per 5 s), which also lets a watcher join a
game under way. Watchers run confirmed frames only, a few behind. A closed port reads 0 after its last frame.

Versus runs on the NES (2–4 ports) and the SNES (2: its multitap stays off).

NES ports 2 and 3 are the Four Score's: the shim sets FCEUmm's ports 3–5 to "auto", so a game in FCEUmm's Four Score
or Famicom 4-player list reads them, and any other game keeps reading two pads (FCEUmm turns the Four Score on only
for those, by CRC).

## Crowd rooms (phase 2b)

Everyone in a crowd room plays a port together: the api merges the team's held buttons (vote, split, anarchy or one
driver) and sends a tick of every port's buttons 20 times a second, three frames each. Every system has crowd rooms
(GB/GBC/GBA have one port, so it's their only room mode).

- page → player: `crowd_start {ports, local: port | null, host: boolean, buffer, join}` after `load`, `crowd_team
  {local}`, `crowd_host {host}`, `crowd_frames {f, masks}`, `crowd_hash {f, h}`, `crowd_state {f, data, pending}`,
  `crowd_state_wanted {to}`, `crowd_stop`. Ticks that come before `crowd_start` are kept for it (the round's clock
  runs from the start, the game takes a moment to load).
- player → page: `crowd_press {held}` (the local held mask on every change, only while on a team), `crowd_hash_out
  {f, h}` (the host only), `crowd_want_state {}`, `crowd_state_out {to, f, data, pending}`, `crowd_status {frame,
  newest, behind, stalled, desyncs}` about twice a second. `pending` is `[[f, [mask per port]]...]`; `behind` is in
  frames (`newest + 1 - frame`).

The engine (`crowd.js`) runs only frames it has a tick for, `buffer` ticks behind the newest: one frame per 60 fps
tick, extra frames without video or audio (≤ 8 a tick) when it's more than `buffer + 2` ticks behind, one tick in 20
skipped when it's short (a core a little faster than 60 fps). Ticks are kept by `f`, so out-of-order ones are fine. A
player's own buttons only go to the api; the screen shows the merged stream. The host sends `gameHash` every 60
frames; anyone else whose hash differs asks for the host's state (≤ once per 5 s), as a mid-game joiner does at once.
A tick missing for a second while newer ones are here: a non-host asks for a state, the host runs it with the last
buttons after two (nobody can send the host a state), and the others take the host's version through the hash check.

## Checkpoints (both kinds of room)

The host's player sends `checkpoint_out {f, data}` (base64) every 1800 frames (30 s): versus the state at a multiple
of 1800 once every port is known through it, crowd the state at a multiple of 1800 as it runs it. The api keeps the
newest with every batch or tick relayed since. Anyone coming into a game under way, the host after a reload included,
gets that as `netplay_state` / `crowd_state`: `data` null is power-on (no checkpoint yet), `pending` the whole log
(overlapping entries and ones before `f` are fine). The engine loads it and catches up without video (versus: up to 30
confirmed frames a tick while it's more than 20 behind them; crowd: its usual ≤ 8 extra a tick), then carries on; a
restored host sends hashes and checkpoints and answers state requests again. A host never asks itself for a state.

Two Supafaust quirks the rooms work around without touching the core (found 2026-11-30): its states carry 16 bytes
that aren't the game's (the first 12 of the "SNES" section and the first 4 of "APU" hold whatever memory was there),
so the desync check uses `gameHash`; and a Supafaust core that has never run a frame plays on differently from a state
it loads, so a room runs one frame before going back to power-on.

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
