//! Shared implementation used by the Fedora app and the native iPad binary.
#![forbid(unsafe_code)]

pub mod channel;
pub mod client;
#[cfg(feature = "host")]
pub mod server;
pub mod video;

use serde::{Deserialize, Serialize};

/// Absolute coordinates are fractions of the shared output. They keep their
/// meaning when the iPad rotates or KWin uses a fractional display scale.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Input {
    Move {
        x: u16,
        y: u16,
    },
    Button {
        button: Button,
        down: bool,
    },
    Scroll {
        horizontal: i16,
        vertical: i16,
    },
    /// Linux evdev key number, for hardware keys and shortcuts.
    Key {
        code: u16,
        down: bool,
    },
    /// One committed Unicode scalar from the software keyboard.
    Text(char),
    Release,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Button {
    Left,
    Right,
    Middle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Request {
    Hello,
    Ping(u64),
    Acknowledge(u64),
    Pause,
    Resume(u64),
    Input(Input),
    Disconnect,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Denied {
    PairingClosed,
    Rejected,
    Busy,
    Revoked,
    Stopped,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Reply {
    Compare,
    Ready { control: bool },
    Denied(Denied),
    Pong(u64),
    Frame(video::Header),
}
