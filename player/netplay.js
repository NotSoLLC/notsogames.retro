// The rollback netplay engine for a Retro room (retro-netplay.md at the workspace root): no DOM, no network and no
// clock of its own, so node tests it as it is (test/netplay.mjs). Whoever drives it owns the core and the link: it
// calls tick() once per emulated frame (the core's fps), hands in what the socket brings (a remote player's input
// batch, a port closing, a state from the host, the host being asked for a state) and passes on what comes out
// (`send`, `wantState`, `stateOut`).
//
// Frame f is the f-th runFrame since power-on. "The state at f" is the core just before frame f runs, and frame f's
// inputs are what each port holds while it runs. A player plays its own port `delay` frames ahead (it samples the
// buttons for frame + delay each tick), guesses the other ports as their last known buttons, and when a real batch
// says otherwise goes back to the saved state at the first wrong frame and runs again without video or audio. Ports
// are 0..3 (the NES's two pads and the Four Score's two more; the SNES's two, its multitap stays off); `ports` is how
// many the round uses. Nothing here knows the console: the core and its state are opaque bytes.
//
// A watcher (`local` null) has no port and never guesses: it runs only frames every port's inputs are known for, a
// little behind the players, and joins a game under way from a state the host sends (`join`).
//
// Anyone coming into a game under way, the host after a reload included, can also restore from the api's checkpoint
// (the host's state, uploaded every CHECKPOINT_EVERY frames, `checkpoint`) and every input relayed since: the same
// loadState, with `data` null for power-on and the whole log as `pending`, then confirmed frames run fast up to the
// others.

// frames a player may run past the newest known input of a remote port before it waits for it
export const WINDOW = 10;
// a batch goes out every this many ticks, with every local input not yet acked by all the others, at most BATCH_MAX
export const SEND_EVERY = 3;
export const BATCH_MAX = 16;
// a desync check every this many confirmed frames
export const HASH_EVERY = 60;
export const DELAY_MIN = 2;
export const DELAY_MAX = 6;
// how often the input delay is looked at again (ticks); it moves one frame at a time
const DELAY_EVERY = 60;
// time sync: more than SYNC_AHEAD frames ahead of the slowest open port (on average) skips one tick in SYNC_SKIP. Far
// behind all of them (a tab that came back) runs an extra frame every CATCH_UP_EVERY ticks
const SYNC_AHEAD = 2;
const SYNC_SKIP = 20;
const CATCH_UP_BEHIND = 6;
const CATCH_UP_EVERY = 4;
const AVERAGE = 0.2;
// at most one state asked for in this long
const WANT_STATE_MS = 5000;
// a closed port's inputs up to its last frame come before the close; ones that never come are taken as guessed
// after this many frames (the desync check catches a wrong guess)
const CLOSED_FILL = 30;
// what a state from the host carries after it, per port (the api's limit for a host's state; a restore's log has none)
export const PENDING_MAX = 64;
// the host uploads its newest confirmed state every this many frames (30 s), for anyone restoring later
export const CHECKPOINT_EVERY = 1800;
// more than RESTORE_PAST confirmed frames ahead of where this player is (restored from a checkpoint, the log
// running far past it): up to RESTORE_FAST of them a tick, shown once
const RESTORE_PAST = 20;
const RESTORE_FAST = 30;
// a watcher keeps this many known frames ahead of what it shows (the batches come every SEND_EVERY frames), catches up
// with two frames a tick past twice that, and runs up to WATCH_FAST a tick (shown once) when it's far behind
const WATCH_LAG = 4;
const WATCH_FAST = 30;
// a watcher that hasn't moved in this many ticks shows as waiting
const WATCH_STALLED = 30;
// local inputs kept for resending at most this far back, and remote ones kept past the confirmed frame (a state from
// the host is a little older than what this side confirmed: it runs on from there with what it has)
const KEEP_LOCAL = 600;
const KEEP_REMOTE = 120;
const PORTS_MAX = 4;
const MAX_FRAME = 0x7FFFFFFF;
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_PENDING_ENTRIES = 8192;
const MAX_WANTED = 32;
const MAX_CLOSED_FILL_BATCH = 1800;
const MAX_FUTURE_FRAMES = 600;
const MAX_PORT_MASKS = 1024;
const MAX_ADVANTAGE_SAMPLE = 60;
const MAX_PENDING_TOTAL_MASKS = 8192;
const MAX_SYNC_CATCHUP_FRAMES = 120;

const noop = () => undefined;

export class Netplay {
  constructor({
    core, hash, ports, local = null, host = null, delay = DELAY_MIN, closed = {}, join = false, powerOn = null,
    frameMs = 1000 / 60, now = () => performance.now(),
    send = noop, wantState = noop, stateOut = noop, checkpoint = noop, onFrame = noop,
  }) {
    if (!Number.isInteger(ports) || ports < 1 || ports > PORTS_MAX) {
      throw new Error('ports must be 1..4');
    }
    if (local !== null && !(Number.isInteger(local) && local >= 0 && local < ports)) {
      throw new Error('local must be a port or null');
    }
    this.core = core;
    this.hash = hash;
    this.ports = ports;
    this.local = local;
    this.host = Number.isInteger(host) ? host : null;
    this.frameMs = frameMs;
    this.now = now;
    // the game before its first frame, for a restore with no checkpoint yet
    this.powerOn = (powerOn instanceof Uint8Array) ? powerOn : null;
    this.out = {send, wantState, stateOut, checkpoint, onFrame};
    this.delay = clamp(Math.round(delay), DELAY_MIN, DELAY_MAX);

    this.frame = 0;
    // port → frame → mask: real inputs (the local port's own as scheduled)
    this.masks = Array.from({length: PORTS_MAX}, () => new Map());
    // the newest frame each port's inputs are known up to with no gap (the local port: the newest scheduled), and
    // its mask there, which is the guess for every frame after it
    this.known = new Array(PORTS_MAX).fill(-1);
    this.last = new Array(PORTS_MAX).fill(0);
    // port → the last frame it played; 0 after that, never waited for
    this.closed = new Map();
    // frame → the state at it, and the masks it ran with (players only, for going back)
    this.states = new Map();
    this.used = new Map();
    this.rollbackFrom = Infinity;
    // per remote port: the newest of our frames it has (from its batches' `ack`), the measured round trip and how
    // many frames ahead of it we are on average
    this.acks = new Array(PORTS_MAX).fill(-1);
    this.rtt = new Array(PORTS_MAX).fill(null);
    this.advantage = new Array(PORTS_MAX).fill(null);
    // local frame → when it first went out (the round trip is measured from its ack)
    this.sentAt = new Map();
    this.sentUntil = -1;
    // frame → stateHash of the confirmed state there: ours, and the host's from its batches
    this.hashes = new Map();
    this.hostHashes = new Map();
    this.hashQueue = [];
    this.nextHash = HASH_EVERY;
    this.nextCheckpoint = CHECKPOINT_EVERY;
    this.desyncs = 0;
    this.wantedAt = -Infinity;
    this.resyncing = false;
    // people asking us (the host) for a state, answered on the next tick
    this.wanted = [];
    this.waitingState = Boolean(join);
    this.ticks = 0;
    this.stalled = false;
    this.waiting = [];
    this.idleTicks = 0;
    // what the tests read
    this.stats = {rollbacks: 0, resimulated: 0, skipped: 0, caughtUp: 0, resyncs: 0};

    for (const [ port, after ] of Object.entries(closed ?? {})) {
      this.close(Number(port), Number(after));
    }
  }

  get isHost() {
    return this.host !== null && this.host === this.local;
  }

  // ---- from the socket ----

  // a remote player's batch: masks for frames f, f + 1, …, its acks per port and now and then its state hash
  receiveInput({port, f, inputs, ack, hash}) {
    if (!Number.isInteger(port) || port < 0 || port >= this.ports || port === this.local
      || !Number.isInteger(f) || f < 0 || f > MAX_FRAME || f > this.frame + MAX_FUTURE_FRAMES
      || !Array.isArray(inputs) || inputs.length === 0 || inputs.length > BATCH_MAX) {
      return;
    }
    const after = this.closed.get(port);
    const store = this.masks[port];
    for (let i = 0; i < inputs.length; i++) {
      const frame = f + i;
      if (frame > MAX_FRAME || frame > this.frame + MAX_FUTURE_FRAMES || !Number.isInteger(inputs[i])) {
        continue;
      }
      if (after !== undefined && frame > after) {
        break;
      }
      if (frame > this.known[port]) {
        if (!store.has(frame) && store.size >= MAX_PORT_MASKS) {
          break;
        }
        store.set(frame, inputs[i] & 0xFFFF);
      }
    }
    this.advance(port);
    if (this.local !== null && ack && typeof ack === 'object') {
      const acked = Number(ack[this.local]);
      if (Number.isInteger(acked)) {
        this.acked(port, acked);
      }
    }
    // how far ahead of this port we are: its newest frame, plus the frames it has run since it sent it, against ours.
    // A full batch is a resend from far back, not its newest
    if (this.local !== null && inputs.length > 0 && inputs.length < BATCH_MAX) {
      const flight = (this.rtt[port] ?? 0) / 2 / this.frameMs;
      const rawSample = this.known[this.local] - (f + inputs.length - 1 + flight);
      const sample = Math.max(-MAX_ADVANTAGE_SAMPLE, Math.min(MAX_ADVANTAGE_SAMPLE, rawSample));
      const average = this.advantage[port];
      this.advantage[port] = (average === null) ? sample : average + (sample - average) * AVERAGE;
    }
    if (hash && port === this.host && Number.isInteger(hash.f) && hash.f >= 0 && hash.f <= MAX_FRAME
      && typeof hash.h === 'string' && hash.h.length > 0 && hash.h.length <= 32) {
      this.hostHashes.set(hash.f, hash.h);
      this.compare(hash.f);
    }
  }

  // a port's player left: its inputs after `after` are 0 from here on, and it's never waited for
  close(port, after) {
    if (!Number.isInteger(port) || port < 0 || port >= this.ports || !Number.isInteger(after) || this.closed.has(port)) {
      return;
    }
    after = Math.min(MAX_FRAME, Math.max(-1, after));
    this.closed.set(port, after);
    const store = this.masks[port];
    for (const frame of [...store.keys()]) {
      if (frame > after) {
        store.delete(frame);
      }
    }
    if (port !== this.local && this.known[port] > after) {
      this.known[port] = after;
    }
    // frames already run with buttons on it past `after`
    const scanStart = Math.max(after + 1, this.frame - KEEP_LOCAL);
    for (let frame = scanStart; frame < this.frame; frame++) {
      const used = this.used.get(frame);
      if (used && used[port] !== 0) {
        this.rollbackFrom = Math.min(this.rollbackFrom, frame);
        break;
      }
    }
  }

  // the room's host changed (the host is the one whose hashes count and who sends states); null when it has no port
  setHost(port) {
    this.host = Number.isInteger(port) ? port : null;
  }

  // someone asked the host for a state (a desync, or a watcher joining): answered on the next tick, after any
  // rollback, with the newest confirmed state
  stateWanted(to) {
    const validTo = (typeof to === 'string' && to.length > 0 && to.length <= 64) || (Number.isInteger(to) && to >= 0);
    if (validTo && !this.wanted.includes(to) && this.wanted.length < MAX_WANTED) {
      this.wanted.push(to);
    }
  }

  // the host's state at `f` and the inputs it had after it ([port, f0, [mask...]] each): load it and carry on. A
  // player then runs again up to where it was, so its own timing doesn't jump. A restore is the same with the api's
  // checkpoint (`data` null: power-on, nothing uploaded yet) and every batch relayed since, overlapping ones and ones
  // from before `f` included; this player's own port's inputs in it are what the others already have, kept as they are
  loadState({f, data, pending}) {
    if (!Number.isInteger(f) || f < 0 || f > MAX_FRAME
      || !(data === null || (data instanceof Uint8Array && data.length > 0 && data.length <= MAX_STATE_BYTES))) {
      throw new Error('Not a netplay state');
    }
    if (data === null && !this.powerOn) {
      throw new Error('No power-on state to start from');
    }
    this.core.loadState(data ?? this.powerOn);
    const was = this.frame;
    this.frame = f;
    this.states.clear();
    this.used.clear();
    this.rollbackFrom = Infinity;
    for (const frame of [...this.hashes.keys()]) {
      if (frame >= f) {
        this.hashes.delete(frame);
      }
    }
    this.hashQueue = this.hashQueue.filter((entry) => entry.f < f);
    this.nextHash = Math.max(HASH_EVERY, Math.ceil(f / HASH_EVERY) * HASH_EVERY);
    this.nextCheckpoint = (Math.floor(f / CHECKPOINT_EVERY) + 1) * CHECKPOINT_EVERY;
    for (let port = 0; port < this.ports; port++) {
      const store = this.masks[port];
      for (const frame of [...store.keys()]) {
        if (frame < f - 1) {
          store.delete(frame);
        }
      }
    }
    // the host's inputs after the state fill what this side doesn't have (both are the same real inputs, and a port's
    // own are what it scheduled)
    let totalPendingMasks = 0;
    for (const entry of Array.isArray(pending) ? pending.slice(0, MAX_PENDING_ENTRIES) : []) {
      if (totalPendingMasks >= MAX_PENDING_TOTAL_MASKS) {
        break;
      }
      const [ port, f0, list ] = Array.isArray(entry) ? entry : [];
      if (!Number.isInteger(port) || port < 0 || port >= this.ports || !Number.isInteger(f0) || f0 < 0 || !Array.isArray(list)) {
        continue;
      }
      const after = this.closed.get(port);
      const store = this.masks[port];
      const count = Math.min(list.length, MAX_PENDING_ENTRIES, MAX_PENDING_TOTAL_MASKS - totalPendingMasks);
      for (let i = 0; i < count; i++) {
        const frame = f0 + i;
        if (frame >= f && frame <= MAX_FRAME && (after === undefined || frame <= after) && !store.has(frame)) {
          store.set(frame, list[i] & 0xFFFF);
          totalPendingMasks++;
        }
      }
    }
    for (let port = 0; port < this.ports; port++) {
      if (port === this.local) {
        if (this.known[port] < f - 1) {
          this.known[port] = f - 1;
        }
        // this player's own inputs the others already have (a restore after a reload): scheduled, never changed
        const store = this.masks[port];
        let known = this.known[port];
        while (store.has(known + 1)) {
          known++;
        }
        if (known > this.known[port]) {
          this.known[port] = known;
          this.last[port] = store.get(known);
        }
        continue;
      }
      // known again from the state on, as far as there's no gap
      this.known[port] = f - 1;
      this.last[port] = this.masks[port].get(f - 1) ?? 0;
      this.advance(port);
    }
    this.waitingState = false;
    this.resyncing = false;
    this.stats.resyncs++;
    if (this.local !== null) {
      let caught = 0;
      while (this.frame < was && !this.mustWait() && caught < MAX_SYNC_CATCHUP_FRAMES) {
        this.run(false);
        caught++;
      }
    }
  }

  // ---- each frame ----

  // one 60th of a second: `mask` is the local player's buttons now. Returns how many frames ran with video and audio
  tick(mask = 0) {
    this.ticks++;
    if (this.waitingState) {
      this.askState();
      this.stalled = true;
      this.waiting = [];
      return {ran: 0};
    }
    this.rollBack();
    this.fillClosed();
    this.confirm();
    if (this.local === null) {
      return this.watch();
    }
    if (this.ticks % DELAY_EVERY === 0) {
      this.adaptDelay();
    }
    this.schedule(mask);
    let runs = 1;
    this.waiting = this.waitingFor();
    this.stalled = this.waiting.length > 0;
    if (this.stalled) {
      runs = 0;
    } else {
      const {ahead, behind} = this.timing();
      const far = this.knownUntil() - this.frame;
      if (far > RESTORE_PAST) {
        runs = Math.min(far, RESTORE_FAST);
        this.stats.caughtUp += runs - 1;
      } else if (ahead > SYNC_AHEAD && this.ticks % SYNC_SKIP === 0) {
        runs = 0;
        this.stats.skipped++;
      } else if (behind > CATCH_UP_BEHIND && this.ticks % CATCH_UP_EVERY === 0) {
        runs = 2;
        this.stats.caughtUp++;
      }
    }
    let ran = 0;
    for (let i = 0; i < runs && !this.mustWait(); i++) {
      // a fast catch-up shows only its last frame
      this.run(runs <= 2 || i === runs - 1);
      ran++;
    }
    if (this.ticks % SEND_EVERY === 0) {
      this.sendBatch();
    }
    return {ran};
  }

  status() {
    let ping = null;
    for (const port of this.openRemotePorts()) {
      if (this.rtt[port] !== null) {
        ping = Math.max(ping ?? 0, this.rtt[port]);
      }
    }
    return {
      frame: this.frame,
      confirmed: this.confirmedUntil() - 1,
      stalled: this.stalled,
      waiting: [...this.waiting],
      ping: (ping === null) ? null : Math.round(ping),
      desyncs: this.desyncs,
    };
  }

  // ---- inside ----

  // the ports still played by someone else
  openRemotePorts() {
    const open = [];
    for (let port = 0; port < this.ports; port++) {
      if (port !== this.local && !this.closed.has(port)) {
        open.push(port);
      }
    }
    return open;
  }

  // the first frame some port's input isn't known for (every port's, closed ones up to their last frame)
  knownUntil() {
    let until = Infinity;
    for (let port = 0; port < this.ports; port++) {
      const after = this.closed.get(port);
      if (after !== undefined && this.known[port] >= after) {
        continue;
      }
      until = Math.min(until, this.known[port] + 1);
    }
    return until;
  }

  // the first frame not confirmed yet: everything before it ran with real inputs only
  confirmedUntil() {
    return Math.min(this.knownUntil(), this.frame);
  }

  maskAt(port, frame) {
    if (port >= this.ports) {
      return 0;
    }
    const after = this.closed.get(port);
    if (after !== undefined && frame > after) {
      return 0;
    }
    if (frame <= this.known[port]) {
      return this.masks[port].get(frame) ?? 0;
    }
    return this.last[port];
  }

  // a port's known frames grew: the first frame already run with a wrong guess for it is where to go back to
  advance(port) {
    const store = this.masks[port];
    const before = this.known[port];
    let known = before;
    while (store.has(known + 1)) {
      known++;
    }
    if (known === before) {
      return;
    }
    this.known[port] = known;
    this.last[port] = store.get(known);
    for (let frame = before + 1; frame <= known && frame < this.frame; frame++) {
      const used = this.used.get(frame);
      if (used && used[port] !== store.get(frame)) {
        this.rollbackFrom = Math.min(this.rollbackFrom, frame);
        break;
      }
    }
  }

  acked(port, frame) {
    if (frame <= this.acks[port]) {
      return;
    }
    this.acks[port] = frame;
    const sent = this.sentAt.get(frame);
    if (sent !== undefined) {
      // the other side answers with its next batch, on average half a batch later
      const sample = Math.max(0, this.now() - sent - SEND_EVERY / 2 * this.frameMs);
      const rtt = this.rtt[port];
      this.rtt[port] = (rtt === null) ? sample : rtt + (sample - rtt) * AVERAGE;
    }
  }

  // ports this player can't run past: open, and more than WINDOW frames behind
  waitingFor() {
    const waiting = [];
    for (const port of this.openRemotePorts()) {
      if (this.frame - this.known[port] > WINDOW) {
        waiting.push(port);
      }
    }
    return waiting;
  }

  mustWait() {
    for (const port of this.openRemotePorts()) {
      if (this.frame - this.known[port] > WINDOW) {
        return true;
      }
    }
    return false;
  }

  // the buttons for frame + delay. A grown delay repeats the last mask over the frames it skips; a shrunk one keeps
  // what was already scheduled (and this tick's buttons wait for the next free frame)
  schedule(mask) {
    const local = this.local;
    const target = this.frame + this.delay;
    let newest = this.known[local];
    const store = this.masks[local];
    while (newest < target) {
      newest++;
      const value = (newest === target) ? (mask & 0xFFFF) : this.last[local];
      store.set(newest, value);
      this.last[local] = value;
    }
    this.known[local] = newest;
  }

  // one frame at the head (or re-simulated, without video and audio)
  run(output) {
    const frame = this.frame;
    const used = new Uint16Array(PORTS_MAX);
    for (let port = 0; port < PORTS_MAX; port++) {
      used[port] = this.maskAt(port, frame);
      this.core.setInput(port, used[port]);
    }
    if (this.local !== null) {
      this.states.set(frame, this.core.saveState());
      this.used.set(frame, used);
    } else if (frame === this.nextHash) {
      // a watcher runs confirmed frames only, so the state it's at is the confirmed one
      this.ownHash(frame, this.core.saveState());
    }
    this.core.runFrame(output, output);
    this.frame++;
    if (output) {
      this.out.onFrame();
    }
  }

  rollBack() {
    const from = this.rollbackFrom;
    this.rollbackFrom = Infinity;
    if (from >= this.frame) {
      return;
    }
    const state = this.states.get(from);
    if (!state) {
      // can't happen (states are kept from the first unconfirmed frame on); the desync check will see it
      return;
    }
    this.core.loadState(state);
    const end = this.frame;
    this.frame = from;
    while (this.frame < end) {
      this.run(false);
    }
    this.stats.rollbacks++;
    this.stats.resimulated += end - from;
  }

  // closed ports whose last inputs never came: guessed for good
  fillClosed() {
    for (const [ port, after ] of this.closed) {
      if (port === this.local || this.known[port] >= after) {
        continue;
      }
      let ahead = this.frame;
      if (this.local === null) {
        ahead = -1;
        for (let other = 0; other < this.ports; other++) {
          if (other !== port) {
            ahead = Math.max(ahead, this.known[other]);
          }
        }
      }
      if (ahead - this.known[port] > CLOSED_FILL) {
        const store = this.masks[port];
        const limit = Math.min(after, this.known[port] + MAX_CLOSED_FILL_BATCH);
        for (let frame = this.known[port] + 1; frame <= limit; frame++) {
          if (!store.has(frame)) {
            store.set(frame, this.last[port]);
          }
        }
        this.advance(port);
      }
    }
  }

  // hashes of newly confirmed states, answers to state requests, and forgetting what can't be needed any more
  confirm() {
    const until = this.confirmedUntil();
    if (this.local !== null) {
      while (this.nextHash <= until) {
        const state = this.states.get(this.nextHash);
        if (!state) {
          if (this.nextHash >= this.frame) {
            // not run yet
            break;
          }
          this.nextHash += HASH_EVERY;
          continue;
        }
        this.ownHash(this.nextHash, state);
      }
      while (this.nextCheckpoint <= until) {
        const frame = this.nextCheckpoint;
        const state = this.states.get(frame) ?? ((frame === this.frame) ? this.core.saveState() : null);
        if (!state && frame >= this.frame) {
          break;
        }
        // only the host's count; a state already let go of (it confirmed far past it at once) is skipped
        if (state && this.isHost && !this.closed.has(this.local)) {
          this.out.checkpoint({f: frame, data: state.slice()});
        }
        this.nextCheckpoint = frame + CHECKPOINT_EVERY;
      }
    }
    if (this.wanted.length > 0) {
      this.wanted = this.wanted.filter((to) => !this.answerState(to, until));
    }
    this.forget(until);
  }

  ownHash(frame, state) {
    const hash = this.hash(state);
    this.hashes.set(frame, hash);
    if (this.local !== null && !this.closed.has(this.local)) {
      this.hashQueue.push({f: frame, h: hash});
    }
    this.nextHash = frame + HASH_EVERY;
    this.compare(frame);
  }

  // our hash against the host's for the same frame: a different one means this game drifted, ask for the host's state
  compare(frame) {
    if (this.isHost || this.host === null) {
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
    // the host has nobody to ask (a host that came back restores from the api's checkpoint)
    if (this.isHost) {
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

  // the newest confirmed state and every input known after it. False when there's none to send yet
  answerState(to, until) {
    let f;
    let data;
    if (this.local === null) {
      f = this.frame;
      data = this.core.saveState();
    } else {
      f = until;
      data = this.states.get(f) ?? ((f === this.frame) ? this.core.saveState() : null);
    }
    if (!data) {
      return false;
    }
    const pending = [];
    for (let port = 0; port < this.ports; port++) {
      let end = this.known[port];
      const after = this.closed.get(port);
      if (after !== undefined) {
        end = Math.min(end, after);
      }
      if (end < f) {
        continue;
      }
      const list = [];
      for (let frame = f; frame <= end && list.length < PENDING_MAX; frame++) {
        list.push(this.masks[port].get(frame) ?? 0);
      }
      pending.push([port, f, list]);
    }
    this.out.stateOut({to, f, data: data.slice(), pending});
    return true;
  }

  forget(until) {
    const floor = (this.local === null) ? this.frame : until;
    for (const map of [this.states, this.used]) {
      for (const frame of map.keys()) {
        if (frame < floor) {
          map.delete(frame);
        }
      }
    }
    for (let port = 0; port < this.ports; port++) {
      let keep = floor - 1 - KEEP_REMOTE;
      if (port === this.local) {
        // the others may still need ours again
        let lowest = Infinity;
        for (const other of this.openRemotePorts()) {
          lowest = Math.min(lowest, this.acks[other]);
        }
        keep = Math.max(Math.min(floor - 1, lowest), this.known[port] - KEEP_LOCAL);
      }
      const store = this.masks[port];
      if (store.size > 0 && store.keys().next().value < keep) {
        for (const frame of [...store.keys()]) {
          if (frame < keep) {
            store.delete(frame);
          }
        }
      }
    }
    if (this.local !== null && this.sentAt.size > 0) {
      const oldest = this.masks[this.local].keys().next().value ?? Infinity;
      for (const frame of this.sentAt.keys()) {
        if (frame >= oldest) {
          break;
        }
        this.sentAt.delete(frame);
      }
    }
    for (const map of [this.hashes, this.hostHashes]) {
      while (map.size > 8) {
        map.delete(map.keys().next().value);
      }
    }
  }

  // the input delay follows the slowest open port's round trip: half of it in frames, 2..6, a frame at a time
  adaptDelay() {
    let rtt = null;
    for (const port of this.openRemotePorts()) {
      if (this.rtt[port] !== null) {
        rtt = Math.max(rtt ?? 0, this.rtt[port]);
      }
    }
    if (rtt === null) {
      return;
    }
    const target = clamp(Math.ceil(rtt / 2 / this.frameMs), DELAY_MIN, DELAY_MAX);
    this.delay += Math.sign(target - this.delay);
  }

  // how far ahead of the slowest open port (most) and behind all of them (least) this player runs, on average
  timing() {
    let ahead = -Infinity;
    let behind = Infinity;
    for (const port of this.openRemotePorts()) {
      const advantage = this.advantage[port];
      if (advantage === null) {
        continue;
      }
      ahead = Math.max(ahead, advantage);
      behind = Math.min(behind, -advantage);
    }
    return {ahead, behind: (behind === Infinity) ? -Infinity : behind};
  }

  sendBatch() {
    const local = this.local;
    if (this.closed.has(local)) {
      return;
    }
    let from = this.sentUntil + 1;
    for (const port of this.openRemotePorts()) {
      from = Math.min(from, this.acks[port] + 1);
    }
    const newest = this.known[local];
    const store = this.masks[local];
    // nothing new: the newest again, so the acks (and a hash) still go out
    from = Math.min(Math.max(from, 0), newest);
    while (!store.has(from) && from < newest) {
      from++;
    }
    const count = Math.min(BATCH_MAX, newest - from + 1);
    const now = this.now();
    const inputs = [];
    for (let frame = from; frame < from + count; frame++) {
      inputs.push(store.get(frame) ?? 0);
      if (!this.sentAt.has(frame)) {
        this.sentAt.set(frame, now);
      }
    }
    this.sentUntil = Math.max(this.sentUntil, from + count - 1);
    const ack = {};
    for (let port = 0; port < this.ports; port++) {
      if (port !== local && this.known[port] >= 0) {
        ack[port] = this.known[port];
      }
    }
    const batch = {f: from, inputs, ack};
    const hash = this.hashQueue.shift();
    if (hash) {
      batch.hash = hash;
    }
    this.out.send(batch);
  }

  // a watcher: confirmed frames only, a few behind the newest known, faster when it falls behind
  watch() {
    const available = this.knownUntil() - this.frame;
    let runs = 0;
    if (available > WATCH_FAST) {
      runs = Math.min(available - WATCH_LAG, WATCH_FAST);
    } else if (available > WATCH_LAG * 2) {
      runs = 2;
    } else if (available > 0 && (available >= WATCH_LAG || this.idleTicks === 0)) {
      runs = 1;
    }
    for (let i = 0; i < runs; i++) {
      this.run(i === runs - 1);
    }
    this.idleTicks = (runs > 0) ? 0 : this.idleTicks + 1;
    this.stalled = this.idleTicks >= WATCH_STALLED;
    this.waiting = [];
    if (this.stalled) {
      for (let port = 0; port < this.ports; port++) {
        const after = this.closed.get(port);
        if (this.known[port] < this.frame && (after === undefined || this.known[port] < after)) {
          this.waiting.push(port);
        }
      }
      // a gap the players will never fill (they resend from the players' acks, not ours): ask the host
      if (this.idleTicks % WATCH_STALLED === 0 && this.hasGap()) {
        this.askState();
      }
    }
    return {ran: runs};
  }

  hasGap() {
    for (let port = 0; port < this.ports; port++) {
      for (const frame of this.masks[port].keys()) {
        if (frame > this.known[port] + 1) {
          return true;
        }
      }
    }
    return false;
  }
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}
