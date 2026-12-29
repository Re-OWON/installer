//! The frame CRC: the CRC-32 of `crate::crc` (zlib form), on any `CrcUnit`. The loader runs it on
//! the software unit `SoftUnit`, so a frame never disturbs a stream CRC held in the chip's unit;
//! the host tests run it on the same software unit.

/// CRC-32 (zlib: reflected 0xEDB88320, start and end all ones) of a byte slice.
pub trait Crc32 {
    fn crc32(&mut self, bytes: &[u8]) -> u32;
}

impl<C: crate::crc::CrcUnit> Crc32 for C {
    fn crc32(&mut self, bytes: &[u8]) -> u32 {
        let mut crc = crate::crc::Crc::start(self);
        crc.feed(self, bytes);
        crc.finish(self)
    }
}
