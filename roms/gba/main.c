// The probe's GBA test game (ours, MIT): mode 3, one 8-row band redrawn per frame in a colour from the frame
// counter, the keys and a 16-bit LFSR, so the picture scrolls and every input changes the state. No .data or .bss
// (nothing copies them at boot), so everything lives in locals.

#include <stdint.h>

#define REG_DISPCNT (*(volatile uint16_t *)0x04000000)
#define REG_VCOUNT (*(volatile uint16_t *)0x04000006)
#define REG_KEYINPUT (*(volatile uint16_t *)0x04000130)
#define VRAM ((volatile uint16_t *)0x06000000)

#define WIDTH 240
#define HEIGHT 160
#define BAND 8

static inline uint16_t rgb15(uint32_t r, uint32_t g, uint32_t b) {
  return (uint16_t)((r & 31) | ((g & 31) << 5) | ((b & 31) << 10));
}

int main(void) {
  REG_DISPCNT = 0x0403;
  uint32_t frame = 0;
  uint32_t seed = 1;
  for (;;) {
    while (REG_VCOUNT >= HEIGHT) {
    }
    while (REG_VCOUNT < HEIGHT) {
    }
    uint32_t keys = (~REG_KEYINPUT) & 0x3FF;
    seed = (seed >> 1) ^ ((uint32_t)(-(int32_t)(seed & 1)) & 0xB400u);
    uint16_t color = rgb15(frame + keys, (frame >> 2) + (keys >> 5), keys ? 31 - (seed & 7) : (seed & 7));
    uint32_t band = frame % (HEIGHT / BAND);
    volatile uint16_t *row = VRAM + band * BAND * WIDTH;
    for (uint32_t i = 0; i < BAND * WIDTH; i++) {
      row[i] = color;
    }
    frame++;
  }
}
