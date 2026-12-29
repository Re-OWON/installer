//! Little-endian fields with a bounds check on every access: no indexing, no panic.

/// The output buffer is too small for what was written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Full;

pub struct Put<'a> {
    buf: &'a mut [u8],
    len: usize,
}

impl<'a> Put<'a> {
    pub fn new(buf: &'a mut [u8]) -> Put<'a> {
        Put { buf, len: 0 }
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn written(&self) -> &[u8] {
        self.buf.get(..self.len).unwrap_or_default()
    }

    pub fn bytes(&mut self, data: &[u8]) -> Result<(), Full> {
        let end = self.len.checked_add(data.len()).ok_or(Full)?;
        self.buf.get_mut(self.len..end).ok_or(Full)?.copy_from_slice(data);
        self.len = end;
        Ok(())
    }

    pub fn u8(&mut self, value: u8) -> Result<(), Full> {
        self.bytes(&[value])
    }

    pub fn u16(&mut self, value: u16) -> Result<(), Full> {
        self.bytes(&value.to_le_bytes())
    }

    pub fn u32(&mut self, value: u32) -> Result<(), Full> {
        self.bytes(&value.to_le_bytes())
    }

    /// Overwrite two bytes already written (a length known only after the payload).
    pub fn patch_u16(&mut self, at: usize, value: u16) -> Result<(), Full> {
        let end = at.checked_add(2).ok_or(Full)?;
        if end > self.len {
            return Err(Full);
        }
        self.buf.get_mut(at..end).ok_or(Full)?.copy_from_slice(&value.to_le_bytes());
        Ok(())
    }
}

pub struct Get<'a> {
    buf: &'a [u8],
}

impl<'a> Get<'a> {
    pub fn new(buf: &'a [u8]) -> Get<'a> {
        Get { buf }
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub fn bytes(&mut self, count: usize) -> Option<&'a [u8]> {
        let head = self.buf.get(..count)?;
        self.buf = self.buf.get(count..)?;
        Some(head)
    }

    /// Everything not read yet.
    pub fn rest(&mut self) -> &'a [u8] {
        let all = self.buf;
        self.buf = &[];
        all
    }

    pub fn array<const N: usize>(&mut self) -> Option<[u8; N]> {
        self.bytes(N)?.try_into().ok()
    }

    pub fn u8(&mut self) -> Option<u8> {
        self.array::<1>().map(u8::from_le_bytes)
    }

    pub fn u16(&mut self) -> Option<u16> {
        self.array().map(u16::from_le_bytes)
    }

    pub fn u32(&mut self) -> Option<u32> {
        self.array().map(u32::from_le_bytes)
    }
}
