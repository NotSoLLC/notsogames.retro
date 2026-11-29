// The frontend half of libretro for one core, built into the same wasm module. It exposes exactly what the player and
// netplay need: load a game, set each port's buttons, run one frame (with or without video/audio, re-simulated frames
// skip both), the frame as RGBA, the frame's audio, and save states. Nothing here reads files: the game's bytes come
// from the page, and the core is told the system and save directories are empty, so it never finds a BIOS.

#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <emscripten/emscripten.h>

#include "libretro.h"

#define NR_PORTS 4
// the buttons a core gets: only the console's own (B, Select, Start, the d-pad, A, L, R). Cores map the rest to
// frontend extras with state outside the save state (mGBA's turbo counter for X/Y/L2/R2 and its light sensor on L3/R3,
// FCEUmm's turbo A/B), which makes a rolled-back game drift from one that never rolled back. A core for a console with
// X/Y (SNES, Supafaust) builds with its own -DNR_BUTTONS=0x0FFFu
#ifndef NR_BUTTONS
#define NR_BUTTONS 0x0DFDu
#endif
// the biggest audio a frame makes, in stereo frames: 48 kHz at 50 fps is 960, cores sometimes send a little more
#define NR_AUDIO_CAP 8192

static enum retro_pixel_format pixel_format = RETRO_PIXEL_FORMAT_0RGB1555;
static uint32_t *frame_rgba = NULL;
static size_t frame_cap = 0;
static unsigned frame_width = 0;
static unsigned frame_height = 0;

static int16_t audio_buffer[NR_AUDIO_CAP * 2];
static size_t audio_frames = 0;

static uint32_t input_mask[NR_PORTS];
static bool output_video = true;
static bool output_audio = true;

static uint8_t *game_data = NULL;
static char *game_path = NULL;
static bool game_loaded = false;
// the game as GET_GAME_INFO_EXT describes it: some cores (FCEUmm) take the bytes only from here and otherwise open
// the path as a file, which doesn't exist
static struct retro_game_info_ext game_info_ext;
static char game_ext[16];
static struct retro_system_info system_info;
static struct retro_system_av_info av_info;

// fixed core options: everyone in a room must run the same settings, and the defaults that matter for determinism
// (real-time clocks, BIOS lookups) are set here rather than left to each core
struct nr_option { const char *key; const char *value; };
static const struct nr_option options[] = {
  {"mgba_use_bios", "OFF"},
  {"mgba_skip_bios", "ON"},
  {"mgba_frameskip", "0"},
  {"mgba_sgb_borders", "OFF"},
  {"mgba_idle_optimization", "Remove Known"},
  // Game Boy / Color: the model the cartridge asks for (a Color game on a Color, the rest on the original or a Super
  // Game Boy), grey shades for the original's games, no palettes borrowed from the Color's boot ROM
  {"mgba_gb_model", "Autodetect"},
  {"mgba_gb_colors", "Grayscale"},
  {"mgba_gb_colors_preset", "0"},
  // Supafaust (SNES): one thread (wasm here has none, see the Dockerfile's patch), no run-ahead (a hidden second
  // emulation step outside what netplay rolls back), no thread affinity calls, a fixed 48 kHz for the page's audio
  {"supafaust_renderer", "st"},
  {"supafaust_run_ahead", "disabled"},
  {"supafaust_thread_affinity_emu", "0x0"},
  {"supafaust_thread_affinity_ppu", "0x0"},
  {"supafaust_audio_rate", "48000"},
  {"supafaust_pixel_format", "rgb565"},
  {"supafaust_correct_aspect", "enabled"},
  {"supafaust_h_filter", "phr256blend_auto512"},
  {"supafaust_deinterlacer", "bob_offset"},
  {"supafaust_region", "auto"},
  {"supafaust_frame_begin_vblank", "enabled"},
  {"supafaust_multitap", "disabled"},
  {"supafaust_cx4_clock_rate", "100"},
  {"supafaust_superfx_clock_rate", "100"},
  {"supafaust_superfx_icache", "disabled"},
  {"supafaust_slstart", "0"},
  {"supafaust_slend", "223"},
  {"supafaust_slstartp", "0"},
  {"supafaust_slendp", "238"},
  {"fceumm_region", "Auto"},
  {"fceumm_sndquality", "Low"},
  {"fceumm_overscan_h", "disabled"},
  {"fceumm_overscan_v", "enabled"},
  {NULL, NULL},
};

static const char *option_value(const char *key) {
  for (const struct nr_option *option = options; option->key != NULL; option++) {
    if (strcmp(option->key, key) == 0) {
      return option->value;
    }
  }
  return NULL;
}

static void log_message(enum retro_log_level level, const char *format, ...) {
  if (level < RETRO_LOG_WARN) {
    return;
  }
  va_list args;
  va_start(args, format);
  vfprintf(stderr, format, args);
  va_end(args);
}

static bool environment(unsigned cmd, void *data) {
  switch (cmd) {
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT: {
      enum retro_pixel_format format = *(const enum retro_pixel_format *)data;
      if (format == RETRO_PIXEL_FORMAT_XRGB8888 || format == RETRO_PIXEL_FORMAT_RGB565 || format == RETRO_PIXEL_FORMAT_0RGB1555) {
        pixel_format = format;
        return true;
      }
      return false;
    }
    case RETRO_ENVIRONMENT_GET_CAN_DUPE:
      *(bool *)data = true;
      return true;
    case RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY:
    case RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY:
      // an empty directory in the module's memory filesystem: no BIOS is ever found
      *(const char **)data = "/empty";
      return true;
    case RETRO_ENVIRONMENT_GET_VARIABLE: {
      struct retro_variable *variable = (struct retro_variable *)data;
      variable->value = option_value(variable->key);
      return variable->value != NULL;
    }
    case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
      *(bool *)data = false;
      return true;
    case RETRO_ENVIRONMENT_GET_LOG_INTERFACE:
      ((struct retro_log_callback *)data)->log = log_message;
      return true;
    case RETRO_ENVIRONMENT_GET_CORE_OPTIONS_VERSION:
      // the oldest interface: cores then announce options with SET_VARIABLES and read them with GET_VARIABLE
      *(unsigned *)data = 0;
      return true;
    case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
      return true;
    case RETRO_ENVIRONMENT_GET_GAME_INFO_EXT:
      if (game_data == NULL) {
        return false;
      }
      *(const struct retro_game_info_ext **)data = &game_info_ext;
      return true;
    case RETRO_ENVIRONMENT_GET_LANGUAGE:
      *(unsigned *)data = RETRO_LANGUAGE_ENGLISH;
      return true;
    case RETRO_ENVIRONMENT_SET_VARIABLES:
    case RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS:
    case RETRO_ENVIRONMENT_SET_CONTROLLER_INFO:
    case RETRO_ENVIRONMENT_SET_SUPPORT_NO_GAME:
    case RETRO_ENVIRONMENT_SET_PERFORMANCE_LEVEL:
    case RETRO_ENVIRONMENT_SET_MEMORY_MAPS:
    case RETRO_ENVIRONMENT_SET_SUBSYSTEM_INFO:
    case RETRO_ENVIRONMENT_SET_SERIALIZATION_QUIRKS:
    case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_DISPLAY:
    case RETRO_ENVIRONMENT_SET_GEOMETRY:
      return true;
    default:
      return false;
  }
}

static void video_refresh(const void *data, unsigned width, unsigned height, size_t pitch) {
  // NULL is a repeated frame (GET_CAN_DUPE): the last one stays
  if (data == NULL || !output_video) {
    return;
  }
  size_t needed = (size_t)width * height;
  if (needed > frame_cap) {
    uint32_t *grown = (uint32_t *)realloc(frame_rgba, needed * sizeof(uint32_t));
    if (grown == NULL) {
      return;
    }
    frame_rgba = grown;
    frame_cap = needed;
  }
  frame_width = width;
  frame_height = height;
  const uint8_t *rows = (const uint8_t *)data;
  uint32_t *out = frame_rgba;
  for (unsigned y = 0; y < height; y++) {
    const uint8_t *row = rows + (size_t)y * pitch;
    if (pixel_format == RETRO_PIXEL_FORMAT_XRGB8888) {
      const uint32_t *pixels = (const uint32_t *)row;
      for (unsigned x = 0; x < width; x++) {
        uint32_t p = pixels[x];
        *out++ = 0xFF000000u | ((p & 0xFFu) << 16) | (p & 0xFF00u) | ((p >> 16) & 0xFFu);
      }
    } else {
      const uint16_t *pixels = (const uint16_t *)row;
      for (unsigned x = 0; x < width; x++) {
        uint16_t p = pixels[x];
        uint32_t r, g, b;
        if (pixel_format == RETRO_PIXEL_FORMAT_RGB565) {
          r = (p >> 11) & 0x1F; g = (p >> 5) & 0x3F; b = p & 0x1F;
          r = (r << 3) | (r >> 2); g = (g << 2) | (g >> 4); b = (b << 3) | (b >> 2);
        } else {
          r = (p >> 10) & 0x1F; g = (p >> 5) & 0x1F; b = p & 0x1F;
          r = (r << 3) | (r >> 2); g = (g << 3) | (g >> 2); b = (b << 3) | (b >> 2);
        }
        *out++ = 0xFF000000u | (b << 16) | (g << 8) | r;
      }
    }
  }
}

static void audio_sample(int16_t left, int16_t right) {
  if (!output_audio || audio_frames >= NR_AUDIO_CAP) {
    return;
  }
  audio_buffer[audio_frames * 2] = left;
  audio_buffer[audio_frames * 2 + 1] = right;
  audio_frames++;
}

static size_t audio_sample_batch(const int16_t *data, size_t frames) {
  if (output_audio) {
    size_t room = NR_AUDIO_CAP - audio_frames;
    size_t taken = frames < room ? frames : room;
    memcpy(audio_buffer + audio_frames * 2, data, taken * 2 * sizeof(int16_t));
    audio_frames += taken;
  }
  return frames;
}

static void input_poll(void) {
}

static int16_t input_state(unsigned port, unsigned device, unsigned index, unsigned id) {
  (void)index;
  if (port >= NR_PORTS || (device & RETRO_DEVICE_MASK) != RETRO_DEVICE_JOYPAD) {
    return 0;
  }
  if (id == RETRO_DEVICE_ID_JOYPAD_MASK) {
    return (int16_t)(input_mask[port] & 0xFFFF);
  }
  return (input_mask[port] >> id) & 1;
}

EMSCRIPTEN_KEEPALIVE int nr_init(void) {
  retro_set_environment(environment);
  retro_set_video_refresh(video_refresh);
  retro_set_audio_sample(audio_sample);
  retro_set_audio_sample_batch(audio_sample_batch);
  retro_set_input_poll(input_poll);
  retro_set_input_state(input_state);
  retro_init();
  retro_get_system_info(&system_info);
  return (int)retro_api_version();
}

// `data` is the page's malloc'd copy of the game, owned here from now on. `path` only carries the extension (some
// cores pick a mode from it), nothing is read from it
EMSCRIPTEN_KEEPALIVE int nr_load(uint8_t *data, size_t size, char *path) {
  if (game_loaded) {
    retro_unload_game();
    game_loaded = false;
  }
  free(game_data);
  free(game_path);
  game_data = data;
  game_path = path;
  const char *dot = strrchr(path, '.');
  snprintf(game_ext, sizeof(game_ext), "%s", dot != NULL ? dot + 1 : "");
  memset(&game_info_ext, 0, sizeof(game_info_ext));
  game_info_ext.full_path = path;
  game_info_ext.dir = "/";
  game_info_ext.name = "game";
  game_info_ext.ext = game_ext;
  game_info_ext.data = data;
  game_info_ext.size = size;
  game_info_ext.file_in_archive = false;
  // the shim keeps the bytes until the next load, so cores may keep pointing at them
  game_info_ext.persistent_data = true;
  struct retro_game_info info = {path, data, size, NULL};
  if (!retro_load_game(&info)) {
    return 0;
  }
  game_loaded = true;
  retro_get_system_av_info(&av_info);
  for (unsigned port = 0; port < NR_PORTS; port++) {
    input_mask[port] = 0;
  }
  retro_set_controller_port_device(0, RETRO_DEVICE_JOYPAD);
  retro_set_controller_port_device(1, RETRO_DEVICE_JOYPAD);
  // FCEUmm reads players 3 and 4 only once their ports are set (it starts them as "none"). JOYPAD is its "auto": a
  // game in its Four Score or Famicom 4-player list gets them, any other keeps the plain two-pad reads (a Four Score
  // changes what a game sees past the 8th read). Port 4, the Famicom expansion, last: it turns the Four Score back off
  // when the game uses the Famicom adapter instead. Other cores keep their two ports (Supafaust's multitap is off)
  if (strcmp(system_info.library_name, "FCEUmm") == 0) {
    retro_set_controller_port_device(2, RETRO_DEVICE_JOYPAD);
    retro_set_controller_port_device(3, RETRO_DEVICE_JOYPAD);
    retro_set_controller_port_device(4, RETRO_DEVICE_JOYPAD);
  }
  return 1;
}

EMSCRIPTEN_KEEPALIVE const char *nr_core_name(void) { return system_info.library_name; }
EMSCRIPTEN_KEEPALIVE const char *nr_core_version(void) { return system_info.library_version; }
EMSCRIPTEN_KEEPALIVE double nr_fps(void) { return av_info.timing.fps; }
EMSCRIPTEN_KEEPALIVE double nr_sample_rate(void) { return av_info.timing.sample_rate; }
EMSCRIPTEN_KEEPALIVE double nr_aspect(void) {
  float aspect = av_info.geometry.aspect_ratio;
  if (aspect <= 0 && av_info.geometry.base_height > 0) {
    return (double)av_info.geometry.base_width / av_info.geometry.base_height;
  }
  return aspect;
}

EMSCRIPTEN_KEEPALIVE void nr_set_input(unsigned port, uint32_t mask) {
  if (port < NR_PORTS) {
    input_mask[port] = mask & NR_BUTTONS;
  }
}

EMSCRIPTEN_KEEPALIVE void nr_set_output(int video, int audio) {
  output_video = video != 0;
  output_audio = audio != 0;
}

#ifdef NR_CANONICAL_LOAD
// mGBA ends its next frame a few cycles off after a state load compared with a run that never loaded one (the state
// itself is equal; found 2026-11-27, test/netplay.mjs). Supafaust is the same the other way: saving a state changes
// how the following frames run (2026-11-28: one extra save diverged by frame 59). A rolled-back game would drift from
// the others, so with this every frame starts from a freshly saved and loaded state and every frame takes the same path,
// saved or not. ~0.1 ms a frame for a 516 KB GBA state, ~0.03 ms for Supafaust's 262 KB
static uint8_t *canonical_state = NULL;
static size_t canonical_size = 0;

static void canonical_load(void) {
  size_t size = retro_serialize_size();
  if (size == 0) {
    return;
  }
  if (size != canonical_size) {
    uint8_t *grown = (uint8_t *)realloc(canonical_state, size);
    if (grown == NULL) {
      return;
    }
    canonical_state = grown;
    canonical_size = size;
  }
  if (retro_serialize(canonical_state, canonical_size)) {
    retro_unserialize(canonical_state, canonical_size);
  }
}
#endif

EMSCRIPTEN_KEEPALIVE void nr_run(void) {
  audio_frames = 0;
#ifdef NR_CANONICAL_LOAD
  canonical_load();
#endif
  retro_run();
}

EMSCRIPTEN_KEEPALIVE void nr_reset(void) { retro_reset(); }

EMSCRIPTEN_KEEPALIVE uint32_t *nr_video_ptr(void) { return frame_rgba; }
EMSCRIPTEN_KEEPALIVE unsigned nr_video_width(void) { return frame_width; }
EMSCRIPTEN_KEEPALIVE unsigned nr_video_height(void) { return frame_height; }
EMSCRIPTEN_KEEPALIVE int16_t *nr_audio_ptr(void) { return audio_buffer; }
EMSCRIPTEN_KEEPALIVE size_t nr_audio_frames(void) { return audio_frames; }

EMSCRIPTEN_KEEPALIVE size_t nr_state_size(void) { return retro_serialize_size(); }
EMSCRIPTEN_KEEPALIVE int nr_state_save(void *buffer, size_t size) { return retro_serialize(buffer, size) ? 1 : 0; }
EMSCRIPTEN_KEEPALIVE int nr_state_load(const void *buffer, size_t size) { return retro_unserialize(buffer, size) ? 1 : 0; }

// battery saves (SRAM), the only part of a game's memory a player keeps between sessions
EMSCRIPTEN_KEEPALIVE void *nr_save_ram_ptr(void) { return retro_get_memory_data(RETRO_MEMORY_SAVE_RAM); }
EMSCRIPTEN_KEEPALIVE size_t nr_save_ram_size(void) { return retro_get_memory_size(RETRO_MEMORY_SAVE_RAM); }
