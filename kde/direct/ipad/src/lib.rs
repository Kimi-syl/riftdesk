//! Screen mapping and keyboard mapping shared by the UIKit app and host-side tests.
#![forbid(unsafe_code)]

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}
impl Point {
    pub const fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Viewport {
    view: Point,
    pixels: Point,
    zoom: f64,
    center: Point,
}

impl Default for Viewport {
    fn default() -> Self {
        Self {
            view: Point::new(1., 1.),
            pixels: Point::new(1., 1.),
            zoom: 1.,
            center: Point::new(0.5, 0.5),
        }
    }
}

impl Viewport {
    pub fn configure(&mut self, width: f64, height: f64, pixels: (usize, usize)) {
        self.view = Point::new(width.max(1.), height.max(1.));
        self.pixels = Point::new(pixels.0.max(1) as f64, pixels.1.max(1) as f64);
        self.clamp();
    }
    pub fn reset(&mut self) {
        self.zoom = 1.;
        self.center = Point::new(0.5, 0.5);
    }
    pub fn zoomed(&self) -> bool {
        self.zoom > 1.001
    }
    fn size(&self) -> Point {
        let scale = (self.view.x / self.pixels.x).min(self.view.y / self.pixels.y) * self.zoom;
        Point::new(self.pixels.x * scale, self.pixels.y * scale)
    }
    pub fn rect(&self) -> (Point, Point) {
        let s = self.size();
        (
            Point::new(
                self.view.x * 0.5 - self.center.x * s.x,
                self.view.y * 0.5 - self.center.y * s.y,
            ),
            s,
        )
    }
    fn clamp(&mut self) {
        let size = self.size();
        for (value, length, viewport) in [
            (&mut self.center.x, size.x, self.view.x),
            (&mut self.center.y, size.y, self.view.y),
        ] {
            let edge = (viewport / length * 0.5).min(0.5);
            *value = value.clamp(edge, 1. - edge);
        }
    }
    pub fn pan(&mut self, by: Point) {
        let size = self.size();
        self.center.x -= by.x / size.x;
        self.center.y -= by.y / size.y;
        self.clamp();
    }
    pub fn zoom(&mut self, at: Point, factor: f64) {
        if !factor.is_finite() || factor <= 0. {
            return;
        }
        let before = self.normalized(at);
        self.zoom = (self.zoom * factor).clamp(1., 6.);
        let after = self.normalized(at);
        self.center.x += before.x - after.x;
        self.center.y += before.y - after.y;
        self.clamp();
    }
    fn normalized(&self, point: Point) -> Point {
        let (origin, size) = self.rect();
        Point::new((point.x - origin.x) / size.x, (point.y - origin.y) / size.y)
    }
    pub fn direct(&self, point: Point) -> Option<Point> {
        let p = self.normalized(point);
        ((0.0..=1.).contains(&p.x) && (0.0..=1.).contains(&p.y)).then_some(p)
    }
    pub fn relative(&self, last: Point, delta: Point) -> Point {
        let s = self.size();
        Point::new(
            (last.x + delta.x * 1.35 / s.x).clamp(0., 1.),
            (last.y + delta.y * 1.35 / s.y).clamp(0., 1.),
        )
    }
}

/// Convert UIKit USB keyboard usages to Linux evdev. The host validates
/// against its own allowlist and releases all held keys when the seat closes.
pub fn evdev(usage: isize) -> Option<u16> {
    let code = match usage {
        4..=29 => [
            30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47,
            17, 45, 21, 44,
        ][usage as usize - 4],
        30..=39 => usage as u16 - 28,
        40..=57 => [
            28, 1, 14, 15, 57, 12, 13, 26, 27, 43, 86, 39, 40, 41, 51, 52, 53, 58,
        ][usage as usize - 40],
        58..=67 => usage as u16 + 1,
        68 | 69 => usage as u16 + 19,
        73..=82 => [110, 102, 104, 111, 107, 109, 106, 105, 108, 103][usage as usize - 73],
        83..=99 => [
            69, 98, 55, 74, 78, 96, 79, 80, 81, 75, 76, 77, 71, 72, 73, 82, 83,
        ][usage as usize - 83],
        100 => 86,
        224..=231 => [29, 42, 56, 125, 97, 54, 100, 126][usage as usize - 224],
        _ => return None,
    };
    Some(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tablet_rotation_and_letterboxing() {
        let mut v = Viewport::default();
        v.configure(1024., 768., (2048, 1536));
        assert_eq!(v.direct(Point::new(0., 0.)), Some(Point::new(0., 0.)));
        assert_eq!(v.direct(Point::new(1024., 768.)), Some(Point::new(1., 1.)));
        v.configure(768., 1024., (2048, 1536));
        assert_eq!(v.direct(Point::new(50., 0.)), None);
        assert_eq!(v.direct(Point::new(384., 512.)), Some(Point::new(0.5, 0.5)));
        assert_eq!(v.direct(Point::new(0., 224.)), Some(Point::new(0., 0.)));
    }
    #[test]
    fn pinch_preserves_focus_and_pan_cannot_lose_screen() {
        let mut v = Viewport::default();
        v.configure(1000., 700., (2000, 1400));
        let focus = Point::new(300., 200.);
        let before = v.direct(focus).unwrap();
        v.zoom(focus, 2.);
        let after = v.direct(focus).unwrap();
        assert!((before.x - after.x).abs() < 1e-9 && (before.y - after.y).abs() < 1e-9);
        v.pan(Point::new(10000., -10000.));
        assert_eq!(v.direct(Point::new(0., 700.)), Some(Point::new(0., 1.)));
        assert_eq!(
            v.relative(before, Point::new(-9000., 9000.)),
            Point::new(0., 1.)
        );
        v.reset();
        assert!(!v.zoomed());
    }
    #[test]
    fn hardware_navigation_modifiers_and_unknowns() {
        for (usage, code) in [
            (4, 30),
            (29, 44),
            (40, 28),
            (43, 15),
            (79, 106),
            (82, 103),
            (224, 29),
            (227, 125),
            (69, 88),
        ] {
            assert_eq!(evdev(usage), Some(code));
        }
        for usage in [-1, 0, 102, 255, isize::MAX] {
            assert_eq!(evdev(usage), None);
        }
    }
}
