// One emulator core (a wasm module built by link.sh) behind a small API, the same in the browser and in node. The
// game's bytes are copied into the module and never leave it.

// libretro's joypad bit order
export const BUTTONS = Object.freeze({
  B: 0, Y: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7, A: 8, X: 9, L: 10, R: 11,
});

// which core runs a game, from its first bytes (never its file name). The SNES has no magic number, so it comes after
// the systems that do and before the GBA, whose one fixed byte a SNES game has by chance 1 time in 256
export function detectSystem(bytes) {
  if (bytes.length >= 16 && bytes[0] === 0x4E && bytes[1] === 0x45 && bytes[2] === 0x53 && bytes[3] === 0x1A) {
    return {system: 'nes', core: 'fceumm', extension: 'nes'};
  }
  // the Game Boy header's logo starts at 0x104 with ce ed 66 66; checked by its first bytes only
  if (bytes.length >= 0x150 && bytes[0x104] === 0xCE && bytes[0x105] === 0xED && bytes[0x106] === 0x66 && bytes[0x107] === 0x66) {
    return {system: (bytes[0x143] & 0x80) ? 'gbc' : 'gb', core: 'mgba', extension: (bytes[0x143] & 0x80) ? 'gbc' : 'gb'};
  }
  if (isSnes(bytes)) {
    return {system: 'snes', core: 'supafaust', extension: 'sfc'};
  }
  if (bytes.length >= 0xC0 && bytes[0xB2] === 0x96) {
    return {system: 'gba', core: 'mgba', extension: 'gba'};
  }
  return null;
}

// Supafaust's own header search (snes_faust/cart.cpp): past a 512-byte copier header, a LoROM, HiROM or ExHiROM
// header whose reset vector points into ROM, with sane size bytes, and either a checksum that matches its complement
// or (homebrew often leaves the checksum out) a plausible map mode, chipset and region
const SNES_MAX = 8 * 1024 * 1024;

function isSnes(bytes) {
  const skip = ((bytes.length & 0x7FFF) === 512) ? 512 : 0;
  const size = bytes.length - skip;
  if (size < 0x8000 || size > SNES_MAX) {
    return false;
  }
  const bases = [0x7FC0, 0xFFC0];
  if (size >= 4 * 1024 * 1024 + 0x8000) {
    bases.push(0x407FC0, 0x40FFC0);
  }
  for (const base of bases) {
    const at = skip + base;
    if (at + 0x40 > bytes.length) {
      continue;
    }
    const reset = bytes[at + 0x3C] | (bytes[at + 0x3D] << 8);
    const map = bytes[at + 0x15];
    const chipset = bytes[at + 0x16];
    const romSize = bytes[at + 0x17];
    const ramSize = bytes[at + 0x18];
    const region = bytes[at + 0x19];
    if (reset < 0x8000 || romSize < 0x01 || romSize > 0x0D || ramSize > 0x09) {
      continue;
    }
    const checked = bytes[at + 0x1C] === (bytes[at + 0x1E] ^ 0xFF) && bytes[at + 0x1D] === (bytes[at + 0x1F] ^ 0xFF);
    if (checked || ((map & 0xEE) === 0x20 && (chipset === 0x00 || chipset === 0x02) && region <= 0x14)) {
      return true;
    }
  }
  return false;
}

export async function sha1Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class RetroCore {
  static async load(createCore, options = {}) {
    const module = await createCore(options);
    return new RetroCore(module);
  }

  constructor(module) {
    this.module = module;
    this.apiVersion = module._nr_init();
    this.loaded = false;
  }

  get name() {
    return this.module.UTF8ToString(this.module._nr_core_name());
  }

  get version() {
    return this.module.UTF8ToString(this.module._nr_core_version());
  }

  // `extension` only tells the core the format, nothing is read from a path
  loadGame(bytes, extension) {
    const m = this.module;
    const pointer = m._malloc(bytes.length);
    m.HEAPU8.set(bytes, pointer);
    const path = m.stringToNewUTF8(`/game.${extension}`);
    // the shim owns both from here
    this.loaded = m._nr_load(pointer, bytes.length, path) === 1;
    if (!this.loaded) {
      throw new Error('The core could not load this game');
    }
    this.fps = m._nr_fps();
    this.sampleRate = m._nr_sample_rate();
    this.aspect = m._nr_aspect();
    return this;
  }

  setInput(port, mask) {
    this.module._nr_set_input(port, mask >>> 0);
  }

  // a frame; re-simulated (rollback) frames pass video and audio false, which skips converting either
  runFrame(video = true, audio = true) {
    this.module._nr_set_output(video ? 1 : 0, audio ? 1 : 0);
    this.module._nr_run();
  }

  reset() {
    this.module._nr_reset();
  }

  // the last drawn frame as RGBA, a view into the module's memory (valid until the next call into it)
  frame() {
    const m = this.module;
    const width = m._nr_video_width();
    const height = m._nr_video_height();
    const pointer = m._nr_video_ptr();
    if (!pointer || !width || !height) {
      return null;
    }
    return {width, height, data: new Uint8ClampedArray(m.HEAPU8.buffer, pointer, width * height * 4)};
  }

  // this frame's audio, interleaved stereo, copied out
  audio() {
    const m = this.module;
    const frames = m._nr_audio_frames();
    const pointer = m._nr_audio_ptr();
    return new Int16Array(m.HEAP16.buffer, pointer, frames * 2).slice();
  }

  saveState() {
    const m = this.module;
    const size = m._nr_state_size();
    const pointer = m._malloc(size);
    try {
      if (m._nr_state_save(pointer, size) !== 1) {
        throw new Error('Save state failed');
      }
      return m.HEAPU8.slice(pointer, pointer + size);
    } finally {
      m._free(pointer);
    }
  }

  loadState(state) {
    const m = this.module;
    const pointer = m._malloc(state.length);
    try {
      m.HEAPU8.set(state, pointer);
      if (m._nr_state_load(pointer, state.length) !== 1) {
        throw new Error('Load state failed');
      }
    } finally {
      m._free(pointer);
    }
  }

  saveRam() {
    const m = this.module;
    const size = m._nr_save_ram_size();
    const pointer = m._nr_save_ram_ptr();
    return (size && pointer) ? m.HEAPU8.slice(pointer, pointer + size) : null;
  }

  // a battery save back into the game's memory, right after loadGame (before the first frame). A save of another size
  // fills what fits: a game's save memory has one size, a file from elsewhere may be padded. False without save memory
  loadSaveRam(bytes) {
    const m = this.module;
    const size = m._nr_save_ram_size();
    const pointer = m._nr_save_ram_ptr();
    if (!size || !pointer || !bytes || bytes.length === 0) {
      return false;
    }
    m.HEAPU8.set(bytes.subarray(0, Math.min(size, bytes.length)), pointer);
    return true;
  }
}

// FNV-1a over a save state, the desync check's cheap hash
export function stateHash(bytes) {
  let hash = 0x811C9DC5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
