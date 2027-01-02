//! KWin 6.8+ lets a virtual output follow the negotiated PipeWire size.
//! Only adjust scale on a new, dedicated portal connector. Never change the
//! active monitor or fall back to sharing the physical desktop implicitly.
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use std::time::Duration;
use tokio::{
    process::Command,
    time::{sleep, timeout},
};

use crate::profile::Profile;

#[derive(Debug, Deserialize)]
pub struct Screens {
    outputs: Vec<Output>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    id: u32,
    name: String,
    scale: f64,
    #[serde(default)]
    current_mode_id: String,
    #[serde(default)]
    modes: Vec<Mode>,
}
#[derive(Debug, Deserialize)]
struct Mode {
    id: String,
    size: Size,
}
#[derive(Debug, Deserialize)]
struct Size {
    width: u32,
    height: u32,
}

async fn doctor(arg: &str) -> Result<Vec<u8>> {
    let result = timeout(
        Duration::from_secs(4),
        Command::new("kscreen-doctor")
            .kill_on_drop(true)
            .arg(arg)
            .output(),
    )
    .await
    .context("KScreen timed out")?
    .context("Install kscreen to configure Retina output")?;
    ensure!(
        result.status.success(),
        "KScreen could not configure the virtual output"
    );
    Ok(result.stdout)
}
impl Screens {
    pub async fn read() -> Result<Self> {
        serde_json::from_slice(&doctor("-j").await?).context("Unexpected KScreen configuration")
    }

    fn new_virtual<'a>(
        &self,
        after: &'a Self,
        mapping: Option<&str>,
    ) -> Result<Option<&'a Output>> {
        let mut matches = after.outputs.iter().filter(|o| {
            o.name.starts_with("Virtual-virtual-xdp-kde-")
                && mapping.is_none_or(|name| name == o.name)
                && !self
                    .outputs
                    .iter()
                    .any(|old| old.name == o.name || old.id == o.id)
        });
        let first = matches.next();
        ensure!(
            matches.next().is_none(),
            "Multiple new virtual screens. Start one at a time."
        );
        Ok(first)
    }

    pub async fn scale(&self, p: &Profile, mapping: Option<&str>) -> Result<()> {
        let mut applied = false;
        for _ in 0..20 {
            let now = Self::read().await?;
            if let Some(output) = self.new_virtual(&now, mapping)? {
                let size = output
                    .modes
                    .iter()
                    .find(|m| m.id == output.current_mode_id)
                    .map(|m| (m.size.width, m.size.height));
                if size == p.resolution() {
                    let scale = p.scale as f64 / 100.;
                    if (output.scale - scale).abs() < 0.01 {
                        return Ok(());
                    }
                    if !applied {
                        doctor(&format!("output.{}.scale.{scale}", output.id)).await?;
                        applied = true;
                    }
                }
            }
            sleep(Duration::from_millis(150)).await;
        }
        bail!(
            "KDE did not confirm the virtual size and scale. Use Plasma 6.8+ or choose KDE default."
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_new_virtual_connector_is_eligible() -> Result<()> {
        let old: Screens = serde_json::from_str(
            r#"{"outputs":[{"id":1,"name":"eDP-1","scale":1},{"id":2,"name":"Virtual-virtual-xdp-kde-old","scale":2}]}"#,
        )?;
        let new: Screens = serde_json::from_str(
            r#"{"outputs":[{"id":2,"name":"Virtual-virtual-xdp-kde-old","scale":2},{"id":3,"name":"HDMI-A-1","scale":1},{"id":4,"name":"Virtual-virtual-xdp-kde-io.riftdesk","scale":1}]}"#,
        )?;
        assert_eq!(old.new_virtual(&new, None)?.unwrap().id, 4);
        assert!(old.new_virtual(&new, Some("HDMI-A-1"))?.is_none());
        assert!(
            old.new_virtual(&new, Some("Virtual-virtual-xdp-kde-old"))?
                .is_none()
        );
        Ok(())
    }
}
