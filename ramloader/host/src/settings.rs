//! The settings file: what the unit measures and which fault it meets, one `name = value` a line.

use ramloader::engine::double::Torn;
use std::io::ErrorKind;
use std::path::Path;

/// The power goes at this erase or program, counted from 0 at the start of the program, and how far
/// it got.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cut {
    pub operation: usize,
    pub torn: Torn,
}

/// Whether the read-only bytes of the loader are those of its start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageBytes {
    Intact,
    Changed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    pub battery_mv: Option<u32>,
    pub chip_id: u32,
    pub image: ImageBytes,
    pub cut: Option<Cut>,
    /// From this erase or program of a COMMIT on, counted from 0, each one is a flash fault and
    /// changes nothing.
    pub commit_fault: Option<usize>,
    /// The page of the internal flash at this address takes no erase and no program: each one is a
    /// flash fault and changes nothing.
    pub page_fault: Option<u32>,
}

impl Default for Settings {
    fn default() -> Settings {
        Settings {
            battery_mv: Some(4000),
            chip_id: 0x1234_5678,
            image: ImageBytes::Intact,
            cut: None,
            commit_fault: None,
            page_fault: None,
        }
    }
}

impl Settings {
    /// The settings of the file; without a file, and for a name it does not hold, the default.
    pub fn read(path: &Path) -> Result<Settings, String> {
        match std::fs::read_to_string(path) {
            Ok(text) => Settings::parse(&text),
            Err(fault) if fault.kind() == ErrorKind::NotFound => Ok(Settings::default()),
            Err(fault) => Err(fault.to_string()),
        }
        .map_err(|fault| format!("{}: {fault}", path.display()))
    }

    fn parse(text: &str) -> Result<Settings, String> {
        let mut settings = Settings::default();
        for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
            settings.set(line).ok_or_else(|| format!("not a setting: {line}"))?;
        }
        Ok(settings)
    }

    fn set(&mut self, line: &str) -> Option<()> {
        let (name, value) = line.split_once('=')?;
        let words: Vec<&str> = value.split_whitespace().collect();
        match (name.trim(), words.as_slice()) {
            ("battery_mv", ["none"]) => self.battery_mv = None,
            ("battery_mv", [reading]) => self.battery_mv = Some(number(reading)?),
            ("chip_id", [id]) => self.chip_id = number(id)?,
            ("image", ["intact"]) => self.image = ImageBytes::Intact,
            ("image", ["changed"]) => self.image = ImageBytes::Changed,
            ("cut", ["none"]) => self.cut = None,
            ("cut", [operation, torn]) => {
                let torn = match *torn {
                    "before" => Torn::Before,
                    "half" => Torn::Half,
                    "after" => Torn::After,
                    _ => return None,
                };
                self.cut = Some(Cut { operation: operation.parse().ok()?, torn });
            }
            ("commit_fault", ["none"]) => self.commit_fault = None,
            ("commit_fault", [operation]) => {
                self.commit_fault = Some(operation.parse().ok()?);
            }
            ("page_fault", ["none"]) => self.page_fault = None,
            ("page_fault", [address]) => self.page_fault = Some(number(address)?),
            _ => return None,
        }
        Some(())
    }
}

/// A decimal number, or a hexadecimal one behind `0x`.
fn number(text: &str) -> Option<u32> {
    match text.strip_prefix("0x") {
        Some(digits) => u32::from_str_radix(digits, 16).ok(),
        None => text.parse().ok(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_setting_is_read_and_a_missing_one_keeps_its_default() {
        let text = "battery_mv = 3400\nchip_id = 0xAB\n\nimage = changed\ncut = 7 half\n\
            commit_fault = 3\npage_fault = 0x0800C800";
        let cut = Some(Cut { operation: 7, torn: Torn::Half });
        let expected = Settings {
            battery_mv: Some(3400),
            chip_id: 0xAB,
            image: ImageBytes::Changed,
            cut,
            commit_fault: Some(3),
            page_fault: Some(0x0800_C800),
        };
        assert_eq!(Settings::parse(text), Ok(expected));
        let no_reading = Settings { battery_mv: None, ..Settings::default() };
        assert_eq!(Settings::parse("battery_mv = none"), Ok(no_reading));
        assert_eq!(Settings::parse(""), Ok(Settings::default()));
    }

    #[test]
    fn an_unknown_name_or_value_is_refused() {
        for line in ["batery_mv = 1", "battery_mv", "image = other", "cut = 7", "chip_id = x"] {
            assert_eq!(Settings::parse(line), Err(format!("not a setting: {line}")));
        }
    }
}
