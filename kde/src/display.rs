// KRDP forwards the requested logical size to KWin, which multiplies by DPR.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Display {
    pub width: u32,
    pub height: u32,
    pub scale: u32,
    pub progressive: bool,
}

impl Display {
    pub fn logical(self) -> (u32, u32) {
        let points = |pixels| (pixels * 100 + self.scale / 2) / self.scale;
        (points(self.width), points(self.height))
    }

    pub fn mode(self) -> String {
        let (w, h) = self.logical();
        format!("{w}x{h}@{}", self.scale as f32 / 100.)
    }

    pub fn pixels(self) -> (u32, u32) {
        let (w, h) = self.logical();
        let pixels = |points| (points * self.scale + 50) / 100;
        (pixels(w), pixels(h))
    }

    pub fn config(self) -> String {
        let codec = if self.progressive {
            "Environment=KRDP_DISABLE_H264=1\n"
        } else {
            ""
        };
        format!("# RiftDesk {} {} {}\n[Service]\n{codec}Restart=on-failure\nRestartSec=2s\nExecStart=\nExecStart=/usr/bin/krdpserver --plasma --virtual-monitor {}\n",self.width,self.height,self.scale,self.mode())
    }

    pub fn saved(text: &str) -> Option<Self> {
        let mut fields = text
            .lines()
            .next()?
            .strip_prefix("# RiftDesk ")?
            .split_whitespace();
        let d = Self {
            progressive: text
                .lines()
                .any(|line| line == "Environment=KRDP_DISABLE_H264=1"),
            width: fields.next()?.parse().ok()?,
            height: fields.next()?.parse().ok()?,
            scale: fields.next()?.parse().ok()?,
        };
        ((640..=4096).contains(&d.width)
            && (640..=4096).contains(&d.height)
            && matches!(d.scale, 100 | 125 | 150 | 175 | 200)
            && text == d.config())
        .then_some(d)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retina() {
        for (width, height, scale, expected) in [
            (2048, 1536, 200, "1024x768@2"),
            (2560, 1440, 200, "1280x720@2"),
            (1668, 2388, 200, "834x1194@2"),
            (2560, 1440, 125, "2048x1152@1.25"),
            (2048, 1536, 100, "2048x1536@1"),
        ] {
            let d = Display {
                progressive: false,
                width,
                height,
                scale,
            };
            assert_eq!(d.mode(), expected);
            assert_eq!(d.pixels(), (width, height));
            assert_eq!(Display::saved(&d.config()), Some(d));
            let rgb = Display {
                progressive: true,
                ..d
            };
            assert!(rgb.config().contains("Environment=KRDP_DISABLE_H264=1"));
            assert_eq!(Display::saved(&rgb.config()), Some(rgb));
        }
    }

    #[test]
    fn fractional_rounding_and_invalid_profiles() {
        let d = Display {
            progressive: false,
            width: 2048,
            height: 1536,
            scale: 150,
        };
        assert_eq!(d.logical(), (1365, 1024));
        assert_eq!(Display::saved("# RiftDesk 2048 1536 0"), None);
        assert_eq!(Display::saved(&d.config().replace("1365", "2048")), None);
    }
}
