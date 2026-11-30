// node test/netplay.mjs: for each core + its test game,
//  1. determinism: two instances, the same inputs for 6000 frames, state hashes equal every 60 frames
//  2. rollback: one instance plays with a remote player's inputs arriving late (predicted as the last known, rolled
//     back and re-simulated when they differ), and must end in the same state as the one that knew them all along
//  3. save state contents: a state must not contain the game's bytes (relayed states must never carry the ROM)
//  4. speed: frames per second with output, without (re-simulation), and the cost of a save + load
// then the room engine (player/netplay.js), several of them over a fake link with latency, jitter and drops, compared by
// gameHash (Supafaust's states carry a few bytes that aren't the game's, core.js):
//  5. two and three players (and a watcher joining mid-game, a player leaving mid-game, a forced desync) all end on
//     the hash a straight run of the same confirmed inputs ends on, on the NES, the SNES and the GBA
// and the crowd engine (player/crowd.js), fed one tick stream with jitter and reordering:
//  6. per system (nes, snes, gb, gba): three engines (one cut off for a second) end on a straight run of the ticks'
//     hash; a mid-game joiner from the host's state and a forced desync fixed from it end there too
// and in both kinds of room, per system, a host that reloads mid-game restores from the api's checkpoint and log (or
// from power-on and the whole log before the first checkpoint) and ends there too, with nobody seeing a desync
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {RetroCore, detectSystem, gameHash, stateHash} from '../player/core.js';
import {Crowd, TICK} from '../player/crowd.js';
import {Netplay} from '../player/netplay.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

// a reproducible input script: buttons held for a few frames at a time, like a person
function inputScript(seed, frames) {
  let state = seed;
  const random = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state >>> 8;
  };
  const inputs = new Uint32Array(frames);
  let mask = 0;
  for (let frame = 0; frame < frames; frame++) {
    if (random() % 6 === 0) {
      mask = random() & 0xFFFF;
    }
    inputs[frame] = mask;
  }
  return inputs;
}

// the input script presses every libretro button, X/Y/L2/R2/L3/R3 included: the shim must drop the ones cores keep
// turbo or sensor state for outside the save state (found 2026-11-27, mGBA's turbo drifted after a rollback)
async function newCore(name, game, extension) {
  const {default: createCore} = await import(join(dist, `${name}.mjs`));
  return (await RetroCore.load(createCore)).loadGame(game, extension);
}

// a core as player.js's enterRoom leaves it for a room: one frame run, then back at power-on (a Supafaust core that
// never ran a frame plays on differently from a state it loads)
async function roomCore(name, game, extension) {
  const core = await newCore(name, game, extension);
  const powerOn = core.saveState();
  core.runFrame(false, false);
  core.loadState(powerOn);
  return core;
}

function containsGame(state, game) {
  // look for a 256-byte window of the game's program (past the header) anywhere in the state
  const start = Math.min(0x200, game.length - 256);
  const needle = Buffer.from(game.subarray(start, start + 256));
  return Buffer.from(state).includes(needle);
}

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) {
    failures++;
  }
}

for (const file of ['probe.nes', 'probe.gb', 'probe.sfc', 'probe.gba']) {
  const game = new Uint8Array(readFileSync(join(dist, file)));
  const detected = detectSystem(game);
  check(`${file}: detected`, detected !== null, JSON.stringify(detected));
  if (!detected) {
    continue;
  }
  const {core: name, extension} = detected;
  const frames = 6000;
  const local = inputScript(1, frames);
  const remote = inputScript(2, frames);

  // 1. determinism
  const a = await newCore(name, game, extension);
  const b = await newCore(name, game, extension);
  console.log(`${file}: ${a.name} ${a.version}, ${a.fps.toFixed(3)} fps, ${a.sampleRate} Hz, state ${a.saveState().length} bytes`);
  let same = true;
  for (let frame = 0; frame < frames; frame++) {
    for (const core of [a, b]) {
      core.setInput(0, local[frame]);
      core.setInput(1, remote[frame]);
      core.runFrame(false, false);
    }
    if (frame % 60 === 59 && stateHash(a.saveState()) !== stateHash(b.saveState())) {
      same = false;
      check(`${file}: determinism`, false, `diverged by frame ${frame}`);
      break;
    }
  }
  if (same) {
    check(`${file}: determinism`, true, `${frames} frames, hash ${stateHash(a.saveState())}`);
  }
  const changes = new Set();
  const probe = await newCore(name, game, extension);
  for (let frame = 0; frame < 600; frame++) {
    probe.setInput(0, local[frame]);
    probe.runFrame(false, false);
    if (frame % 30 === 29) {
      changes.add(stateHash(probe.saveState()));
    }
  }
  check(`${file}: inputs change the state`, changes.size > 10, `${changes.size} distinct states in 20 samples`);

  // 2. rollback against the reference run (`a`'s inputs): remote inputs arrive `delay` frames late
  const delay = 7;
  const reference = await newCore(name, game, extension);
  const rolling = await newCore(name, game, extension);
  const snapshots = new Map();
  let confirmed = -1;
  let rollbacks = 0;
  let resimulated = 0;
  const predicted = new Uint32Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    reference.setInput(0, local[frame]);
    reference.setInput(1, remote[frame]);
    reference.runFrame(false, false);

    // remote inputs up to frame - delay have arrived; if any differ from what was predicted, go back
    const arrived = frame - delay;
    if (arrived > confirmed) {
      let firstWrong = -1;
      for (let f = confirmed + 1; f <= arrived; f++) {
        if (predicted[f] !== remote[f]) {
          firstWrong = f;
          break;
        }
      }
      confirmed = arrived;
      if (firstWrong >= 0) {
        rollbacks++;
        rolling.loadState(snapshots.get(firstWrong));
        for (let f = firstWrong; f < frame; f++) {
          snapshots.set(f, rolling.saveState());
          predicted[f] = f <= confirmed ? remote[f] : remote[confirmed];
          rolling.setInput(0, local[f]);
          rolling.setInput(1, predicted[f]);
          rolling.runFrame(false, false);
          resimulated++;
        }
      }
      for (const f of snapshots.keys()) {
        if (f < confirmed - 1) {
          snapshots.delete(f);
        }
      }
    }
    snapshots.set(frame, rolling.saveState());
    predicted[frame] = frame <= confirmed ? remote[frame] : remote[Math.max(confirmed, 0)];
    rolling.setInput(0, local[frame]);
    rolling.setInput(1, predicted[frame]);
    rolling.runFrame(false, false);
  }
  // the last `delay` frames were never confirmed: replay them with the real inputs, like the next packets would
  rolling.loadState(snapshots.get(confirmed + 1));
  for (let f = confirmed + 1; f < frames; f++) {
    rolling.setInput(0, local[f]);
    rolling.setInput(1, remote[f]);
    rolling.runFrame(false, false);
  }
  const ends = stateHash(rolling.saveState()) === stateHash(reference.saveState());
  check(`${file}: rollback ends where the reference does`, ends, `${rollbacks} rollbacks, ${resimulated} frames re-simulated`);

  // 3. the game's bytes never in a state
  check(`${file}: save state holds no game bytes`, !containsGame(a.saveState(), game));

  // 4. speed
  const speed = await newCore(name, game, extension);
  const time = (count, run) => {
    const start = performance.now();
    for (let i = 0; i < count; i++) {
      run(i);
    }
    return performance.now() - start;
  };
  const full = time(1200, (i) => { speed.setInput(0, local[i]); speed.runFrame(true, true); });
  const bare = time(1200, (i) => { speed.setInput(0, local[i]); speed.runFrame(false, false); });
  const state = speed.saveState();
  const saveLoad = time(600, () => speed.loadState(speed.saveState()));
  console.log(`     speed: ${(1200 / full * 1000).toFixed(0)} fps with output, ${(1200 / bare * 1000).toFixed(0)} fps re-simulating, `
    + `save+load ${(saveLoad / 600).toFixed(3)} ms (${state.length} bytes)`);
}

// ---- 5. the room engine over a fake link ----

function randomFrom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

// one room: players (and watchers) each with their own engine and core, ticking on their own slightly different
// clocks. Uplink (player → api) loses `drop` of the batches and takes `up` ms; the relay keeps each port's newest
// frame like the api's Lua script does and fans out with `down` ms each, jittered, so messages overtake each other.
// States and state requests take the same two hops. Inputs are logged as the relay publishes them, which is what a
// straight run replays. Like the api, the relay also keeps the host's newest checkpoint and every batch it published
// since (resends overlapping), and a host that reloads (`reload`) restores from those
async function room(label, {
  file, players, frames, seed = 1, up = [15, 50], down = [15, 50], drop = 0.1, drift = [0, 0.004, -0.003, 0.002],
  watchAt = null, leave = null, corrupt = null, outage = null, reload = null,
}) {
  const game = new Uint8Array(readFileSync(join(dist, file)));
  const {core: name, extension} = detectSystem(game);
  const random = randomFrom(seed);
  const between = ([ low, high ]) => low + random() * (high - low);
  let now = 0;
  const events = [];
  let order = 0;
  const at = (time, run) => {
    const event = {time, order: order++, run};
    let index = events.length;
    while (index > 0 && (events[index - 1].time > time || (events[index - 1].time === time && events[index - 1].order > event.order))) {
      index--;
    }
    events.splice(index, 0, event);
  };
  const log = Array.from({length: 4}, () => new Map());
  const relayLast = [-1, -1, -1, -1];
  const relayClosed = {};
  const members = new Map();
  let conflicts = 0;
  let gameBytes = 0;
  let states = 0;
  const frameMs = 1000 / 60.0988;
  // the api's checkpoint ({f, data}) and the log of every batch published since it
  let checkpoint = null;
  let apiLog = [];
  let checkpoints = 0;
  let checkpointBytes = 0;

  const fanOut = (fromId, deliver) => {
    for (const member of members.values()) {
      if (member.id !== fromId && member.alive) {
        at(now + between(down), () => member.alive && deliver(member));
      }
    }
  };
  async function enter(id, port, joining, restoring = false) {
    const core = await roomCore(name, game, extension);
    const member = {id, port, core, alive: true, hashAtEnd: null, ticks: 0, hashesSent: 0, checkpointsSent: 0};
    const script = inputScript(seed * 31 + id + (restoring ? 7 : 0), 200000);
    const powerOn = core.saveState();
    member.engine = new Netplay({
      core, hash: gameHash, ports: players, local: port, host: 0, delay: 2, closed: {...relayClosed}, join: joining, powerOn,
      frameMs, now: () => now,
      send: (batch) => {
        if (batch.hash) {
          member.hashesSent++;
        }
        if (random() < drop || (outage && outage.id === id && now >= outage.from && now < outage.to)) {
          return;
        }
        const copy = structuredClone(batch);
        at(now + between(up), () => {
          if (port in relayClosed) {
            return;
          }
          copy.inputs.forEach((mask, i) => {
            const frame = copy.f + i;
            if (log[port].has(frame) && log[port].get(frame) !== mask) {
              conflicts++;
            }
            log[port].set(frame, mask);
          });
          relayLast[port] = Math.max(relayLast[port], copy.f + copy.inputs.length - 1);
          apiLog.push({port, f: copy.f, inputs: [...copy.inputs], l: copy.f + copy.inputs.length - 1});
          fanOut(id, (other) => other.engine.receiveInput({port, ...structuredClone(copy)}));
        });
      },
      checkpoint: ({f, data}) => {
        checkpoints++;
        member.checkpointsSent++;
        if (containsGame(data, game)) {
          checkpointBytes++;
        }
        const copy = data.slice();
        at(now + between(up), () => {
          if (checkpoint === null || f > checkpoint.f) {
            checkpoint = {f, data: copy};
            apiLog = apiLog.filter((entry) => entry.l >= f);
          }
        });
      },
      wantState: () => at(now + between(up), () => {
        const host = [...members.values()].find((other) => other.port === 0 && other.alive);
        at(now + between(down), () => host.engine.stateWanted(id));
      }),
      stateOut: ({to, f, data, pending}) => {
        states++;
        if (containsGame(data, game)) {
          gameBytes++;
        }
        at(now + between(up) + between(down), () => members.get(to)?.engine.loadState({f, data, pending}));
      },
    });
    members.set(id, member);
    if (restoring) {
      // the page's game_retro_restore: the api's checkpoint (or power-on) and its log, as they are when it gets there
      at(now + between(up), () => {
        const answer = {
          f: checkpoint?.f ?? 0,
          data: checkpoint ? checkpoint.data.slice() : null,
          pending: apiLog.map((entry) => [entry.port, entry.f, [...entry.inputs]]),
        };
        member.restoredFrom = answer;
        at(now + between(down), () => {
          member.engine.loadState(answer);
          member.restoredAt = member.engine.frame;
        });
      });
    }
    const period = frameMs * (1 + (drift[id % drift.length] ?? 0));
    const tick = () => {
      if (!member.alive) {
        return;
      }
      member.engine.tick(script[member.ticks++]);
      const status = member.engine.status();
      if (status.stalled && status.waiting.length > 0) {
        member.waitedFor = new Set([...(member.waitedFor ?? []), ...status.waiting]);
      }
      if (member.hashAtEnd === null && member.engine.hashes.has(frames)) {
        member.hashAtEnd = member.engine.hashes.get(frames);
      }
      at(now + period, tick);
    };
    at(now + random() * 40, tick);
    return member;
  }

  for (let port = 0; port < players; port++) {
    await enter(port, port, false);
  }
  if (watchAt !== null) {
    at(watchAt, () => enter(100, null, true));
  }
  if (leave !== null) {
    at(leave.at, () => {
      const member = members.get(leave.port);
      member.alive = false;
      // the api sees them go (the room's leave) and closes the port at its newest relayed frame
      at(now + between(up), () => {
        const after = relayLast[leave.port];
        relayClosed[leave.port] = after;
        fanOut(leave.port, (other) => other.engine.close(leave.port, after));
      });
    });
  }
  if (reload !== null) {
    // the host's page reloads: its engine is gone, a new one comes in `after` ms later on the same port (before the
    // api would close it), joining from the api's checkpoint and log
    at(reload.at, () => {
      const old = members.get(0);
      old.alive = false;
      at(now + reload.after, () => enter(0, 0, true, true));
    });
  }
  let corrupted = false;
  if (corrupt !== null) {
    at(corrupt.at, () => {
      // flip a byte of the game's RAM nobody writes (NES $0300, in FCEUmm's "RAM" section) in the live state and every
      // saved one, so going back can't undo it: a lasting desync
      const member = members.get(corrupt.id);
      const live = member.core.saveState();
      const ram = Buffer.from(live).indexOf(Buffer.from([0x52, 0x41, 0x4D, 0, 0, 8, 0, 0])) + 8;
      const index = ram + 0x300;
      live[index] ^= 0xFF;
      member.core.loadState(live);
      for (const state of member.engine.states.values()) {
        state[index] ^= 0xFF;
      }
      corrupted = true;
    });
  }

  const started = performance.now();
  const done = () => [...members.values()].every((member) => !member.alive || member.hashAtEnd !== null)
    && (watchAt === null || members.has(100));
  while (events.length > 0 && !done() && now < 120000) {
    const event = events.shift();
    now = event.time;
    // a watcher's join awaits its core: let it finish before the next event
    await event.run();
  }
  const took = performance.now() - started;

  // the straight run: every port's logged inputs (0 after a closed port's last frame), no rollback, no prediction
  const reference = await newCore(name, game, extension);
  let missing = 0;
  for (let frame = 0; frame < frames; frame++) {
    for (let port = 0; port < 4; port++) {
      let mask = 0;
      if (port < players && !(port in relayClosed && frame > relayClosed[port])) {
        if (!log[port].has(frame)) {
          missing++;
        }
        mask = log[port].get(frame) ?? 0;
      }
      reference.setInput(port, mask);
    }
    reference.runFrame(false, false);
  }
  const expected = gameHash(reference.saveState());
  const ends = [...members.values()].filter((member) => member.hashAtEnd !== null);
  const alive = [...members.values()].filter((member) => member.alive);
  const same = alive.every((member) => member.hashAtEnd === expected) && ends.every((member) => member.hashAtEnd === expected);
  const describe = (member) => {
    const {stats} = member.engine;
    const who = (member.port === null) ? 'watcher' : `P${member.port + 1}`;
    return `${who}${member.alive ? '' : ' (left)'}: ${stats.rollbacks} rollbacks/${stats.resimulated} re-run, delay ${member.engine.delay}, `
      + `ping ${member.engine.status().ping ?? '-'} ms, skipped ${stats.skipped}, caught up ${stats.caughtUp}, desyncs ${member.engine.desyncs}, `
      + `resyncs ${stats.resyncs}`;
  };
  check(`${label}: every engine ends on the straight run's hash at frame ${frames}`, same && missing === 0 && conflicts === 0,
    `${expected}, ${(took / 1000).toFixed(1)} s, ${(now / 1000).toFixed(1)} s simulated${missing ? `, ${missing} inputs missing` : ''}`
    + `${conflicts ? `, ${conflicts} conflicting resends` : ''}`);
  for (const member of members.values()) {
    console.log(`     ${describe(member)}${member.hashAtEnd !== expected && member.alive ? `  ENDED ON ${member.hashAtEnd}` : ''}`);
  }
  const heads = alive.filter((member) => member.port !== null).map((member) => member.engine.frame);
  console.log(`     players' frames at the end: ${heads.join(', ')}`);
  if (states > 0) {
    check(`${label}: relayed states hold no game bytes`, gameBytes === 0, `${states} states`);
  }
  if (watchAt !== null) {
    const watcher = members.get(100);
    check(`${label}: the watcher joined from the host's state`, watcher?.engine.stats.resyncs >= 1 && watcher.hashAtEnd === expected);
  }
  if (leave !== null) {
    check(`${label}: P${leave.port + 1} left, their port reads 0 after frame ${relayClosed[leave.port]}`,
      alive.every((member) => member.engine.closed.get(leave.port) === relayClosed[leave.port]));
  }
  if (outage !== null) {
    const waited = [...members.values()].filter((member) => member.id !== outage.id && member.waitedFor?.has(outage.id));
    check(`${label}: the others waited for P${outage.id + 1} while its link was down`, waited.length === players - 1);
  }
  if (corrupt !== null) {
    const member = members.get(corrupt.id);
    check(`${label}: the desync was seen and fixed from the host's state`,
      corrupted && member.engine.desyncs >= 1 && member.engine.stats.resyncs >= 1 && member.hashAtEnd === expected);
  }
  if (reload !== null) {
    checkRestore(label, {reload, host: members.get(0), others: alive.filter((member) => member.id !== 0), expected,
      unit: 'batches', checkpoints, checkpointBytes});
  }
}

// a host that reloaded and restored from the api: from the checkpoint (or power-on) the test wanted, ended on the
// straight run's hash, nobody else saw a desync after, and it went on as the host (hashes, checkpoints)
function checkRestore(label, {reload, host, others, expected, unit, checkpoints, checkpointBytes}) {
  const from = host?.restoredFrom;
  const fromCheckpoint = from?.data !== null && from?.data !== undefined;
  const wanted = (reload.from === 'checkpoint') ? fromCheckpoint && from.f > 0 : from?.data === null && from?.f === 0;
  const quiet = others.every((member) => member.engine.desyncs === 0);
  check(`${label}: the host came back from ${fromCheckpoint ? `the checkpoint at ${from.f}` : 'power-on'} + a log of `
    + `${from?.pending.length ?? 0} ${unit}, ended on the straight run's hash, nobody saw a desync`,
  wanted && host.hashAtEnd === expected && quiet,
  `restored at frame ${host?.restoredAt}, caught up ${host?.engine.stats.caughtUp}`);
  check(`${label}: the restored host went on sending hashes${reload.checkpointAfter ? ' and checkpoints' : ''}`,
    host.hashesSent > 0 && (!reload.checkpointAfter || host.checkpointsSent > 0),
    `${host.hashesSent} hashes, ${host.checkpointsSent} checkpoints`);
  check(`${label}: checkpoint states hold no game bytes`, checkpoints > 0 && checkpointBytes === 0, `${checkpoints} checkpoints`);
}

await room('nes, 2 players', {file: 'probe.nes', players: 2, frames: 1200});
await room('nes, 2 players, slow link', {file: 'probe.nes', players: 2, frames: 1200, seed: 2, up: [40, 110], down: [40, 110], drop: 0.2});
await room('nes, 3 players + a watcher, P2 leaves', {
  file: 'probe.nes', players: 3, frames: 1500, seed: 3, watchAt: 6000, leave: {port: 1, at: 9000},
});
await room('nes, 4 players, P4 cut off for 1.5 s', {
  file: 'probe.nes', players: 4, frames: 1200, seed: 6, outage: {id: 3, from: 6000, to: 7500},
});
await room('nes, 2 players, forced desync', {file: 'probe.nes', players: 2, frames: 1200, seed: 4, corrupt: {id: 1, at: 5000}});
await room('snes, 2 players + a watcher', {file: 'probe.sfc', players: 2, frames: 600, seed: 7, watchAt: 4000});
await room('gba, 2 players', {file: 'probe.gba', players: 2, frames: 600, seed: 5});
// the host reloads mid-game and restores from the api: past the first checkpoint (frame 1800), and before any (power-on
// and the whole log), then answering a watcher and uploading the next checkpoint as the host again
for (const [ system, file, seed ] of [['nes', 'probe.nes', 21], ['snes', 'probe.sfc', 22], ['gb', 'probe.gb', 23], ['gba', 'probe.gba', 24]]) {
  await room(`${system}, 2 players, the host reloads after a checkpoint`, {
    file, players: 2, frames: 3000, seed, reload: {at: 40000, after: 1500, from: 'checkpoint'},
  });
  await room(`${system}, 2 players, the host reloads before any checkpoint, a watcher later`, {
    file, players: 2, frames: 2400, seed: seed + 10, watchAt: 20000,
    reload: {at: 10000, after: 1500, from: 'power-on', checkpointAfter: true},
  });
}

// ---- 6. the crowd engine over a fake link ----

// one crowd room: the api's ticker merges the members' held buttons per port (anarchy here: any member's bit) every
// 50 ms and fans each tick out with `down` ms of jitter, more than the 50 ms between ticks, so they overtake each
// other (any api process may send one). Presses, hashes and states go up with `up` ms, in order per member as a
// socket keeps them. Every engine ticks at its own core's fps (not the api's 60 frames a second), so the NES drains
// its buffer a little and the GBA piles up: both have to stay with the stream. Each member's own buttons are an input
// script that only reaches the api as presses; if an engine put them on its core it would end on another hash. Like
// the api, the ticker keeps the host's newest checkpoint and every tick since, and a host that reloads (`reload`)
// restores from those
async function crowdRoom(label, {
  file, ports, frames, members: count = 3, seed = 1, up = [15, 50], down = [15, 140], drift = [0, 0.004, -0.003, 0.002],
  joinAt = null, corrupt = null, cutOff = null, reload = null,
}) {
  const game = new Uint8Array(readFileSync(join(dist, file)));
  const {core: name, extension} = detectSystem(game);
  const random = randomFrom(seed);
  const between = ([ low, high ]) => low + random() * (high - low);
  let now = 0;
  const events = [];
  let order = 0;
  const at = (time, run) => {
    const event = {time, order: order++, run};
    let index = events.length;
    while (index > 0 && (events[index - 1].time > time || (events[index - 1].time === time && events[index - 1].order > event.order))) {
      index--;
    }
    events.splice(index, 0, event);
  };
  // what the api has: every tick it sent, each member's held mask and team
  const sent = [];
  const held = new Map();
  const teams = new Map();
  const members = new Map();
  let gameBytes = 0;
  let states = 0;
  let watcherPresses = 0;
  // the api's checkpoint ({f, data}) and the log of every tick since it
  let checkpoint = null;
  let apiLog = [];
  let checkpoints = 0;
  let checkpointBytes = 0;

  // a member's uplink keeps its order (one socket), so a press never lands before the one it followed
  const upFrom = (member, run) => {
    member.upAt = Math.max(member.upAt, now + between(up));
    at(member.upAt, run);
  };
  const publish = () => {
    const masks = new Array(ports).fill(0);
    for (const [ id, port ] of teams) {
      masks[port] |= held.get(id) ?? 0;
    }
    const f = sent.length * TICK;
    sent.push(masks);
    apiLog.push({f, masks: [...masks], l: f + TICK - 1});
    for (const member of members.values()) {
      let when = now + between(down);
      if (cutOff && member.id === cutOff.id && now >= cutOff.from && now < cutOff.to) {
        when = cutOff.to + between(down);
      }
      const tick = {f, masks: [...masks]};
      at(when, () => member.engine.receiveFrames(tick));
    }
    at(now + 50, publish);
  };

  async function enter(id, port, joining, restoring = false) {
    const core = await roomCore(name, game, extension);
    const script = inputScript(seed * 31 + id + (restoring ? 7 : 0), 200000);
    const member = {id, port, core, alive: true, hashAtEnd: null, ticks: 0, upAt: 0, stalledWhileCut: false, hashesSent: 0, checkpointsSent: 0};
    member.engine = new Crowd({
      core, hash: gameHash, ports, local: port, host: id === 0, buffer: 3, join: joining, now: () => now,
      powerOn: core.saveState(),
      checkpoint: ({f, data}) => {
        checkpoints++;
        member.checkpointsSent++;
        if (containsGame(data, game)) {
          checkpointBytes++;
        }
        const copy = data.slice();
        upFrom(member, () => {
          if (checkpoint === null || f > checkpoint.f) {
            checkpoint = {f, data: copy};
            apiLog = apiLog.filter((entry) => entry.l >= f);
          }
        });
      },
      press: ({held: mask}) => {
        if (member.port === null) {
          watcherPresses++;
        }
        upFrom(member, () => held.set(id, mask));
      },
      hashOut: (hash) => (member.hashesSent++, upFrom(member, () => {
        for (const other of members.values()) {
          if (other !== member) {
            at(now + between(down), () => other.engine.receiveHash({...hash}));
          }
        }
      })),
      wantState: () => upFrom(member, () => at(now + between(down), () => members.get(0).engine.stateWanted(id))),
      stateOut: ({to, f, data, pending}) => {
        states++;
        if (containsGame(data, game)) {
          gameBytes++;
        }
        const copy = {f, data: data.slice(), pending: structuredClone(pending)};
        upFrom(member, () => at(now + between(down), () => members.get(to)?.engine.loadState(copy)));
      },
    });
    members.set(id, member);
    if (port !== null) {
      teams.set(id, port);
    }
    if (restoring) {
      // the page's game_retro_restore: the api's checkpoint (or power-on) and every tick since
      upFrom(member, () => {
        const answer = {
          f: checkpoint?.f ?? 0,
          data: checkpoint ? checkpoint.data.slice() : null,
          pending: apiLog.map((entry) => [entry.f, [...entry.masks]]),
        };
        member.restoredFrom = answer;
        at(now + between(down), () => {
          member.engine.loadState(answer);
          member.restoredAt = member.engine.frame;
        });
      });
    }
    const period = 1000 / core.fps * (1 + (drift[id % drift.length] ?? 0));
    const tick = () => {
      if (!member.alive) {
        return;
      }
      member.engine.tick(script[member.ticks++]);
      if (cutOff && member.id === cutOff.id && now >= cutOff.from && now < cutOff.to + 200 && member.engine.stalled) {
        member.stalledWhileCut = true;
      }
      if (member.hashAtEnd === null && member.engine.hashes.has(frames)) {
        member.hashAtEnd = member.engine.hashes.get(frames);
      }
      at(now + period, tick);
    };
    at(now + random() * 40, tick);
    return member;
  }

  for (let id = 0; id < count; id++) {
    await enter(id, id % ports, false);
  }
  at(0, publish);
  const joiner = count;
  if (joinAt !== null) {
    // comes in watching, joins a team two seconds later (mid-game players are welcome in a crowd room)
    at(joinAt, () => enter(joiner, null, true));
    at(joinAt + 2000, () => {
      const member = members.get(joiner);
      member.port = joiner % ports;
      member.engine.setLocal(member.port);
      teams.set(joiner, member.port);
    });
  }
  if (reload !== null) {
    // the host's page reloads: its engine is gone (the api keeps it on its team, it isn't gone RETRO_LEFT_MS yet) and
    // a new one comes in `after` ms later, joining from the api's checkpoint and log
    at(reload.at, () => {
      members.get(0).alive = false;
      at(now + reload.after, () => enter(0, 0, true, true));
    });
  }
  let corrupted = false;
  if (corrupt !== null) {
    at(corrupt.at, () => {
      // one frame more on this core than its engine knows of (a frame counter and an LFSR in every test game): a
      // lasting desync that only the host's state fixes
      members.get(corrupt.id).core.runFrame(false, false);
      corrupted = true;
    });
  }

  const started = performance.now();
  const done = () => [...members.values()].every((member) => member.hashAtEnd !== null)
    && (joinAt === null || members.has(joiner));
  while (events.length > 0 && !done() && now < 120000) {
    const event = events.shift();
    now = event.time;
    await event.run();
  }
  const took = performance.now() - started;

  // the straight run: frame f with the tick at f - f % TICK, as the api sent it
  const reference = await newCore(name, game, extension);
  let missing = 0;
  for (let frame = 0; frame < frames; frame++) {
    const masks = sent[Math.floor(frame / TICK)];
    if (!masks) {
      missing++;
    }
    for (let port = 0; port < 4; port++) {
      reference.setInput(port, (port < ports) ? (masks?.[port] ?? 0) : 0);
    }
    reference.runFrame(false, false);
  }
  const expected = gameHash(reference.saveState());
  const all = [...members.values()];
  const same = all.every((member) => member.hashAtEnd === expected);
  const pressed = sent.filter((masks) => masks.some((mask) => mask !== 0)).length;
  check(`${label}: every engine ends on the straight run's hash at frame ${frames}`, same && missing === 0 && pressed > sent.length / 2,
    `${expected}, ${(took / 1000).toFixed(1)} s, ${(now / 1000).toFixed(1)} s simulated, ${sent.length} ticks (${pressed} with buttons)`);
  for (const member of all) {
    const {stats} = member.engine;
    const who = (member.id === 0) ? 'host' : (member.id === joiner && joinAt !== null) ? 'joiner' : `member ${member.id}`;
    const status = member.engine.status();
    console.log(`     ${who} (port ${member.port ?? '-'}): ${stats.presses} presses, caught up ${stats.caughtUp}, skipped ${stats.skipped}, `
      + `desyncs ${member.engine.desyncs}, resyncs ${stats.resyncs}, frame ${status.frame} behind ${status.behind}`
      + `${member.hashAtEnd !== expected ? `  ENDED ON ${member.hashAtEnd}` : ''}`);
  }
  if (states > 0) {
    check(`${label}: relayed states hold no game bytes`, gameBytes === 0, `${states} states`);
  }
  if (cutOff !== null) {
    const member = members.get(cutOff.id);
    check(`${label}: member ${cutOff.id} waited while cut off and caught up after`,
      member.stalledWhileCut && member.engine.stats.caughtUp > 0 && member.hashAtEnd === expected);
  }
  if (joinAt !== null) {
    const member = members.get(joiner);
    check(`${label}: the joiner started from the host's state with no desync after, pressed nothing while watching`,
      member?.engine.stats.resyncs >= 1 && member.engine.desyncs === 0 && member.engine.stats.presses > 0 && watcherPresses === 0
        && member.hashAtEnd === expected);
  }
  if (corrupt !== null) {
    const member = members.get(corrupt.id);
    check(`${label}: the desync was seen and fixed from the host's state`,
      corrupted && member.engine.desyncs >= 1 && member.engine.stats.resyncs >= 1 && member.hashAtEnd === expected);
  }
  if (reload !== null) {
    checkRestore(label, {reload, host: members.get(0), others: all.filter((member) => member.id !== 0), expected,
      unit: 'ticks', checkpoints, checkpointBytes});
  }
}

for (const [ system, file, ports, seed ] of [['nes', 'probe.nes', 2, 11], ['snes', 'probe.sfc', 2, 12], ['gb', 'probe.gb', 1, 13], ['gba', 'probe.gba', 1, 14]]) {
  await crowdRoom(`${system} crowd, 3 players, one cut off for 1 s`, {
    file, ports, frames: 1200, seed, cutOff: {id: 2, from: 6000, to: 7000},
  });
  await crowdRoom(`${system} crowd, a mid-game joiner and a forced desync`, {
    file, ports, frames: 1200, seed: seed + 10, joinAt: 6000, corrupt: {id: 1, at: 8000},
  });
  await crowdRoom(`${system} crowd, the host reloads after a checkpoint`, {
    file, ports, frames: 3000, seed: seed + 20, reload: {at: 40000, after: 1500, from: 'checkpoint'},
  });
  await crowdRoom(`${system} crowd, the host reloads before any checkpoint, a joiner later`, {
    file, ports, frames: 2400, seed: seed + 30, joinAt: 20000,
    reload: {at: 10000, after: 1500, from: 'power-on', checkpointAfter: true},
  });
}

console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
