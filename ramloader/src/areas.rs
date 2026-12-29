//! The one place the wire area (`protocol::Area`) and the flash layout (`layout::Area`) meet,
//! and the table a HELLO reply lists. `layout` owns the addresses, sizes and rules; this
//! module maps them onto the wire and decides the access of each row. Kept small: the write engine
//! shares it.

use crate::layout::{self, Area as Flash, CALIBRATION, FLASH_BASE, Rule, Space};
use crate::protocol::{Access, Area, AreaInfo, AreaTable};

/// The memory and bounds of an area as the loader reads and writes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Geo {
    pub space: Space,
    /// Bus address of the internal flash, byte offset in the chip of the two SPI flashes.
    pub start: u32,
    pub size: u32,
    pub unit: u32,
    pub rule: Rule,
}

/// The flash-layout area of a wire area, or `None` for `Internal`: the whole internal flash, which
/// the layout has no single area for. This is the exhaustive match between the two area sets.
pub fn flash_area(area: Area) -> Option<Flash> {
    Some(match area {
        Area::Internal => return None,
        Area::Boot => Flash::Boot,
        Area::App => Flash::App,
        Area::Status => Flash::Status,
        Area::Cal => Flash::Cal,
        Area::Opt => Flash::Opt,
        Area::Drive => Flash::Drive,
        Area::FpgaA => Flash::FpgaA,
        Area::Gap => Flash::Gap,
        Area::FpgaB => Flash::FpgaB,
    })
}

/// The geometry of a wire area. `Internal` spans the internal flash up to the end of the
/// calibration pages, read only, one word at a time.
pub fn geometry(area: Area) -> Geo {
    match flash_area(area) {
        None => Geo {
            space: Space::Internal,
            start: FLASH_BASE,
            size: CALIBRATION.end - FLASH_BASE,
            unit: 4,
            rule: Rule::ReadOnly,
        },
        Some(flash) => {
            let spec = layout::spec(flash);
            Geo {
                space: spec.space,
                start: spec.start,
                size: spec.size,
                unit: spec.unit,
                rule: spec.rule,
            }
        }
    }
}

/// A read of `len` bytes at `offset` of the area is inside the area and well-formed (whole words
/// for the internal flash). Allowed on any layout: the backup works on the original firmware.
pub fn read_ok(area: Area, offset: u32, len: u32) -> bool {
    match flash_area(area) {
        Some(flash) => layout::read_ok(flash, offset, len),
        None => {
            let size = geometry(area).size;
            len > 0
                && len <= size
                && offset <= size - len
                && offset.is_multiple_of(4)
                && len.is_multiple_of(4)
        }
    }
}

/// The access a HELLO row reports: the area's rule where the area is writable at all.
fn access(rule: Rule, writable: bool) -> Access {
    if !writable {
        return Access::ReadOnly;
    }
    match rule {
        Rule::ReadOnly => Access::ReadOnly,
        Rule::Whole => Access::Whole,
        Rule::Range => Access::Units,
        Rule::RangeUnfrozen => Access::UnitsWithFlag,
    }
}

/// The table of every area for the HELLO reply: on our layout each area by its rule, else all of
/// them read only.
pub fn table(ours: bool) -> AreaTable {
    rows(|_| ours)
}

/// The table on the original layout: only a whole bootloader may be written.
pub fn original_table() -> AreaTable {
    rows(|area| area == Area::Boot)
}

fn rows(writable: impl Fn(Area) -> bool) -> AreaTable {
    let mut table = AreaTable::new();
    for &area in Area::ALL {
        let geo = geometry(area);
        // `push` fails only past `MAX_AREAS`; `Area::ALL` has one entry per area.
        let _ = table.push(AreaInfo {
            area,
            access: access(geo.rule, writable(area)),
            start: geo.start,
            length: geo.size,
            unit_bytes: geo.unit,
        });
    }
    table
}
