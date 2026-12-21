use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub pairing: PairingView,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_code: Option<DeviceCodeView>,
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_close: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub update_required: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub replaced: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_import_mac_pairing: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_pair_with_this_mac: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub finding_local_host: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub imported_pairing: bool,
    pub notice: Option<Notice>,
    pub list: Vec<ConvSummary>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub erased: Vec<Erased>,
    pub open: Option<OpenConv>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub transfers: Vec<crate::transfer::TransferView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments_available: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_max_bytes: Option<u64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub reactions: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub devices: Option<crate::devices::View>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crons: Option<crate::crons::CronsView>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_patch: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_organize: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search: Option<crate::search::Results>,
    pub version: String,
    pub build: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<crate::host::HostView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_network: Option<crate::local_network::LocalNetworkView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<crate::direct::DirectRoute>,
    #[serde(skip)]
    pub unread: u32,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCodeView {
    pub link: String,
    pub expires_at: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum PairingView {
    Unpaired,
    #[cfg(target_os = "macos")]
    ImportOffer,
    #[cfg(target_os = "macos")]
    Importing,
    Confirming {
        fingerprint: String,
        #[serde(rename = "relayHost")]
        relay_host: String,
    },
    Pairing,
    Paired,
    Removed {
        reason: String,
    },
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub seq: u64,
    pub text: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConvSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_device_name: Option<String>,
    pub conv_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub needs_attention: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub renamable: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Erased {
    pub seq: u64,
    pub conv_id: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OpenConv {
    pub conv_id: String,
    pub items: Vec<Item>,
    pub older_more: bool,
    pub title: String,
    pub typing: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub awaiting: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub stalled: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub fresh: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub opening_refresh_unavailable: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub retry: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_device_name: Option<String>,
    pub id: String,
    pub text: String,
    pub kind: String,
    pub tools: Vec<crate::model::ToolCall>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<crate::model::Attachment>,
    pub mark: Option<crate::outbox::Mark>,
    pub run_failed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<crate::liveness::FailedRowView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reactions: Option<crate::reactions::Reactions>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub reaction_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presentation: Option<crate::presentation::Presentation>,
}

impl Snapshot {
    pub fn initial(version: &str, build: &str) -> Self {
        Self {
            pairing: PairingView::Unpaired,
            device_code: None,
            status: None,
            last_close: None,
            update_required: false,
            replaced: false,
            can_import_mac_pairing: false,
            can_pair_with_this_mac: false,
            finding_local_host: false,
            imported_pairing: false,
            notice: None,
            list: Vec::new(),
            erased: Vec::new(),
            open: None,
            transfers: Vec::new(),
            attachments_available: None,
            media_max_bytes: None,
            devices: None,
            reactions: false,
            crons: None,
            can_patch: false,
            can_organize: false,
            search: None,
            version: version.to_owned(),
            build: build.to_owned(),
            host: None,
            local_network: None,
            route: None,
            unread: 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_snapshot_json() {
        let got = serde_json::to_string(&Snapshot::initial("0.1.0", "abc1234")).unwrap();
        let want = concat!(
            r#"{"pairing":{"state":"unpaired"},"status":null,"notice":null,"#,
            r#""list":[],"open":null,"version":"0.1.0","build":"abc1234"}"#,
        );
        assert_eq!(got, want);
    }

    #[test]
    fn nested_keys_are_camel_case() {
        let mut snapshot = Snapshot::initial("0.1.0", "dev");
        snapshot.notice = Some(Notice {
            seq: 1,
            text: "n".to_owned(),
        });
        snapshot.list.push(ConvSummary {
            conv_id: "c".to_owned(),
            title: "t".to_owned(),
            needs_attention: false,
            name: None,
            renamable: false,
            section: None,
            origin_device_id: None,
            origin_device_name: None,
        });
        snapshot.open = Some(OpenConv {
            conv_id: "c".to_owned(),
            items: Vec::new(),
            older_more: true,
            title: "t".into(),
            typing: false,
            awaiting: false,
            stalled: false,
            fresh: false,
            opening_refresh_unavailable: false,
            retry: false,
        });
        let got = serde_json::to_string(&snapshot).unwrap();
        assert!(got.contains(r#""notice":{"seq":1,"text":"n"}"#), "{got}");
        assert!(
            got.contains(r#""list":[{"convId":"c","title":"t"}]"#),
            "{got}"
        );
        let open =
            r#""open":{"convId":"c","items":[],"olderMore":true,"title":"t","typing":false}"#;
        assert!(got.contains(open), "{got}");
    }
}
