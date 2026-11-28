ENTRY(_start)

SECTIONS {
  . = 0x08000000;
  .text : {
    KEEP(*(.text.start))
    *(.text*)
    *(.rodata*)
  }
  /DISCARD/ : {
    *(.ARM.exidx*)
    *(.ARM.attributes)
    *(.comment)
    *(.data*)
    *(.bss*)
  }
}
