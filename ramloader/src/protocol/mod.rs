//! The serial protocol of the RAM loader. The host asks, the loader answers, one request at a
//! time. Layers, bottom up:
//! - `wire`: bounds-checked reading and writing of little-endian fields;
//! - `frame`: the frame layout, the encoder and the streaming `Parser` that finds frames in a
//!   byte stream that may hold anything else;
//! - `area`, `request`, `reply`: the typed commands and their payload layouts;
//! - `link`: `Link` = parser + sequence rules + the cached last reply; the loader's main loop
//!   feeds it bytes and a `Handler` that executes the requests.

mod area;
mod crc;
mod frame;
mod link;
mod reply;
mod request;
mod wire;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_stream;

pub use area::{Access, Area, AreaInfo, AreaSet, AreaTable, MAX_AREAS};
pub use crc::Crc32;
pub use frame::{Frame, HEADER_LEN, IDLE_MS, MAX_FRAME, MAX_PAYLOAD, Parser, SYNC, encode};
pub use link::{Handler, Link};
pub use reply::{
    ERROR_KIND, Hello, JumpRecord, OWN_COPY_APP, OwnCopy, Phase, Progress, Reason, Reply,
    RunningImage, Stage, Status,
};
pub use request::{
    CHUNK_HEADER_LEN, Chunk, DATA_MAX, Fault, Kind, ORIGINAL, REPLY_FLAG, Range, Request, UNFREEZE,
};
pub use wire::Full;

/// The protocol version a HELLO request names and a HELLO reply reports.
pub const PROTOCOL_VERSION: u8 = 1;
