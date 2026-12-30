//! Writes the RAM loader's linker script into OUT_DIR as `ramloader.x` (the .cargo/config passes
//! -Tramloader.x; the source `link.x` has another name, because the linker would take a `link.x` of
//! the package directory first) and fills its values: the loader version, the header constants and
//! the memory regions from `src/image_header.rs`, the owner of those values.
//! That the image is built from project source only is the code gate's check `inputs`.
use image_header::{
    FORMAT, LEN, LINK_ADDR, LOADER_VERSION, MAGIC, MAX_LEN, START_CODE_BYTES, WORK,
};
use std::{env, fs, path::PathBuf};

#[path = "src/image_header.rs"]
mod image_header;

fn main() {
    println!("cargo:rerun-if-changed=link.x");
    println!("cargo:rerun-if-changed=src/image_header.rs");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let mut script = fs::read_to_string("link.x").unwrap();
    for (name, value) in [
        ("@VERSION@", LOADER_VERSION.to_string()),
        ("@LINK_ADDR@", format!("{LINK_ADDR:#X}")),
        ("@MAX_LEN@", MAX_LEN.to_string()),
        ("@WORK_ADDR@", format!("{:#X}", WORK.start)),
        ("@WORK_LEN@", (WORK.end - WORK.start).to_string()),
        ("@MAGIC@", format!("{MAGIC:#X}")),
        ("@FORMAT@", FORMAT.to_string()),
        ("@LEN@", LEN.to_string()),
        ("@START_CODE_BYTES@", START_CODE_BYTES.to_string()),
    ] {
        assert!(script.contains(name), "link.x does not use {name}");
        script = script.replace(name, &value);
    }
    fs::write(out.join("ramloader.x"), script).unwrap();
    println!("cargo:rustc-link-search={}", out.display());
}
