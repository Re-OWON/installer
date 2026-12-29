//! The flash chips as files of one directory: each file is a whole chip and has its exact size.

use ramloader::fpga_image::SPI1_SIZE;
use ramloader::layout::{CALIBRATION, DRIVE_BYTES, FLASH_BASE, OPT, Space};
use std::fs::{File, OpenOptions};
use std::os::unix::fs::FileExt;
use std::path::Path;

/// One chip: its file, and the address of its first byte in the space.
struct Chip {
    name: &'static str,
    space: Space,
    start: u32,
    size: u32,
}

const CHIPS: [Chip; 4] = [
    Chip {
        name: "internal.bin",
        space: Space::Internal,
        start: FLASH_BASE,
        size: CALIBRATION.end - FLASH_BASE,
    },
    Chip {
        name: "option.bin",
        space: Space::Internal,
        start: OPT.start,
        size: OPT.end - OPT.start,
    },
    Chip { name: "drive.bin", space: Space::Spi0, start: 0, size: DRIVE_BYTES },
    Chip { name: "fpga.bin", space: Space::Spi1, start: 0, size: SPI1_SIZE },
];

/// The file of a chip and its content, which `ChipFiles::write` keeps the same.
struct ChipFile {
    file: File,
    bytes: Vec<u8>,
}

pub struct ChipFiles([ChipFile; CHIPS.len()]);

impl ChipFiles {
    /// Opens the files and hands the content of each to `load` with its space and first address.
    pub fn open(
        dir: &Path,
        mut load: impl FnMut(Space, u32, &[u8]) -> Result<(), String>,
    ) -> Result<ChipFiles, String> {
        let mut files = Vec::new();
        for Chip { name, space, start, size } in CHIPS {
            let path = dir.join(name);
            let fault = |fault: std::io::Error| format!("{}: {fault}", path.display());
            let file = OpenOptions::new().read(true).write(true).open(&path).map_err(fault)?;
            let found = file.metadata().map_err(fault)?.len();
            if found != u64::from(size) {
                return Err(format!("{}: {found} bytes, not {size}", path.display()));
            }
            let mut bytes = vec![0; size as usize];
            file.read_exact_at(&mut bytes, 0).map_err(fault)?;
            load(space, start, &bytes)?;
            files.push(ChipFile { file, bytes });
        }
        files.try_into().map(ChipFiles).map_err(|_| "a chip without a file".into())
    }

    /// The index of the chip that holds all of the range, and the offset of the range in it.
    fn find(space: Space, address: u32, length: usize) -> Option<(usize, usize)> {
        CHIPS.iter().enumerate().find_map(|(index, chip)| {
            let offset = address.checked_sub(chip.start)? as usize;
            let held = chip.space == space && offset + length <= chip.size as usize;
            held.then_some((index, offset))
        })
    }

    /// The content of the range, if one chip holds all of it.
    pub fn read(&self, space: Space, address: u32, length: usize) -> Option<&[u8]> {
        let (index, offset) = Self::find(space, address, length)?;
        self.0[index].bytes.get(offset..offset + length)
    }

    pub fn write(&mut self, space: Space, address: u32, bytes: &[u8]) -> Result<(), String> {
        let (index, offset) = Self::find(space, address, bytes.len())
            .ok_or_else(|| format!("no file holds {space:?} {address:#x}"))?;
        let chip = &mut self.0[index];
        chip.bytes[offset..offset + bytes.len()].copy_from_slice(bytes);
        chip.file
            .write_all_at(bytes, offset as u64)
            .map_err(|fault| format!("{}: {fault}", CHIPS[index].name))
    }
}
