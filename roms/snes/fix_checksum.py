"""Fills in a LoROM header's checksum (0x7FDE) and its complement (0x7FDC): the 16-bit sum of every byte"""
import sys

path = sys.argv[1]
with open(path, 'rb') as file:
    rom = bytearray(file.read())
# the four bytes start as ff ff 00 00, which sum the same as any checksum and its complement
rom[0x7FDC:0x7FE0] = b'\xFF\xFF\x00\x00'
checksum = sum(rom) & 0xFFFF
rom[0x7FDC:0x7FDE] = (checksum ^ 0xFFFF).to_bytes(2, 'little')
rom[0x7FDE:0x7FE0] = checksum.to_bytes(2, 'little')
with open(path, 'wb') as file:
    file.write(rom)
