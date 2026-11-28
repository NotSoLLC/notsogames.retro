// node test/netplay.mjs: for each core + its test game,
//  1. determinism: two instances, the same inputs for 6000 frames, state hashes equal every 60 frames
//  2. rollback: one instance plays with a remote player's inputs arriving late (predicted as the last known, rolled
//     back and re-simulated when they differ), and must end in the same state as the one that knew them all along
//  3. save state contents: a state must not contain the game's bytes (relayed states must never carry the ROM)
//  4. speed: frames per second with output, without (re-simulation), and the cost of a save + load
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {RetroCore, detectSystem, stateHash} from '../player/core.js';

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

console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
