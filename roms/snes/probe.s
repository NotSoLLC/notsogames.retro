; The probe's SNES test game (ours, MIT): the backdrop colour follows a frame counter, both pads and a 16-bit LFSR, so
; every input changes the state, and Start writes the frame counter to battery RAM (the save check). No sound: the
; SNES needs an SPC700 program for that, which a test game doesn't need. LoROM, 32 KB, 2 KB battery RAM.
.p816
.smart -

.segment "ZEROPAGE"
frame: .res 2
pad1:  .res 2
pad2:  .res 2
seed:  .res 2
color: .res 2
ready: .res 1

.segment "CODE"

reset:
  sei
  clc
  xce               ; native mode
  rep #$38          ; 16-bit A, X and Y, binary arithmetic
  .a16
  .i16
  ldx #$1FFF
  txs
  lda #$0000
  tcd               ; direct page at 0
  stz frame
  stz pad1
  stz pad2
  stz color
  lda #$0001
  sta seed
  sep #$20
  .a8
  stz ready
  lda #$8F
  sta $2100         ; forced blank while setting up
  stz $4200
  stz $212C         ; no layers: only the backdrop (CGRAM colour 0) shows
  lda #$0F
  sta $2100         ; screen on, full brightness
  lda #$81
  sta $4200         ; NMI + automatic pad reading

main:
  lda ready
  beq main
  stz ready
@pads:
  lda $4212         ; wait for the automatic pad read to finish
  and #$01
  bne @pads
  rep #$20
  .a16
  lda $4218
  sta pad1
  lda $421A
  sta pad2
  lda seed
  lsr
  bcc @noxor
  eor #$B400
@noxor:
  sta seed
  ; colour = (frame * 8 + pad1 + pad2) ^ seed, BGR555
  lda frame
  asl
  asl
  asl
  clc
  adc pad1
  clc
  adc pad2
  eor seed
  and #$7FFF
  sta color
  lda pad1
  and #$1000        ; Start
  beq @done
  sep #$20
  .a8
  lda frame
  sta f:$700000     ; battery RAM, LoROM bank $70
@done:
  sep #$20
  .a8
  jmp main

nmi:
  rep #$30
  .a16
  .i16
  pha
  sep #$20
  .a8
  lda $4210         ; acknowledge
  stz $2121         ; CGRAM address 0
  lda color
  sta $2122
  lda color + 1
  sta $2122
  rep #$20
  .a16
  inc frame
  sep #$20
  .a8
  lda #1
  sta ready
  rep #$30
  .a16
  pla
  rti

irq:
  rti

.segment "HEADER"
  .byte "NOTSOGAMES PROBE     " ; title, 21 bytes
  .byte $20                     ; LoROM, slow ROM
  .byte $02                     ; ROM + RAM + battery
  .byte $05                     ; 32 KB ROM
  .byte $01                     ; 2 KB RAM
  .byte $01                     ; North America
  .byte $00                     ; developer
  .byte $00                     ; version
  .word $FFFF, $0000            ; complement, checksum (fix_checksum.py)

.segment "VECTORS"
  ; native: unused, unused, COP, BRK, ABORT, NMI, unused, IRQ
  .word 0, 0, irq, irq, irq, nmi, 0, irq
  ; emulation: unused, unused, COP, unused, ABORT, NMI, RESET, IRQ/BRK
  .word 0, 0, irq, 0, irq, nmi, reset, irq
