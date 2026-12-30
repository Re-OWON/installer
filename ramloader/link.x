/* RAM loader. It runs from RAM: a starter places the whole image at its link address, checks the
   CRC-32 and branches to link_addr + entry_offset. The workspace .cargo/config passes
   -Tramloader.x (the script built from this file); this crate has no cortex-m-rt, so the file is
   its own. build.rs writes the final script into OUT_DIR and fills each @NAME@: @VERSION@ from
   LOADER_VERSION, the others from the constants of the same name, all in
   ramloader/src/image_header.rs. */
MEMORY
{
  /* Image region: header, vectors, code and data, the loaded bytes. The RAM map is in
     ramloader/README.md. */
  RAM : ORIGIN = @LINK_ADDR@, LENGTH = @MAX_LEN@
  /* Working memory: bss and the write engine's scratch buffers, not loaded, above the buffer for a
     whole bootloader and just below the app's preserved crash words. */
  WORK : ORIGIN = @WORK_ADDR@, LENGTH = @WORK_LEN@
}
/* Stack top = the image base; it grows down into the 8 KB below (0x20000000..0x20001FFF). */
_loader_stack_top = ORIGIN(RAM);
ENTRY(program_entry)
EXTERN(LOADER_VECTORS program_entry)
SECTIONS
{
  /* The header first; its fields are in the order of the `at` offsets of
     ramloader/src/image_header.rs. entry_offset carries the Thumb bit (odd). The CRC word
     (offset 28) is LONG(0) here and installer/common/ramloader_header.py fills it once the image
     bytes exist. */
  .header ORIGIN(RAM) : {
    LONG(@MAGIC@);                           /* 0:  MAGIC */
    SHORT(@FORMAT@);                         /* 4:  FORMAT */
    SHORT(@LEN@);                            /* 6:  HEADER_LEN */
    LONG(ORIGIN(RAM));                       /* 8:  LINK_ADDR */
    LONG((program_entry - ORIGIN(RAM)) | 1); /* 12: ENTRY_OFFSET, Thumb bit set */
    LONG(_image_end - ORIGIN(RAM));          /* 16: IMAGE_LENGTH */
    SHORT(@VERSION@);                        /* 20: LOADER_VERSION */
    SHORT(0);                                /* 22: reserved */
    LONG(0);                                 /* 24: reserved */
    LONG(0);                                 /* 28: CRC-32, filled post-build */
  } > RAM
  /* The 96 bytes between the header and the vectors (128-byte aligned) are in the image anyway.
     They hold the routines named here: `__aeabi_llsl`, `__aeabi_llsr` (compiler_builtins, 44
     bytes each) and `__aeabi_memclr` (crate memloops, 8 bytes). The ASSERT below refuses a set
     that does not fill the gap exactly: a name that stops matching leaves the gap empty, a set
     that is too big moves the vectors. */
  .gap_code ORIGIN(RAM) + 32 : { *(.text.__aeabi_llsl .text.__aeabi_llsr .text.__aeabi_memclr) } > RAM
  /* The loader's own vector table; VTOR points here (src/start.rs). Aligned to 128 bytes, the
     architectural minimum for VTOR (TBLOFF[6:0] = 0). */
  .vectors ALIGN(128) : { KEEP(*(.loader_vectors)) } > RAM
  .text : ALIGN(4) { *(.text .text.*) } > RAM
  .rodata : ALIGN(4) { *(.rodata .rodata.*) . = ALIGN(4); } > RAM
  /* RAM program: .data is loaded as part of the image (VMA = LMA), so the start-up copies nothing
     and only zeroes .bss. */
  .data : ALIGN(4) { _sdata = .; *(.data .data.*) . = ALIGN(4); _edata = .; } > RAM
  _image_end = .;
  .bss (NOLOAD) : ALIGN(4) { _sbss = .; *(.bss .bss.* COMMON) . = ALIGN(4); _ebss = .; } > WORK
  /* The engine's scratch, outside the image region: not loaded and not zeroed by the start-up (the
     engine fills each window before it reads it); `run.rs` takes it once as a `&'static mut`. */
  .loader_reserve (NOLOAD) : ALIGN(4) { KEEP(*(.loader_reserve)) } > WORK
  /DISCARD/ : { *(.ARM.exidx .ARM.exidx.* .ARM.extab.*) }
}
ASSERT(SIZEOF(.header) == @LEN@, "the header of the RAM loader image has a wrong length");
ASSERT(_image_end <= ORIGIN(RAM) + LENGTH(RAM), "the RAM loader does not fit its RAM region");
ASSERT(_image_end - ORIGIN(RAM) + @START_CODE_BYTES@ <= 24K, "the image and its start code do not fit the pages the loader can replace as one (src/engine/own_copy.rs)");
ASSERT(SIZEOF(.gap_code) == 96 && ADDR(.vectors) == ORIGIN(RAM) + 128, "the code in the gap of the RAM loader image does not fill it exactly");
