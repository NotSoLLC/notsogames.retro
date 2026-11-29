// node test/netplay.mjs: for each core + its test game,
//  1. determinism: two instances, the same inputs for 6000 frames, state hashes equal every 60 frames
//  2. rollback: one instance plays with a remote player's inputs arriving late (predicted as the last known, rolled
//     back and re-simulated when they differ), and must end in the same state as the one that knew them all along
//  3. save state contents: a state must not contain the game's bytes (relayed states must never carry the ROM)
//  4. speed: frames per second with output, without (re-simulation), and the cost of a save + load
// then the room engine (player/netplay.js), several of them over a fake link with latency, jitter and drops:
//  5. two and three players (and a watcher joining mid-game, a player leaving mid-game, a forced desync) all end on
//     the hash a straight run of the same confirmed inputs ends on
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {RetroCore, detectSystem, stateHash} from '../player/core.js';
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
// States and state requests take the same two hops. Inputs the players scheduled are logged as they're sent, which
// is what a straight run replays
async function room(label, {
  file, players, frames, seed = 1, up = [15, 50], down = [15, 50], drop = 0.1, drift = [0, 0.004, -0.003, 0.002],
  watchAt = null, leave = null, corrupt = null, outage = null,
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

  const fanOut = (fromId, deliver) => {
    for (const member of members.values()) {
      if (member.id !== fromId && member.alive) {
        at(now + between(down), () => member.alive && deliver(member));
      }
    }
  };
  async function enter(id, port, joining) {
    const core = await newCore(name, game, extension);
    const member = {id, port, core, alive: true, hashAtEnd: null, ticks: 0};
    const script = inputScript(seed * 31 + id, 200000);
    member.engine = new Netplay({
      core, hash: stateHash, ports: players, local: port, host: 0, delay: 2, closed: {...relayClosed}, join: joining,
      frameMs, now: () => now,
      send: (batch) => {
        batch.inputs.forEach((mask, i) => {
          const frame = batch.f + i;
          if (log[port].has(frame) && log[port].get(frame) !== mask) {
            conflicts++;
          }
          log[port].set(frame, mask);
        });
        if (random() < drop || (outage && outage.id === id && now >= outage.from && now < outage.to)) {
          return;
        }
        const copy = structuredClone(batch);
        at(now + between(up), () => {
          if (port in relayClosed) {
            return;
          }
          relayLast[port] = Math.max(relayLast[port], copy.f + copy.inputs.length - 1);
          fanOut(id, (other) => other.engine.receiveInput({port, ...structuredClone(copy)}));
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
  const expected = stateHash(reference.saveState());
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
await room('gba, 2 players', {file: 'probe.gba', players: 2, frames: 600, seed: 5});

console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
