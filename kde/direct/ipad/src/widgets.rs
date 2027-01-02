//! Manual frames keep the image and its input transform in the same coordinate
//! system, including while resizing with Stage Manager or a docked keyboard.
use crate::{app::Controller, storage};
use objc2::{MainThreadOnly, rc::Retained, runtime::Sel, sel};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::NSString;
use objc2_ui_kit::*;
use riftdesk_ipad::Viewport;

const INK: u32 = 0x142E38;
const MUTED: u32 = 0x455F69;
const TEAL: u32 = 0x006B63;
const PALE: u32 = 0xDBF4EC;
const WHITE: u32 = 0xFFFFFF;
const CLOUD: u32 = 0xEEF5F5;
const DARK: u32 = 0x0A171B;
const TOOL: u32 = 0x234049;
const RED: u32 = 0x993538;
pub const SENTINEL: &str = "\u{200b}";

fn color(hex: u32) -> Retained<UIColor> {
    let c = |shift| f64::from((hex >> shift) & 255_u32) / 255.;
    UIColor::colorWithRed_green_blue_alpha(c(16), c(8), c(0), 1.)
}

fn place(view: &UIView, x: f64, y: f64, w: f64, h: f64) {
    view.setFrame(CGRect::new(
        CGPoint::new(x, y),
        CGSize::new(w.max(1.), h.max(1.)),
    ));
}

pub fn title(button: &UIButton, value: &str) {
    button.setTitle_forState(Some(&NSString::from_str(value)), UIControlState::Normal);
}

pub fn text(label: &UILabel, value: &str) {
    label.setText(Some(&NSString::from_str(value)));
}

fn label(parent: &UIView, value: &str, size: f64, bold: bool, ink: u32) -> Retained<UILabel> {
    let label = UILabel::new(parent.mtm());
    let font = if bold {
        UIFont::boldSystemFontOfSize(size)
    } else {
        UIFont::systemFontOfSize(size)
    };
    // SAFETY: UILabel's copy/strong properties retain the UIKit objects.
    unsafe {
        label.setFont(Some(&font));
        label.setTextColor(Some(&color(ink)));
    }
    label.setAdjustsFontSizeToFitWidth(true);
    label.setMinimumScaleFactor(0.75);
    text(&label, value);
    parent.addSubview(&label);
    label
}

fn input(parent: &UIView) -> Retained<UITextField> {
    let entry = UITextField::new(parent.mtm());
    entry.setAutocorrectionType(UITextAutocorrectionType::No);
    entry.setAutocapitalizationType(UITextAutocapitalizationType::None);
    entry.setSpellCheckingType(UITextSpellCheckingType::No);
    entry.setSmartQuotesType(UITextSmartQuotesType::No);
    entry.setSmartDashesType(UITextSmartDashesType::No);
    parent.addSubview(&entry);
    entry
}

fn panel(parent: &UIView, bg: u32, radius: f64) -> Retained<UIView> {
    let view = UIView::new(parent.mtm());
    view.setBackgroundColor(Some(&color(bg)));
    view.layer().setCornerRadius(radius);
    parent.addSubview(&view);
    view
}

pub struct Widgets {
    pub root: Retained<UIView>,
    pub card: Retained<UIView>,
    badge: Retained<UILabel>,
    headline: Retained<UILabel>,
    pub message: Retained<UILabel>,
    pub address: Retained<UITextField>,
    pub code: Retained<UILabel>,
    pub primary: Retained<UIButton>,
    pub secondary: Retained<UIButton>,
    note: Retained<UILabel>,
    pub canvas: Retained<UIView>,
    pub image: Retained<UIImageView>,
    pub bar: Retained<UIView>,
    pub stats: Retained<UILabel>,
    pub pointer: Retained<UIButton>,
    pub keyboard: Retained<UIButton>,
    fit: Retained<UIButton>,
    expand: Retained<UIButton>,
    disconnect: Retained<UIButton>,
    pub menu: Retained<UIButton>,
    pub typing: Retained<UITextField>,
    pub shortcuts: Retained<UIView>,
    keys: Vec<Retained<UIButton>>,
    pub banner: Retained<UILabel>,
    pub cover: Retained<UIView>,
    curtain: Retained<UILabel>,
}

impl Widgets {
    pub fn new(owner: &Controller, root: Retained<UIView>) -> Self {
        let mtm = owner.mtm();
        root.setOverrideUserInterfaceStyle(UIUserInterfaceStyle::Light);
        root.setBackgroundColor(Some(&color(CLOUD)));
        let button = |parent: &UIView, value: &str, bg, fg, action: Sel| {
            let button = UIButton::buttonWithType(UIButtonType::Custom, mtm);
            button.setBackgroundColor(Some(&color(bg)));
            button.setTitleColor_forState(Some(&color(fg)), UIControlState::Normal);
            button.setTitleColor_forState(Some(&color(0x79C6C2)), UIControlState::Highlighted);
            button.setTitleColor_forState(Some(&color(CLOUD)), UIControlState::Disabled);
            button.layer().setCornerRadius(10.);
            title(&button, value);
            if let Some(caption) = button.titleLabel() {
                // SAFETY: UIKit retains the font.
                unsafe { caption.setFont(Some(&UIFont::boldSystemFontOfSize(16.))) };
                caption.setAdjustsFontSizeToFitWidth(true);
                caption.setMinimumScaleFactor(0.65);
            }
            // SAFETY: all supplied selectors below name one-argument control
            // actions implemented on Controller. UIControl does not retain it.
            unsafe {
                button.addTarget_action_forControlEvents(
                    Some(owner),
                    action,
                    UIControlEvents::TouchUpInside,
                )
            }
            parent.addSubview(&button);
            button
        };
        let card = panel(&root, WHITE, 24.);
        let badge = label(
            &card,
            "R I F T D E S K     /     D I R E C T",
            13.,
            true,
            TEAL,
        );
        let headline = label(&card, "Your KDE desktop", 32., true, INK);
        let message = label(&card, "", 17., false, MUTED);
        message.setNumberOfLines(3);
        let address = input(&card);
        address.setBorderStyle(UITextBorderStyle::RoundedRect);
        address.setKeyboardType(UIKeyboardType::URL);
        address.setReturnKeyType(UIReturnKeyType::Go);
        address.setFont(Some(&UIFont::systemFontOfSize(16.)));
        address.setPlaceholder(Some(&NSString::from_str("Paste a riftdesk:// link")));
        let code = label(&card, "", 30., true, TEAL);
        code.setTextAlignment(NSTextAlignment::Center);
        code.setBackgroundColor(Some(&color(PALE)));
        code.layer().setCornerRadius(12.);
        code.setClipsToBounds(true);
        code.setHidden(true);
        let primary = button(&card, "Connect", TEAL, WHITE, sel!(connect:));
        let secondary = button(&card, "Forget host", CLOUD, INK, sel!(secondary:));
        let note = label(
            &card,
            "End-to-end encrypted    •    LAN or private VPN",
            14.,
            false,
            MUTED,
        );
        note.setTextAlignment(NSTextAlignment::Center);

        let canvas = panel(&root, DARK, 0.);
        canvas.setClipsToBounds(true);
        let image = UIImageView::new(mtm);
        canvas.addSubview(&image);
        let bar = panel(&root, DARK, 0.);
        let stats = label(&bar, "", 14., false, PALE);
        let pointer = button(&bar, "", TOOL, WHITE, sel!(mode:));
        let keyboard = button(&bar, "Keyboard", TOOL, WHITE, sel!(keyboard:));
        let fit = button(&bar, "Fit", TOOL, WHITE, sel!(fit:));
        let expand = button(&bar, "Full", TOOL, WHITE, sel!(expand:));
        let disconnect = button(&bar, "Disconnect", RED, WHITE, sel!(secondary:));
        let menu = button(&root, "Menu", TEAL, WHITE, sel!(expand:));
        menu.setAlpha(0.84);
        let typing = input(&root);
        typing.setDelegate(Some(objc2::runtime::ProtocolObject::from_ref(owner)));
        typing.setSecureTextEntry(true);
        typing.setText(Some(&NSString::from_str(SENTINEL)));
        // The editor only collects committed text, never retains the remote document.
        place(&typing, -4., -4., 1., 1.);
        // SAFETY: each selector has a single UIControl sender parameter.
        unsafe {
            address.addTarget_action_forControlEvents(
                Some(owner),
                sel!(connect:),
                UIControlEvents::EditingDidEndOnExit,
            );
            typing.addTarget_action_forControlEvents(
                Some(owner),
                sel!(typed:),
                UIControlEvents::EditingChanged,
            );
        }
        let shortcuts = panel(&root, DARK, 0.);
        let keys = [
            ("Esc", 1),
            ("Tab", 15),
            ("Ctrl", 29),
            ("Alt", 56),
            ("←", 105),
            ("↑", 103),
            ("↓", 108),
            ("→", 106),
            ("Done", 0),
        ]
        .into_iter()
        .map(|(name, code)| {
            let key = button(
                &shortcuts,
                name,
                if code == 0 { TEAL } else { TOOL },
                WHITE,
                sel!(shortcut:),
            );
            key.setTag(code);
            key
        })
        .collect();
        let banner = label(&root, "", 16., true, WHITE);
        banner.setTextAlignment(NSTextAlignment::Center);
        banner.setBackgroundColor(Some(&color(TEAL)));
        banner.setHidden(true);
        let cover = panel(&root, DARK, 0.);
        let curtain = label(&cover, "RiftDesk", 28., true, PALE);
        curtain.setTextAlignment(NSTextAlignment::Center);
        let ui = Self {
            root,
            card,
            badge,
            headline,
            message,
            address,
            code,
            primary,
            secondary,
            note,
            canvas,
            image,
            bar,
            stats,
            pointer,
            keyboard,
            fit,
            expand,
            disconnect,
            menu,
            typing,
            shortcuts,
            keys,
            banner,
            cover,
            curtain,
        };
        ui.desktop(false, false, false);
        ui.trackpad(storage::trackpad());
        ui
    }

    pub fn desktop(&self, showing: bool, full: bool, control: bool) {
        self.root
            .setBackgroundColor(Some(&color(if showing { DARK } else { CLOUD })));
        self.card.setHidden(showing);
        self.canvas.setHidden(!showing);
        self.bar.setHidden(!showing || full);
        self.menu.setHidden(!showing || !full);
        self.pointer.setHidden(!control);
        self.keyboard.setHidden(!control);
        self.shortcuts
            .setHidden(!showing || !control || !self.typing.isFirstResponder());
        self.root.setNeedsLayout();
    }

    pub fn trackpad(&self, on: bool) {
        title(&self.pointer, if on { "Trackpad" } else { "Touch" });
    }

    pub fn modifier(&self, code: u16, on: bool) {
        if let Some(button) = self.keys.iter().find(|k| k.tag() == code as isize) {
            button.setBackgroundColor(Some(&color(if on { TEAL } else { TOOL })));
        }
    }

    pub fn keyboard_top(&self) -> f64 {
        let frame = self.root.keyboardLayoutGuide().layoutFrame();
        let bottom = self.root.bounds().size.height - self.root.safeAreaInsets().bottom;
        if frame.origin.y > 0. && frame.size.height > 0. {
            frame.origin.y.min(bottom)
        } else {
            bottom
        }
    }

    pub fn layout(&self) {
        let size = self.root.bounds().size;
        let insets = self.root.safeAreaInsets();
        let (x, y) = (insets.left, insets.top);
        let w = (size.width - x - insets.right).max(1.);
        let bottom = self.keyboard_top();
        let h = (bottom - y).max(1.);
        let compact = h < 400.;
        let cw = (w - 28.).clamp(1., 508.);
        let pad = if cw < 360. { 16. } else { 32. };
        let line = (cw - 2. * pad).max(1.);
        let ch = if compact { 238. } else { 384. };
        place(
            &self.card,
            x + (w - cw) * 0.5,
            y + ((h - ch) * 0.46).max(0.),
            cw,
            ch,
        );
        self.badge.setHidden(compact);
        self.headline.setHidden(compact);
        self.note.setHidden(compact);
        place(&self.badge, pad, 26., line, 21.);
        place(&self.headline, pad, 54., line, 46.);
        let prompt = if compact { 12. } else { 100. };
        place(&self.message, pad, prompt, line, 76.);
        for field in [&*self.address as &UIView, &*self.code] {
            place(field, pad, prompt + 82., line, 50.);
        }
        let primary_width = (line - 10.) * 0.57;
        place(&self.primary, pad, prompt + 149., primary_width, 50.);
        place(
            &self.secondary,
            pad + primary_width + 10.,
            prompt + 149.,
            line - primary_width - 10.,
            50.,
        );
        place(&self.note, pad, 323., line, 32.);
        let narrow = w < 645.;
        let controls = !self.keyboard.isHidden();
        let bar_h = if narrow { 80. } else { 56. };
        place(&self.bar, x, y, w, bar_h);
        let tools_w = if controls { 456. } else { 248. };
        place(
            &self.stats,
            12.,
            if narrow { 0. } else { 13. },
            if narrow { w - 24. } else { w - tools_w - 18. },
            28.,
        );
        let mut left = if narrow { 6. } else { w - tools_w };
        let scale = if narrow { (w - 12.) / tools_w } else { 1. };
        for (view, width) in [
            (&self.pointer, 104.),
            (&self.keyboard, 104.),
            (&self.fit, 56.),
            (&self.expand, 68.),
            (&self.disconnect, 124.),
        ] {
            if !view.isHidden() {
                place(
                    view,
                    left,
                    if narrow { 30. } else { 6. },
                    width * scale - 5.,
                    44.,
                );
                left += width * scale;
            }
        }
        let keys_h = if self.shortcuts.isHidden() { 0. } else { 51. };
        place(&self.shortcuts, x, bottom - keys_h, w, keys_h);
        let key_w = (w - 6.) / self.keys.len() as f64;
        for (i, key) in self.keys.iter().enumerate() {
            place(key, 6. + i as f64 * key_w, 3., key_w - 5., 44.);
        }
        let top = if self.bar.isHidden() { 0. } else { y + bar_h };
        let end = if self.bar.isHidden() && keys_h == 0. {
            size.height
        } else {
            bottom - keys_h
        };
        place(&self.canvas, 0., top, size.width, end - top);
        place(&self.menu, x + 8., y + 8., 68., 44.);
        place(
            &self.banner,
            x,
            top.max(y + if self.menu.isHidden() { 0. } else { 55. }),
            w,
            40.,
        );
        place(&self.cover, 0., 0., size.width, size.height);
        place(&self.curtain, 0., size.height * 0.5 - 24., size.width, 48.);
    }

    pub fn project(&self, viewport: &mut Viewport, pixels: (usize, usize)) {
        let view = self.canvas.bounds().size;
        viewport.configure(view.width, view.height, pixels);
        let (origin, size) = viewport.rect();
        place(&self.image, origin.x, origin.y, size.x, size.y);
    }
}
