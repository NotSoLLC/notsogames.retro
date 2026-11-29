; The probe's NES test game (ours, MIT): the backdrop colour follows a frame counter, both pads' buttons and a 16-bit
; LFSR, so every input on either port changes the state (netplay's tests play two people), and A on pad 1 holds a 440 Hz
; tone on pulse 1 (the audio check). NROM, 16 KB PRG, 8 KB blank CHR.

.segment "HEADER"
  .byte "NES", $1A, 1, 1, $00, $00
  .res 8, 0

.segment "ZEROPAGE"
frame:    .res 1
pad:      .res 1
pad2:     .res 1
previous: .res 1
seed:     .res 2
color:    .res 1
ready:    .res 1

.segment "CODE"

reset:
  sei
  cld
  ldx #$40
  stx $4017
  ldx #$FF
  txs
  inx
  stx $2000
  stx $2001
  stx $4010
  bit $2002
@vblank1:
  bit $2002
  bpl @vblank1
  lda #0
  tax
@clear:
  sta $0000, x
  sta $0100, x
  sta $0200, x
  sta $0300, x
  sta $0400, x
  sta $0500, x
  sta $0600, x
  sta $0700, x
  inx
  bne @clear
@vblank2:
  bit $2002
  bpl @vblank2
  lda #$01
  sta seed
  sta $4015
  lda #%00001010
  sta $2001
  lda #%10000000
  sta $2000

main:
  lda ready
  beq main
  lda #0
  sta ready
  jsr read_pad
  jsr step_seed
  jsr tone
  ; colour = (frame / 8 + pad + pad2 + seed & 3) & $3F, never $xD (the "blacker than black" column)
  lda frame
  lsr
  lsr
  lsr
  clc
  adc pad
  clc
  adc pad2
  sta color
  lda seed
  and #$03
  clc
  adc color
  and #$3F
  sta color
  and #$0F
  cmp #$0D
  bcc @ok
  lda color
  and #$30
  ora #$0C
  sta color
@ok:
  jmp main

read_pad:
  lda pad
  sta previous
  lda #1
  sta $4016
  lda #0
  sta $4016
  ldx #8
@bit:
  lda $4016
  lsr
  rol pad
  lda $4017
  lsr
  rol pad2
  dex
  bne @bit
  rts

step_seed:
  lsr seed + 1
  ror seed
  bcc @done
  lda seed + 1
  eor #$B4
  sta seed + 1
@done:
  rts

tone:
  lda pad
  and #$80
  beq @released
  lda previous
  and #$80
  bne @held
  ; pressed: 50% duty, length halted, constant volume 15, period 253 (~440 Hz)
  lda #%10111111
  sta $4000
  lda #$00
  sta $4001
  lda #$FD
  sta $4002
  lda #$00
  sta $4003
@held:
  rts
@released:
  lda #%10110000
  sta $4000
  rts

nmi:
  pha
  bit $2002
  lda #$3F
  sta $2006
  lda #$00
  sta $2006
  lda color
  sta $2007
  lda #$00
  sta $2006
  sta $2006
  sta $2005
  sta $2005
  lda #%10000000
  sta $2000
  inc frame
  lda #1
  sta ready
  pla
irq:
  rti

.segment "VECTORS"
  .word nmi, reset, irq

.segment "CHARS"
  .res 8192, 0
