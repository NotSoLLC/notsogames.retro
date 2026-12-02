// The Retro player: one game at a time in one of the cores (../fceumm.mjs, ../mgba.mjs, ../supafaust.mjs), drawn on a canvas, played
// with a keyboard, a gamepad or the touch controls. It only ever runs in an iframe of NotSoGames' Retro screen
// (notsogames.com and the Discord Activity), on the same origin, and does what that page asks over postMessage. The
// page keeps the games and saves; this page never stores, fetches or sends a game anywhere. A game's bytes arrive in a
// message and go straight into the core.
//
// Messages, both ways: {protocol: 'nsg-retro', v: 3, type, id?, ...}. `id` pairs an answer with its request.
//   page → player: load {system, rom, sram}, pause, resume, reset, state_save, state_load {data}, sram, settings
//                  {volume, muted, touch, keys: {button: [KeyboardEvent.code]}}, unload
//   player → page: ready, loaded {system, core, version, fps, saveRam}, state {data, frame}, state_loaded,
//                  sram {data} (also unasked, once a battery save settles), audio {state}, menu (Escape, or a
//                  gamepad's Select + Start held together for MENU_HOLD_MS: the page has its own menu button),
//                  error {code, message}
// A room game (retro-netplay.md at the workspace root; the rollback engine is netplay.js, this page only drives it):
//   page → player: netplay_start {ports, local: port | null, host: port | null, delay, closed: {port: after}, join}
//                  after load (power-on from the loaded game, or with `join` a watcher waits for netplay_state),
//                  netplay_input {port, f, inputs, ack, hash?} (a remote batch as the socket brought it),
//                  netplay_closed {port, after}, netplay_host {host} (the room's host changed), netplay_state {f, data,
//                  pending}, netplay_state_wanted {to}, netplay_stop
//   player → page: netplay_send {f, inputs, ack, hash?} (→ game_retro_input), netplay_want_state {} (→
//                  game_retro_want_state), netplay_state_out {to, f, data, pending} (→ game_retro_state),
//                  netplay_status {frame, confirmed, stalled, waiting: [port...], ping, desyncs} about twice a second
// Both kinds: the host's player sends checkpoint_out {f, data} every 1800 frames (→ game_retro_checkpoint), and a
//   player coming into a game under way (the host after a reload too) gets the api's checkpoint and its log as
//   netplay_state / crowd_state with `data` null for power-on and the whole log as `pending`
// A crowd room (v3; the lockstep engine is crowd.js: the api merges everyone's buttons, every browser runs the result):
//   page → player: crowd_start {ports, local: port | null, host: boolean, buffer, join} after load (power-on, or with
//                  `join` it waits for crowd_state), crowd_team {local}, crowd_host {host}, crowd_frames {f, masks} (a
//                  tick; ones that come before crowd_start are kept for it), crowd_hash {f, h} (the host's),
//                  crowd_state {f, data, pending}, crowd_state_wanted {to}, crowd_stop
//   player → page: crowd_press {held} (the local held mask on every change, only while on a team; never put on the
//                  core here), crowd_hash_out {f, h} (the host's, every 60 frames), crowd_want_state {},
//                  crowd_state_out {to, f, data, pending}, crowd_status {frame, newest, behind, stalled, desyncs} about
//                  twice a second
//   States go both ways as base64 (`data`, the socket's form). A room game never pauses: pause and resume only take
//   this player's buttons off and give them back, reset and save states are refused (`room`), and its battery save
//   never reaches the page (rooms start from empty SRAM; a room's progress isn't the viewer's own save)

import { BUTTONS, RetroCore, gameHash, stateHash } from '../core.js';
import { Crowd } from './crowd.js';
import { Netplay } from './netplay.js';


const PROTOCOL = 'nsg-retro';
const VERSION = 3;
// the cores and test games sit one folder up (/retro/ on notsogames.com, /games/retro/ in the Activity)
const BASE = new URL('../', import.meta.url);
const CORES = Object.freeze({
  nes: {core: 'fceumm', extension: 'nes'},
  gb: {core: 'mgba', extension: 'gb'},
  gbc: {core: 'mgba', extension: 'gbc'},
  snes: {core: 'supafaust', extension: 'sfc'},
  gba: {core: 'mgba', extension: 'gba'},
});
// the buttons each console has beyond the d-pad, A, B, Start and Select (touch controls show only these)
const EXTRA_BUTTONS = Object.freeze({
  nes: [], gb: [], gbc: [], snes: ['X', 'Y', 'L', 'R'], gba: ['L', 'R'],
});
// the keyboard until the page sends its own (the viewer's, changeable in its menu): `KeyboardEvent.code` → button
const DEFAULT_KEYS = Object.freeze({
  ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
  KeyX: 'A', KeyZ: 'B', KeyS: 'X', KeyA: 'Y', Enter: 'START', ShiftRight: 'SELECT', Backspace: 'SELECT', KeyQ: 'L',
  KeyW: 'R',
});
const CONSOLE_BUTTONS = new Set(['UP', 'DOWN', 'LEFT', 'RIGHT', 'A', 'B', 'X', 'Y', 'START', 'SELECT', 'L', 'R']);
// the standard gamepad mapping in Nintendo's layout: the bottom button is B, the right one A, the left Y, the top X.
// Cores without X/Y never see them (the shim's NR_BUTTONS)
const PAD_BUTTONS = Object.freeze({
  0: 'B', 1: 'A', 2: 'Y', 3: 'X', 4: 'L', 5: 'R', 8: 'SELECT', 9: 'START', 12: 'UP', 13: 'DOWN', 14: 'LEFT', 15: 'RIGHT',
});
const STICK_THRESHOLD = 0.5;
// Select + Start held together this long on a gamepad asks the page for its menu, like Escape. Only those two (the
// d-pad and stick aside): with a face or shoulder button too it's the game's (A + B + Select + Start resets some games)
const MENU_HOLD_MS = 500;
const MENU_CHORD = (1 << BUTTONS.SELECT) | (1 << BUTTONS.START);
const NOT_IN_CHORD = ['A', 'B', 'X', 'Y', 'L', 'R'].reduce((mask, button) => mask | (1 << BUTTONS[button]), 0);
// frames caught up in one animation frame after a stall (a slow frame, a hidden tab), more are dropped
const MAX_CATCH_UP = 3;
// how often the battery save is looked at, and how long it stays the same before the page gets it
const SRAM_CHECK_FRAMES = 30;
const SRAM_SETTLE_MS = 1000;
// the d-pad's middle, where a finger presses nothing (px)
const DPAD_DEAD_ZONE = 12;
// how often a room game's netplay_status / crowd_status goes to the page
const STATUS_MS = 500;
// crowd ticks kept from before crowd_start (the round's clock runs from its start, the game takes a moment to load)
const EARLY_TICKS_MAX = 600;


const screen = document.getElementById('screen');
const canvas = document.getElementById('video');
const context = canvas.getContext('2d', {alpha: false});
const pad = document.getElementById('pad');
const dpad = document.getElementById('dpad');

const modules = new Map();
let game = null;
// the room game being played: {kind: 'versus' | 'crowd', engine, muted, statusAt}
let room = null;
// crowd ticks that came while no room game ran yet, for the next crowd_start
let earlyTicks = [];
let paused = true;
let owed = 0;
let last = 0;
let image = null;
const keysHeld = new Set();
// pointer id → the buttons that finger is on
const touches = new Map();
// gamepad index → its Select + Start hold: when it began, and `settled` once it asked for the menu or can't any more
// (let go of one, another button joined, the game paused). Neither button reaches the game until both are let go
const padHolds = new Map();
let audio = null;
let gain = null;
let audioTime = 0;
let settings = {volume: 1, muted: false, touch: 'auto'};
let keys = new Map(Object.entries(DEFAULT_KEYS));


// ---- talking to the page ----

function post(message, transfer = []) {
  window.parent.postMessage({protocol: PROTOCOL, v: VERSION, ...message}, window.location.origin, transfer);
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent || event.origin !== window.location.origin) {
    return;
  }
  const message = event.data;
  if (!message || message.protocol !== PROTOCOL || message.v !== VERSION || typeof message.type !== 'string') {
    return;
  }
  handle(message).catch((error) => {
    post({type: 'error', id: message.id ?? null, code: error?.code ?? 'failed', message: String(error?.message ?? error)});
  });
});

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function handle(message) {
  switch (message.type) {
    case 'load':
      return load(message);
    case 'pause':
      if (room) {
        setMuted(true);
      } else {
        setPaused(true);
      }
      return undefined;
    case 'resume':
      if (room) {
        setMuted(false);
      } else {
        setPaused(false);
      }
      return undefined;
    case 'reset':
      notInRoom();
      game?.core.reset();
      return undefined;
    case 'state_save': {
      notInRoom();
      const core = requireGame().core;
      const data = core.saveState();
      const frame = core.frame();
      const pixels = frame ? frame.data.slice() : null;
      post({
        type: 'state',
        id: message.id,
        data: data.buffer,
        frame: pixels ? {width: frame.width, height: frame.height, data: pixels.buffer} : null,
      }, pixels ? [data.buffer, pixels.buffer] : [data.buffer]);
      return undefined;
    }
    case 'state_load':
      notInRoom();
      if (!(message.data instanceof ArrayBuffer) || message.data.byteLength === 0 || message.data.byteLength > 4 * 1024 * 1024) {
        throw failure('bad_request', 'no state');
      }
      requireGame();
      try {
        game.core.loadState(new Uint8Array(message.data));
      } catch {
        throw failure('state', 'This save state doesn’t fit this game');
      }
      owed = 0;
      post({type: 'state_loaded', id: message.id});
      return undefined;
    case 'sram':
      postSaveRam(message.id ?? null, true);
      return undefined;
    case 'settings':
      applySettings(message);
      return undefined;
    case 'unload':
      room = null;
      earlyTicks = [];
      if (game) {
        postSaveRam(message.id ?? null, true);
        game = null;
      } else {
        post({type: 'sram', id: message.id ?? null, data: null});
      }
      setPaused(true);
      context.clearRect(0, 0, canvas.width, canvas.height);
      return undefined;
    case 'netplay_start':
      startRoom(message);
      return undefined;
    case 'netplay_input':
      engineOf('versus')?.receiveInput(message);
      return undefined;
    case 'netplay_closed':
      engineOf('versus')?.close(message.port, message.after);
      return undefined;
    case 'netplay_host':
      engineOf('versus')?.setHost(message.host);
      return undefined;
    case 'netplay_state':
      loadRoomState('versus', message);
      return undefined;
    case 'netplay_state_wanted':
      engineOf('versus')?.stateWanted(message.to);
      return undefined;
    case 'netplay_stop':
      stopRoom('versus');
      return undefined;
    case 'crowd_start':
      startCrowd(message);
      return undefined;
    case 'crowd_team':
      engineOf('crowd')?.setLocal(message.local ?? null);
      return undefined;
    case 'crowd_host':
      engineOf('crowd')?.setHost(message.host === true);
      return undefined;
    case 'crowd_frames':
      if (room?.kind === 'crowd') {
        room.engine.receiveFrames(message);
      } else if (!room && Number.isInteger(message.f) && message.f >= 0 && Array.isArray(message.masks) && message.masks.length <= 4) {
        earlyTicks.push({f: message.f, masks: message.masks});
        if (earlyTicks.length > EARLY_TICKS_MAX) {
          earlyTicks.shift();
        }
      }
      return undefined;
    case 'crowd_hash':
      engineOf('crowd')?.receiveHash(message);
      return undefined;
    case 'crowd_state':
      loadRoomState('crowd', message);
      return undefined;
    case 'crowd_state_wanted':
      engineOf('crowd')?.stateWanted(message.to);
      return undefined;
    case 'crowd_stop':
      stopRoom('crowd');
      return undefined;
    default:
      return undefined;
  }
}

function notInRoom() {
  if (room) {
    throw failure('room', 'Not in a room game');
  }
}

function requireGame() {
  if (!game) {
    throw failure('no_game', 'No game is loaded');
  }
  return game;
}


// ---- loading a game ----

async function coreFor(name) {
  let module = modules.get(name);
  if (!module) {
    module = import(new URL(`${name}.mjs`, BASE).href);
    modules.set(name, module);
    module.catch(() => modules.delete(name));
  }
  const create = (await module).default;
  return RetroCore.load(create, {locateFile: (path) => new URL(path, BASE).href});
}

async function load(message) {
  const entry = CORES[message.system];
  if (!entry || !(message.rom instanceof ArrayBuffer)) {
    throw failure('bad_request', 'Not a game this player runs');
  }
  setPaused(true);
  game = null;
  room = null;
  earlyTicks = [];

  let core;
  try {
    // one core instance holds one game, so every game gets a fresh one
    core = await coreFor(entry.core);
  } catch (error) {
    throw failure('core', `The emulator couldn’t start here: ${error?.message ?? error}`);
  }
  try {
    core.loadGame(new Uint8Array(message.rom), entry.extension);
  } catch {
    throw failure('game', 'The emulator couldn’t load this game');
  }
  const saveRam = (message.sram instanceof ArrayBuffer) ? core.loadSaveRam(new Uint8Array(message.sram)) : false;
  const current = core.saveRam();
  game = {
    core,
    system: message.system,
    frames: 0,
    sramHash: current ? stateHash(current) : null,
    sramDirty: false,
    sramChangedAt: 0,
    // the game before its first frame: a room starts here, whatever ran since (the page loads a room's game without
    // a battery save)
    powerOn: core.saveState(),
    // once it's been a room game its battery save stays here
    roomPlayed: false,
  };
  document.body.dataset.system = message.system;
  for (const key of pad.querySelectorAll('[data-extra]')) {
    key.hidden = !EXTRA_BUTTONS[message.system].includes(key.dataset.button);
  }
  image = null;
  startAudio();
  layout();
  owed = 0;
  post({
    type: 'loaded',
    id: message.id,
    system: message.system,
    core: core.name,
    version: core.version,
    fps: core.fps,
    // whether the game has battery-backed memory at all, and whether a save was put into it
    hasSaveRam: current !== null,
    saveRam,
  });
  setPaused(false);
  window.focus();
}

function setPaused(value) {
  paused = value;
  if (value) {
    keysHeld.clear();
    touches.clear();
    // a hold that's still down when the game comes back doesn't ask again, or press anything, until it's let go
    for (const hold of padHolds.values()) {
      hold.settled = true;
    }
    drawPad();
    if (game?.sramDirty) {
      postSaveRam(null, false);
    }
  }
  last = performance.now();
}


// ---- battery saves ----

function checkSaveRam(now) {
  if (!game || game.sramHash === null || game.roomPlayed) {
    return;
  }
  if (++game.frames % SRAM_CHECK_FRAMES === 0) {
    const bytes = game.core.saveRam();
    const hash = bytes ? stateHash(bytes) : null;
    if (hash !== game.sramHash) {
      game.sramHash = hash;
      game.sramDirty = true;
      game.sramChangedAt = now;
    }
  }
  if (game.sramDirty && now - game.sramChangedAt >= SRAM_SETTLE_MS) {
    postSaveRam(null, false);
  }
}

// the battery save to the page: asked for (`id`, always answered) or settled (only when it changed)
function postSaveRam(id, always) {
  if (!game) {
    if (always) {
      post({type: 'sram', id, data: null});
    }
    return;
  }
  if (!always && !game.sramDirty) {
    return;
  }
  if (game.roomPlayed) {
    game.sramDirty = false;
    post({type: 'sram', id, data: null});
    return;
  }
  const bytes = game.core.saveRam();
  game.sramDirty = false;
  if (bytes) {
    game.sramHash = stateHash(bytes);
    post({type: 'sram', id, system: game.system, data: bytes.buffer}, [bytes.buffer]);
  } else {
    post({type: 'sram', id, data: null});
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && game?.sramDirty) {
    postSaveRam(null, false);
  }
});
window.addEventListener('pagehide', () => {
  if (game?.sramDirty) {
    postSaveRam(null, false);
  }
});


// ---- running and drawing ----

function step(now) {
  requestAnimationFrame(step);
  if (!game || paused) {
    last = now;
    return;
  }
  const core = game.core;
  owed = Math.min(owed + (now - last) / (1000 / core.fps), MAX_CATCH_UP);
  last = now;
  let ran = false;
  // the gamepads once per screen frame (the menu hold is timed here). A room game's buttons that are off (the page's
  // menu is open) leave the gamepads to the page, as a paused game does
  const pads = (owed >= 1 && !room?.muted) ? gamepadMask(now) : 0;
  while (owed >= 1) {
    if (room) {
      // the engine runs the frames (none while it waits for someone or for the game, more when it catches up) and
      // queues the sound of the ones it shows
      ran = room.engine.tick(room.muted ? 0 : inputMask(pads)).ran > 0 || ran;
    } else {
      core.setInput(0, inputMask(pads));
      core.runFrame(true, true);
      queueAudio(core.audio(), core.sampleRate);
      checkSaveRam(now);
      ran = true;
    }
    owed -= 1;
  }
  if (room && now - room.statusAt >= STATUS_MS) {
    room.statusAt = now;
    post({type: (room.kind === 'crowd') ? 'crowd_status' : 'netplay_status', ...room.engine.status()});
  }
  if (ran) {
    draw(core);
  }
}
requestAnimationFrame(step);

function draw(core) {
  const frame = core.frame();
  if (!frame) {
    return;
  }
  if (!image || image.width !== frame.width || image.height !== frame.height) {
    canvas.width = frame.width;
    canvas.height = frame.height;
    image = new ImageData(frame.width, frame.height);
    layout();
  }
  image.data.set(frame.data);
  context.putImageData(image, 0, 0);
}

// the biggest size that's a whole number of device pixels per game pixel, or the biggest that fits when even one
// isn't (a small frame). The core's aspect ratio is kept (the NES's pixels are a little wider than tall)
function layout() {
  const width = canvas.width || 256;
  const height = canvas.height || 240;
  const aspect = (game?.core.aspect > 0) ? game.core.aspect : width / height;
  const availableWidth = screen.clientWidth;
  const availableHeight = screen.clientHeight;
  if (!availableWidth || !availableHeight) {
    return;
  }
  const ratio = window.devicePixelRatio || 1;
  const steps = Math.floor(Math.min(availableHeight * ratio / height, availableWidth * ratio / (height * aspect)));
  let cssHeight;
  if (steps >= 1) {
    cssHeight = height * steps / ratio;
  } else {
    cssHeight = Math.min(availableHeight, availableWidth / aspect);
  }
  canvas.style.height = `${cssHeight}px`;
  canvas.style.width = `${cssHeight * aspect}px`;
}
new ResizeObserver(layout).observe(screen);


// ---- room games ----

function startRoom(message) {
  const {ports, local = null, host = null, delay, closed = {}, join = false} = message;
  if (!Number.isInteger(ports) || ports < 1 || ports > 4 || !(local === null || (Number.isInteger(local) && local >= 0 && local < ports))) {
    throw failure('bad_request', 'Not a room this player runs');
  }
  const core = enterRoom(join);
  room = {
    kind: 'versus',
    muted: false,
    statusAt: 0,
    engine: new Netplay({
      core,
      hash: gameHash,
      ports,
      local,
      host,
      delay: Number.isInteger(delay) ? delay : undefined,
      closed: (closed && typeof closed === 'object') ? closed : {},
      join: Boolean(join),
      powerOn: game.powerOn,
      frameMs: 1000 / core.fps,
      now: () => performance.now(),
      send: (batch) => post({type: 'netplay_send', ...batch}),
      wantState: () => post({type: 'netplay_want_state'}),
      stateOut: ({to, f, data, pending}) => post({type: 'netplay_state_out', to, f, data: toBase64(data), pending}),
      checkpoint: ({f, data}) => post({type: 'checkpoint_out', f, data: toBase64(data)}),
      onFrame: () => queueAudio(core.audio(), core.sampleRate),
    }),
  };
  owed = 0;
  setPaused(false);
}

function startCrowd(message) {
  const {ports, local = null, host = false, buffer, join = false} = message;
  if (!Number.isInteger(ports) || ports < 1 || ports > 4 || !(local === null || (Number.isInteger(local) && local >= 0 && local < ports))) {
    throw failure('bad_request', 'Not a room this player runs');
  }
  const core = enterRoom(join);
  const engine = new Crowd({
    core,
    hash: gameHash,
    ports,
    local,
    host: host === true,
    buffer: Number.isInteger(buffer) ? buffer : undefined,
    join: Boolean(join),
    powerOn: game.powerOn,
    now: () => performance.now(),
    press: ({held}) => post({type: 'crowd_press', held}),
    hashOut: ({f, h}) => post({type: 'crowd_hash_out', f, h}),
    wantState: () => post({type: 'crowd_want_state'}),
    stateOut: ({to, f, data, pending}) => post({type: 'crowd_state_out', to, f, data: toBase64(data), pending}),
    checkpoint: ({f, data}) => post({type: 'checkpoint_out', f, data: toBase64(data)}),
    onFrame: () => queueAudio(core.audio(), core.sampleRate),
  });
  for (const early of earlyTicks) {
    engine.receiveFrames(early);
  }
  earlyTicks = [];
  room = {kind: 'crowd', muted: false, statusAt: 0, engine};
  owed = 0;
  setPaused(false);
}

// the loaded game made ready for a room: back at power-on (the solo frames since the load don't count). A game under
// way comes as a state from the host, nothing to show until then. One frame runs first, whatever ran before: a
// Supafaust core that has never run a frame plays on differently from a state it loads (found 2026-11-30,
// test/netplay.mjs), and a room may load the host's state at any time
function enterRoom(join) {
  const core = requireGame().core;
  core.runFrame(false, false);
  core.loadState(game.powerOn);
  if (join) {
    context.clearRect(0, 0, canvas.width, canvas.height);
  }
  game.roomPlayed = true;
  game.sramDirty = false;
  return core;
}

// the running room's engine when it's this kind of room (a versus message in a crowd room, or the other way round,
// does nothing)
function engineOf(kind) {
  return (room?.kind === kind) ? room.engine : null;
}

function loadRoomState(kind, message) {
  const engine = engineOf(kind);
  if (!engine) {
    return;
  }
  // null: the api has no checkpoint yet, the game starts from power-on and runs the whole log
  if (typeof message.data !== 'string' && message.data !== null) {
    throw failure('bad_request', 'no state');
  }
  try {
    const data = (message.data === null) ? null : fromBase64(message.data);
    engine.loadState({f: message.f, data, pending: message.pending});
  } catch {
    throw failure('state', 'The host’s state doesn’t fit this game');
  }
}

function stopRoom(kind) {
  earlyTicks = [];
  if (engineOf(kind)) {
    room = null;
    setPaused(true);
  }
}

// the buttons off (the page's menu is open) and back on; the game itself goes on for everyone
function setMuted(value) {
  room.muted = value;
  if (value) {
    keysHeld.clear();
    touches.clear();
    for (const hold of padHolds.values()) {
      hold.settled = true;
    }
    drawPad();
  }
}

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 1_450_000) {
    throw new Error('State data out of bounds');
  }
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}


// ---- sound ----

function startAudio() {
  if (audio) {
    return;
  }
  try {
    audio = new AudioContext({latencyHint: 'interactive'});
    gain = audio.createGain();
    gain.connect(audio.destination);
    applyVolume();
    audio.addEventListener('statechange', () => post({type: 'audio', state: audio.state}));
    post({type: 'audio', state: audio.state});
  } catch {
    audio = null;
  }
}

// browsers that don't allow sound before a tap or key press get it on the first one inside this page
function resumeAudio() {
  if (audio && audio.state !== 'running') {
    audio.resume().catch(() => undefined);
  }
}
window.addEventListener('pointerdown', resumeAudio, {capture: true});
window.addEventListener('keydown', resumeAudio, {capture: true});

function applyVolume() {
  if (gain) {
    gain.gain.value = settings.muted ? 0 : Math.max(0, Math.min(1, settings.volume));
  }
}

function queueAudio(samples, sampleRate) {
  if (!audio || audio.state !== 'running' || samples.length === 0) {
    return;
  }
  const frames = samples.length / 2;
  const buffer = audio.createBuffer(2, frames, sampleRate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  for (let i = 0; i < frames; i++) {
    left[i] = samples[i * 2] / 32768;
    right[i] = samples[i * 2 + 1] / 32768;
  }
  const source = audio.createBufferSource();
  source.buffer = buffer;
  source.connect(gain);
  const now = audio.currentTime;
  // ~60 ms queued; further ahead or behind than 200 ms means it fell out of step, start over
  if (audioTime < now || audioTime > now + 0.2) {
    audioTime = now + 0.06;
  }
  source.start(audioTime);
  audioTime += buffer.duration;
}


// ---- settings from the page ----

const coarse = window.matchMedia('(pointer: coarse)');

function applySettings(message) {
  settings = {
    volume: (typeof message.volume === 'number') ? message.volume : settings.volume,
    muted: (typeof message.muted === 'boolean') ? message.muted : settings.muted,
    touch: (['auto', 'on', 'off'].includes(message.touch)) ? message.touch : settings.touch,
  };
  if (message.keys && typeof message.keys === 'object') {
    keys = keyMap(message.keys);
  }
  applyVolume();
  applyTouch();
}

// the page's bindings ({button: [codes]}) the other way round. Escape stays the menu's
function keyMap(bindings) {
  const map = new Map();
  for (const [ button, codes ] of Object.entries(bindings)) {
    if (!CONSOLE_BUTTONS.has(button) || !Array.isArray(codes)) {
      continue;
    }
    for (const code of codes) {
      if (typeof code === 'string' && code !== 'Escape' && !map.has(code)) {
        map.set(code, button);
      }
    }
  }
  return map;
}

function applyTouch() {
  const show = (settings.touch === 'on') || (settings.touch === 'auto' && coarse.matches);
  pad.hidden = !show;
  layout();
}
coarse.addEventListener('change', applyTouch);
applyTouch();


// ---- input ----

function inputMask(pads) {
  let mask = pads;
  for (const button of keysHeld) {
    mask |= 1 << BUTTONS[button];
  }
  for (const buttons of touches.values()) {
    for (const button of buttons) {
      mask |= 1 << BUTTONS[button];
    }
  }
  return mask;
}

// what the gamepads press, less a Select + Start menu hold
function gamepadMask(now) {
  let mask = 0;
  try {
    for (const gamepad of navigator.getGamepads?.() ?? []) {
      if (!gamepad) {
        continue;
      }
      let buttons = 0;
      for (const [ index, button ] of Object.entries(PAD_BUTTONS)) {
        if (gamepad.buttons[Number(index)]?.pressed) {
          buttons |= 1 << BUTTONS[button];
        }
      }
      const [ x = 0, y = 0 ] = gamepad.axes;
      if (x <= -STICK_THRESHOLD) buttons |= 1 << BUTTONS.LEFT;
      if (x >= STICK_THRESHOLD) buttons |= 1 << BUTTONS.RIGHT;
      if (y <= -STICK_THRESHOLD) buttons |= 1 << BUTTONS.UP;
      if (y >= STICK_THRESHOLD) buttons |= 1 << BUTTONS.DOWN;
      mask |= withoutMenuHold(gamepad.index, buttons, now);
    }
  } catch {
    // the frame doesn't allow gamepads here
  }
  return mask;
}

// Select or Start alone goes to the game as it is. Both down (and no face or shoulder button) starts a hold: from then
// on neither reaches the game, so it never sees them pressed together or one left held, and MENU_HOLD_MS later the
// page is asked for its menu, once. The hold ends when both are let go
function withoutMenuHold(index, buttons, now) {
  const chord = (buttons & MENU_CHORD) === MENU_CHORD && (buttons & NOT_IN_CHORD) === 0;
  let hold = padHolds.get(index);
  if (!hold) {
    if (!chord) {
      return buttons;
    }
    hold = {since: now, settled: false};
    padHolds.set(index, hold);
  }
  if ((buttons & MENU_CHORD) === 0) {
    padHolds.delete(index);
    return buttons;
  }
  if (!hold.settled) {
    if (!chord) {
      hold.settled = true;
    } else if (now - hold.since >= MENU_HOLD_MS) {
      hold.settled = true;
      post({type: 'menu'});
    }
  }
  return buttons & ~MENU_CHORD;
}

window.addEventListener('keydown', (event) => {
  if (event.code === 'Escape') {
    event.preventDefault();
    post({type: 'menu'});
    return;
  }
  const button = keys.get(event.code);
  if (!button || event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }
  event.preventDefault();
  if (!paused && !room?.muted) {
    keysHeld.add(button);
  }
});
window.addEventListener('keyup', (event) => {
  const button = keys.get(event.code);
  if (button) {
    event.preventDefault();
    keysHeld.delete(button);
  }
});
window.addEventListener('blur', () => keysHeld.clear());

// what a finger at (x, y) presses: the d-pad by direction from its middle (diagonals included), a key by being on it
function buttonsAt(x, y) {
  const box = dpad.getBoundingClientRect();
  // a little past the d-pad's edge still counts, a thumb that slid off keeps its direction
  const slack = 24;
  if (x >= box.left - slack && x <= box.right + slack && y >= box.top - slack && y <= box.bottom + slack) {
    const dx = x - (box.left + box.width / 2);
    const dy = y - (box.top + box.height / 2);
    if (Math.hypot(dx, dy) < DPAD_DEAD_ZONE) {
      return [];
    }
    // eight slices of 45°, starting at right and going clockwise (y points down)
    const slice = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));
    return [
      ['RIGHT'], ['RIGHT', 'DOWN'], ['DOWN'], ['DOWN', 'LEFT'], ['LEFT'],
      ['LEFT', 'UP'], ['UP'], ['UP', 'RIGHT'], ['RIGHT'],
    ][(slice + 8) % 8] ?? [];
  }
  const target = document.elementFromPoint(x, y)?.closest('[data-button]');
  return (target && pad.contains(target)) ? [target.dataset.button] : [];
}

function onPointer(event) {
  if (event.pointerType === 'mouse' && event.buttons === 0 && event.type !== 'pointerdown') {
    return;
  }
  event.preventDefault();
  if (event.type === 'pointerdown') {
    try {
      // moves keep coming here when the finger slides off the pad
      pad.setPointerCapture(event.pointerId);
    } catch {
      // a pointer the browser no longer tracks: the press still counts
    }
  }
  touches.set(event.pointerId, (paused || room?.muted) ? [] : buttonsAt(event.clientX, event.clientY));
  drawPad();
}

function onPointerEnd(event) {
  touches.delete(event.pointerId);
  drawPad();
}

pad.addEventListener('pointerdown', onPointer);
pad.addEventListener('pointermove', onPointer);
pad.addEventListener('pointerup', onPointerEnd);
pad.addEventListener('pointercancel', onPointerEnd);
pad.addEventListener('lostpointercapture', onPointerEnd);
pad.addEventListener('contextmenu', (event) => event.preventDefault());

function drawPad() {
  const held = new Set();
  for (const buttons of touches.values()) {
    for (const button of buttons) {
      held.add(button);
    }
  }
  for (const key of pad.querySelectorAll('[data-button]')) {
    key.classList.toggle('down', held.has(key.dataset.button));
  }
  for (const [ arm, button ] of [['up', 'UP'], ['down', 'DOWN'], ['left', 'LEFT'], ['right', 'RIGHT']]) {
    dpad.querySelector(`.arm.${arm}`).classList.toggle('down-on', held.has(button));
  }
}



// ---- start ----

if (window.parent === window) {
  // opened on its own: there's no page to load a game from
  const note = document.createElement('p');
  note.textContent = 'This is NotSoGames’ Retro player. Open Retro on notsogames.com to play.';
  note.style.cssText = 'padding:24px;text-align:center;font-weight:500;line-height:1.5';
  screen.replaceChildren(note);
} else {
  post({type: 'ready', systems: Object.keys(CORES)});
}
