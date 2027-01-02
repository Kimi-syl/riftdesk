mod display;
use display::Display;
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
fn profile_path() -> Result<std::path::PathBuf, String> {
    let root = std::env::var_os("XDG_CONFIG_HOME")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".config")))
        .ok_or("Cannot locate user configuration.")?;
    Ok(root.join(format!("systemd/user/{UNIT}.d/90-rift-panel.conf")))
}
fn apply(m: Option<Display>) -> Answer {
    let p = profile_path()?;
    let start = m.is_some();
    if let Some(m) = m {
        if std::env::var("XDG_SESSION_TYPE").as_deref() != Ok("wayland") {
            return Err("Sign into Plasma Wayland first.".into());
        }
        let help = run("/usr/bin/krdpserver", &["--help"])?;
        if !help.contains("--virtual-monitor") || !help.contains("--plasma") {
            return Err("Update Fedora KRDP for Plasma virtual monitor support.".into());
        }
        fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
        let temp = p.with_extension(format!("tmp-{}", std::process::id()));
        fs::write(&temp, m.config())
            .and_then(|_| fs::rename(&temp, &p))
            .map_err(|e| e.to_string())?;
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
    display: Display,
    minimize: bool,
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
u.horizontal(|u|{u.label(RichText::new("RiftDesk").size(29.).strong().color(BLUE));u.label(" /   KDE Wayland");u.with_layout(Layout::right_to_left(Align::Center),|u|{u.label(RichText::new(format!("Server {}",self.status)).strong().color(if self.status=="active"{Color32::from_rgb(0,125,95)}else{Color32::DARK_GRAY}));});});
u.add_space(3.);
u.horizontal_top(|u|{
card().show(u,|u|u.vertical(|u|{
u.set_width(314.);u.label(title("iPad display"));
let (r,_)=u.allocate_exact_size(vec2(314.,222.),Sense::hover());
let p=u.painter();p.rect_filled(r,12.,Color32::from_rgb(225,235,252));
let k=(278./self.display.width as f32).min(190./self.display.height as f32);
let b=Rect::from_center_size(r.center(),vec2(self.display.width as f32,self.display.height as f32)*k);
p.rect_filled(b.expand(6.),13.,Color32::from_rgb(21,35,60));
p.rect_filled(b,8.,BLUE);
p.circle_filled(b.center_top()+vec2(0.,-3.),1.5,Color32::GRAY);
if b.width()>130. && b.height()>64.{
p.text(b.center()-vec2(0.,11.),Align2::CENTER_CENTER,format!("{} × {}",self.display.width,self.display.height),FontId::proportional(21.),Color32::WHITE);
p.text(b.center()+vec2(0.,14.),Align2::CENTER_CENTER,format!("{}%   /   HiDPI",self.display.scale),FontId::proportional(14.),Color32::WHITE);}
u.horizontal_wrapped(|u|{for (label,w,h) in [("2K 4:3",2048,1536),("11 inch",2388,1668),("13 inch",2752,2064),("QHD",2560,1440)]{if u.selectable_label((self.display.width,self.display.height)==(w,h),label).clicked(){self.display.width=w;self.display.height=h;}}});
u.horizontal(|u|{u.add(DragValue::new(&mut self.display.width).range(640..=4096));u.label("×");u.add(DragValue::new(&mut self.display.height).range(640..=4096));if u.button("Rotate").clicked(){std::mem::swap(&mut self.display.width,&mut self.display.height);}});
u.horizontal_wrapped(|u|{u.label("Scale");for s in [100,125,150,175,200]{u.selectable_value(&mut self.display.scale,s,format!("{s}%"));}});
let (w,h)=self.display.logical();
u.label(format!("Workspace   {w} × {h} logical pixels"));
let (pw,ph)=self.display.pixels();
u.small(format!("KWin output ≈ {pw} × {ph} pixels. Choose 200% for Retina."));
}));
card().show(u,|u|u.vertical(|u|{
u.set_width(u.available_width().max(335.));
u.label(title("Remote access"));
u.label("1   Add an account in KDE Remote Desktop. Use a trusted network.");
if u.button("Open KDE settings").clicked(){self.open("systemsettings",&["kcm_krdpserver"])}
u.label("2   Apply the virtual screen. This restarts KDE sharing and disconnects existing clients.");
if u.add_sized([u.available_width(),40.],Button::new(RichText::new("Apply & start sharing").color(Color32::WHITE).strong()).fill(BLUE)).clicked(){let result=apply(Some(self.display));
if result.is_ok() && self.minimize { c.send_viewport_cmd(ViewportCommand::Minimized(true)); }
self.result(result)}
u.horizontal(|u|{if u.button("Stop sharing").clicked(){self.result(ctl("stop").map(|_|"Server stopped.".into()))}
if u.button("Restore & stop").clicked(){self.result(apply(None))}});
u.checkbox(&mut self.minimize,"Minimize panel after starting");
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
u.checkbox(&mut self.display.progressive,"Prefer Progressive graphics for text");
u.small("Requires recent KRDP with Progressive support. Disable if the screen stays blank. AVC444 unavailable.");
u.small("You can close this panel. KDE continues sharing and shows its session indicator.");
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
        "RiftDesk",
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
                display: profile_path()
                    .ok()
                    .and_then(|p| fs::read_to_string(p).ok())
                    .and_then(|text| Display::saved(&text))
                    .unwrap_or(Display {
                        progressive: false,
                        width: 2048,
                        height: 1536,
                        scale: 200,
                    }),
                minimize: false,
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
fn routes() {
    let a=addresses("2: wlan0 inet 192.168.1.3/24\n3: tailscale0 inet 100.64.1.2/32\n4: other inet 100.99.1.2/32");
    assert_eq!(a.len(), 2);
    assert_eq!(a[0].1, "100.64.1.2");
    assert_eq!(a[1].0, "wlan0");
}
