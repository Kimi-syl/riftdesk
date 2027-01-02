//! Send only input events covered by this RemoteDesktop portal grant.
//! Coordinates are local logical pixels of the selected PipeWire node.
use anyhow::{Result, ensure};
use ashpd::desktop::{
    Session,
    remote_desktop::{Axis, KeyState, RemoteDesktop},
};
use rift::{Button, Input, server::Seat};
use std::collections::BTreeSet;
use tokio::sync::mpsc;

pub struct Access<'a> {
    pub portal: &'a RemoteDesktop,
    pub session: &'a Session<RemoteDesktop>,
    pub node: u32,
    pub logical: (u32, u32),
}

fn state(down: bool) -> KeyState {
    if down {
        KeyState::Pressed
    } else {
        KeyState::Released
    }
}
fn coord(value: u16, edge: u32) -> f64 {
    f64::from(value) * f64::from(edge.saturating_sub(1)) / f64::from(u16::MAX)
}
fn button_id(b: Button) -> i32 {
    match b {
        Button::Left => 0x110,
        Button::Right => 0x111,
        Button::Middle => 0x112,
    }
}

fn keysym(c: char) -> Option<i32> {
    Some(match c {
        '\n' | '\r' => 0xff0d,
        '\u{8}' => 0xff08,
        '\t' => 0xff09,
        c if c.is_control() => return None,
        c if c as u32 <= 255 => c as i32,
        c => 0x0100_0000 | c as i32,
    })
}
#[derive(Default)]
struct Held {
    keys: BTreeSet<u16>,
    buttons: BTreeSet<Button>,
}

impl Access<'_> {
    async fn release(&self, held: &mut Held) -> Result<()> {
        for button in std::mem::take(&mut held.buttons) {
            self.portal
                .notify_pointer_button(
                    self.session,
                    button_id(button),
                    KeyState::Released,
                    Default::default(),
                )
                .await?;
        }
        for code in std::mem::take(&mut held.keys) {
            self.portal
                .notify_keyboard_keycode(
                    self.session,
                    code.into(),
                    KeyState::Released,
                    Default::default(),
                )
                .await?;
        }
        Ok(())
    }

    async fn input(&self, held: &mut Held, event: Input) -> Result<()> {
        let portal = self.portal;
        let session = self.session;
        match event {
            Input::Move { x, y } => {
                portal
                    .notify_pointer_motion_absolute(
                        session,
                        self.node,
                        coord(x, self.logical.0),
                        coord(y, self.logical.1),
                        Default::default(),
                    )
                    .await?
            }
            Input::Button { button, down } => {
                let changed = if down {
                    held.buttons.insert(button)
                } else {
                    held.buttons.remove(&button)
                };
                if changed {
                    portal
                        .notify_pointer_button(
                            session,
                            button_id(button),
                            state(down),
                            Default::default(),
                        )
                        .await?;
                }
            }
            Input::Scroll {
                horizontal,
                vertical,
            } => {
                for (axis, value) in [(Axis::Horizontal, horizontal), (Axis::Vertical, vertical)] {
                    if value != 0 {
                        portal
                            .notify_pointer_axis_discrete(
                                session,
                                axis,
                                i32::from(value.clamp(-16, 16)),
                                Default::default(),
                            )
                            .await?;
                    }
                }
            }
            Input::Key { code, down } => {
                // Ordinary typing / navigation keys. No power or system control events.
                if !matches!(code,1..=83|86..=98|100..=111|125|126) {
                    return Ok(());
                }
                let changed = if down {
                    held.keys.insert(code)
                } else {
                    held.keys.remove(&code)
                };
                if changed {
                    portal
                        .notify_keyboard_keycode(
                            session,
                            code.into(),
                            state(down),
                            Default::default(),
                        )
                        .await?;
                }
            }
            Input::Text(c) => {
                if let Some(sym) = keysym(c) {
                    for action in [KeyState::Pressed, KeyState::Released] {
                        portal
                            .notify_keyboard_keysym(session, sym, action, Default::default())
                            .await?;
                    }
                }
            }
            Input::Release => self.release(held).await?,
        }
        Ok(())
    }

    pub async fn run(self, mut seats: mpsc::Receiver<Seat>) -> Result<()> {
        ensure!(
            self.logical.0 > 0 && self.logical.1 > 0,
            "No logical screen size"
        );
        while let Some(mut seat) = seats.recv().await {
            let mut held = Held::default();
            while let Some(event) = seat.recv().await {
                if seat.is_closed() {
                    break;
                } // Do not replay queued input after a disconnect.
                self.input(&mut held, event).await?;
            }
            self.release(&mut held).await?;
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn logical_edges_and_symbols() {
        assert_eq!(coord(0, 1024), 0.);
        assert_eq!(coord(65535, 1024), 1023.);
        assert!((coord(32768, 768) - 383.5).abs() < 0.01);
        assert_eq!(keysym('A'), Some(65));
        assert_eq!(keysym('猫'), Some(0x0100732b));
        assert_eq!(keysym('\n'), Some(0xff0d));
        assert_eq!(keysym('\0'), None);
    }
}
