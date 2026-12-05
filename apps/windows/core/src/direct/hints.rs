use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Write},
    net::{Ipv4Addr, Ipv6Addr},
    path::{Path, PathBuf},
};
use url::Url;

pub const MAX_LINK_LAN: usize = 4;
pub const MAX_LINK_TAILSCALE: usize = 2;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IpBytes {
    V4([u8; 4]),
    V6([u8; 16]),
}

impl IpBytes {
    pub fn as_slice(&self) -> &[u8] {
        match self {
            Self::V4(b) => b,
            Self::V6(b) => b,
        }
    }

    pub fn bit_len(&self) -> u8 {
        match self {
            Self::V4(_) => 32,
            Self::V6(_) => 128,
        }
    }
}

pub fn ip_bytes(text: &str) -> Option<IpBytes> {
    if text.contains('%') {
        return None;
    }
    if let Ok(v4) = text.parse::<Ipv4Addr>() {
        return Some(IpBytes::V4(v4.octets()));
    }
    if let Ok(v6) = text.parse::<Ipv6Addr>() {
        return Some(IpBytes::V6(v6.octets()));
    }
    None
}

pub fn subnet_contains(network: &[u8], prefix: u8, address: &[u8]) -> bool {
    if network.len() != address.len() || usize::from(prefix) > network.len() * 8 {
        return false;
    }
    let whole = usize::from(prefix / 8);
    let bits = prefix % 8;
    if network[..whole] != address[..whole] {
        return false;
    }
    if bits == 0 {
        return true;
    }
    let mask = !0u8 << (8 - bits);
    (network[whole] & mask) == (address[whole] & mask)
}

pub fn host_name(text: &str) -> Option<String> {
    let name = text.strip_suffix('.').unwrap_or(text);
    if name.is_empty() || name.len() > 253 {
        return None;
    }
    if !name.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    }) {
        return None;
    }
    Some(name.to_owned())
}

pub fn direct_url(host: &str, port: u16) -> Option<String> {
    if port == 0 || host.is_empty() {
        return None;
    }
    let shown = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    let raw = format!("ws://{shown}:{port}");
    let parsed = Url::parse(&raw).ok()?;
    if parsed.scheme() != "ws"
        || parsed.host_str().is_none()
        || parsed.port() != Some(port)
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    Some(raw)
}

pub fn validate_direct_url(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "ws"
        || !matches!(parsed.path(), "" | "/")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    let port = parsed.port()?;
    let host = parsed
        .host_str()?
        .trim_start_matches('[')
        .trim_end_matches(']');
    direct_url(host, port)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LanHint {
    pub address: String,
    pub prefix: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TailscaleHint {
    pub address: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirectHints {
    pub port: u16,
    #[serde(default)]
    pub lan: Vec<LanHint>,
    #[serde(default)]
    pub tailscale: Vec<TailscaleHint>,
    #[serde(rename = "magicDNS", default, skip_serializing_if = "Option::is_none")]
    pub magic_dns: Option<String>,
}

impl DirectHints {
    pub fn new(
        port: u16,
        lan: Vec<LanHint>,
        tailscale: Vec<TailscaleHint>,
        magic_dns: Option<String>,
    ) -> Self {
        Self {
            port,
            lan,
            tailscale,
            magic_dns,
        }
    }

    pub fn decode_value(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let port = obj
            .get("port")
            .and_then(Value::as_u64)
            .filter(|p| (1..=65535).contains(p))? as u16;
        let lan = match obj.get("lan") {
            None | Some(Value::Null) => Vec::new(),
            Some(v) => v
                .as_array()?
                .iter()
                .filter_map(|item| {
                    let map = item.as_object()?;
                    let address = map.get("address")?.as_str()?;
                    let prefix = map.get("prefix")?.as_u64()?;
                    let bytes = ip_bytes(address)?;
                    if prefix > u64::from(bytes.bit_len()) {
                        return None;
                    }
                    Some(LanHint {
                        address: address.to_owned(),
                        prefix: prefix as u8,
                    })
                })
                .collect(),
        };
        let tailscale = match obj.get("tailscale") {
            None | Some(Value::Null) => Vec::new(),
            Some(v) => v
                .as_array()?
                .iter()
                .filter_map(|item| {
                    let map = item.as_object()?;
                    let address = map.get("address")?.as_str()?;
                    ip_bytes(address)?;
                    Some(TailscaleHint {
                        address: address.to_owned(),
                    })
                })
                .collect(),
        };
        let magic_dns = obj
            .get("magicDNS")
            .and_then(Value::as_str)
            .and_then(host_name);
        Some(Self {
            port,
            lan,
            tailscale,
            magic_dns,
        })
    }

    pub fn from_query_pairs<'a>(
        pairs: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Option<Self> {
        let mut port_val = None;
        let mut lan_val = None;
        let mut ts_val = None;
        for (k, v) in pairs {
            match k {
                "port" if port_val.is_none() => port_val = Some(v),
                "lan" if lan_val.is_none() => lan_val = Some(v),
                "ts" if ts_val.is_none() => ts_val = Some(v),
                _ => {}
            }
        }
        let port = port_val?.parse::<u16>().ok().filter(|p| *p >= 1)?;
        let lan = lan_val
            .unwrap_or("")
            .split(',')
            .filter(|s| !s.is_empty())
            .filter_map(|entry| {
                let (address, prefix_str) = entry.split_once('/')?;
                let prefix = prefix_str.parse::<u8>().ok()?;
                let bytes = ip_bytes(address)?;
                if prefix > bytes.bit_len() {
                    return None;
                }
                Some(LanHint {
                    address: address.to_owned(),
                    prefix,
                })
            })
            .take(MAX_LINK_LAN)
            .collect();
        let tailscale = ts_val
            .unwrap_or("")
            .split(',')
            .filter(|s| !s.is_empty() && ip_bytes(s).is_some())
            .take(MAX_LINK_TAILSCALE)
            .map(|address| TailscaleHint {
                address: address.to_owned(),
            })
            .collect();
        Some(Self {
            port,
            lan,
            tailscale,
            magic_dns: None,
        })
    }
}

#[derive(Clone, Debug)]
pub struct DirectHintStore {
    dir: PathBuf,
}

impl DirectHintStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    fn path(&self) -> PathBuf {
        self.dir.join("direct-hints.json")
    }

    fn read_map(&self) -> BTreeMap<String, DirectHints> {
        fs::read(self.path())
            .ok()
            .and_then(|bytes| serde_json::from_slice::<BTreeMap<String, Value>>(&bytes).ok())
            .map(|raw| {
                raw.into_iter()
                    .filter_map(|(room, val)| Some((room, DirectHints::decode_value(&val)?)))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn write_map(&self, map: &BTreeMap<String, DirectHints>) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let data = serde_json::to_vec(map)?;
        let tmp = self.dir.join("direct-hints.json.tmp");
        let result = write_synced(&tmp, &data).and_then(|()| replace_file(&tmp, &self.path()));
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }

    pub fn load(&self, room: &str) -> Option<DirectHints> {
        self.read_map().remove(room)
    }

    pub fn save(&self, room: &str, hints: &DirectHints) -> io::Result<()> {
        let mut map = self.read_map();
        map.insert(room.to_owned(), hints.clone());
        self.write_map(&map)
    }

    pub fn forget(&self, room: &str) -> io::Result<()> {
        let path = self.path();
        if !path.exists() {
            return Ok(());
        }
        let mut map = self.read_map();
        if map.remove(room).is_none() {
            return Ok(());
        }
        if map.is_empty() {
            match fs::remove_file(&path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e),
            }
        } else {
            self.write_map(&map)
        }
    }
}

fn write_synced(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(data)?;
    file.sync_all()
}

#[cfg(not(windows))]
fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)
}

#[cfg(windows)]
fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(_) => {
            let _ = fs::remove_file(to);
            fs::rename(from, to)
        }
    }
}
