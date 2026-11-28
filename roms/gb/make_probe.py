"""The probe's Game Boy test game (ours, MIT), assembled here because Debian packages no Game Boy assembler.

The background palette follows a frame counter and the buttons, a byte LFSR steps every frame (so every input changes
the state), and Start writes the frame counter to battery RAM (the save check). No sound. MBC1 + RAM + battery, 32 KB.
The unused ROM is a pseudo-random fill. The header carries only the first 4 bytes of the boot logo, the part cores and detectSystem look at, never the bitmap.

    python3 make_probe.py probe.gb
"""
import sys

FRAME = 0x80  # HRAM $FF80: frame counter
SEED = 0x81   # HRAM $FF81: LFSR

# (label, bytes) or a jump: ('jr', condition opcode, target label)
program = [
    ('start', [0xF3]),                      # di
    (None, [0x31, 0xFE, 0xFF]),             # ld sp, $FFFE
    (None, [0x3E, 0x0A, 0xEA, 0x00, 0x00]), # ld a, $0A / ld [$0000], a  (battery RAM on)
    (None, [0xAF, 0xE0, FRAME]),            # xor a / ldh [FRAME], a
    (None, [0x3E, 0x01, 0xE0, SEED]),       # ld a, 1 / ldh [SEED], a
    (None, [0xE0, 0xFF]),                   # ld a, 1 still / ldh [$FFFF], a  (IE: vblank)
    (None, [0xAF, 0xE0, 0x0F]),             # xor a / ldh [$FF0F], a  (IF clear)
    (None, [0x3E, 0x91, 0xE0, 0x40]),       # ld a, $91 / ldh [$FF40], a  (LCD on, background on)
    (None, [0xFB]),                         # ei
    ('main', [0x76, 0x00]),                 # halt / nop  (wakes on vblank)
    # the d-pad (P14 low) into the high nibble, the buttons (P15 low) into the low one, pressed = 1
    (None, [0x3E, 0x20, 0xE0, 0x00]),       # ld a, $20 / ldh [$FF00], a
    (None, [0xF0, 0x00, 0xF0, 0x00]),       # ldh a, [$FF00] x2 (settle)
    (None, [0xE6, 0x0F, 0xCB, 0x37, 0x47]), # and $0F / swap a / ld b, a
    (None, [0x3E, 0x10, 0xE0, 0x00]),       # ld a, $10 / ldh [$FF00], a
    (None, [0xF0, 0x00, 0xF0, 0x00, 0xF0, 0x00]),
    (None, [0xE6, 0x0F, 0xB0, 0x2F, 0x47]), # and $0F / or b / cpl / ld b, a
    (None, [0x3E, 0x30, 0xE0, 0x00]),       # ld a, $30 / ldh [$FF00], a  (deselect)
    # frame counter, then palette = frame + pad
    (None, [0xF0, FRAME, 0x3C, 0xE0, FRAME]),  # ldh a, [FRAME] / inc a / ldh [FRAME], a
    (None, [0x80, 0xE0, 0x47]),             # add a, b / ldh [$FF47], a  (BGP)
    # LFSR: shift right, taps $B8 on carry
    (None, [0xF0, SEED, 0xCB, 0x3F]),       # ldh a, [SEED] / srl a
    ('jr', 0x30, 'noxor'),                  # jr nc, noxor
    (None, [0xEE, 0xB8]),                   # xor $B8
    ('noxor', [0xE0, SEED]),                # ldh [SEED], a
    # Start held: the frame counter into battery RAM
    (None, [0xCB, 0x58]),                   # bit 3, b
    ('jr', 0x28, 'main'),                   # jr z, main
    (None, [0xF0, FRAME, 0xEA, 0x00, 0xA0]),  # ldh a, [FRAME] / ld [$A000], a
    ('jr', 0x18, 'main'),                   # jr main
]

BASE = 0x150


def assemble():
    labels = {}
    at = BASE
    for item in program:
        if item[0] == 'jr':
            at += 2
        else:
            if item[0]:
                labels[item[0]] = at
            at += len(item[1])
    code = bytearray()
    at = BASE
    for item in program:
        if item[0] == 'jr':
            offset = labels[item[2]] - (at + 2)
            assert -128 <= offset <= 127
            code += bytes([item[1], offset & 0xFF])
            at += 2
        else:
            code += bytes(item[1])
            at += len(item[1])
    return code, labels


def main():
    code, labels = assemble()
    # unused ROM gets a pseudo-random fill rather than ff: netplay.mjs looks for a 256-byte window of the game (from
    # 0x200) in save states, and a run of ff would match any run of ff there
    rom = bytearray(0x8000)
    value = 0xACE1
    for i in range(len(rom)):
        value = (value >> 1) ^ (0xB400 if value & 1 else 0)
        rom[i] = value & 0xFF
    rom[0x40] = 0xD9                                     # vblank interrupt: reti
    start = labels['start']
    rom[0x100:0x104] = bytes([0x00, 0xC3, start & 0xFF, start >> 8])  # nop / jp start
    rom[0x104:0x134] = bytes(0x30)
    rom[0x104:0x108] = bytes([0xCE, 0xED, 0x66, 0x66])
    title = b'NSG PROBE'
    rom[0x134:0x143] = title + bytes(15 - len(title))
    rom[0x143] = 0x00   # Game Boy only
    rom[0x144:0x146] = b'00'
    rom[0x146] = 0x00   # no Super Game Boy features
    rom[0x147] = 0x03   # MBC1 + RAM + battery
    rom[0x148] = 0x00   # 32 KB
    rom[0x149] = 0x02   # 8 KB RAM
    rom[0x14A] = 0x01
    rom[0x14B] = 0x00
    rom[0x14C] = 0x00
    check = 0
    for byte in rom[0x134:0x14D]:
        check = (check - byte - 1) & 0xFF
    rom[0x14D] = check
    rom[BASE:BASE + len(code)] = code
    total = sum(rom) - rom[0x14E] - rom[0x14F]
    rom[0x14E:0x150] = (total & 0xFFFF).to_bytes(2, 'big')
    with open(sys.argv[1], 'wb') as file:
        file.write(rom)


main()
