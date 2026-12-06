use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};
use yorozu_core::{
    events::{Envelope, Message, PeerInfo},
    i18n::Locale,
    liveness::{
        self, ReplyTo, ResendOutcome, TurnState, FAILURE_REASONS_CAPABILITY,
        SESSION_REPORT_CAPABILITY,
    },
    model::{self, Attachment},
    outbox, sync,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureFile {
    version: u32,
    scenarios: Vec<Scenario>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scenario {
    id: String,
    title: String,
    category: String,
    swift_test: SwiftTestRef,
    design_rules: Vec<String>,
    formal_ref: Option<FormalRef>,
    over_the_wire: bool,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwiftTestRef {
    file: String,
    test: Option<String>,
    #[serde(default)]
    related: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FormalRef {
    model: String,
    configs: Vec<String>,
    invariant: String,
    coverage_ref: String,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Step {
    SessionOpen {
        capabilities: Option<Vec<String>>,
        now: u64,
        #[serde(default, rename = "expectResentIds")]
        expect_resent_ids: Option<Vec<String>>,
    },
    SessionLost {
        now: u64,
    },
    AppRestart {
        pairing: String,
    },
    Clear,
    OpenConversation {
        #[serde(rename = "convId")]
        conv_id: String,
        now: u64,
    },
    Send {
        #[serde(rename = "convId")]
        conv_id: String,
        #[serde(rename = "messageId")]
        message_id: String,
        text: String,
        #[serde(default)]
        attachments: Option<Vec<Attachment>>,
        #[serde(default, rename = "replyTo")]
        reply_to: Option<ReplyTo>,
        now: u64,
    },
    RelayAccepted {
        #[serde(rename = "convId")]
        conv_id: String,
        #[serde(rename = "messageId")]
        message_id: String,
        now: u64,
    },
    Wire {
        envelope: Value,
        now: u64,
    },
    SeedLegacyError {
        #[serde(rename = "convId")]
        conv_id: String,
        row: Value,
    },
    Resend {
        #[serde(rename = "convId")]
        conv_id: String,
        #[serde(rename = "originalMessageId")]
        original_message_id: String,
        #[serde(rename = "itemId")]
        item_id: String,
        now: u64,
        expect: String,
        #[serde(default, rename = "expectDerivedId")]
        expect_derived_id: Option<String>,
        #[serde(default, rename = "expectText")]
        expect_text: Option<String>,
        #[serde(default, rename = "expectAttachments")]
        expect_attachments: Option<Option<Vec<Attachment>>>,
        #[serde(default, rename = "expectReplyTo")]
        expect_reply_to: Option<Option<ReplyTo>>,
        #[serde(default, rename = "expectNotice")]
        expect_notice: Option<String>,
    },
    Tick {
        now: u64,
        #[serde(default, rename = "expectDue")]
        expect_due: Option<bool>,
        #[serde(default, rename = "expectChanged")]
        expect_changed: Option<bool>,
    },
    Assert(AssertStep),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssertStep {
    conv_id: String,
    now: u64,
    #[serde(default)]
    state: Option<TurnState>,
    #[serde(default)]
    typing: Option<bool>,
    #[serde(default)]
    awaiting: Option<bool>,
    #[serde(default)]
    stalled: Option<bool>,
    #[serde(default)]
    needs_attention: Option<bool>,
    #[serde(default)]
    host_ready: Option<bool>,
    #[serde(default)]
    host_supports: Option<HashMap<String, bool>>,
    #[serde(default)]
    error_count: Option<usize>,
    #[serde(default)]
    error_row: Option<ErrorRowExpect>,
    #[serde(default)]
    outbox_mark: Option<OutboxMarkExpect>,
    #[serde(default)]
    merged_kinds: Option<Vec<String>>,
    #[serde(default)]
    notice: Option<NoticeExpect>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorRowExpect {
    message_id: String,
    present: bool,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    text_excludes: Vec<String>,
    #[serde(default)]
    error_code: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    reason: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    command: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    raw_message: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    view_raw_message: Option<Option<String>>,
    #[serde(default)]
    resent: Option<bool>,
    #[serde(default)]
    offers_resend: Option<bool>,
    #[serde(default)]
    can_resend: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboxMarkExpect {
    message_id: String,
    mark: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoticeExpect {
    message_id: String,
    text: Option<String>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

struct Harness {
    dir: PathBuf,
    pairing: String,
    liveness: liveness::Machine,
    outbox: outbox::Machine,
    sync: sync::Machine,
    open_conv: Option<String>,
    items: HashMap<String, Vec<model::Item>>,
    online: bool,
    sig_seq: u64,
}

impl Harness {
    fn new(id: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "yorozu-liveness-conformance-{id}-{}",
            uuid::Uuid::new_v4()
        ));
        Self {
            dir,
            pairing: "pairing-a".into(),
            liveness: liveness::Machine::with_locale(Locale::En),
            outbox: outbox::Machine::with_locale(Locale::En),
            sync: sync::Machine::default(),
            open_conv: None,
            items: HashMap::new(),
            online: false,
            sig_seq: 0,
        }
    }

    fn open_items(&self, conv_id: &str) -> &[model::Item] {
        if self.open_conv.as_deref() == Some(conv_id) {
            self.items.get(conv_id).map_or(&[], Vec::as_slice)
        } else {
            &[]
        }
    }

    fn push_item(&mut self, conv_id: &str, item: model::Item) {
        let list = self.items.entry(conv_id.to_owned()).or_default();
        list.retain(|existing| !existing.same_key(&item));
        list.push(item);
    }

    fn run_step(&mut self, scenario_id: &str, idx: usize, step: &Step) {
        match step {
            Step::SessionOpen {
                capabilities,
                now,
                expect_resent_ids,
            } => {
                self.online = true;
                self.liveness.on_session_opened(capabilities.clone());
                let effects = self.outbox.step(outbox::Event::SessionOpened);
                let resent: Vec<String> = effects
                    .into_iter()
                    .filter_map(|effect| match effect {
                        outbox::Effect::Send(msg) => Some(msg.message_id),
                        outbox::Effect::Refused(_) => None,
                    })
                    .collect();
                if let Some(expected) = expect_resent_ids {
                    assert_eq!(
                        &resent, expected,
                        "{scenario_id} step {idx}: unexpected outbox resends on sessionOpen"
                    );
                }
                self.sync
                    .step(sync::Event::SessionOpened, &self.outbox, *now);
            }
            Step::SessionLost { now } => {
                self.online = false;
                self.liveness.on_session_lost();
                self.outbox.step(outbox::Event::SessionLost);
                self.sync.step(sync::Event::SessionLost, &self.outbox, *now);
            }
            Step::AppRestart { pairing } => {
                self.liveness
                    .save_file(&self.dir, &self.pairing)
                    .unwrap_or_else(|e| panic!("{scenario_id} step {idx}: save_file failed: {e}"));
                self.pairing = pairing.clone();
                self.online = false;
                self.open_conv = None;
                self.items.clear();
                self.outbox = outbox::Machine::with_locale(Locale::En);
                self.sync = sync::Machine::default();
                self.liveness = liveness::Machine::with_locale(Locale::En);
                self.liveness
                    .load_file(&self.dir, &self.pairing)
                    .unwrap_or_else(|e| panic!("{scenario_id} step {idx}: load_file failed: {e}"));
            }
            Step::Clear => {
                self.online = false;
                self.liveness.clear();
                self.outbox = outbox::Machine::with_locale(Locale::En);
                self.sync.reset();
                self.items.clear();
                self.open_conv = None;
            }
            Step::OpenConversation { conv_id, now } => {
                self.open_conv = Some(conv_id.clone());
                self.sync
                    .step(sync::Event::Open(Some(conv_id.clone())), &self.outbox, *now);
            }
            Step::Send {
                conv_id,
                message_id,
                text,
                attachments,
                reply_to,
                now,
            } => {
                let wire_attachments: Option<Vec<Attachment>> = attachments.as_ref().map(|list| {
                    list.iter()
                        .filter(|a| a.failure.is_none())
                        .filter_map(Attachment::to_wire)
                        .collect()
                });
                let wire_attachments = wire_attachments.filter(|list| !list.is_empty());
                let msg = Message {
                    conv_id: conv_id.clone(),
                    message_id: message_id.clone(),
                    text: text.clone(),
                    attachments: wire_attachments,
                    reply_to: reply_to.clone(),
                };
                self.outbox.step(outbox::Event::Send(msg.clone()));
                self.liveness
                    .on_outgoing(&msg, attachments.as_deref(), *now);
                self.sync
                    .step(sync::Event::Outgoing(msg.clone()), &self.outbox, *now);
                let mut item = model::Item::live("user", message_id, text, *now as i64);
                item.attachments = attachments.clone().unwrap_or_default();
                item.reply_to = reply_to.clone();
                self.push_item(conv_id, item);
            }
            Step::RelayAccepted {
                conv_id,
                message_id,
                now,
            } => {
                self.sig_seq += 1;
                let sig = format!("sig-{}", self.sig_seq);
                self.outbox.step(outbox::Event::Frame {
                    message_id: message_id.clone(),
                    sig: sig.clone(),
                });
                self.outbox.step(outbox::Event::Accepted(sig));
                self.liveness.on_sent(conv_id, message_id, *now);
            }
            Step::Wire { envelope, now } => {
                let bytes = serde_json::to_vec(envelope).unwrap();
                let decoded = Envelope::decode(&bytes).unwrap_or_else(|| {
                    panic!("{scenario_id} step {idx}: failed to decode envelope {envelope}")
                });
                match &decoded {
                    Envelope::Delivered(r) => {
                        self.liveness.on_delivered(&r.conv_id, &r.message_id, *now);
                        self.outbox.step(outbox::Event::Delivered(r.clone()));
                    }
                    Envelope::RunStarted(r) => {
                        self.liveness
                            .on_run_started(&r.conv_id, &r.message_id, *now);
                        self.outbox.step(outbox::Event::Read(r.clone()));
                    }
                    Envelope::Typing(t) => {
                        self.liveness.on_typing(&t.conv_id, t.active, *now);
                    }
                    Envelope::Tool(t) if t.call.known() => {
                        self.liveness.on_tool(&t.conv_id, *now);
                    }
                    Envelope::Reply(r) => {
                        self.liveness.on_reply(&r.conv_id);
                        let item = model::Item::live("agent", &r.message_id, &r.text, r.ts);
                        self.push_item(&r.conv_id, item);
                    }
                    Envelope::MessageError(e) => {
                        let resolved = e.conv_id.clone().or_else(|| {
                            let mid = e.message_id.as_deref()?;
                            self.outbox
                                .rows
                                .iter()
                                .find(|r| r.message.message_id == mid)
                                .map(|r| r.message.conv_id.clone())
                                .or_else(|| {
                                    self.open_conv
                                        .as_ref()
                                        .filter(|c| {
                                            self.items.get(*c).is_some_and(|items| {
                                                items
                                                    .iter()
                                                    .any(|i| i.kind == "user" && i.id == mid)
                                            })
                                        })
                                        .cloned()
                                })
                        });
                        if let Some(conv_id) = resolved {
                            self.liveness.on_error(&conv_id, e, *now);
                            if e.code == "bad_request" {
                                if let Some(mid) = e.message_id.as_deref() {
                                    self.liveness.on_rejected(&conv_id, mid, *now);
                                }
                            }
                        }
                        self.outbox.step(outbox::Event::Error(e.clone()));
                    }
                    Envelope::History(h) => {
                        if let Some(items) = &h.items {
                            let newest = h.before.is_none();
                            let shown = self.items.get(&h.conv_id).map_or(&[][..], Vec::as_slice);
                            let brings_reply = newest
                                && items
                                    .iter()
                                    .rev()
                                    .find(|item| item.kind != "tools")
                                    .is_some_and(|last| {
                                        last.kind == "agent"
                                            && !shown
                                                .iter()
                                                .any(|i| i.kind == "agent" && i.id == last.id)
                                    });
                            self.liveness.on_history(&h.conv_id, items, newest, *now);
                            if brings_reply {
                                self.liveness.on_typing(&h.conv_id, false, *now);
                            }
                            for item in items {
                                self.push_item(&h.conv_id, item.clone());
                            }
                        }
                    }
                    Envelope::ReadCursor(c) => {
                        self.liveness.on_read_cursor(c);
                    }
                    Envelope::ConvUpdate(c) if c.archived || c.deleted => {
                        self.liveness.forget_conversation(&c.conv_id);
                    }
                    _ => {}
                }
                self.sync
                    .step(sync::Event::Live(decoded), &self.outbox, *now);
            }
            Step::SeedLegacyError { conv_id, row } => {
                fs::create_dir_all(&self.dir).unwrap();
                let payload = json!({
                    "pairing": self.pairing,
                    "errors": { conv_id: [row] },
                    "notices": {}
                });
                fs::write(
                    self.dir.join("liveness.json"),
                    serde_json::to_vec(&payload).unwrap(),
                )
                .unwrap();
                self.liveness
                    .load_file(&self.dir, &self.pairing)
                    .unwrap_or_else(|e| {
                        panic!("{scenario_id} step {idx}: legacy load failed: {e}")
                    });
            }
            Step::Resend {
                conv_id,
                original_message_id,
                item_id,
                now,
                expect,
                expect_derived_id,
                expect_text,
                expect_attachments,
                expect_reply_to,
                expect_notice,
            } => {
                let open_items = self.open_items(conv_id).to_vec();
                let outcome = self.liveness.prepare_resend(
                    conv_id,
                    original_message_id,
                    item_id,
                    self.online,
                    &open_items,
                    &self.outbox.rows,
                );
                match expect.as_str() {
                    "ignored" => assert_eq!(
                        outcome,
                        ResendOutcome::Ignored,
                        "{scenario_id} step {idx}: expected Ignored resend"
                    ),
                    "collapsedOnly" => assert_eq!(
                        outcome,
                        ResendOutcome::CollapsedOnly,
                        "{scenario_id} step {idx}: expected CollapsedOnly resend"
                    ),
                    "send" => {
                        let ResendOutcome::Send(msg) = outcome else {
                            panic!(
                                "{scenario_id} step {idx}: expected Send resend, got {outcome:?}"
                            );
                        };
                        if let Some(derived) = expect_derived_id {
                            assert_eq!(
                                &msg.message_id, derived,
                                "{scenario_id} step {idx}: derived messageId mismatch"
                            );
                        }
                        if let Some(text) = expect_text {
                            assert_eq!(
                                &msg.text, text,
                                "{scenario_id} step {idx}: resent text mismatch"
                            );
                        }
                        if let Some(attachments) = expect_attachments {
                            assert_eq!(
                                &msg.attachments, attachments,
                                "{scenario_id} step {idx}: resent attachments mismatch"
                            );
                        }
                        if let Some(reply_to) = expect_reply_to {
                            assert_eq!(
                                &msg.reply_to, reply_to,
                                "{scenario_id} step {idx}: resent replyTo mismatch"
                            );
                        }
                        if let Some(notice) = expect_notice {
                            assert_eq!(
                                self.liveness.notice(&msg.message_id),
                                Some(notice.as_str()),
                                "{scenario_id} step {idx}: resend notice mismatch"
                            );
                        }
                        self.outbox.step(outbox::Event::Send(msg.clone()));
                        self.liveness.on_outgoing(&msg, None, *now);
                        self.sync
                            .step(sync::Event::Outgoing(msg.clone()), &self.outbox, *now);
                        let mut item =
                            model::Item::live("user", &msg.message_id, &msg.text, *now as i64);
                        item.attachments = msg.attachments.clone().unwrap_or_default();
                        item.reply_to = msg.reply_to.clone();
                        self.push_item(conv_id, item);
                    }
                    other => panic!("{scenario_id} step {idx}: unknown resend expectation {other}"),
                }
            }
            Step::Tick {
                now,
                expect_due,
                expect_changed,
            } => {
                if let Some(want_due) = expect_due {
                    assert_eq!(
                        self.liveness.due(*now),
                        *want_due,
                        "{scenario_id} step {idx}: liveness.due({now}) mismatch"
                    );
                }
                let changed = self.liveness.tick(*now);
                if let Some(want_changed) = expect_changed {
                    assert_eq!(
                        changed, *want_changed,
                        "{scenario_id} step {idx}: liveness.tick({now}) mismatch"
                    );
                }
            }
            Step::Assert(check) => self.check_assert(scenario_id, idx, check),
        }
    }

    fn check_assert(&self, scenario_id: &str, idx: usize, check: &AssertStep) {
        let conv = &check.conv_id;
        if let Some(state) = check.state {
            assert_eq!(
                self.liveness.state(conv),
                state,
                "{scenario_id} step {idx}: TurnState mismatch"
            );
        }
        if let Some(typing) = check.typing {
            assert_eq!(
                self.liveness.is_typing(conv, check.now),
                typing,
                "{scenario_id} step {idx}: is_typing mismatch"
            );
        }
        if let Some(awaiting) = check.awaiting {
            assert_eq!(
                self.liveness.is_awaiting(conv, check.now),
                awaiting,
                "{scenario_id} step {idx}: is_awaiting({}) mismatch",
                check.now
            );
        }
        if let Some(stalled) = check.stalled {
            assert_eq!(
                self.liveness.is_stalled(conv, check.now),
                stalled,
                "{scenario_id} step {idx}: is_stalled mismatch"
            );
        }
        if let Some(needs_attention) = check.needs_attention {
            assert_eq!(
                self.liveness.needs_attention(conv),
                needs_attention,
                "{scenario_id} step {idx}: needs_attention mismatch"
            );
        }
        if let Some(host_ready) = check.host_ready {
            assert_eq!(
                self.liveness.host_ready(),
                host_ready,
                "{scenario_id} step {idx}: host_ready mismatch"
            );
        }
        if let Some(caps) = &check.host_supports {
            for (cap, want) in caps {
                assert_eq!(
                    self.liveness.host_supports(cap),
                    *want,
                    "{scenario_id} step {idx}: host_supports({cap}) mismatch"
                );
            }
        }
        if let Some(count) = check.error_count {
            assert_eq!(
                self.liveness.errors(conv).len(),
                count,
                "{scenario_id} step {idx}: error_count mismatch"
            );
        }
        if let Some(expected) = &check.error_row {
            let row = self.liveness.error_row(conv, &expected.message_id);
            assert_eq!(
                row.is_some(),
                expected.present,
                "{scenario_id} step {idx}: error_row presence mismatch for {}",
                expected.message_id
            );
            if let Some(row) = row {
                let open_items = self.open_items(conv);
                let can = self.liveness.can_resend(
                    conv,
                    &expected.message_id,
                    self.online,
                    open_items,
                    &self.outbox.rows,
                );
                let view = row.view(can);
                if let Some(text) = &expected.text {
                    assert_eq!(
                        &row.text, text,
                        "{scenario_id} step {idx}: error_row.text mismatch"
                    );
                }
                for excluded in &expected.text_excludes {
                    assert!(
                        !row.text.contains(excluded),
                        "{scenario_id} step {idx}: error_row.text unexpectedly contained {excluded:?}: {:?}",
                        row.text
                    );
                }
                if let Some(code) = &expected.error_code {
                    assert_eq!(
                        row.error_code.as_deref(),
                        Some(code.as_str()),
                        "{scenario_id} step {idx}: error_code mismatch"
                    );
                }
                if let Some(reason) = &expected.reason {
                    assert_eq!(
                        &row.reason, reason,
                        "{scenario_id} step {idx}: reason mismatch"
                    );
                }
                if let Some(command) = &expected.command {
                    assert_eq!(
                        &view.command, command,
                        "{scenario_id} step {idx}: view.command mismatch"
                    );
                }
                if let Some(raw_message) = &expected.raw_message {
                    assert_eq!(
                        &row.raw_message, raw_message,
                        "{scenario_id} step {idx}: row.raw_message mismatch"
                    );
                }
                if let Some(view_raw) = &expected.view_raw_message {
                    assert_eq!(
                        &view.raw_message, view_raw,
                        "{scenario_id} step {idx}: view.raw_message mismatch"
                    );
                }
                if let Some(resent) = expected.resent {
                    assert_eq!(
                        row.resent, resent,
                        "{scenario_id} step {idx}: resent mismatch"
                    );
                }
                if let Some(offers_resend) = expected.offers_resend {
                    assert_eq!(
                        row.offers_resend(),
                        offers_resend,
                        "{scenario_id} step {idx}: offers_resend mismatch"
                    );
                    assert_eq!(
                        view.offers_resend, offers_resend,
                        "{scenario_id} step {idx}: view.offers_resend mismatch"
                    );
                }
                if let Some(can_resend) = expected.can_resend {
                    assert_eq!(
                        view.can_resend, can_resend,
                        "{scenario_id} step {idx}: view.can_resend mismatch"
                    );
                }
            }
        }
        if let Some(expected) = &check.outbox_mark {
            let actual = self
                .outbox
                .rows
                .iter()
                .find(|r| r.message.message_id == expected.message_id)
                .map(|r| r.mark.name());
            let want = (expected.mark != "absent").then_some(expected.mark.as_str());
            assert_eq!(
                actual, want,
                "{scenario_id} step {idx}: outbox mark mismatch for {}",
                expected.message_id
            );
        }
        if let Some(kinds) = &check.merged_kinds {
            let raw = self.open_items(conv);
            let base: Vec<yorozu_core::Item> = raw
                .iter()
                .map(|i| yorozu_core::Item {
                    id: i.id.clone(),
                    kind: i.kind.clone(),
                    text: i.display_text(),
                    tools: i.tools.clone(),
                    attachments: i.attachments.clone(),
                    mark: None,
                    run_failed: i.run_failed,
                    notice: None,
                    failure: None,
                    reactions: i.reactions.clone(),
                    reaction_pending: false,
                    presentation: i.presentation.clone(),
                })
                .collect();
            let merged =
                self.liveness
                    .merge_open_items(conv, base, raw, &self.outbox.rows, self.online);
            let got: Vec<String> = merged.into_iter().map(|i| i.kind).collect();
            assert_eq!(
                &got, kinds,
                "{scenario_id} step {idx}: merged_open_items kinds mismatch"
            );
        }
        if let Some(expected) = &check.notice {
            assert_eq!(
                self.liveness.notice(&expected.message_id),
                expected.text.as_deref(),
                "{scenario_id} step {idx}: notice mismatch for {}",
                expected.message_id
            );
        }
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn fixture_paths() -> Vec<PathBuf> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/liveness");
    let mut paths: Vec<PathBuf> = fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", dir.display()))
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().and_then(|s| s.to_str()) == Some("json"))
        .collect();
    paths.sort();
    paths
}

fn load_all_fixtures() -> Vec<(String, Scenario)> {
    let paths = fixture_paths();
    assert!(!paths.is_empty(), "expected liveness fixture files");
    let mut out = Vec::new();
    let mut seen_ids = HashSet::new();
    for path in paths {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        let raw = fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
        let parsed: FixtureFile = serde_json::from_str(&raw)
            .unwrap_or_else(|e| panic!("failed to parse {}: {e}", path.display()));
        assert_eq!(parsed.version, 1, "{name}: unsupported fixture version");
        assert!(!parsed.scenarios.is_empty(), "{name}: empty scenarios");
        for scenario in parsed.scenarios {
            assert!(!scenario.id.is_empty(), "{name}: empty scenario id");
            assert!(
                seen_ids.insert(scenario.id.clone()),
                "duplicate scenario id {}",
                scenario.id
            );
            assert!(!scenario.title.is_empty(), "{}: empty title", scenario.id);
            assert!(
                !scenario.category.is_empty(),
                "{}: empty category",
                scenario.id
            );
            assert!(
                !scenario.swift_test.file.is_empty(),
                "{}: missing swiftTest.file",
                scenario.id
            );
            assert!(
                !scenario.design_rules.is_empty(),
                "{}: missing designRules",
                scenario.id
            );
            assert!(!scenario.steps.is_empty(), "{}: missing steps", scenario.id);
            let _ = (
                &scenario.swift_test.test,
                &scenario.swift_test.related,
                scenario.over_the_wire,
            );
            out.push((name.clone(), scenario));
        }
    }
    out
}

fn replay_file(file_name: &str) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/liveness")
        .join(file_name);
    let raw = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
    let parsed: FixtureFile = serde_json::from_str(&raw)
        .unwrap_or_else(|e| panic!("failed to parse {}: {e}", path.display()));
    assert_eq!(
        parsed.version, 1,
        "{file_name}: unsupported fixture version"
    );
    assert!(!parsed.scenarios.is_empty(), "{file_name}: empty scenarios");
    let mut failures = Vec::new();
    for scenario in &parsed.scenarios {
        let result = std::panic::catch_unwind(|| {
            let mut harness = Harness::new(&scenario.id);
            for (idx, step) in scenario.steps.iter().enumerate() {
                harness.run_step(&scenario.id, idx, step);
            }
        });
        if let Err(payload) = result {
            let msg = payload
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| payload.downcast_ref::<&str>().map(|s| (*s).to_owned()))
                .unwrap_or_else(|| "panic".into());
            failures.push(format!("{file_name}::{} -> {msg}", scenario.id));
        }
    }
    assert!(
        failures.is_empty(),
        "liveness conformance failures in {file_name} ({}/{}):\n{}",
        failures.len(),
        parsed.scenarios.len(),
        failures.join("\n\n")
    );
}

#[test]
fn replay_restart_scenarios_fixture() {
    replay_file("restart-scenarios.json");
}

#[test]
fn replay_formal_f1_f2_fixture() {
    replay_file("formal-f1-f2.json");
}

#[test]
fn every_liveness_fixture_is_valid_and_covers_all_required_configs() {
    let client = PeerInfo::client("Desktop");
    assert!(client
        .capabilities
        .iter()
        .any(|c| c == FAILURE_REASONS_CAPABILITY));
    assert!(client
        .capabilities
        .iter()
        .any(|c| c == SESSION_REPORT_CAPABILITY));

    let scenarios = load_all_fixtures();
    let mut formal_configs = HashSet::new();
    let mut categories = HashSet::new();
    let mut files = HashSet::new();

    for (file, scenario) in &scenarios {
        files.insert(file.as_str());
        categories.insert(scenario.category.as_str());
        if let Some(formal) = &scenario.formal_ref {
            assert!(
                !formal.model.is_empty()
                    && !formal.invariant.is_empty()
                    && !formal.coverage_ref.is_empty(),
                "{}: incomplete formalRef",
                scenario.id
            );
            for cfg in &formal.configs {
                formal_configs.insert(cfg.clone());
            }
        }
        let mut harness = Harness::new(&scenario.id);
        for (idx, step) in scenario.steps.iter().enumerate() {
            harness.run_step(&scenario.id, idx, step);
        }
    }

    assert!(files.contains("restart-scenarios.json"));
    assert!(files.contains("formal-f1-f2.json"));

    for required_category in [
        "host-restart",
        "app-restart",
        "old-host",
        "failed-turn",
        "duplicate-late-frames",
        "typing-liveness",
        "formal-f1",
        "formal-f2",
    ] {
        assert!(
            categories.contains(required_category),
            "missing scenario category {required_category}"
        );
    }

    for required_cfg in [
        "f1.cfg",
        "f1b3.cfg",
        "f2.cfg",
        "f2b3.cfg",
        "not-lost-after-delivered.cfg",
        "silently-lost-witness.cfg",
    ] {
        assert!(
            formal_configs.contains(required_cfg),
            "missing formal model config coverage for {required_cfg}"
        );
    }
}
