use eframe::egui::*;
use std::{
    fs,
    process::Command,
    time::{Duration, Instant},
};
const UNIT: &str = "app-org.kde.krdpserver.service";
type Answer = Result<String, String>;
fn run(bin: &str, args: &[&str]) -> Answer {
    let o = Command::new(bin)
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if o.status.success() {
        Ok(String::from_utf8_lossy(&o.stdout).trim().into())
    } else {
        Err(format!(
            "{} failed. {}",
            bin,
            String::from_utf8_lossy(&o.stderr)
                .chars()
                .take(110)
                .collect::<String>()
        ))
    }
}
fn ctl(action: &str) -> Answer {
    run("systemctl", &["--user", action, UNIT])
}
fn mode(w: u32, h: u32, s: u32) -> String {
    format!("{w}x{h}@{}", s as f32 / 100.)
}
fn apply(m: Option<String>) -> Answer {
    let root = std::env::var("XDG_CONFIG_HOME")
        .unwrap_or_else(|_| format!("{}/.config", std::env::var("HOME").unwrap()));
    let p =
        std::path::PathBuf::from(root).join(format!("systemd/user/{UNIT}.d/90-rift-panel.conf"));
    let start = m.is_some();
    if let Some(m) = m {
        if std::env::var("XDG_SESSION_TYPE").as_deref() != Ok("wayland") {
            return Err("Sign into Plasma Wayland first.".into());
        }
        fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::write(p,format!("[Service]\nRestart=on-failure\nRestartSec=2s\nExecStart=\nExecStart=/usr/bin/krdpserver --plasma --virtual-monitor {m}\n")).map_err(|e|e.to_string())?;
    } else if p.exists() {
        fs::remove_file(p).map_err(|e| e.to_string())?
    }
    run("systemctl", &["--user", "daemon-reload"])?;
    if start {
        ctl("restart")?;
        Ok("Start requested. Check server status before connecting.".into())
    } else {
        ctl("stop")?;
        Ok("Stopped and restored KDE display settings.".into())
    }
}
fn addresses(lines: &str) -> Vec<(String, String)> {
    let mut list = vec![];
    for line in lines.lines() {
        let mut fields = line.split_whitespace();
        let Some(dev) = fields.nth(1) else { continue };
        let Some(ip) = fields
            .nth(1)
            .and_then(|a| a.split('/').next())
            .and_then(|a| a.parse::<std::net::Ipv4Addr>().ok())
        else {
            continue;
        };
        if dev == "tailscale0" {
            list.insert(0, ("Tailscale".into(), ip.to_string()))
        } else if ip.is_private() {
            list.push((dev.to_owned(), ip.to_string()))
        }
    }
    list
}
struct Panel {
    w: u32,
    h: u32,
    s: u32,
    addresses: Vec<(String, String)>,
    selected: String,
    port: String,
    resend: Option<Instant>,
    notice: String,
    last: Instant,
    status: String,
    auto: bool,
    shot: Option<String>,
    frame: u32,
}
impl Panel {
    fn result(&mut self, r: Answer) {
        self.notice = r.unwrap_or_else(|e| e);
        self.last = Instant::now() - Duration::from_secs(5);
    }
    fn open(&mut self, bin: &str, args: &[&str]) {
        self.result(
            Command::new(bin)
                .args(args)
                .spawn()
                .map(|_| String::new())
                .map_err(|e| e.to_string()),
        )
    }
}
const BLUE: Color32 = Color32::from_rgb(39, 88, 209);
fn title(t: &str) -> RichText {
    RichText::new(t)
        .size(19.)
        .strong()
        .color(Color32::from_rgb(22, 38, 69))
}
fn card() -> Frame {
    Frame::new()
        .fill(Color32::WHITE)
        .corner_radius(16)
        .inner_margin(22)
}
impl eframe::App for Panel {
    fn update(&mut self, c: &Context, _: &mut eframe::Frame) {
        if self.last.elapsed().as_secs() >= 3 {
            if let Ok(lines) = run("ip", &["-o", "-4", "addr", "show", "scope", "global"]) {
                self.addresses = addresses(&lines);
                if !self.addresses.iter().any(|(_, ip)| ip == &self.selected) {
                    self.selected.clear();
                }
            }
            self.status = run(
                "systemctl",
                &["--user", "show", UNIT, "-p", "ActiveState", "--value"],
            )
            .unwrap_or("unavailable".into());
            self.auto = ctl("is-enabled").is_ok();
            self.last = Instant::now();
        }
        CentralPanel::default().frame(Frame::new().fill(Color32::from_rgb(237,242,250)).inner_margin(26)).show(c,|u|{
ScrollArea::vertical().show(u,|u|{
u.spacing_mut().item_spacing=vec2(10.,12.);
u.horizontal(|u|{u.label(RichText::new("Rift Panel").size(29.).strong().color(BLUE));u.label(" /   KDE Wayland");u.with_layout(Layout::right_to_left(Align::Center),|u|{u.label(RichText::new(format!("Server {}",self.status)).strong().color(if self.status=="active"{Color32::from_rgb(0,125,95)}else{Color32::DARK_GRAY}));});});
u.add_space(3.);
u.horizontal_top(|u|{
card().show(u,|u|u.vertical(|u|{
u.set_width(314.);u.label(title("iPad display"));
let (r,_)=u.allocate_exact_size(vec2(314.,222.),Sense::hover());
let p=u.painter();p.rect_filled(r,12.,Color32::from_rgb(225,235,252));
let k=(278./self.w as f32).min(190./self.h as f32);
let b=Rect::from_center_size(r.center(),vec2(self.w as f32,self.h as f32)*k);
p.rect_filled(b.expand(6.),13.,Color32::from_rgb(21,35,60));
p.rect_filled(b,8.,BLUE);
p.circle_filled(b.center_top()+vec2(0.,-3.),1.5,Color32::GRAY);
if b.width()>130. && b.height()>64.{
p.text(b.center()-vec2(0.,11.),Align2::CENTER_CENTER,format!("{} × {}",self.w,self.h),FontId::proportional(21.),Color32::WHITE);
p.text(b.center()+vec2(0.,14.),Align2::CENTER_CENTER,format!("{}%   /   HiDPI",self.s),FontId::proportional(14.),Color32::WHITE);}
u.horizontal(|u|{for (label,w,h) in [("4:3",2048,1536),("11 inch",2388,1668),("13 inch",2752,2064),("QHD",2560,1440)]{if u.selectable_label((self.w,self.h)==(w,h),label).clicked(){self.w=w;self.h=h;}}});
u.horizontal(|u|{u.add(DragValue::new(&mut self.w).range(640..=4096));u.label("×");u.add(DragValue::new(&mut self.h).range(640..=4096));if u.button("Rotate").clicked(){std::mem::swap(&mut self.w,&mut self.h);}});
u.horizontal(|u|{u.label("Scale");for s in [100,125,150,200]{u.selectable_value(&mut self.s,s,format!("{s}%"));}});
u.label(format!("Workspace   {} × {} points",self.w*100/self.s,self.h*100/self.s));
u.small("Use your iPad’s full-screen pixel dimensions for a closer fit. Presets vary by generation.");
}));
card().show(u,|u|u.vertical(|u|{
u.set_width(u.available_width().max(335.));
u.label(title("Remote access"));
u.label("1   Add an account in KDE Remote Desktop. Use a trusted network.");
if u.button("Open KDE settings").clicked(){self.open("systemsettings",&["kcm_krdpserver"])}
u.label("2   Apply the virtual screen. This restarts KDE sharing and disconnects existing clients.");
if u.add_sized([u.available_width(),40.],Button::new(RichText::new("Apply & start sharing").color(Color32::WHITE).strong()).fill(BLUE)).clicked(){self.result(apply(Some(mode(self.w,self.h,self.s))))}
u.horizontal(|u|{if u.button("Stop sharing").clicked(){self.result(ctl("stop").map(|_|"Server stopped.".into()))}
if u.button("Restore & stop").clicked(){self.result(apply(None))}});
if u.checkbox(&mut self.auto,"Start server after Plasma sign-in").changed(){self.result(ctl(if self.auto{"enable"}else{"disable"}).map(|_|"Startup preference updated.".into()))}
u.separator();
u.label("3   In Windows App on iPad, add this PC. Save your account there for repeat access.");
let chosen=self.addresses.iter().find(|(_,ip)|ip==&self.selected).or(self.addresses.first());
if let Some((dev,ip))=chosen{
let addr=format!("{}:{}",ip,self.port);
u.horizontal(|u|{
ComboBox::from_id_salt("network").selected_text(format!("{dev}   {addr}")).width(235.).show_ui(u,|u|{
u.selectable_value(&mut self.selected,String::new(),"Auto · prefer Tailscale");
for (label,ip) in &self.addresses{u.selectable_value(&mut self.selected,ip.clone(),format!("{label}   {ip}"));}
});
if u.button("Copy").clicked(){u.ctx().copy_text(addr);self.notice="Address copied.".into()}
});
}else{u.label("Waiting for LAN or Tailscale…");}
if u.button("Resend clipboard text").on_hover_text("Replaces formatting with plain text to trigger KDE sharing. Enable Clipboard in the iPad client.").clicked(){
self.resend=Some(Instant::now());c.send_viewport_cmd(ViewportCommand::RequestPaste);
}
u.small("Enable Clipboard on iPad. KDE keeps session notices. No 4:4:4.");
if u.button("Open installed RustDesk").clicked(){self.open("rustdesk",&[])}
}));
});
u.label(&self.notice);
});});
        if let Some(t) = self.resend {
            if t.elapsed() > Duration::from_secs(2) {
                self.resend = None;
                self.notice = "No text received.".into();
            } else if let Some(text) = c.input(|i| {
                i.events.iter().find_map(|e| match e {
                    Event::Paste(v) if !v.is_empty() => Some(v.clone()),
                    _ => None,
                })
            }) {
                c.copy_text(text);
                self.resend = None;
                self.notice = "Text copied again for KDE sharing.".into();
            } else {
                c.request_repaint_after(Duration::from_millis(100));
            }
        }
        if let Some(file) = &self.shot {
            self.frame += 1;
            c.request_repaint();
            if self.frame == 120 {
                c.send_viewport_cmd(ViewportCommand::Screenshot(Default::default()))
            }
            let events = c.input(|i| i.events.clone());
            {
                for e in &events {
                    if let Event::Screenshot { image, .. } = e {
                        let bytes: Vec<_> =
                            image.pixels.iter().flat_map(|p| p.to_array()).collect();
                        image::save_buffer(
                            file,
                            &bytes,
                            image.width() as _,
                            image.height() as _,
                            image::ColorType::Rgba8,
                        )
                        .unwrap();
                        c.send_viewport_cmd(ViewportCommand::Close)
                    }
                }
            }
        } else {
            c.request_repaint_after(Duration::from_secs(3))
        }
    }
}
fn main() -> eframe::Result {
    let shot = std::env::args().skip_while(|a| a != "--screenshot").nth(1);
    let mut v = ViewportBuilder::default()
        .with_inner_size([860., 660.])
        .with_min_inner_size([835., 580.]);
    if shot.is_some() {
        v = v.with_active(false);
        #[cfg(windows)]
        {
            v = v.with_window_level(WindowLevel::AlwaysOnBottom);
        }
    }
    let opts = eframe::NativeOptions {
        viewport: v,
        ..Default::default()
    };
    eframe::run_native(
        "Rift Panel",
        opts,
        Box::new(move |cc| {
            cc.egui_ctx.set_visuals(Visuals::light());
            cc.egui_ctx.style_mut(|s| {
                s.text_styles
                    .insert(TextStyle::Body, FontId::proportional(15.));
                s.spacing.button_padding = vec2(10., 7.);
                s.visuals.selection.bg_fill = Color32::from_rgb(195, 218, 255);
            });
            let port = run(
                "kreadconfig6",
                &[
                    "--file",
                    "krdpserverrc",
                    "--group",
                    "General",
                    "--key",
                    "ListenPort",
                    "--default",
                    "3389",
                ],
            )
            .unwrap_or("3389".into());
            Ok(Box::new(Panel {
                w: 2048,
                h: 1536,
                s: 200,
                addresses: vec![],
                selected: String::new(),
                port,
                resend: None,
                notice: "Changes take effect when you apply.".into(),
                last: Instant::now() - Duration::from_secs(4),
                status: String::new(),
                auto: false,
                shot,
                frame: 0,
            }))
        }),
    )
}
#[test]
fn displays() {
    assert_eq!(mode(2048, 1536, 200), "2048x1536@2");
    assert_eq!(mode(1668, 2388, 125), "1668x2388@1.25")
}

#[test]
fn routes() {
    let a=addresses("2: wlan0 inet 192.168.1.3/24\n3: tailscale0 inet 100.64.1.2/32\n4: other inet 100.99.1.2/32");
    assert_eq!(a.len(), 2);
    assert_eq!(a[0].1, "100.64.1.2");
    assert_eq!(a[1].0, "wlan0");
}
