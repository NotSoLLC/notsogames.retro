"""Fills in a GBA header's complement check (0xBD) and pads the file to a 256-byte multiple"""
import sys

path = sys.argv[1]
with open(path, 'rb') as file:
    rom = bytearray(file.read())
check = 0
for byte in rom[0xA0:0xBD]:
    check = (check - byte) & 0xFF
rom[0xBD] = (check - 0x19) & 0xFF
if len(rom) % 256:
    rom += b'\xFF' * (256 - len(rom) % 256)
with open(path, 'wb') as file:
    file.write(rom)
