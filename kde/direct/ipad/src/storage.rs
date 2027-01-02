//! Keep the device identity in Keychain. Preferences contain public data only.
use anyhow::{Context, Result};
use objc2_foundation::{NSString, NSUserDefaults};
use rift::channel::{Identity, Invitation};
use security_framework::{
    access_control::{ProtectionMode, SecAccessControl},
    passwords::{PasswordOptions, get_generic_password, set_generic_password_options},
};
use zeroize::Zeroizing;

const SERVICE: &str = "io.riftdesk.direct";
const ACCOUNT: &str = "ipad-identity-v1";
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

pub fn identity() -> Result<Identity> {
    match get_generic_password(SERVICE, ACCOUNT) {
        Ok(secret) => Identity::load(&Zeroizing::new(secret)),
        Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => {
            let identity = Identity::generate()?;
            let mut options = PasswordOptions::new_generic_password(SERVICE, ACCOUNT);
            options.set_access_control(SecAccessControl::create_with_protection(
                Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
                0,
            )?);
            set_generic_password_options(identity.secret(), options)
                .context("Keychain could not store the device identity")?;
            Ok(identity)
        }
        Err(error) => Err(error).context("Unlock the iPad to use its Keychain identity"),
    }
}

pub fn saved() -> Option<Invitation> {
    NSUserDefaults::standardUserDefaults()
        .stringForKey(&NSString::from_str("approvedHost"))?
        .to_string()
        .parse()
        .ok()
}

pub fn save(host: Option<Invitation>) {
    let key = NSString::from_str("approvedHost");
    let prefs = NSUserDefaults::standardUserDefaults();
    if let Some(host) = host {
        let value = NSString::from_str(&host.to_string());
        // NSString is a property-list object, and contains only a public key and address.
        unsafe { prefs.setObject_forKey(Some(&value), &key) }
    } else {
        prefs.removeObjectForKey(&key);
    }
}

pub fn trackpad() -> bool {
    NSUserDefaults::standardUserDefaults().boolForKey(&NSString::from_str("trackpad"))
}

pub fn set_trackpad(enabled: bool) {
    NSUserDefaults::standardUserDefaults().setBool_forKey(enabled, &NSString::from_str("trackpad"));
}
