//! Local-only configuration. A sharing profile never includes a password.
//! The host identity and revocable portal restore tokens live separately.
use anyhow::{Context, Result, ensure};
use rift::channel::{Identity, Peer};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::Write,
    net::Ipv4Addr,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
};
use tempfile::NamedTempFile;
use zeroize::Zeroizing;

pub const PORT: u16 = 47810;

#[derive(Clone, Copy, Default, Serialize, Deserialize, Debug, PartialEq, Eq)]
pub enum Output {
    #[default]
    Retina,
    VirtualDefault,
    Desktop,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct Profile {
    pub output: Output,
    pub width: u32,
    pub height: u32,
    pub scale: u32,
    pub fps: u32,
    pub control: bool,
    pub balanced: bool,
    pub address: Option<Ipv4Addr>,
    pub devices: Vec<Peer>,
    pub restore: bool,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            output: Output::Retina,
            width: 2048,
            height: 1536,
            scale: 200,
            fps: 30,
            control: true,
            balanced: false,
            address: None,
            devices: vec![],
            restore: false,
        }
    }
}
impl Profile {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            (640..=4096).contains(&self.width) && (640..=4096).contains(&self.height),
            "Use dimensions from 640 to 4096"
        );
        ensure!(
            matches!(self.scale, 100 | 125 | 150 | 175 | 200),
            "Choose a supported scale"
        );
        ensure!(matches!(self.fps, 15 | 30 | 60), "Choose 15, 30 or 60 fps");
        ensure!(
            self.devices.len() <= 8,
            "Forget a device before pairing another"
        );
        if let Some(ip) = self.address {
            ensure!(rift::channel::local(ip), "Choose a private network");
        }
        Ok(())
    }
    pub fn logical(&self) -> (u32, u32) {
        let points = |pixels| (pixels * 100 + self.scale / 2) / self.scale;
        (points(self.width), points(self.height))
    }
    pub fn resolution(&self) -> Option<(u32, u32)> {
        (self.output == Output::Retina).then_some((self.width, self.height))
    }
    pub fn token_name(&self) -> String {
        let source = if self.output == Output::Desktop {
            "desktop"
        } else {
            "virtual"
        };
        let access = if self.control { "control" } else { "view" };
        format!("{source}-{access}.token")
    }
}

#[derive(Clone)]
pub struct Store(PathBuf);
impl Store {
    pub fn open() -> Result<Self> {
        let config = env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| env::var_os("HOME").map(|s| PathBuf::from(s).join(".config")))
            .context("No configuration directory")?;
        let root = config.join("riftdesk-direct");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&root)?;
        let metadata = root.symlink_metadata()?;
        ensure!(
            metadata.is_dir() && metadata.permissions().mode() & 0o077 == 0,
            "Restrict the RiftDesk configuration directory to its owner"
        );
        Ok(Self(root))
    }
    fn read(&self, name: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let path = self.0.join(name);
        match path.symlink_metadata() {
            Ok(meta) => {
                ensure!(
                    meta.is_file() && meta.permissions().mode() & 0o077 == 0 && meta.len() < 65536,
                    "Unexpected data or permissions on {name}"
                );
                Ok(Some(Zeroizing::new(fs::read(path)?)))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
    fn write(path: &Path, data: &[u8], replace: bool) -> Result<()> {
        let mut tmp = NamedTempFile::new_in(path.parent().context("Missing parent directory")?)?;
        tmp.write_all(data)?;
        tmp.as_file().sync_all()?;
        if replace {
            tmp.persist(path)?;
        } else {
            tmp.persist_noclobber(path)?;
        }
        Ok(())
    }
    pub fn identity(&self) -> Result<Arc<Identity>> {
        let identity = if let Some(secret) = self.read("identity")? {
            Identity::load(&secret)?
        } else {
            let identity = Identity::generate()?;
            Self::write(&self.0.join("identity"), identity.secret(), false)?;
            identity
        };
        Ok(Arc::new(identity))
    }
    pub fn load(&self) -> Result<Profile> {
        let Some(raw) = self.read("profile.json")? else {
            return Ok(Profile::default());
        };
        let p: Profile = serde_json::from_slice(&raw)?;
        p.validate()?;
        Ok(p)
    }
    pub fn save(&self, p: &Profile) -> Result<()> {
        p.validate()?;
        Self::write(
            &self.0.join("profile.json"),
            &serde_json::to_vec_pretty(p)?,
            true,
        )
    }
    pub fn token(&self, p: &Profile) -> Result<Option<String>> {
        if !p.restore {
            return Ok(None);
        }
        self.read(&p.token_name())?
            .map(|data| Ok(std::str::from_utf8(&data)?.to_owned()))
            .transpose()
    }
    pub fn update_token(&self, p: &Profile, token: Option<&str>) -> Result<()> {
        let path = self.0.join(p.token_name());
        if let Some(t) = token.filter(|_| p.restore) {
            Self::write(&path, t.as_bytes(), true)?;
        } else if path.try_exists()? {
            fs::remove_file(path)?;
        }
        Ok(())
    }
    pub fn forget_tokens(&self) -> Result<()> {
        for control in [false, true] {
            for output in [Output::Desktop, Output::Retina] {
                self.update_token(
                    &Profile {
                        control,
                        output,
                        ..Profile::default()
                    },
                    None,
                )?;
            }
        }
        Ok(())
    }
    fn startup(&self) -> PathBuf {
        self.0
            .parent()
            .unwrap()
            .join("autostart/io.riftdesk.Host.desktop")
    }
    pub fn on_login(&self) -> bool {
        self.startup().is_file()
    }
    pub fn set_login(&self, enable: bool) -> Result<()> {
        let path = self.startup();
        if !enable {
            if path.try_exists()? {
                fs::remove_file(path)?;
            }
            return Ok(());
        }
        let exe = env::current_exe()?;
        let exe = exe.to_str().context("Install the host in a UTF-8 path")?;
        ensure!(
            exe.is_ascii() && !exe.contains(['\n', '\r', '"', '\\', '$', '`', '%']),
            "Move the binary into a simple installation path"
        );
        fs::create_dir_all(path.parent().unwrap())?;
        let entry = format!(
            "[Desktop Entry]\nType=Application\nName=RiftDesk Host\nComment=Open the local sharing controls after sign-in\nExec=\"{exe}\" --share\nTerminal=false\nOnlyShowIn=KDE;\n"
        );
        Self::write(&path, entry.as_bytes(), true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_state_and_separate_grants() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let store = Store(tmp.path().to_owned());
        let id = store.identity()?;
        assert_eq!(store.identity()?.public, id.public);
        let mut p = Profile {
            restore: true,
            ..Profile::default()
        };
        assert_eq!(p.logical(), (1024, 768));
        p.devices.push(id.public);
        store.save(&p)?;
        assert_eq!(store.load()?, p);
        store.update_token(&p, Some("opaque"))?;
        assert_eq!(store.token(&p)?.as_deref(), Some("opaque"));
        p.output = Output::Desktop;
        assert_eq!(store.token(&p)?, None);
        p.output = Output::Retina;
        p.control = false;
        assert_eq!(store.token(&p)?, None);
        store.forget_tokens()?;
        p.control = true;
        assert_eq!(store.token(&p)?, None);
        let path = tmp.path().join("identity");
        fs::set_permissions(path, fs::Permissions::from_mode(0o644))?;
        assert!(store.identity().is_err());
        Ok(())
    }
}
