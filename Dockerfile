# syntax=docker/dockerfile:1
# Builds the cores (each libretro core + shim/shim.c as one wasm module) and the probe's own test games into dist/:
#   ./build.sh
ARG EMSDK_VERSION=6.0.13

FROM debian:bookworm-slim AS roms
RUN apt-get update \
  && apt-get install -y --no-install-recommends cc65 gcc-arm-none-eabi binutils-arm-none-eabi libnewlib-arm-none-eabi python3 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /roms
COPY roms/ ./
RUN ca65 nes/probe.s -o nes/probe.o && ld65 -C nes/nrom.cfg nes/probe.o -o probe.nes
RUN arm-none-eabi-gcc -mcpu=arm7tdmi -marm -O2 -ffreestanding -nostdlib -nostartfiles -fno-pic -T gba/gba.ld \
    gba/crt0.s gba/main.c -o probe.elf \
  && arm-none-eabi-objcopy -O binary probe.elf probe.gba \
  && python3 gba/fix_header.py probe.gba

FROM emscripten/emsdk:${EMSDK_VERSION} AS cores
# pinned by commit (never a branch or tag), see README for the licences
ARG FCEUMM_COMMIT=fb919fb6fa881aaa6279b765d480220579e5c606
ARG MGBA_COMMIT=7a12d6d4b9acb14c0ae62c9166b6a2f3d08007f6
WORKDIR /src
RUN git init -q fceumm && cd fceumm \
  && git remote add origin https://github.com/libretro/libretro-fceumm \
  && git fetch -q --depth 1 origin ${FCEUMM_COMMIT} && git checkout -q FETCH_HEAD
RUN git init -q mgba && cd mgba \
  && git remote add origin https://github.com/libretro/mgba \
  && git fetch -q --depth 1 origin ${MGBA_COMMIT} && git checkout -q FETCH_HEAD
RUN cd fceumm && emmake make -f Makefile.libretro platform=emscripten -j"$(nproc)" >/tmp/fceumm.log 2>&1 || (tail -40 /tmp/fceumm.log; exit 1)
# mGBA's libretro core builds with its own CMake (no Makefile.libretro), static, every optional dependency off
RUN cd mgba && emcmake cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_LIBRETRO=ON -DLIBRETRO_STATIC=ON -DBUILD_QT=OFF -DBUILD_SDL=OFF -DBUILD_SHARED=OFF -DBUILD_STATIC=OFF \
    -DBUILD_GL=OFF -DBUILD_GLES2=OFF -DBUILD_GLES3=OFF -DBUILD_LTO=OFF \
    -DUSE_FFMPEG=OFF -DUSE_ZLIB=OFF -DUSE_PNG=OFF -DUSE_LIBZIP=OFF -DUSE_MINIZIP=OFF -DUSE_SQLITE3=OFF -DUSE_ELF=OFF \
    -DUSE_LUA=OFF -DUSE_JSON_C=OFF -DUSE_FREETYPE=OFF -DUSE_LZMA=OFF -DUSE_DISCORD_RPC=OFF -DENABLE_SCRIPTING=OFF \
    -DUSE_EPOXY=OFF -DUSE_DEBUGGERS=OFF -DUSE_GDB_STUB=OFF >/tmp/mgba.log 2>&1 \
  && cmake --build build --target mgba_libretro -j"$(nproc)" >>/tmp/mgba.log 2>&1 || (tail -40 /tmp/mgba.log; exit 1)
COPY shim/ /shim/
COPY link.sh /link.sh
RUN mkdir -p /out \
  && common=/src/fceumm/src/drivers/libretro/libretro-common \
  && sh /link.sh fceumm /src/fceumm/fceumm_libretro_emscripten.bc \
    $common/compat/compat_posix_string.c $common/compat/compat_snprintf.c $common/compat/compat_strcasestr.c \
    $common/compat/compat_strl.c $common/compat/fopen_utf8.c $common/encodings/encoding_utf.c \
    $common/file/file_path.c $common/file/file_path_io.c $common/streams/file_stream.c \
    $common/streams/file_stream_transforms.c $common/string/stdstring.c $common/time/rtime.c \
    $common/vfs/vfs_implementation.c \
  && NR_CFLAGS=-DNR_CANONICAL_LOAD sh /link.sh mgba /src/mgba/build/mgba_libretro.bc \
  && cp /src/fceumm/Copying /out/fceumm.LICENSE.txt \
  && cp /src/mgba/LICENSE /out/mgba.LICENSE.txt

FROM scratch AS dist
COPY --from=roms /roms/probe.nes /roms/probe.gba /
COPY --from=cores /out/ /
