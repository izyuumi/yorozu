use crate::{direct::LocalInterface, race::current_network_kind};
use rand_core::{OsRng, RngCore};
use std::{
    future::Future,
    path::PathBuf,
    pin::Pin,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
pub trait Platform: Send + Sync {
    fn now_ms(&self) -> u64;
    fn random_bytes(&self, bytes: &mut [u8]);
    fn computer_name(&self) -> String;
    fn data_dir(&self) -> PathBuf;
    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>>;
    fn interfaces(&self) -> Vec<LocalInterface> {
        LocalInterface::current()
    }
    fn network_kind(&self) -> &'static str {
        current_network_kind()
    }
}
pub struct SystemPlatform {
    pub dir: PathBuf,
}
impl Platform for SystemPlatform {
    fn now_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }
    fn random_bytes(&self, b: &mut [u8]) {
        OsRng.fill_bytes(b);
    }
    fn computer_name(&self) -> String {
        first_name(NAME_LOOKUPS, DEFAULT_NAME)
    }
    fn data_dir(&self) -> PathBuf {
        self.dir.clone()
    }
    fn sleep(&self, d: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(tokio::time::sleep(d))
    }
}

pub(crate) const DEFAULT_NAME: &str = if cfg!(target_os = "macos") {
    "Mac"
} else {
    "Windows PC"
};

fn first_name(lookups: &[fn() -> Option<String>], fallback: &str) -> String {
    lookups
        .iter()
        .filter_map(|lookup| lookup())
        .map(|name| name.trim().to_owned())
        .find(|name| !name.is_empty())
        .unwrap_or_else(|| fallback.to_owned())
}

fn env_name(key: &str) -> Option<String> {
    std::env::var(key).ok()
}

#[cfg(not(target_os = "macos"))]
const NAME_LOOKUPS: &[fn() -> Option<String>] =
    &[|| env_name("COMPUTERNAME"), || env_name("HOSTNAME")];

#[cfg(target_os = "macos")]
const NAME_LOOKUPS: &[fn() -> Option<String>] =
    &[mac::computer_name, mac::host_name, || env_name("HOSTNAME")];

#[cfg(target_os = "macos")]
mod mac {
    use core_foundation::{
        base::TCFType,
        string::{CFString, CFStringRef},
    };
    use std::ffi::{c_char, c_int, c_void, CStr};

    #[link(name = "SystemConfiguration", kind = "framework")]
    extern "C" {
        fn SCDynamicStoreCopyComputerName(store: *const c_void, encoding: *mut u32) -> CFStringRef;
    }
    extern "C" {
        fn gethostname(name: *mut c_char, len: usize) -> c_int;
    }

    pub fn computer_name() -> Option<String> {
        // SAFETY: a null store and encoding are documented inputs; the result follows the create rule and is released once by the wrapper.
        unsafe {
            let name = SCDynamicStoreCopyComputerName(std::ptr::null(), std::ptr::null_mut());
            (!name.is_null()).then(|| CFString::wrap_under_create_rule(name).to_string())
        }
    }

    pub fn host_name() -> Option<String> {
        let mut buf: [c_char; 256] = [0; 256];
        // SAFETY: the length leaves the zeroed last byte untouched, so the buffer stays NUL-terminated.
        let name = unsafe {
            if gethostname(buf.as_mut_ptr(), buf.len() - 1) != 0 {
                return None;
            }
            CStr::from_ptr(buf.as_ptr())
        }
        .to_string_lossy();
        Some(name.strip_suffix(".local").unwrap_or(&name).to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_name_takes_the_first_non_empty_lookup() {
        assert_eq!(
            first_name(
                &[|| None, || Some("  ".into()), || Some(" Studio ".into())],
                "Mac"
            ),
            "Studio"
        );
        assert_eq!(
            first_name(&[|| Some("Desk".into()), || panic!("not reached")], "Mac"),
            "Desk"
        );
    }

    #[test]
    fn first_name_falls_back_when_every_lookup_fails() {
        assert_eq!(first_name(&[|| None, || Some(String::new())], "Mac"), "Mac");
        assert_eq!(first_name(&[], DEFAULT_NAME), DEFAULT_NAME);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_falls_back_to_mac_and_keeps_a_configured_name() {
        assert_eq!(
            first_name(&[|| None, || None, || None], DEFAULT_NAME),
            "Mac"
        );
        assert_eq!(
            first_name(
                &[|| Some("Windows PC".into()), || Some("host".into())],
                DEFAULT_NAME
            ),
            "Windows PC"
        );
        let name = SystemPlatform { dir: ".".into() }.computer_name();
        assert!(!name.is_empty());
    }
}
