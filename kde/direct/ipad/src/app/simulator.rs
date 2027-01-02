//! Never compiled into a physical device build. A fresh simulator talks only
//! to the fixture on the Mac's loopback interface and drives real UIKit state.
use super::*;
use std::{path::PathBuf, sync::Once};

fn directory() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap()).join("Documents")
}

impl Controller {
    pub(super) fn simulator_start(&self) {
        static INIT: Once = Once::new();
        INIT.call_once(|| {
            eprintln!("Activating simulator test");
            let Ok(link) = std::env::var("RIFT_SIMULATOR_TEST") else {
                return;
            };
            let host = link.parse::<Invitation>().unwrap();
            assert!(host.addr.ip().is_loopback());
            std::fs::create_dir_all(directory()).unwrap();
            self.prefill(&link);
            self.start();
            if self.ivars().client.borrow().is_none() {
                eprintln!(
                    "Client failed to start. {:?}",
                    self.widgets().message.text()
                );
            }
        });
    }

    pub(super) fn simulator_observe(&self, status: Status) {
        if std::env::var_os("RIFT_SIMULATOR_TEST").is_none() {
            return;
        }
        eprintln!("Simulator client {status:?}");
        match status {
            Status::Compare(code) => {
                std::fs::write(directory().join("compare"), format!("{code:06}")).unwrap();
            }
            Status::Live { control: true, .. } => {
                let m = self.ivars();
                assert!(!self.widgets().canvas.isHidden());
                assert!(self.widgets().image.image().is_some());
                let frames = m.last.borrow();
                let frame = frames.as_ref().unwrap();
                assert_eq!(frame.size(), (2048, 1536));
                let stripe = &frame.pixels()[..8];
                if stripe == [255, 0, 0, 255, 0, 0, 255, 255] {
                    static FIRST: Once = Once::new();
                    FIRST.call_once(|| {
                        self.send(Input::Key {
                            code: 29,
                            down: true,
                        });
                        std::fs::write(directory().join("live"), "live").unwrap();
                    });
                } else {
                    assert_eq!(stripe, [0, 0, 255, 255, 255, 0, 0, 255]);
                    static SECOND: Once = Once::new();
                    SECOND.call_once(|| {
                        self.press_key(28);
                        std::fs::write(directory().join("resumed"), "resumed").unwrap();
                    });
                }
            }
            _ => {}
        }
    }
}
