#!/bin/sh
# link.sh <name> <core archive> [extra C sources...]: one core + the shim into /out/<name>.mjs + /out/<name>.wasm.
# A core built with STATIC_LINKING leaves out the libretro-common helpers RetroArch would provide, those come in as
# extra sources from the core's own copy of libretro-common
set -eu
name="$1"
archive="$2"
shift 2
# libretro's emscripten builds are static archives named .bc
cp "$archive" "/tmp/$name.a"
include="$(dirname "$(find "/src/$name" -name libretro.h -path '*libretro-common/include/*' | head -1)")"
if [ "$include" = "." ]; then
  include="$(dirname "$(find /src -name libretro.h -path '*libretro-common/include/*' | head -1)")"
fi
exports="_malloc,_free,_nr_init,_nr_load,_nr_core_name,_nr_core_version,_nr_fps,_nr_sample_rate,_nr_aspect"
exports="$exports,_nr_set_input,_nr_set_output,_nr_run,_nr_reset,_nr_video_ptr,_nr_video_width,_nr_video_height"
exports="$exports,_nr_audio_ptr,_nr_audio_frames,_nr_state_size,_nr_state_save,_nr_state_load,_nr_save_ram_ptr,_nr_save_ram_size"
# NR_CFLAGS: the shim's per-core switches (-DNR_CANONICAL_LOAD, -DNR_BUTTONS=...). The shim is compiled on its own
# with emcc (so it stays C and its exports keep their names), the extra sources too; NR_LINKER=em++ links a C++ core
# (brings in libc++)
objects="/tmp/$name-shim.o"
emcc -O3 ${NR_CFLAGS:-} -c /shim/shim.c -I"$include" -o "/tmp/$name-shim.o"
for source in "$@"; do
  object="/tmp/$name-$(basename "$source" .c).o"
  emcc -O3 -c "$source" -I"$include" -o "$object"
  objects="$objects $object"
done
# shellcheck disable=SC2086 # the object paths have no spaces
${NR_LINKER:-emcc} -O3 $objects "/tmp/$name.a" -o "/out/$name.mjs" \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createCore -sENVIRONMENT=web,node \
  -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=1048576 \
  -sEXPORTED_FUNCTIONS="$exports" \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP16,HEAPU32,UTF8ToString,stringToNewUTF8
ls -la "/out/$name.mjs" "/out/$name.wasm"
