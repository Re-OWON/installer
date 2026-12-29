//! The areas a request can name and the table a HELLO reply lists. The addresses and sizes in the
//! table are the loader's; this module only carries them.

use super::wire::{Full, Get, Put};

/// A coded value on the wire: the enum, its code, the list of all values. One list per type.
macro_rules! wire_enum {
    ($(#[$meta:meta])* $vis:vis enum $name:ident { $($(#[$vmeta:meta])* $variant:ident = $code:literal,)+ }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        $vis enum $name { $($(#[$vmeta])* $variant = $code,)+ }
        impl $name {
            pub const ALL: &'static [$name] = &[$($name::$variant),+];
            pub const fn code(self) -> u8 {
                self as u8
            }
            pub fn from_code(code: u8) -> Option<$name> {
                $name::ALL.iter().copied().find(|value| value.code() == code)
            }
        }
    };
}
pub(super) use wire_enum;

wire_enum! {
    /// A part of the unit's memory a request can name. Offsets are counted from the area's start.
    pub enum Area {
        /// The whole internal flash (read only): the backup and its CRC proof.
        Internal = 1,
        Boot = 2,
        App = 3,
        Status = 4,
        Cal = 5,
        Opt = 6,
        Drive = 7,
        FpgaA = 8,
        Gap = 9,
        FpgaB = 10,
    }
}

wire_enum! {
    /// What the loader allows on an area.
    pub enum Access {
        ReadOnly = 0,
        /// Written whole only.
        Whole = 1,
        /// Written in erase units.
        Units = 2,
        /// Written in erase units, and only when the host sets the unfreeze flag.
        UnitsWithFlag = 3,
    }
}

/// Number of areas.
pub const MAX_AREAS: usize = Area::ALL.len();

/// One row of the area table: `start` is the bus address for the internal flash and the byte
/// offset in the chip for the two SPI flashes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AreaInfo {
    pub area: Area,
    pub access: Access,
    pub start: u32,
    pub length: u32,
    pub unit_bytes: u32,
}

impl AreaInfo {
    pub const WIRE_LEN: usize = 14;

    pub(super) fn put(&self, put: &mut Put) -> Result<(), Full> {
        put.u8(self.area.code())?;
        put.u8(self.access.code())?;
        put.u32(self.start)?;
        put.u32(self.length)?;
        put.u32(self.unit_bytes)
    }

    pub(super) fn get(get: &mut Get) -> Option<AreaInfo> {
        Some(AreaInfo {
            area: Area::from_code(get.u8()?)?,
            access: Access::from_code(get.u8()?)?,
            start: get.u32()?,
            length: get.u32()?,
            unit_bytes: get.u32()?,
        })
    }
}

/// The rows of a HELLO reply, at most one per area.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct AreaTable {
    rows: [Option<AreaInfo>; MAX_AREAS],
}

impl AreaTable {
    pub const fn new() -> AreaTable {
        AreaTable { rows: [None; MAX_AREAS] }
    }

    /// Add a row; `Full` when the table holds a row for every area already.
    pub fn push(&mut self, info: AreaInfo) -> Result<(), Full> {
        let slot = self.rows.iter_mut().find(|row| row.is_none()).ok_or(Full)?;
        *slot = Some(info);
        Ok(())
    }

    pub fn iter(&self) -> impl Iterator<Item = &AreaInfo> {
        self.rows.iter().flatten()
    }

    pub fn find(&self, area: Area) -> Option<&AreaInfo> {
        self.iter().find(|info| info.area == area)
    }
}

/// A set of areas, on the wire one bit per area code (bit 0 unused).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct AreaSet(u16);

impl AreaSet {
    pub const fn new() -> AreaSet {
        AreaSet(0)
    }

    pub fn insert(&mut self, area: Area) {
        self.0 |= Self::bit(area);
    }

    pub fn remove(&mut self, area: Area) {
        self.0 &= !Self::bit(area);
    }

    pub fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub fn contains(self, area: Area) -> bool {
        self.0 & Self::bit(area) != 0
    }

    fn bit(area: Area) -> u16 {
        1 << u32::from(area.code())
    }

    pub(super) fn put(self, put: &mut Put) -> Result<(), Full> {
        put.u16(self.0)
    }

    /// `None` when a bit is set that no area has.
    pub(super) fn get(get: &mut Get) -> Option<AreaSet> {
        let bits = get.u16()?;
        let known = Area::ALL.iter().fold(0, |all, area| all | Self::bit(*area));
        (bits & !known == 0).then_some(AreaSet(bits))
    }
}
