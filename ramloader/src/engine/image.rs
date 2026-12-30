//! Which loader image runs: the bytes the starter loaded, measured at the start, for every IMAGE
//! request and before a COMMIT.

use super::{Device, Engine, Refuse, refuse};
use crate::crc::{self, CrcUnit};
use crate::image_header::LEN;
use crate::protocol::{Reason, Reply, RunningImage};

/// The loaded image in RAM, from the linker symbols.
#[derive(Clone, Copy)]
pub struct LoaderImage {
    /// All loaded bytes, the header first and `.data` last.
    pub length: u32,
    /// The bytes in front of `.data`, the header included: nothing writes them after the start.
    pub read_only: &'static [u8],
}

impl LoaderImage {
    pub(super) fn crc(&self, unit: &mut impl CrcUnit) -> u32 {
        crc::of_bytes(unit, self.read_only)
    }

    /// The CRC-32 the header holds: its last word.
    pub(super) fn header_crc(&self) -> u32 {
        let header = self.read_only.first_chunk::<LEN>();
        header.and_then(|bytes| bytes.last_chunk()).map_or(0, |word| u32::from_le_bytes(*word))
    }
}

impl<D: Device> Engine<'_, D> {
    pub(super) fn running_image(&mut self) -> Result<Reply<'static>, Refuse> {
        // the one CRC accumulator belongs to an open stream
        if self.stream.is_some() {
            return Err(refuse(Reason::WrongPhase, 0));
        }
        Ok(Reply::Image(RunningImage {
            length: self.image.length,
            header_crc: self.image.header_crc(),
            read_only_length: self.image.read_only.len() as u32,
            read_only_crc: self.image.crc(self.device.boot_parts().0),
        }))
    }

    /// The read-only bytes are those of the start; the CRC-32 accumulator must be free.
    pub(super) fn image_intact(&mut self) -> Result<(), Refuse> {
        let now = self.image.crc(self.device.boot_parts().0);
        if now == self.image_crc { Ok(()) } else { Err(refuse(Reason::ImageChanged, now)) }
    }
}
