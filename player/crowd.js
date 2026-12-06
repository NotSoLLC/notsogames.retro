// The crowd engine for a Retro room in crowd mode (retro-netplay.md at the workspace root, "Phase 2b"): no DOM, no
// network and no clock of its own, so node tests it as it is (test/netplay.mjs), like netplay.js. Whoever drives it
// owns the core and the link: it calls tick() once per emulated frame (the core's fps), hands in what the socket
// brings (a tick of merged buttons, the host's hash, a state from the host, the host being asked for a state) and
// passes on what comes out (`press`, `hashOut`, `wantState`, `stateOut`).
//
// In a crowd room nobody plays a port directly: the api merges everyone's held buttons per port (vote, split, anarchy
// or one driver) and sends the result 20 times a second as a tick, the masks of every port for three frames. So there
// is nothing to guess and nothing to go back for: every browser runs exactly the frames the ticks say, a few ticks
// behind the newest so a late one doesn't stop the picture. A player's own buttons go to the api (`press`) and only
// come back merged; they're never put on the core here.
//
// Frame f is the f-th runFrame since power-on, "the state at f" is the core just before frame f runs (as in
// netplay.js), and frame f runs with the tick at f - f % TICK.
//
// The host uploads its state every CHECKPOINT_EVERY frames (`checkpoint`); the api keeps the newest with every tick
// since, and anyone coming into a game under way (the host after a reload too) restores from that: the same loadState,
// `data` null for power-on, the whole log as `pending`, then the catch-up rule up to the others.

// frames per tick (the api's `tick: 3`)
export const TICK = 3;
// a desync check at every frame that's a multiple of this, the last HASHES_KEPT of them kept
export const HASH_EVERY = 60;
const HASHES_KEPT = 30;
// ticks a state from the host carries after it (the api's limit for a host's state; a restore's log has none)
export const PENDING_MAX = 64;
// the host uploads the state at every frame that's a multiple of this (30 s), for anyone restoring later
export const CHECKPOINT_EVERY = 1800;
// past `buffer + CATCH_UP_PAST` ticks behind the newest, extra frames run without video or audio, at most CATCH_UP_MAX
// a tick, back down to `buffer` ticks behind
const CATCH_UP_PAST = 2;
const CATCH_UP_MAX = 8;
// more than a tick short of `buffer` on average (this core runs a little faster than the api's 60 frames a second, an
// NES's 60.1 fps say) skips one tick in SLOW_EVERY, so the buffer fills again before it runs dry
const SLOW_EVERY = 20;
const AVERAGE = 0.05;
// a tick that's missing while newer ones are here: a non-host asks the host for its state after GAP_ASK ticks of
// waiting; the host (nobody can send it a state) runs it with the last masks after GAP_FILL, and the others pick the
// host's version up through the desync check
const GAP_ASK = 60;
const GAP_FILL = 120;
// nothing run for this many ticks shows as waiting (shorter waits are a tick a little late, not worth a message)
const STALL_SHOW = 15;
// at most one state asked for in this long
const WANT_STATE_MS = 5000;
const PORTS_MAX = 4;
const MAX_FRAME = 0x7FFFFFFF;
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_PENDING_ENTRIES = 8192;
const MAX_WANTED = 32;
// a host that has to join a game under way has nobody to send it a state (the api relays states from the host only):
// after this long, in case the room's host moves, it starts the game over from power-on at the ticks it has
const HOST_ALONE_MS = 5000;
// ticks kept at most (a joiner keeps every tick until its state comes, and a restore brings the api's whole log, at
// most 2400 ticks: five minutes of them is plenty), and ticks kept after they've run: a state from the host can be a
// little older than where this game is, and the ticks between the two only come once
const TICKS_KEPT = 6000;
const KEEP_PLAYED = 100;
export const BUFFER_DEFAULT = 3;
const BUFFER_MAX = 20;

const noop = () => undefined;

export class Crowd {
  constructor({
    core, hash, ports, local = null, host = false, buffer = BUFFER_DEFAULT, join = false, powerOn = null,
    now = () => performance.now(),
    press = noop, hashOut = noop, wantState = noop, stateOut = noop, checkpoint = noop, onFrame = noop,
  }) {
    if (!Number.isInteger(ports) || ports < 1 || ports > PORTS_MAX) {
      throw new Error('ports must be 1..4');
    }
    this.core = core;
    this.hash = hash;
    this.ports = ports;
    this.setLocal(local);
    this.host = Boolean(host);
    this.buffer = (Number.isInteger(buffer) && buffer >= 0 && buffer <= BUFFER_MAX) ? buffer : BUFFER_DEFAULT;
    this.now = now;
    // the game before its first frame, for a restore with no checkpoint yet
    this.powerOn = (powerOn instanceof Uint8Array) ? powerOn : null;
    this.out = {press, hashOut, wantState, stateOut, checkpoint, onFrame};

    this.frame = 0;
    // tick's first frame → [mask per port]
    this.frames = new Map();
    // the first frame of the newest tick received (-1: none yet)
    this.newest = -1;
    // the masks the last frame ran with (what a host fills a lost tick with)
    this.lastMasks = new Array(ports).fill(0);
    // frame → stateHash of the state there: ours, and the host's
    this.hashes = new Map();
    this.hostHashes = new Map();
    // the newest frame a checkpoint went out (or came in) for
    this.lastCheckpoint = 0;
    this.desyncs = 0;
    this.wantedAt = -Infinity;
    this.resyncing = false;
    // people asking us (the host) for a state while we don't have one ourselves yet
    this.wanted = [];
    this.waitingState = Boolean(join);
    this.waitingSince = this.now();
    // waiting for `buffer` ticks to be here before showing anything (at the start and after running dry)
    this.filling = true;
    // frames behind the newest, on average
    this.lag = null;
    this.ticks = 0;
    this.idle = 0;
    this.gap = 0;
    this.stalled = false;
    // what the tests read
    this.stats = {caughtUp: 0, skipped: 0, filled: 0, resyncs: 0, presses: 0};
  }

  // ---- from the socket ----

  // a tick: frames f, f + 1 and f + 2 all run with these masks. They can come out of order (any api process may send
  // one), so they're kept by f
  receiveFrames({f, masks}) {
    if (!Number.isInteger(f) || f < 0 || f > MAX_FRAME || f % TICK !== 0
      || !Array.isArray(masks) || masks.length === 0 || masks.length > PORTS_MAX) {
      return;
    }
    if (f < this.floor() && !this.waitingState) {
      return;
    }
    if (!this.frames.has(f)) {
      this.frames.set(f, this.portMasks(masks));
      this.trimFrames();
    }
    this.newest = Math.max(this.newest, f);
  }

  // the host's hash of its state at f
  receiveHash({f, h}) {
    if (!Number.isInteger(f) || f < 0 || f > MAX_FRAME || typeof h !== 'string' || h.length === 0 || h.length > 32) {
      return;
    }
    this.hostHashes.set(f, h);
    trim(this.hostHashes, HASHES_KEPT);
    this.compare(f);
  }

  // moved to another team, or became a player or a watcher mid-game. The held mask goes out again on the next tick
  // (as a player), so the api starts from what's really held
  setLocal(local) {
    if (local !== null && !(Number.isInteger(local) && local >= 0 && local < this.ports)) {
      throw new Error('local must be a port or null');
    }
    this.local = local;
    this.held = -1;
  }

  // the room's host changed: the host's hashes are the ones that count, and the host sends states
  setHost(host) {
    const was = this.host;
    this.host = Boolean(host);
    if (this.host && !was && this.waitingState) {
      this.waitingSince = this.now();
    }
  }

  // someone asked the host for a state (a desync, or a mid-game joiner): the state now and the ticks it has after it.
  // Answered at once (a hidden tab that ticks no frames still answers), or once it has a state itself
  stateWanted(to) {
    const validTo = (typeof to === 'string' && to.length > 0 && to.length <= 64) || (Number.isInteger(to) && to >= 0);
    if (!validTo) {
      return;
    }
    if (this.waitingState) {
      if (!this.wanted.includes(to) && this.wanted.length < MAX_WANTED) {
        this.wanted.push(to);
      }
      return;
    }
    this.answerState(to);
  }

  // the host's state at f and the ticks it had from there: load it and carry on. A restore is the same with the api's
  // checkpoint (`data` null: power-on, nothing uploaded yet) and every tick since, ones before `f` included
  loadState({f, data, pending}) {
    if (!Number.isInteger(f) || f < 0 || f > MAX_FRAME
      || !(data === null || (data instanceof Uint8Array && data.length > 0 && data.length <= MAX_STATE_BYTES))) {
      throw new Error('Not a crowd state');
    }
    if (data === null && !this.powerOn) {
      throw new Error('No power-on state to start from');
    }
    this.core.loadState(data ?? this.powerOn);
    this.frame = f;
    this.lastCheckpoint = f;
    for (const frame of [...this.hashes.keys()]) {
      if (frame >= f) {
        this.hashes.delete(frame);
      }
    }
    // the host's ticks are the same ones the socket brings: they only fill what isn't here
    const first = f - f % TICK;
    for (const entry of Array.isArray(pending) ? pending.slice(0, MAX_PENDING_ENTRIES) : []) {
      const [ start, masks ] = Array.isArray(entry) ? entry : [];
      if (Number.isInteger(start) && start >= first && start <= MAX_FRAME && start % TICK === 0
        && Array.isArray(masks) && masks.length > 0 && masks.length <= PORTS_MAX && !this.frames.has(start)) {
        this.frames.set(start, this.portMasks(masks));
        this.newest = Math.max(this.newest, start);
      }
    }
    this.forget();
    this.trimFrames();
    this.waitingState = false;
    this.resyncing = false;
    this.filling = false;
    this.idle = 0;
    this.gap = 0;
    this.stats.resyncs++;
    this.answerWanted();
  }

  // ---- each frame ----

  // one 60th of a second (the core's fps): `mask` is the local player's held buttons, which only go to the api.
  // Returns how many frames ran with video and audio
  tick(mask = 0) {
    this.ticks++;
    this.sendPress(mask);
    if (this.waitingState && !this.startAlone()) {
      this.askState();
      this.stalled = true;
      return {ran: 0};
    }
    const behind = (this.newest < 0) ? 0 : this.newest + TICK - this.frame;
    this.lag = (this.lag === null) ? behind : this.lag + (behind - this.lag) * AVERAGE;
    const available = this.readyUntil() - this.frame;
    if (available <= 0) {
      this.filling = true;
      this.idle++;
      this.stalled = this.idle >= STALL_SHOW;
      this.mendGap();
      return {ran: 0};
    }
    this.gap = 0;
    if (this.filling) {
      if (available < Math.max(1, this.buffer * TICK)) {
        this.idle++;
        this.stalled = this.idle >= STALL_SHOW;
        return {ran: 0};
      }
      this.filling = false;
      this.lag = behind;
    }
    let runs = 1;
    if (behind > (this.buffer + CATCH_UP_PAST) * TICK) {
      const extra = Math.min(CATCH_UP_MAX, behind - this.buffer * TICK, available - 1);
      runs += extra;
      this.stats.caughtUp += extra;
    } else if (this.lag < (this.buffer - 1) * TICK && this.ticks % SLOW_EVERY === 0) {
      runs = 0;
      this.stats.skipped++;
    }
    for (let i = 0; i < runs; i++) {
      this.run(i === runs - 1);
    }
    this.idle = 0;
    this.stalled = false;
    this.forget();
    return {ran: (runs > 0) ? 1 : 0};
  }

  status() {
    const newest = (this.newest < 0) ? -1 : this.newest + TICK - 1;
    return {
      frame: this.frame,
      newest,
      behind: (newest < 0) ? 0 : Math.max(0, newest + 1 - this.frame),
      stalled: this.stalled,
      desyncs: this.desyncs,
    };
  }

  // ---- inside ----

  portMasks(masks) {
    const out = new Array(this.ports);
    for (let port = 0; port < this.ports; port++) {
      out[port] = Number.isInteger(masks[port]) ? (masks[port] & 0xFFFF) : 0;
    }
    return out;
  }

  // the first frame with no tick here, counting from where this game is
  readyUntil() {
    let start = this.frame - this.frame % TICK;
    while (this.frames.has(start)) {
      start += TICK;
    }
    return start;
  }

  sendPress(mask) {
    if (this.local === null) {
      return;
    }
    mask &= 0xFFFF;
    if (mask !== this.held) {
      this.held = mask;
      this.stats.presses++;
      this.out.press({held: mask});
    }
  }

  run(output) {
    const frame = this.frame;
    if (frame > 0 && frame % HASH_EVERY === 0 && !this.hashes.has(frame)) {
      this.ownHash(frame);
    }
    if (this.host && frame > this.lastCheckpoint && frame % CHECKPOINT_EVERY === 0) {
      this.lastCheckpoint = frame;
      this.out.checkpoint({f: frame, data: this.core.saveState()});
    }
    const masks = this.frames.get(frame - frame % TICK) ?? this.lastMasks;
    for (let port = 0; port < PORTS_MAX; port++) {
      this.core.setInput(port, (port < this.ports) ? masks[port] : 0);
    }
    this.core.runFrame(output, output);
    this.lastMasks = masks;
    this.frame++;
    if (output) {
      this.out.onFrame();
    }
  }

  ownHash(frame) {
    const hash = this.hash(this.core.saveState());
    this.hashes.set(frame, hash);
    trim(this.hashes, HASHES_KEPT);
    if (this.host) {
      this.out.hashOut({f: frame, h: hash});
    } else {
      this.compare(frame);
    }
  }

  // ours against the host's for the same frame (either may come first): a different one means this game drifted
  compare(frame) {
    if (this.host) {
      return;
    }
    const mine = this.hashes.get(frame);
    const theirs = this.hostHashes.get(frame);
    if (mine === undefined || theirs === undefined) {
      return;
    }
    if (mine !== theirs) {
      this.desyncs++;
      this.askState();
    }
  }

  askState() {
    if (this.host) {
      return;
    }
    const now = this.now();
    if (now - this.wantedAt < WANT_STATE_MS) {
      return;
    }
    this.wantedAt = now;
    this.resyncing = true;
    this.out.wantState();
  }

  answerState(to) {
    const f = this.frame;
    const pending = [];
    const starts = [...this.frames.keys()].filter((start) => start + TICK > f).sort((a, b) => a - b);
    for (const start of starts.slice(0, PENDING_MAX)) {
      pending.push([start, [...this.frames.get(start)]]);
    }
    this.out.stateOut({to, f, data: this.core.saveState(), pending});
  }

  answerWanted() {
    const wanted = this.wanted;
    this.wanted = [];
    for (const to of wanted) {
      this.answerState(to);
    }
  }

  // a host that joined a game under way: nobody can send it a state, so after HOST_ALONE_MS it starts over from the
  // core as it is (the power-on the driver loaded) at the oldest tick it has. False while it still waits
  startAlone() {
    if (!this.host || this.now() - this.waitingSince < HOST_ALONE_MS || this.frames.size === 0) {
      return false;
    }
    if (this.powerOn) {
      this.core.loadState(this.powerOn);
    }
    this.frame = this.oldestFrame();
    this.waitingState = false;
    this.filling = true;
    this.answerWanted();
    return true;
  }

  // nothing to run: a tick missing with newer ones here is lost, not late, once it's been missing long enough
  mendGap() {
    const needed = this.frame - this.frame % TICK;
    if (this.newest <= needed) {
      this.gap = 0;
      return;
    }
    this.gap++;
    if (this.host) {
      if (this.gap >= GAP_FILL) {
        this.frames.set(needed, [...this.lastMasks]);
        this.stats.filled++;
        this.gap = 0;
      }
    } else if (this.gap % GAP_ASK === 0) {
      this.askState();
    }
  }

  // the oldest tick still worth keeping
  floor() {
    return this.frame - this.frame % TICK - KEEP_PLAYED * TICK;
  }

  // ticks this game is well past
  forget() {
    const floor = this.floor();
    for (const start of this.frames.keys()) {
      if (start < floor) {
        this.frames.delete(start);
      }
    }
  }

  oldestFrame() {
    let min = Infinity;
    for (const key of this.frames.keys()) {
      if (key < min) min = key;
    }
    return min;
  }

  trimFrames() {
    while (this.frames.size > TICKS_KEPT) {
      this.frames.delete(this.oldestFrame());
    }
  }
}

// a map of frame → hash down to its newest `count`
function trim(map, count) {
  while (map.size > count) {
    let oldest = Infinity;
    for (const frame of map.keys()) {
      oldest = Math.min(oldest, frame);
    }
    map.delete(oldest);
  }
}
