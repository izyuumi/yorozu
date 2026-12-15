use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{fs, net::Ipv4Addr, path::Path, time::Duration};
use yorozu_core::{
    direct::{
        bonjour_epoch, bonjour_epoch_ms, bonjour_tag, bonjour_tags, host_may_be_local,
        match_service, new_nonce, on_lan, plan, sign_probe, validate_direct_url, verify_probe,
        DirectHintStore, DirectHints, DirectRoute, LanHint, LocalInterface, TailscaleHint,
        BONJOUR_MDNS_SERVICE_TYPE, BONJOUR_SERVICE_TYPE, DEFAULT_PORT,
    },
    events::Envelope,
    frame::{b64, unb64},
    platform::Platform,
    wire::signing_public,
};

struct FixedPlatform([u8; 32]);
impl Platform for FixedPlatform {
    fn now_ms(&self) -> u64 {
        493_000 * 3_600_000
    }
    fn random_bytes(&self, bytes: &mut [u8]) {
        for (i, b) in bytes.iter_mut().enumerate() {
            *b = self.0[i % self.0.len()];
        }
    }
    fn computer_name(&self) -> String {
        "test-host".into()
    }
    fn data_dir(&self) -> std::path::PathBuf {
        std::env::temp_dir()
    }
    fn sleep(
        &self,
        _: Duration,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(std::future::pending())
    }
}

fn wifi() -> LocalInterface {
    LocalInterface::new("en0", "192.168.0.20", 24, true)
}

fn wifi6() -> LocalInterface {
    LocalInterface::new("en0", "fd00:1::20", 64, true)
}

fn tailscale() -> LocalInterface {
    LocalInterface::new("utun4", "100.101.1.2", 32, true)
}

fn run_plan(
    hints: Option<&DirectHints>,
    interfaces: &[LocalInterface],
    is_mac: bool,
    lan_allowed: bool,
    lan_denied: bool,
) -> (Vec<String>, Vec<String>) {
    let p = plan(
        hints,
        interfaces,
        is_mac,
        lan_allowed,
        lan_denied,
        DEFAULT_PORT,
    );
    (
        p.candidates,
        p.skipped
            .into_iter()
            .map(|(a, r)| format!("{a} ({r})"))
            .collect(),
    )
}

#[test]
fn lan_only_on_this_subnet() {
    let hints = DirectHints::new(
        9000,
        vec![
            LanHint {
                address: "192.168.0.9".into(),
                prefix: 24,
            },
            LanHint {
                address: "10.77.0.5".into(),
                prefix: 16,
            },
        ],
        vec![],
        None,
    );
    assert_eq!(
        run_plan(Some(&hints), &[wifi()], false, true, false),
        (
            vec!["ws://192.168.0.9:9000".into()],
            vec!["10.77.0.5 (not on this subnet)".into()],
        )
    );
    let down = LocalInterface::new("en0", "192.168.0.20", 24, false);
    let vpn = LocalInterface::new("utun2", "192.168.0.20", 24, true);
    assert!(run_plan(Some(&hints), &[down, vpn], false, true, false)
        .0
        .is_empty());
}

#[test]
fn lan_on_ipv6_is_bracketed() {
    let hints = DirectHints::new(
        9000,
        vec![
            LanHint {
                address: "fd00:1::9".into(),
                prefix: 64,
            },
            LanHint {
                address: "fd00:2::9".into(),
                prefix: 64,
            },
        ],
        vec![],
        None,
    );
    assert_eq!(
        run_plan(Some(&hints), &[wifi(), wifi6()], false, true, false),
        (
            vec!["ws://[fd00:1::9]:9000".into()],
            vec!["fd00:2::9 (not on this subnet)".into()],
        )
    );
}

#[test]
fn lan_waits_for_local_network() {
    let hints = DirectHints::new(
        9000,
        vec![LanHint {
            address: "192.168.0.9".into(),
            prefix: 24,
        }],
        vec![],
        None,
    );
    assert_eq!(
        run_plan(Some(&hints), &[wifi()], false, false, false),
        (
            vec![],
            vec!["192.168.0.9 (Local Network not allowed yet)".into()],
        )
    );
    assert_eq!(
        run_plan(Some(&hints), &[wifi()], false, true, true),
        (vec![], vec!["192.168.0.9 (Local Network denied)".into()])
    );
}

#[test]
fn vpn_interface_names_match_swift_prefixes_and_desktop_extras() {
    let is_vpn = |name: &str| LocalInterface::new(name, "127.0.0.1", 8, true).is_vpn();

    for name in ["utun4", "ipsec0", "ppp1", "tailscale0", "wg0", "tun1"] {
        assert!(is_vpn(name), "{name}");
        assert!(is_vpn(&name.to_ascii_uppercase()), "uppercase {name}");
        assert!(!is_vpn(&format!("x{name}")), "embedded {name}");
    }
}

#[test]
fn tailscale_only_with_up_vpn_interface_in_range_and_name_last() {
    let hints = DirectHints::new(
        9000,
        vec![],
        vec![
            TailscaleHint {
                address: "100.101.1.1".into(),
            },
            TailscaleHint {
                address: "fd7a:115c:a1e0::1".into(),
            },
        ],
        Some("host.tail0.ts.net".into()),
    );
    assert_eq!(
        run_plan(Some(&hints), &[wifi(), tailscale()], false, false, false).0,
        vec![
            "ws://100.101.1.1:9000",
            "ws://[fd7a:115c:a1e0::1]:9000",
            "ws://host.tail0.ts.net:9000",
        ]
    );
    let v6 = LocalInterface::new("utun4", "fd7a:115c:a1e0::2", 128, true);
    assert_eq!(run_plan(Some(&hints), &[v6], false, true, false).0.len(), 3);
    let linux_ts = LocalInterface::new("tailscale0", "100.101.1.2", 32, true);
    assert_eq!(
        run_plan(Some(&hints), &[linux_ts], false, false, false)
            .0
            .len(),
        3
    );
    let none = vec![
        "100.101.1.1 (no Tailscale interface up)".to_owned(),
        "fd7a:115c:a1e0::1 (no Tailscale interface up)".to_owned(),
        "the MagicDNS name (no Tailscale interface up)".to_owned(),
    ];
    assert_eq!(
        run_plan(Some(&hints), &[wifi()], false, true, false),
        (vec![], none.clone())
    );
    assert_eq!(
        run_plan(
            Some(&hints),
            &[LocalInterface::new("utun4", "100.101.1.2", 32, false)],
            false,
            true,
            false
        )
        .1,
        none
    );
    assert_eq!(
        run_plan(
            Some(&hints),
            &[LocalInterface::new("utun4", "10.8.0.2", 24, true)],
            false,
            true,
            false
        )
        .1,
        none
    );
    assert_eq!(
        run_plan(
            Some(&hints),
            &[LocalInterface::new("en0", "100.101.1.2", 10, true)],
            false,
            true,
            false
        )
        .1,
        none
    );
}

#[test]
fn loopback_only_when_allowed_and_first() {
    let hints = DirectHints::new(
        9000,
        vec![LanHint {
            address: "192.168.0.9".into(),
            prefix: 24,
        }],
        vec![],
        None,
    );
    let host_interface = LocalInterface::new("en0", "192.168.0.9", 24, true);
    assert_eq!(
        run_plan(Some(&hints), &[host_interface], true, true, false).0,
        vec![
            "ws://127.0.0.1:8738",
            "ws://[::1]:8738",
            "ws://192.168.0.9:9000",
        ]
    );
    assert_eq!(
        run_plan(None, &[wifi()], true, true, false).0,
        vec!["ws://127.0.0.1:8738", "ws://[::1]:8738"]
    );
    assert_eq!(
        run_plan(
            Some(&DirectHints::new(9000, vec![], vec![], None)),
            &[wifi()],
            true,
            true,
            false
        )
        .0,
        vec!["ws://127.0.0.1:8738", "ws://[::1]:8738"]
    );
    assert!(run_plan(None, &[wifi()], false, true, false).0.is_empty());
}

#[test]
fn loopback_stays_first_when_hosts_addresses_are_not_local() {
    let hints = DirectHints::new(
        9000,
        vec![LanHint {
            address: "192.168.1.9".into(),
            prefix: 24,
        }],
        vec![TailscaleHint {
            address: "100.101.1.1".into(),
        }],
        None,
    );
    assert_eq!(
        run_plan(Some(&hints), &[wifi()], true, true, false),
        (
            vec!["ws://127.0.0.1:8738".into(), "ws://[::1]:8738".into()],
            vec![
                "192.168.1.9 (not on this subnet)".into(),
                "100.101.1.1 (no Tailscale interface up)".into(),
            ],
        )
    );
}

#[test]
fn only_a_candidate_from_a_lan_hint_needs_the_local_network() {
    let hints = DirectHints::new(
        9000,
        vec![LanHint {
            address: "192.168.0.9".into(),
            prefix: 24,
        }],
        vec![TailscaleHint {
            address: "100.101.1.1".into(),
        }],
        Some("host.tail0.ts.net".into()),
    );
    let interfaces = [wifi(), tailscale()];
    let allowed = plan(Some(&hints), &interfaces, true, true, false, DEFAULT_PORT);
    assert_eq!(allowed.candidates.len(), 5);
    assert_eq!(
        allowed.lan_only.iter().collect::<Vec<_>>(),
        ["ws://192.168.0.9:9000"]
    );
    let off = plan(Some(&hints), &interfaces, true, false, false, DEFAULT_PORT);
    assert_eq!(off.candidates.len(), 4);
    assert!(off.lan_only.is_empty());

    let this_mac = DirectHints::new(
        DEFAULT_PORT,
        vec![LanHint {
            address: "127.0.0.1".into(),
            prefix: 8,
        }],
        vec![],
        None,
    );
    let loopback = LocalInterface::new("lo0", "127.0.0.1", 8, true);
    let on_mac = plan(
        Some(&this_mac),
        &[loopback],
        true,
        true,
        false,
        DEFAULT_PORT,
    );
    assert_eq!(on_mac.candidates[0], "ws://127.0.0.1:8738");
    assert!(on_mac.lan_only.is_empty());
}

#[test]
fn local_hint_matches_address_bytes_even_on_down_vpn_interface() {
    let hints = DirectHints::new(
        9000,
        vec![],
        vec![TailscaleHint {
            address: "fd7a:115c:a1e0:0:0:0:0:1".into(),
        }],
        None,
    );
    let local = LocalInterface::new("utun4", "fd7a:115c:a1e0::1", 128, false);
    assert!(host_may_be_local(None, &[]));
    assert!(host_may_be_local(
        Some(&DirectHints::new(9000, vec![], vec![], None)),
        &[]
    ));
    assert!(host_may_be_local(Some(&hints), &[local]));
    assert!(!host_may_be_local(Some(&hints), &[wifi()]));
}

#[test]
fn bonjour_results_must_be_on_a_local_subnet() {
    assert!(on_lan("192.168.0.9", &[wifi()]));
    assert!(!on_lan("192.168.1.9", &[wifi()]));
    assert!(!on_lan("100.101.1.1", &[tailscale()]));
}

#[test]
fn system_lists_loopback() {
    let interfaces = LocalInterface::current();
    assert!(
        interfaces
            .iter()
            .any(|i| i.address == "127.0.0.1" && i.prefix == 8 && i.up && !i.is_vpn()),
        "loopback missing in {interfaces:?}"
    );
}

#[test]
fn bonjour_tag_matches_fixture_vector_and_service_matching() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/direct-hints.json");
    let fixture: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    let vec_data = &fixture["bonjourVector"];
    assert_eq!(
        BONJOUR_SERVICE_TYPE,
        vec_data["serviceType"].as_str().unwrap()
    );
    assert_eq!(
        BONJOUR_MDNS_SERVICE_TYPE,
        vec_data["mdnsServiceType"].as_str().unwrap()
    );
    let key: [u8; 32] = std::array::from_fn(|i| i as u8);
    let epoch = vec_data["epoch"].as_i64().unwrap();
    let expected_tag = vec_data["tag"].as_str().unwrap();
    let base_secs = epoch * 3600;
    assert_eq!(bonjour_epoch(base_secs), epoch);
    assert_eq!(bonjour_epoch(base_secs - 1), epoch - 1);
    assert_eq!(bonjour_epoch(base_secs + 3599), epoch);
    assert_eq!(bonjour_epoch_ms(base_secs * 1000 - 100), epoch - 1);
    assert_eq!(bonjour_epoch_ms(base_secs * 1000 + 3_599_900), epoch);
    assert_eq!(bonjour_tag(&key, epoch), expected_tag);
    let tags = bonjour_tags(&key, base_secs);
    assert_eq!(tags.len(), 3);
    for e in (epoch - 1)..=(epoch + 1) {
        assert!(tags.contains(&bonjour_tag(&key, e)));
    }
    assert_ne!(bonjour_tags(&key, base_secs + 3600), tags);

    let addrs = [
        Ipv4Addr::new(192, 168, 0, 9),
        Ipv4Addr::new(192, 168, 1, 9),
        Ipv4Addr::new(100, 101, 1, 1),
    ];
    assert_eq!(
        match_service(
            &key,
            base_secs,
            Some(expected_tag),
            &addrs,
            8738,
            &[wifi(), tailscale()]
        ),
        vec!["ws://192.168.0.9:8738"]
    );
    let prev_tag = bonjour_tag(&key, epoch - 1);
    assert_eq!(
        match_service(&key, base_secs, Some(&prev_tag), &addrs, 8738, &[wifi()]),
        vec!["ws://192.168.0.9:8738"]
    );
    let stale_tag = bonjour_tag(&key, epoch - 2);
    assert!(match_service(&key, base_secs, Some(&stale_tag), &addrs, 8738, &[wifi()]).is_empty());
    assert!(match_service(&key, base_secs, None, &addrs, 8738, &[wifi()]).is_empty());
    assert!(match_service(&key, base_secs, Some(expected_tag), &addrs, 0, &[wifi()]).is_empty());
}

#[test]
fn routes_classify_winning_url() {
    assert_eq!(DirectRoute::of(None, "wired"), DirectRoute::Relay);
    for host in ["127.0.0.1", "[::1]", "localhost"] {
        assert_eq!(
            DirectRoute::of(Some(&format!("ws://{host}:8738")), "wired"),
            DirectRoute::ThisMac
        );
    }
    for host in ["100.64.0.1", "[fd7a:115c:a1e0::1]", "x.ts.net"] {
        assert_eq!(
            DirectRoute::of(Some(&format!("ws://{host}:8738")), "wired"),
            DirectRoute::Tailscale
        );
    }
    for host in ["192.168.0.1", "host.local", "[fd00::1]", "100.128.0.1"] {
        let url = format!("ws://{host}:8738");
        assert_eq!(DirectRoute::of(Some(&url), "wifi"), DirectRoute::Wifi);
        assert_eq!(
            DirectRoute::of(Some(&url), "wired"),
            DirectRoute::LocalNetwork
        );
        assert_eq!(
            DirectRoute::of(Some(&url), "other"),
            DirectRoute::LocalNetwork
        );
    }
}

#[test]
fn direct_hints_decode_from_fixture_and_roundtrip() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/direct-hints.json");
    let fixture: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();

    let full_bytes = serde_json::to_vec(&fixture["full"]).unwrap();
    let expected_full = DirectHints::new(
        8738,
        vec![
            LanHint {
                address: "192.168.0.9".into(),
                prefix: 24,
            },
            LanHint {
                address: "fd00::9".into(),
                prefix: 64,
            },
        ],
        vec![TailscaleHint {
            address: "100.101.1.1".into(),
        }],
        Some("host.tail0.ts.net".into()),
    );
    let decoded = Envelope::decode(&full_bytes).unwrap();
    assert_eq!(decoded, Envelope::DirectHints(expected_full.clone()));
    let reencoded = serde_json::to_vec(&decoded).unwrap();
    assert_eq!(
        Envelope::decode(&reencoded),
        Some(Envelope::DirectHints(expected_full))
    );
    let reencoded_val: Value = serde_json::from_slice(&reencoded).unwrap();
    assert_eq!(reencoded_val["kind"], "direct_hints");
    assert_eq!(reencoded_val["data"]["magicDNS"], "host.tail0.ts.net");

    let minimal_bytes = serde_json::to_vec(&fixture["minimal"]).unwrap();
    assert_eq!(
        Envelope::decode(&minimal_bytes),
        Some(Envelope::DirectHints(DirectHints::new(
            8738,
            vec![],
            vec![],
            None
        )))
    );

    let trailing_bytes = serde_json::to_vec(&fixture["trailingDotMagicDns"]).unwrap();
    assert_eq!(
        Envelope::decode(&trailing_bytes),
        Some(Envelope::DirectHints(DirectHints::new(
            9000,
            vec![],
            vec![],
            Some("host.tail0.ts.net".into())
        )))
    );

    let lossy_bytes = serde_json::to_vec(&fixture["lossy"]).unwrap();
    assert_eq!(
        Envelope::decode(&lossy_bytes),
        Some(Envelope::DirectHints(DirectHints::new(
            8738,
            vec![
                LanHint {
                    address: "10.0.0.3".into(),
                    prefix: 8,
                },
                LanHint {
                    address: "fd00::2".into(),
                    prefix: 128,
                },
            ],
            vec![TailscaleHint {
                address: "100.64.0.1".into(),
            }],
            None,
        )))
    );

    for bad in fixture["invalid"].as_array().unwrap() {
        let bytes = serde_json::to_vec(bad).unwrap();
        assert_eq!(Envelope::decode(&bytes), None, "{bad}");
    }
}

#[test]
fn direct_hints_from_pairing_link_query() {
    let hints = DirectHints::from_query_pairs([
        ("port", "8738"),
        (
            "lan",
            "192.168.0.1/24,bad/24,10.0.0.1/33,10.0.0.2/8,10.0.0.3/8,10.0.0.4/8,10.0.0.5/8",
        ),
        ("ts", "notip,100.64.0.1,fd7a:115c:a1e0::1,100.64.0.2"),
    ])
    .unwrap();
    assert_eq!(hints.port, 8738);
    assert_eq!(hints.lan.len(), 4);
    assert_eq!(hints.lan[0].address, "192.168.0.1");
    assert_eq!(hints.lan[3].address, "10.0.0.4");
    assert_eq!(hints.tailscale.len(), 2);
    assert_eq!(hints.tailscale[0].address, "100.64.0.1");
    assert_eq!(hints.tailscale[1].address, "fd7a:115c:a1e0::1");
    assert_eq!(hints.magic_dns, None);
    assert!(DirectHints::from_query_pairs([("port", "0")]).is_none());
    assert!(DirectHints::from_query_pairs([("port", "70000")]).is_none());
    assert!(DirectHints::from_query_pairs([("lan", "10.0.0.1/8")]).is_none());
}

#[test]
fn direct_hint_store_saves_loads_and_forgets() {
    let dir = std::env::temp_dir().join(format!("yorozu-hints-{}", uuid::Uuid::new_v4()));
    let store = DirectHintStore::new(&dir);
    let hints = DirectHints::new(
        8738,
        vec![LanHint {
            address: "192.168.0.9".into(),
            prefix: 24,
        }],
        vec![],
        Some("host.tail0.ts.net".into()),
    );
    assert_eq!(store.load("room"), None);
    store.save("room", &hints).unwrap();
    assert_eq!(store.load("room"), Some(hints));
    assert_eq!(store.load("other"), None);
    store.forget("room").unwrap();
    assert_eq!(store.load("room"), None);
    assert!(!dir.join("direct-hints.json").exists());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn direct_url_roundtrips_explicit_port_80() {
    use yorozu_core::direct::direct_url;

    for (host, expected) in [
        ("127.0.0.1", "ws://127.0.0.1:80"),
        ("::1", "ws://[::1]:80"),
        ("localhost", "ws://localhost:80"),
    ] {
        assert_eq!(direct_url(host, 80).as_deref(), Some(expected));
        assert_eq!(validate_direct_url(expected).as_deref(), Some(expected));
    }
}

#[test]
fn direct_url_requires_an_explicit_port_in_the_authority() {
    assert_eq!(
        validate_direct_url("ws://[::1]:80/").as_deref(),
        Some("ws://[::1]:80")
    );
    for raw in [
        "ws://localhost",
        "ws://[::1]/",
        "ws://localhost:",
        "ws://localhost/:80",
        "ws://:80",
        "ws://localhost:80/path",
        "ws://localhost:80?query",
        "ws://localhost:80#fragment",
        "wss://localhost:80",
        "ws://user@localhost:80",
    ] {
        assert_eq!(validate_direct_url(raw), None, "{raw}");
    }
}

#[test]
fn probe_verification_and_url_validation() {
    let host_ed = [0x11; 32];
    let host_pub = signing_public(&host_ed);
    let pubkey_b64 = b64(host_pub);
    let room = b64(Sha256::digest(host_pub));
    let platform = FixedPlatform([0x22; 32]);
    let nonce = new_nonce(&platform);
    assert_eq!(unb64(&nonce).unwrap().len(), 32);
    let sig = sign_probe(&host_ed, &room, &nonce);
    assert!(verify_probe(&room, &nonce, &pubkey_b64, &sig));

    let other_ed = [0x33; 32];
    let other_pub = b64(signing_public(&other_ed));
    assert!(!verify_probe(
        &room,
        &nonce,
        &pubkey_b64,
        &sign_probe(&other_ed, &room, &nonce)
    ));
    assert!(!verify_probe(&room, &b64([0x44; 32]), &pubkey_b64, &sig));
    assert!(!verify_probe(&room, &nonce, &pubkey_b64, "not-valid!"));
    assert!(!verify_probe(
        &room,
        &nonce,
        &other_pub,
        &sign_probe(&other_ed, &room, &nonce)
    ));
    assert!(!verify_probe(
        &room,
        &nonce,
        &pubkey_b64[..pubkey_b64.len() - 2],
        &sig
    ));

    assert_eq!(
        validate_direct_url("ws://127.0.0.1:8738/"),
        Some("ws://127.0.0.1:8738".into())
    );
    assert_eq!(
        validate_direct_url("ws://[::1]:8738"),
        Some("ws://[::1]:8738".into())
    );
    assert_eq!(validate_direct_url("wss://127.0.0.1:8738"), None);
    assert_eq!(validate_direct_url("ws://127.0.0.1:8738/ws"), None);
    assert_eq!(validate_direct_url("ws://127.0.0.1:8738?room=1"), None);
    assert_eq!(validate_direct_url("ws://user@127.0.0.1:8738"), None);
    assert_eq!(validate_direct_url("ws://127.0.0.1:0"), None);
}
