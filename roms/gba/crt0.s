@ The probe's GBA test game header (ours, MIT). The logo area is left zeroed: mGBA's built-in BIOS doesn't check it,
@ and we never ship anyone else's bitmap. 0xB2 is the fixed 0x96 the player's system detection looks for, and the
@ complement at 0xBD is filled in by fix_header.py after linking.

  .section .text.start, "ax"
  .arm
  .global _start
_start:
  b rom_start
  .fill 156, 1, 0
  .ascii "NSB PROBE\0\0\0"
  .ascii "ZNSB"
  .ascii "00"
  .byte 0x96
  .byte 0
  .byte 0
  .fill 7, 1, 0
  .byte 0
  .byte 0
  .fill 2, 1, 0

rom_start:
  mov r0, #0x12
  msr cpsr_c, r0
  ldr sp, =0x03007FA0
  mov r0, #0x1F
  msr cpsr_c, r0
  ldr sp, =0x03007F00
  ldr r0, =main
  bx r0
  .pool
