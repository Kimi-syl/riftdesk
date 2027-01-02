//! RiftDesk Direct — visible, user-controlled Fedora KDE host.
#![forbid(unsafe_code)]

mod capture;
mod display;
mod input;
mod profile;
mod service;

use anyhow::{Result, ensure};
use eframe::egui::*;
use profile::{Output, PORT, Profile, Store};
use qrcode::{Color, QrCode};
use rift::{
    channel::{Identity, local},
    server::Pairing,
};
use service::{Running, Stage};
use std::{
    net::{IpAddr, Ipv4Addr},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::runtime::Runtime;

const INK: Color32 = Color32::from_rgb(24, 38, 60);
const MUTED: Color32 = Color32::from_rgb(80, 99, 121);
const TEAL: Color32 = Color32::from_rgb(0, 107, 99);
const RED: Color32 = Color32::from_rgb(176, 50, 48);
const CLOUD: Color32 = Color32::from_rgb(240, 244, 249);
const WHITE: Color32 = Color32::WHITE;

fn addresses() -> Vec<(String, Ipv4Addr)> {
    let mut list: Vec<_> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|nic| {
            let IpAddr::V4(ip) = nic.ip() else {
                return None;
            };
            (local(ip) && !ip.is_loopback()).then_some((nic.name, ip))
        })
        .collect();
    list.sort_by_key(|(dev, ip)| {
        (
            !dev.starts_with("tailscale"),
            dev.starts_with("docker") || dev.starts_with("br-") || dev.starts_with("virbr"),
            *ip,
        )
    });
    list
}

fn heading(ui: &mut Ui, title: &str) {
    ui.label(RichText::new(title).strong().size(18.).color(INK));
}
fn caption(ui: &mut Ui, text: impl Into<String>) {
    ui.label(RichText::new(text).size(13.).color(MUTED));
}
fn action(ui: &mut Ui, text: &str, color: Color32) -> bool {
    ui.add_sized(
        [ui.available_width(), 42.],
        Button::new(RichText::new(text).size(16.).color(WHITE).strong())
            .stroke(Stroke::NONE)
            .corner_radius(9)
            .fill(color),
    )
    .clicked()
}
fn card(ui: &mut Ui, content: impl FnOnce(&mut Ui)) {
    let width = ui.available_width();
    Frame::new()
        .fill(WHITE)
        .corner_radius(16)
        .inner_margin(18)
        .stroke(Stroke::new(1_f32, Color32::from_rgb(219, 227, 235)))
        .show(ui, |ui| {
            ui.set_width(width - 38.);
            content(ui);
        });
}

fn preview(ui: &mut Ui, p: &Profile) {
    let (outer, _) = ui.allocate_exact_size(vec2(ui.available_width(), 150.), Sense::hover());
    let paint = ui.painter();
    paint.rect_filled(outer, 12, Color32::from_rgb(225, 237, 244));
    let ratio = if p.output == Output::Retina {
        p.width as f32 / p.height as f32
    } else {
        16. / 9.
    };
    let width = (ratio * 116.).min(outer.width() - 40.);
    let screen = Rect::from_center_size(outer.center(), vec2(width, width / ratio));
    paint.rect_filled(screen.expand(5.), 11, INK);
    paint.rect_filled(screen, 7, Color32::from_rgb(10, 62, 85));
    let inset = screen.shrink(3.);
    for (n, col) in [
        (0, Color32::from_rgb(16, 105, 123)),
        (1, Color32::from_rgb(21, 148, 142)),
        (2, Color32::from_rgb(91, 201, 181)),
    ] {
        let y = inset.bottom() - inset.height() * (0.24 - 0.06 * n as f32);
        let mut wave = Mesh::default();
        for i in 0..=48 {
            let f = i as f32 / 48.;
            let x = inset.left() + inset.width() * f;
            let top = y + inset.height() * 0.08 * (f * 5. + n as f32 * 1.6).sin();
            wave.colored_vertex(pos2(x, top), col);
            wave.colored_vertex(pos2(x, inset.bottom()), col);
            if i > 0 {
                let p = i * 2;
                wave.add_triangle(p - 2, p - 1, p);
                wave.add_triangle(p - 1, p, p + 1);
            }
        }
        paint.add(Shape::mesh(wave));
    }
    let label = match p.output {
        Output::Retina => format!("{} × {}", p.width, p.height),
        Output::Desktop => "Desktop".into(),
        Output::VirtualDefault => "KDE default".into(),
    };
    if screen.width() > 64. && screen.height() > 45. {
        paint.text(
            screen.center() - vec2(0., 6.),
            Align2::CENTER_CENTER,
            label,
            FontId::proportional((screen.width() / 7.25).min(20.)),
            WHITE,
        );
    }
}

fn qr(ui: &mut Ui, text: &str) {
    let Ok(code) = QrCode::new(text) else { return };
    let width = code.width();
    let cell = (184. / (width + 8) as f32).floor();
    let size = cell * (width + 8) as f32;
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(size), Sense::hover());
    let paint = ui.painter();
    paint.rect_filled(rect, 0, WHITE);
    for (i, color) in code.to_colors().into_iter().enumerate() {
        if color == Color::Dark {
            let point = rect.min + vec2((i % width + 4) as f32, (i / width + 4) as f32) * cell;
            paint.rect_filled(
                Rect::from_min_size(point, Vec2::splat(cell)),
                0,
                Color32::BLACK,
            );
        }
    }
}

struct Host {
    runtime: Runtime,
    store: Store,
    identity: Arc<Identity>,
    config: Profile,
    networks: Vec<(String, Ipv4Addr)>,
    last_network: Instant,
    running: Option<Running>,
    request: Option<Pairing>,
    message: String,
    error: bool,
    login: bool,
    pending_login: Option<Instant>,
}

impl Host {
    fn new() -> Result<Self> {
        let store = Store::open()?;
        let identity = store.identity()?;
        let mut config = store.load()?;
        let networks = addresses();
        if config.address.is_none() {
            config.address = networks.first().map(|n| n.1);
        }
        let login = store.on_login();
        let pending_login = (login && std::env::args().any(|s| s == "--share")).then(Instant::now);
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .worker_threads(2)
            .build()?;
        Ok(Self {
            runtime,
            store,
            identity,
            config,
            networks,
            last_network: Instant::now(),
            running: None,
            request: None,
            message: String::new(),
            error: false,
            login,
            pending_login,
        })
    }
    fn notify(&mut self, result: Result<()>, message: &str) {
        self.error = result.is_err();
        self.message = match result {
            Ok(()) => message.into(),
            Err(e) => format!("{e:#}"),
        };
    }
    fn has_address(&self) -> bool {
        self.networks
            .iter()
            .any(|(_, ip)| Some(*ip) == self.config.address)
    }
    fn start(&mut self) -> Result<()> {
        self.pending_login = None;
        ensure!(
            self.has_address(),
            "The selected interface is offline. Choose a different address."
        );
        self.store.save(&self.config)?;
        let _guard = self.runtime.enter();
        self.running = Some(service::start(
            self.config.clone(),
            self.store.clone(),
            self.identity.clone(),
        )?);
        Ok(())
    }
    fn stop(&mut self) {
        self.pending_login = None;
        self.request = None;
        if let Some(r) = &self.running {
            r.stop.cancel();
        }
    }

    fn poll(&mut self) {
        if self.last_network.elapsed() >= Duration::from_secs(3) {
            self.networks = addresses();
            self.last_network = Instant::now();
        }
        if let Some(since) = self.pending_login {
            if self.has_address() {
                let result = self.start();
                self.notify(result, "");
            } else if since.elapsed() > Duration::from_secs(120) {
                self.pending_login = None;
                self.notify(
                    Err(anyhow::anyhow!(
                        "The saved interface is offline. Choose an address to start."
                    )),
                    "",
                );
            }
        }
        let finished =
            if let Some(r) = &mut self.running {
                if self.request.as_ref().is_some_and(|p| {
                    p.answer.is_closed() || p.deadline <= tokio::time::Instant::now()
                }) {
                    self.request = None;
                }
                while let Ok(request) = r.controls.requests.try_recv() {
                    if self.request.is_none()
                        && !request.answer.is_closed()
                        && !r.controls.pairing_remaining().is_zero()
                        && r.controls.viewer.borrow().is_none()
                    {
                        self.request = Some(request);
                    } else {
                        let _ = request.answer.send(false);
                    }
                }
                if r.controls.viewer.borrow().is_some()
                    && (!r.controls.pairing_remaining().is_zero() || self.request.is_some())
                {
                    self.request = None;
                    r.controls.pair(false);
                }
                match &*r.stage.borrow() {
                    Stage::Ended(msg) => Some(msg.clone()),
                    _ if r.stage.has_changed().is_err() => {
                        Some("Sharing service exited. Start it again.".to_owned())
                    }
                    _ => None,
                }
            } else {
                None
            };
        if let Some(msg) = finished {
            self.running = None;
            self.request = None;
            self.error = msg != "Sharing stopped.";
            self.message = msg;
        }
    }

    fn display(&mut self, ui: &mut Ui) {
        heading(ui, "Shared display");
        preview(ui, &self.config);
        let p = &mut self.config;
        ui.add_enabled_ui(self.running.is_none(), |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.selectable_value(&mut p.output, Output::Retina, "Virtual · HiDPI");
                ui.selectable_value(&mut p.output, Output::VirtualDefault, "KDE default");
                ui.selectable_value(&mut p.output, Output::Desktop, "Desktop");
            });
            if p.output == Output::Retina {
                ui.horizontal_wrapped(|ui| {
                    for (label, w, h) in [
                        ("2K 4:3", 2048, 1536),
                        ("11 in", 2388, 1668),
                        ("13 in", 2752, 2064),
                        ("QHD", 2560, 1440),
                    ] {
                        if ui
                            .selectable_label(
                                (p.width.max(p.height), p.width.min(p.height)) == (w, h),
                                label,
                            )
                            .clicked()
                        {
                            (p.width, p.height) = if p.width < p.height { (h, w) } else { (w, h) };
                        }
                    }
                });
                ui.horizontal(|ui| {
                    ui.add(DragValue::new(&mut p.width).range(640..=4096));
                    ui.label("×");
                    ui.add(DragValue::new(&mut p.height).range(640..=4096));
                    if ui.button("Rotate").clicked() {
                        std::mem::swap(&mut p.width, &mut p.height);
                    }
                });
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().button_padding.x = 6.;
                    ui.label("Scale");
                    for s in [100, 125, 150, 175, 200] {
                        ui.selectable_value(&mut p.scale, s, format!("{s}%"));
                    }
                });
                let (w, h) = p.logical();
                caption(ui, format!("{w} × {h} logical pixels   ·   Plasma 6.8+"));
            } else if p.output == Output::Desktop {
                caption(
                    ui,
                    "Share your existing desktop. KDE may include all monitors.",
                );
            } else {
                caption(ui, "Create a separate screen at the size offered by KDE.");
            }
            ui.separator();
            ui.horizontal(|ui| {
                ui.label("Frame limit");
                for fps in [15, 30, 60] {
                    ui.selectable_value(&mut p.fps, fps, format!("{fps}"));
                }
                ui.label("fps");
            });
            ui.horizontal_wrapped(|ui| {
                ui.selectable_value(&mut p.balanced, false, "Lossless RGB");
                ui.selectable_value(&mut p.balanced, true, "Adaptive 4:4:4");
            });
            caption(
                ui,
                if p.balanced {
                    "Save bandwidth during motion. Still images return to full detail."
                } else {
                    "Every pixel is preserved. Best for text on a fast local network."
                },
            );
        });
    }

    fn access(&mut self, ui: &mut Ui) {
        heading(ui, "Remote access");
        ui.add_enabled_ui(self.running.is_none(), |ui| {
            let selected = self
                .networks
                .iter()
                .find(|n| Some(n.1) == self.config.address)
                .map(|(name, ip)| format!("{name}   ·   {ip}"))
                .unwrap_or_else(|| "Choose a private address".into());
            ComboBox::from_id_salt("nic")
                .width(ui.available_width())
                .selected_text(selected)
                .show_ui(ui, |ui| {
                    for (name, ip) in &self.networks {
                        ui.selectable_value(
                            &mut self.config.address,
                            Some(*ip),
                            format!("{name}   ·   {ip}"),
                        );
                    }
                });
            caption(
                ui,
                format!("TCP {PORT}   ·   LAN or Tailscale   ·   End-to-end encrypted"),
            );
            ui.checkbox(
                &mut self.config.control,
                "Allow keyboard and pointer control",
            );
            if ui
                .checkbox(
                    &mut self.config.restore,
                    "Request permission to reconnect after sign-in",
                )
                .changed()
                && !self.config.restore
            {
                let result = self.store.forget_tokens();
                self.notify(result, "Stored KDE permission tokens removed.");
            }
            let mut login = self.login;
            if ui
                .checkbox(&mut login, "Open and share after Plasma sign-in")
                .changed()
            {
                let result = self
                    .store
                    .save(&self.config)
                    .and_then(|_| self.store.set_login(login));
                self.login = self.store.on_login();
                self.pending_login = None;
                self.notify(result, "Sign-in preference updated.");
            }
            if self.login {
                caption(
                    ui,
                    "The host window stays visible. KDE may ask for permission.",
                );
            }
        });

        if let Some(r) = &self.running {
            match r.stage.borrow().clone() {
                Stage::Ready { size, remembered } => {
                    ui.label(
                        RichText::new(format!("Sharing {} × {} pixels", size.0, size.1))
                            .strong()
                            .color(TEAL),
                    );
                    if self.config.restore && !remembered {
                        caption(
                            ui,
                            "KDE did not return a restore grant. You may need to approve the next start.",
                        );
                    }
                }
                Stage::Permission => {
                    ui.label("Waiting for KDE permission…");
                }
                Stage::Preparing => {
                    ui.label("Checking the screen and scale…");
                }
                Stage::Ended(_) => {}
            }
            if action(ui, "Stop sharing", RED) {
                self.stop();
            }
        } else if self.pending_login.is_some() {
            caption(ui, "Waiting for the saved network interface…");
            if ui.button("Cancel startup").clicked() {
                self.stop();
            }
        } else if action(ui, "Start sharing", TEAL) {
            let result = self.start();
            self.notify(result, "");
        }
        if !self.message.is_empty() {
            ui.label(RichText::new(&self.message).color(if self.error { RED } else { TEAL }));
        }
    }

    fn pairing(&mut self, ui: &mut Ui) {
        heading(ui, "Connect an iPad");
        let Some(r) = &self.running else {
            caption(
                ui,
                "Start sharing, then pair your iPad once. Switching apps will not require pairing again.",
            );
            return;
        };
        if !matches!(*r.stage.borrow(), Stage::Ready { .. }) {
            caption(ui, "Pairing becomes available when the desktop is ready.");
            return;
        }
        let viewer = *r.controls.viewer.borrow();
        if let Some(viewer) = viewer {
            ui.label(
                RichText::new(if viewer.paused {
                    "iPad in background"
                } else {
                    "Connected"
                })
                .strong()
                .color(TEAL),
            );
            caption(
                ui,
                format!(
                    "Device {}   ·   {}",
                    viewer.peer.label(),
                    if self.config.control {
                        "Full control"
                    } else {
                        "View only"
                    }
                ),
            );
            return;
        }
        if let Some(req) = &self.request {
            ui.label("Compare these digits with your iPad. Approve only if they match.");
            ui.label(
                RichText::new(format!("{:06}", req.code))
                    .monospace()
                    .size(32.)
                    .strong()
                    .color(TEAL),
            );
            let approve = action(ui, "Approve this iPad", TEAL);
            let reject = ui.button("Reject").clicked();
            if approve || reject {
                let req = self.request.take().unwrap();
                r.controls.pair(false);
                if approve && !req.answer.is_closed() && req.deadline > tokio::time::Instant::now()
                {
                    let mut next = self.config.clone();
                    if !next.devices.contains(&req.peer) {
                        next.devices.push(req.peer);
                    }
                    match self.store.save(&next) {
                        Ok(()) => {
                            self.config = next;
                            r.controls.trust(self.config.devices.iter().copied());
                            let _ = req.answer.send(true);
                        }
                        Err(e) => {
                            let _ = req.answer.send(false);
                            self.notify(Err(e), "");
                        }
                    }
                } else {
                    let _ = req.answer.send(false);
                }
            }
            return;
        }
        let remaining = r.controls.pairing_remaining();
        if remaining.is_zero() {
            if action(ui, "Pair a new iPad", TEAL) {
                r.controls.pair(true);
            }
            caption(ui, "Paired devices can reconnect without a prompt.");
        } else {
            let link = r.link.to_string();
            ui.horizontal(|ui| {
                qr(ui, &link);
                ui.vertical(|ui| {
                    ui.label(format!("Pairing · {}s", remaining.as_secs()));
                    caption(
                        ui,
                        "Scan the code or paste the host link in RiftDesk Direct.",
                    );
                    if ui.button("Copy link").clicked() {
                        ui.ctx().copy_text(link);
                    }
                    if ui.button("Cancel").clicked() {
                        r.controls.pair(false);
                    }
                });
            });
        }
    }

    fn devices(&mut self, ui: &mut Ui) {
        heading(ui, "Paired devices");
        if self.config.devices.is_empty() {
            caption(ui, "No trusted devices yet.");
        }
        let mut revoke = None;
        for peer in &self.config.devices {
            ui.horizontal(|ui| {
                ui.monospace(peer.label());
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if ui.button("Forget").clicked() {
                        revoke = Some(*peer);
                    }
                });
            });
        }
        if let Some(peer) = revoke {
            self.config.devices.retain(|other| *other != peer);
            if let Some(r) = &self.running {
                r.controls.trust(self.config.devices.iter().copied());
            }
            let result = self.store.save(&self.config);
            if result.is_err() {
                self.stop();
            }
            self.notify(result, "Device removed.");
        }
    }
}

impl eframe::App for Host {
    fn update(&mut self, ctx: &eframe::egui::Context, _: &mut eframe::Frame) {
        self.poll();
        ctx.request_repaint_after(Duration::from_millis(if self.running.is_some() {
            180
        } else {
            1000
        }));
        CentralPanel::default().frame(Frame::new().fill(CLOUD).inner_margin(24)).show(ctx,|ui|{
            ui.spacing_mut().item_spacing=vec2(8.,10.);
            ui.horizontal(|ui|{
                let (rect,_)=ui.allocate_exact_size(Vec2::splat(38.),Sense::hover());
                ui.painter().rect_filled(rect,10,TEAL);
                ui.painter().rect_stroke(rect.shrink2(vec2(7.,10.)),3,Stroke::new(2_f32,WHITE),StrokeKind::Inside);
                ui.painter().rect_filled(Rect::from_min_size(rect.center()+vec2(1.,-1.),vec2(12.,14.)),3,Color32::from_rgb(123,234,210));
                ui.label(RichText::new("RiftDesk").strong().size(27.).color(INK));
                ui.label(RichText::new("KDE  /  HOST").size(13.).color(MUTED));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let (status,color)=match &self.running{
                        None=>("Not sharing",MUTED),
                        Some(r) if r.controls.viewer.borrow().is_some()=>("iPad connected",TEAL),
                        Some(r) if matches!(*r.stage.borrow(),Stage::Ready{..})=>("Sharing",TEAL),
                        Some(_)=>("Starting…",MUTED),
                    };
                    ui.label(RichText::new(status).strong().color(color));
                    let (dot,_)=ui.allocate_exact_size(Vec2::splat(10.),Sense::hover());
                    ui.painter().circle_filled(dot.center(),4.5,color);
                });
            });
            ui.add_space(6.);
            ScrollArea::vertical().show(ui,|ui|{
                ui.spacing_mut().item_spacing.x=16.;
                ui.columns(2,|cols|{
                    for col in &mut *cols{col.spacing_mut().item_spacing.x=7.;}
                    card(&mut cols[0],|ui|self.display(ui));
                    card(&mut cols[0],|ui|self.devices(ui));
                    card(&mut cols[1],|ui|self.access(ui));
                    card(&mut cols[1],|ui|self.pairing(ui));
                    caption(&mut cols[1],"Closing this window stops sharing. Keep it open or minimized while you use the iPad.");
                });
            });
        });
    }
}

fn main() -> Result<()> {
    let app = Host::new()?;
    let options = eframe::NativeOptions {
        viewport: ViewportBuilder::default()
            .with_inner_size([940., 800.])
            .with_min_inner_size([830., 560.])
            .with_app_id("io.riftdesk.Host"),
        ..Default::default()
    };
    eframe::run_native(
        "RiftDesk · Fedora host",
        options,
        Box::new(move |cc| {
            cc.egui_ctx.set_visuals(Visuals::light());
            cc.egui_ctx.style_mut(|s| {
                s.spacing.button_padding = vec2(10., 7.);
                s.spacing.interact_size.y = 31.;
                s.text_styles
                    .insert(TextStyle::Body, FontId::proportional(15.));
                s.text_styles
                    .insert(TextStyle::Button, FontId::proportional(14.));
                s.visuals.selection.bg_fill = Color32::from_rgb(171, 232, 218);
                s.visuals.selection.stroke = Stroke::new(1_f32, INK);
                s.visuals.override_text_color = Some(INK);
            });
            Ok(Box::new(app))
        }),
    )
    .map_err(|e| anyhow::anyhow!(e.to_string()))
}
