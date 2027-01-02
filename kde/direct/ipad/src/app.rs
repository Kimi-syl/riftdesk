use crate::{
    render, storage,
    widgets::{Widgets, text, title},
};
use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained, sel,
};
use objc2_foundation::{
    NSBundle, NSObjectProtocol, NSRunLoop, NSRunLoopCommonModes, NSSet, NSString,
};
use objc2_quartz_core::CADisplayLink;
use objc2_ui_kit::*;
use rift::{
    Denied, Input,
    channel::Invitation,
    client::{Client, Status},
    video::Frame,
};
use riftdesk_ipad::{Point, Viewport};
use std::{
    cell::{Cell, OnceCell, RefCell},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::runtime::{Builder, Runtime};

mod interaction;
#[cfg(all(target_abi = "sim", feature = "simulator-test"))]
mod simulator;

#[derive(Default)]
pub struct Model {
    ui: OnceCell<Widgets>,
    link: OnceCell<Retained<CADisplayLink>>,
    runtime: OnceCell<Runtime>,
    client: RefCell<Option<Client>>,
    host: Cell<Option<Invitation>>,
    status: Cell<Option<Status>>,
    active: Cell<bool>,
    control: Cell<bool>,
    full: Cell<bool>,
    trackpad: Cell<bool>,
    point: Cell<Option<Point>>,
    drag: Cell<Option<Point>>,
    modifiers: Cell<u8>,
    viewport: Cell<Viewport>,
    last: RefCell<Option<Arc<Frame>>>,
    keyboard_top: Cell<f64>,
    banner_until: Cell<Option<Instant>>,
}

define_class!(
    #[unsafe(super(UIViewController))]
    #[thread_kind = MainThreadOnly]
    #[name = "RiftController"]
    #[ivars = Model]
    pub struct Controller;
    unsafe impl NSObjectProtocol for Controller {}
    unsafe impl UITextFieldDelegate for Controller {
        #[unsafe(method(textFieldShouldReturn:))]
        fn should_return(&self,_field:&UITextField) -> bool {
            self.press_key(28);
            false
        }
    }

    impl Controller {
        #[unsafe(method(viewDidLoad))]
        fn load(&self) {
            // SAFETY: UIViewController's no-argument lifecycle method.
            let _: () = unsafe { msg_send![super(self), viewDidLoad] };
            let ui = Widgets::new(self, self.view().expect("Controller has a view after loading"));
            self.install_gestures(&ui.canvas);
            let _ = self.ivars().ui.set(ui);
            self.ivars().trackpad.set(storage::trackpad());
            self.home();
            // SAFETY: this main-run-loop link targets the tick: method below.
            // Its retain cycle is broken at sceneDidDisconnect.
            let link = unsafe {
                let link = CADisplayLink::displayLinkWithTarget_selector(self,sel!(tick:));
                link.setPaused(true);
                link.addToRunLoop_forMode(&NSRunLoop::mainRunLoop(), NSRunLoopCommonModes);
                link
            };
            let _ = self.ivars().link.set(link);
        }

        #[unsafe(method(viewDidLayoutSubviews))]
        fn layout(&self) {
            // SAFETY: UIViewController's no-argument lifecycle method.
            let _: () = unsafe { msg_send![super(self), viewDidLayoutSubviews] };
            if let Some(ui) = self.ivars().ui.get() {
                ui.layout();
                self.project();
            }
        }

        #[unsafe(method(prefersStatusBarHidden))]
        fn hide_status_bar(&self) -> bool { self.ivars().full.get() }

        #[unsafe(method(canBecomeFirstResponder))]
        fn can_respond(&self) -> bool { self.ivars().control.get() }

        #[unsafe(method(tick:))]
        fn tick(&self, _sender: &CADisplayLink) { self.refresh(); }

        #[unsafe(method(connect:))]
        fn connect(&self, _sender: &UIControl) { self.start(); }

        #[unsafe(method(secondary:))]
        fn secondary(&self, _sender: &UIButton) {
            if self.ivars().client.borrow().is_some() {
                self.finish("Disconnected. Tap Connect when you want to return.");
            } else {
                storage::save(None);
                self.home();
            }
        }

        #[unsafe(method(mode:))]
        fn mode(&self, _sender: &UIButton) {
            let on = !self.ivars().trackpad.get();
            self.ivars().trackpad.set(on);
            storage::set_trackpad(on);
            self.widgets().trackpad(on);
            self.hint(if on { "Drag to move • Tap to click • Hold to drag" } else { "Tap a point • Two fingers to right-click • Pinch to zoom" });
        }

        #[unsafe(method(keyboard:))]
        fn keyboard(&self, _sender: &UIButton) { self.toggle_keyboard(); }
        #[unsafe(method(typed:))]
        fn typed(&self, sender: &UITextField) { self.type_text(sender); }
        #[unsafe(method(shortcut:))]
        fn shortcut(&self, sender: &UIButton) { self.shortcut_key(sender.tag() as u16); }

        #[unsafe(method(fit:))]
        fn fit(&self, _sender: &UIButton) {
            self.ivars().viewport.set(Viewport::default());
            self.project();
        }
        #[unsafe(method(expand:))]
        fn expand(&self, _sender: &UIButton) {
            let m = self.ivars();
            m.full.set(!m.full.get());
            self.setNeedsStatusBarAppearanceUpdate();
            self.widgets().desktop(true, m.full.get(), m.control.get());
        }

        #[unsafe(method(tap:))]
        fn tap(&self, g: &UITapGestureRecognizer) { self.click(g); }
        #[unsafe(method(hold:))]
        fn hold(&self, g: &UILongPressGestureRecognizer) { self.long_press(g); }
        #[unsafe(method(movePointer:))]
        fn move_pointer(&self, g: &UIPanGestureRecognizer) { self.motion(g); }
        #[unsafe(method(pinch:))]
        fn pinch(&self, g: &UIPinchGestureRecognizer) { self.zoom(g); }
        #[unsafe(method(hover:))]
        fn hover(&self, g: &UIHoverGestureRecognizer) { self.hover_move(g); }

        #[unsafe(method(pressesBegan:withEvent:))]
        fn key_down(&self, keys: &NSSet<UIPress>, event: Option<&UIPressesEvent>) {
            if !self.hardware(keys,true) {
                // SAFETY: forwarding the original UIKit arguments to UIResponder.
                unsafe { let _: () = msg_send![super(self), pressesBegan:keys, withEvent:event]; }
            }
        }
        #[unsafe(method(pressesEnded:withEvent:))]
        fn key_up(&self, keys: &NSSet<UIPress>, event: Option<&UIPressesEvent>) {
            if !self.hardware(keys,false) {
                // SAFETY: forwarding the original UIKit arguments to UIResponder.
                unsafe { let _: () = msg_send![super(self), pressesEnded:keys, withEvent:event]; }
            }
        }
        #[unsafe(method(pressesCancelled:withEvent:))]
        fn keys_cancelled(&self, keys: &NSSet<UIPress>, event: Option<&UIPressesEvent>) {
            self.release();
            // SAFETY: forwarding the original UIKit arguments to UIResponder.
            unsafe { let _: () = msg_send![super(self), pressesCancelled:keys, withEvent:event]; }
        }
    }
);

impl Controller {
    pub fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(Model::default());
        // SAFETY: designated initializer with no nib or custom bundle.
        unsafe {
            msg_send![super(this), initWithNibName: Option::<&NSString>::None, bundle: Option::<&NSBundle>::None]
        }
    }

    fn widgets(&self) -> &Widgets {
        self.ivars().ui.get().expect("Actions follow viewDidLoad")
    }

    fn home(&self) {
        let ui = self.widgets();
        ui.desktop(false, false, false);
        ui.code.setHidden(true);
        ui.banner.setHidden(true);
        ui.address.setHidden(false);
        ui.address.setEnabled(true);
        ui.primary.setEnabled(true);
        title(&ui.primary, "Connect");
        title(&ui.secondary, "Forget host");
        if let Some(host) = storage::saved() {
            ui.address
                .setText(Some(&NSString::from_str(&host.to_string())));
            text(
                &ui.message,
                &format!(
                    "Saved host  {}\nDevice key  {}",
                    host.addr,
                    host.host.label()
                ),
            );
            ui.secondary.setEnabled(true);
        } else {
            ui.address.setText(None);
            text(
                &ui.message,
                "Scan the host QR with Camera or paste its link here. Enable pairing on Fedora for first use.",
            );
            ui.secondary.setEnabled(false);
        }
    }

    pub fn prefill(&self, url: &str) {
        if self.ivars().client.borrow().is_some() {
            return;
        }
        let ui = self.widgets();
        if let Ok(host) = url.parse::<Invitation>() {
            ui.address
                .setText(Some(&NSString::from_str(&host.to_string())));
            text(
                &ui.message,
                &format!(
                    "Check this host before connecting.\n{}   •   {}",
                    host.addr,
                    host.host.label()
                ),
            );
        } else {
            text(
                &ui.message,
                "Invalid host link. Scan the QR shown by RiftDesk on Fedora.",
            );
        }
    }

    fn start(&self) {
        let m = self.ivars();
        if !m.active.get() {
            return;
        }
        if let Some(client) = m.client.borrow().as_ref() {
            if matches!(client.status(), Status::Waiting { .. }) {
                client.retry();
            }
            return;
        }
        let ui = self.widgets();
        let link = ui.address.text().map(|s| s.to_string()).unwrap_or_default();
        let host = match link.parse::<Invitation>() {
            Ok(host) => host,
            Err(error) => {
                text(&ui.message, &error.to_string());
                return;
            }
        };
        ui.address.resignFirstResponder();
        let identity = match storage::identity() {
            Ok(id) => id,
            Err(error) => {
                text(&ui.message, &format!("iPad Keychain unavailable. {error}"));
                return;
            }
        };
        if m.runtime.get().is_none() {
            match Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
            {
                Ok(rt) => {
                    let _ = m.runtime.set(rt);
                }
                Err(error) => {
                    text(&ui.message, &format!("Could not start networking. {error}"));
                    return;
                }
            }
        }
        let _guard = m.runtime.get().unwrap().enter();
        m.host.set(Some(host));
        m.client
            .replace(Some(Client::start(Arc::new(identity), host)));
        m.link.get().unwrap().setPaused(false);
        self.refresh();
    }

    pub fn foreground(&self, active: bool) {
        let m = self.ivars();
        let Some(ui) = m.ui.get() else { return };
        ui.cover.setHidden(active);
        if !active {
            self.release();
            m.control.set(false);
            ui.typing.resignFirstResponder();
            self.idle(false);
        }
        if m.active.replace(active) == active {
            return;
        }
        if let Some(client) = m.client.borrow().as_ref() {
            client.foreground(active);
        }
        m.status.set(None);
        m.link
            .get()
            .unwrap()
            .setPaused(!active || m.client.borrow().is_none());
        if active {
            #[cfg(all(target_abi = "sim", feature = "simulator-test"))]
            self.simulator_start();
            self.refresh();
        }
    }

    pub fn close(&self) {
        if let Some(link) = self.ivars().link.get() {
            link.invalidate();
        }
        self.ivars().client.take();
        self.idle(false);
    }

    fn finish(&self, reason: &str) {
        let m = self.ivars();
        let ui = self.widgets();
        m.client.take();
        m.link.get().unwrap().setPaused(true);
        m.status.set(None);
        m.host.set(None);
        m.control.set(false);
        m.full.set(false);
        m.point.set(None);
        m.viewport.set(Viewport::default());
        m.banner_until.set(None);
        self.release();
        self.setNeedsStatusBarAppearanceUpdate();
        self.idle(false);
        ui.typing.resignFirstResponder();
        self.resignFirstResponder();
        ui.image.setImage(None);
        m.last.take();
        self.home();
        text(&ui.message, reason);
    }

    fn idle(&self, disabled: bool) {
        UIApplication::sharedApplication(self.mtm()).setIdleTimerDisabled(disabled);
    }

    fn refresh(&self) {
        let m = self.ivars();
        if !m.active.get() {
            return;
        }
        let ui = self.widgets();
        let Some((status, frame)) = m.client.borrow().as_ref().map(|c| (c.status(), c.frame()))
        else {
            return;
        };
        let mut changed = false;
        if matches!(status, Status::Live { .. })
            && let Some(frame) = frame
            && !m
                .last
                .borrow()
                .as_ref()
                .is_some_and(|f| Arc::ptr_eq(f, &frame))
        {
            let Some(image) = render::image(&frame) else {
                self.finish("Unable to draw this resolution. Try a smaller display.");
                return;
            };
            let pixels = frame.size();
            ui.image.setImage(Some(&image));
            let previous = m.last.replace(Some(frame));
            #[cfg(all(target_abi = "sim", feature = "simulator-test"))]
            {
                changed = true;
            }
            if !previous.is_some_and(|f| f.size() == pixels) {
                m.viewport.set(Viewport::default());
                self.project();
                changed = true;
            }
        }
        let top = ui.keyboard_top();
        if m.keyboard_top.replace(top) != top
            || ui.shortcuts.isHidden() == (m.control.get() && ui.typing.isFirstResponder())
        {
            ui.shortcuts
                .setHidden(!m.control.get() || !ui.typing.isFirstResponder());
            ui.root.setNeedsLayout();
        }
        if m.banner_until.get().is_some_and(|t| Instant::now() >= t) {
            m.banner_until.set(None);
            ui.banner.setHidden(true);
        }
        let previous = m.status.replace(Some(status));
        if !changed && previous == Some(status) {
            return;
        }
        match status {
            Status::Denied(error) => self.finish(match error {
                Denied::Rejected => "The host declined pairing or the comparison timed out.",
                Denied::PairingClosed => {
                    "On Fedora, allow pairing for two minutes, then tap Connect again."
                }
                Denied::Busy => "Another device is controlling this host. Disconnect it first.",
                Denied::Revoked => "This iPad was removed from the host’s trusted devices.",
                Denied::Stopped => "Sharing was stopped on Fedora.",
            }),
            Status::Disconnected => self.finish("Disconnected."),
            Status::Live {
                control,
                latency_ms,
            } => {
                let Some((w, h)) = m.last.borrow().as_ref().map(|f| f.size()) else {
                    return;
                };
                let entering =
                    !matches!(previous, Some(Status::Live { .. })) || m.control.get() != control;
                m.control.set(control);
                if entering {
                    if storage::saved() != m.host.get() {
                        storage::save(m.host.get());
                    }
                    self.idle(true);
                    ui.desktop(true, m.full.get(), control);
                    if control && !ui.typing.isFirstResponder() {
                        self.becomeFirstResponder();
                    }
                    ui.banner.setHidden(true);
                    m.banner_until.set(None);
                }
                let latency = latency_ms
                    .map(|n| format!("  •  {n} ms"))
                    .unwrap_or_default();
                let access = if control { "" } else { "View only  •  " };
                text(&ui.stats, &format!("{access}{w} × {h}  •  4:4:4{latency}"));
            }
            status => {
                self.idle(false);
                self.release();
                m.control.set(false);
                ui.typing.resignFirstResponder();
                self.resignFirstResponder();
                let compare = matches!(status, Status::Compare(_));
                if compare {
                    ui.image.setImage(None);
                    m.last.take();
                }
                let desktop = m.last.borrow().is_some();
                ui.desktop(desktop, m.full.get(), false);
                m.banner_until.set(None);
                ui.banner.setHidden(!desktop);
                ui.address.setEnabled(false);
                ui.address.setHidden(compare);
                ui.code.setHidden(!compare);
                let waiting = matches!(status, Status::Waiting { .. });
                ui.primary.setEnabled(waiting);
                title(
                    &ui.primary,
                    if waiting {
                        "Retry now"
                    } else if compare {
                        "Pairing…"
                    } else {
                        "Connecting…"
                    },
                );
                ui.secondary.setEnabled(true);
                title(&ui.secondary, "Cancel");
                let message = match status {
                    Status::Waiting { seconds } if !desktop => format!(
                        "Host unreachable. Check the network and host link. Retrying automatically in {seconds}s."
                    ),
                    Status::Waiting { seconds } => {
                        format!("Reconnecting automatically in {seconds}s…")
                    }
                    Status::Compare(code) => {
                        text(
                            &ui.code,
                            &format!("{:03}   {:03}", code / 1000, code % 1000),
                        );
                        "Check both screens. Approve this iPad on Fedora only if the six digits match.".into()
                    }
                    Status::Paused | Status::Resuming => "Resuming your desktop…".into(),
                    _ if desktop => "Reconnecting…".into(),
                    _ => "Connecting securely to your desktop…".into(),
                };
                text(&ui.message, &message);
                text(&ui.banner, &message);
                text(&ui.stats, "Input paused");
            }
        }
        #[cfg(all(target_abi = "sim", feature = "simulator-test"))]
        self.simulator_observe(status);
    }

    fn hint(&self, value: &str) {
        let ui = self.widgets();
        text(&ui.banner, value);
        ui.banner.setHidden(false);
        self.ivars()
            .banner_until
            .set(Some(Instant::now() + Duration::from_secs(3)));
    }

    fn project(&self) {
        let m = self.ivars();
        let mut view = m.viewport.get();
        if let Some(frame) = m.last.borrow().as_ref() {
            self.widgets().project(&mut view, frame.size());
            m.viewport.set(view);
        }
    }

    fn send(&self, event: Input) {
        let m = self.ivars();
        if m.active.get()
            && m.control.get()
            && let Some(client) = m.client.borrow().as_ref()
        {
            client.send(event);
        }
    }
}
