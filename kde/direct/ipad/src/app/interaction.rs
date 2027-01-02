//! UIKit owns recognizers while their target controller is visible. All input
//! passes through the same permission and foreground gate on the Rust client.
use super::*;
use crate::widgets::SENTINEL;
use objc2_core_foundation::CGPoint;
use rift::Button;
use riftdesk_ipad::evdev;

fn state(g: &UIGestureRecognizer) -> UIGestureRecognizerState {
    // SAFETY: -[UIGestureRecognizer state] returns NSInteger, represented by
    // UIGestureRecognizerState. The bindings expose only the subclass setter.
    unsafe { msg_send![g, state] }
}

impl Controller {
    pub(super) fn install_gestures(&self, canvas: &UIView) {
        let mtm = self.mtm();
        // SAFETY: each selector on Controller accepts the matching UIKit class.
        // The canvas retains its recognizers. UIKit keeps a weak action target.
        unsafe {
            let tap = |count, secondary| {
                let g = UITapGestureRecognizer::initWithTarget_action(
                    UITapGestureRecognizer::alloc(mtm),
                    Some(self),
                    Some(sel!(tap:)),
                );
                g.setNumberOfTouchesRequired(count);
                if secondary {
                    g.setButtonMaskRequired(UIEventButtonMask::Secondary);
                }
                canvas.addGestureRecognizer(&g);
                g
            };
            let left = tap(1, false);
            let right = tap(2, false);
            left.requireGestureRecognizerToFail(&right);
            tap(1, true);
            let hold = UILongPressGestureRecognizer::initWithTarget_action(
                UILongPressGestureRecognizer::alloc(mtm),
                Some(self),
                Some(sel!(hold:)),
            );
            hold.setMinimumPressDuration(0.38);
            canvas.addGestureRecognizer(&hold);
            let pinch = UIPinchGestureRecognizer::initWithTarget_action(
                UIPinchGestureRecognizer::alloc(mtm),
                Some(self),
                Some(sel!(pinch:)),
            );
            canvas.addGestureRecognizer(&pinch);
            for count in [1, 2] {
                let pan = UIPanGestureRecognizer::initWithTarget_action(
                    UIPanGestureRecognizer::alloc(mtm),
                    Some(self),
                    Some(sel!(movePointer:)),
                );
                pan.setMinimumNumberOfTouches(count);
                pan.setMaximumNumberOfTouches(count);
                if count == 2 {
                    pan.setAllowedScrollTypesMask(UIScrollTypeMask::All);
                }
                canvas.addGestureRecognizer(&pan);
            }
            let hover = UIHoverGestureRecognizer::initWithTarget_action(
                UIHoverGestureRecognizer::alloc(mtm),
                Some(self),
                Some(sel!(hover:)),
            );
            canvas.addGestureRecognizer(&hover);
        }
    }

    fn at(&self, g: &UIGestureRecognizer) -> Point {
        let p = g.locationInView(Some(&self.widgets().canvas));
        Point::new(p.x, p.y)
    }
    fn pointer(&self, p: Option<Point>) -> bool {
        let Some(p) = p else { return false };
        self.ivars().point.set(Some(p));
        let coord = |value: f64| (value * f64::from(u16::MAX)).round() as u16;
        self.send(Input::Move {
            x: coord(p.x),
            y: coord(p.y),
        });
        true
    }

    fn position(&self, at: Point) -> bool {
        let m = self.ivars();
        if m.trackpad.get() {
            self.pointer(Some(m.point.get().unwrap_or(Point::new(0.5, 0.5))))
        } else {
            self.pointer(m.viewport.get().direct(at))
        }
    }

    fn move_by(&self, at: Point, delta: Point) {
        let m = self.ivars();
        let viewport = m.viewport.get();
        let p = if m.trackpad.get() {
            Some(viewport.relative(m.point.get().unwrap_or(Point::new(0.5, 0.5)), delta))
        } else {
            viewport.direct(at)
        };
        self.pointer(p);
    }

    pub(super) fn click(&self, g: &UITapGestureRecognizer) {
        if !self.ivars().control.get() || !self.position(self.at(g)) {
            return;
        }
        let button = if g.numberOfTouchesRequired() == 2
            || g.buttonMaskRequired() == UIEventButtonMask::Secondary
        {
            Button::Right
        } else {
            Button::Left
        };
        self.send(Input::Button { button, down: true });
        self.send(Input::Button {
            button,
            down: false,
        });
        self.clear_modifiers();
    }

    pub(super) fn hover_move(&self, g: &UIHoverGestureRecognizer) {
        if matches!(
            state(g),
            UIGestureRecognizerState::Began | UIGestureRecognizerState::Changed
        ) {
            self.pointer(self.ivars().viewport.get().direct(self.at(g)));
        }
    }

    pub(super) fn long_press(&self, g: &UILongPressGestureRecognizer) {
        let m = self.ivars();
        let at = self.at(g);
        match state(g) {
            UIGestureRecognizerState::Began if m.control.get() && self.position(at) => {
                self.send(Input::Button {
                    button: Button::Left,
                    down: true,
                });
                m.drag.set(Some(at));
            }
            UIGestureRecognizerState::Changed => {
                if let Some(prev) = m.drag.get() {
                    self.move_by(at, Point::new(at.x - prev.x, at.y - prev.y));
                    m.drag.set(Some(at));
                }
            }
            _ => {
                if m.drag.take().is_some() {
                    self.send(Input::Button {
                        button: Button::Left,
                        down: false,
                    });
                    self.clear_modifiers();
                }
            }
        }
    }

    pub(super) fn motion(&self, g: &UIPanGestureRecognizer) {
        if !matches!(
            state(g),
            UIGestureRecognizerState::Began | UIGestureRecognizerState::Changed
        ) {
            return;
        }
        let canvas = Some(&*self.widgets().canvas);
        let translation = g.translationInView(canvas);
        let delta = Point::new(translation.x, translation.y);
        let m = self.ivars();
        let mut viewport = m.viewport.get();
        if g.minimumNumberOfTouches() == 1 {
            self.move_by(self.at(g), delta);
        } else if viewport.zoomed() && g.numberOfTouches() > 0 {
            viewport.pan(delta);
            m.viewport.set(viewport);
            self.project();
        } else {
            const STEP: f64 = 23.;
            let lines = |delta: f64| (-delta / STEP).clamp(-16., 16.) as i16;
            let (horizontal, vertical) = (lines(delta.x), lines(delta.y));
            if horizontal != 0 || vertical != 0 {
                self.send(Input::Scroll {
                    horizontal,
                    vertical,
                });
                g.setTranslation_inView(
                    CGPoint::new(
                        delta.x + f64::from(horizontal) * STEP,
                        delta.y + f64::from(vertical) * STEP,
                    ),
                    canvas,
                );
            }
            return;
        }
        g.setTranslation_inView(CGPoint::new(0., 0.), canvas);
    }

    pub(super) fn zoom(&self, g: &UIPinchGestureRecognizer) {
        if matches!(
            state(g),
            UIGestureRecognizerState::Began | UIGestureRecognizerState::Changed
        ) {
            let mut view = self.ivars().viewport.get();
            view.zoom(self.at(g), g.scale());
            g.setScale(1.);
            self.ivars().viewport.set(view);
            self.project();
        }
    }

    pub(super) fn toggle_keyboard(&self) {
        let ui = self.widgets();
        self.release();
        if ui.typing.isFirstResponder() {
            ui.typing.resignFirstResponder();
            self.becomeFirstResponder();
        } else if self.ivars().control.get() {
            ui.typing.becomeFirstResponder();
        }
        ui.shortcuts.setHidden(!ui.typing.isFirstResponder());
        ui.root.setNeedsLayout();
    }

    pub(super) fn type_text(&self, field: &UITextField) {
        if field.markedTextRange().is_some() {
            return;
        }
        let content = field.text().map(|s| s.to_string()).unwrap_or_default();
        field.setText(Some(&NSString::from_str(SENTINEL)));
        if content.is_empty() {
            self.press_key(14);
            return;
        }
        let text = content.strip_prefix(SENTINEL).unwrap_or(&content);
        if text.chars().count() > 64 {
            self.hint("Send at most 64 characters at once");
            return;
        }
        for ch in text.chars() {
            if self.ivars().modifiers.get() != 0 && ch.is_ascii_alphabetic() {
                let usage = (ch.to_ascii_lowercase() as u8 - b'a') as isize + 4;
                if let Some(code) = evdev(usage) {
                    self.press_key(code);
                }
            } else {
                self.send(Input::Text(ch));
                self.clear_modifiers();
            }
        }
    }

    pub(super) fn hardware(&self, keys: &NSSet<UIPress>, down: bool) -> bool {
        if !self.ivars().control.get() || self.widgets().typing.isFirstResponder() {
            return false;
        }
        let mut handled = false;
        for press in keys.allObjects().iter() {
            if let Some(key) = press.key(self.mtm())
                && let Some(code) = evdev(key.keyCode().0)
            {
                self.send(Input::Key { code, down });
                handled = true;
            }
        }
        handled
    }
    pub(super) fn press_key(&self, code: u16) {
        self.send(Input::Key { code, down: true });
        self.send(Input::Key { code, down: false });
        self.clear_modifiers();
    }
    pub(super) fn shortcut_key(&self, code: u16) {
        match code {
            0 => self.toggle_keyboard(),
            29 | 56 => {
                let bit = if code == 29 { 1 } else { 2 };
                let flags = self.ivars().modifiers.get() ^ bit;
                self.ivars().modifiers.set(flags);
                let down = flags & bit != 0;
                self.send(Input::Key { code, down });
                self.widgets().modifier(code, down);
            }
            _ => self.press_key(code),
        }
    }
    fn clear_modifiers(&self) {
        let flags = self.ivars().modifiers.replace(0);
        for (bit, code) in [(1, 29), (2, 56)] {
            if flags & bit != 0 {
                self.send(Input::Key { code, down: false });
                self.widgets().modifier(code, false);
            }
        }
    }
    pub(super) fn release(&self) {
        self.ivars().drag.set(None);
        self.clear_modifiers();
        self.send(Input::Release);
    }
}
