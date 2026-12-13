use serde_json::json;
use yorozu_core::{
    events::{ConvList, Envelope, History, PeerInfo},
    model::Item,
    outbox,
    reactions::{By, Reaction, Reactions, CAPABILITY, MAX_EMOJI},
    sync::{Effect, Event, Machine},
};

const CONV: &str = "00000000-0000-4000-8000-000000000001";
const MSG: &str = "00000000-0000-4000-8000-000000000002";

fn reaction(data: serde_json::Value) -> Option<Envelope> {
    Envelope::decode(&serde_json::to_vec(&json!({"kind":"reaction","data":data})).unwrap())
}

fn emoji(e: &str) -> Option<Envelope> {
    reaction(json!({"convId":CONV,"messageId":MSG,"emoji":e}))
}

fn plain(e: &str) -> Reaction {
    Reaction {
        conv_id: CONV.into(),
        message_id: MSG.into(),
        emoji: e.into(),
        remove: None,
        by: None,
    }
}

#[test]
fn emoji_length_matches_swift_limit() {
    assert_eq!(emoji(""), None);
    let longest = "👍".repeat(MAX_EMOJI / 2);
    assert_eq!(longest.encode_utf16().count(), MAX_EMOJI);
    assert_eq!(emoji(&longest), Some(Envelope::Reaction(plain(&longest))));
    assert_eq!(emoji(&format!("{longest}a")), None);
    assert_eq!(emoji(&format!("{longest}👍")), None);
    assert_eq!(emoji(&"a".repeat(MAX_EMOJI + 1)), None);
}

#[test]
fn unknown_author_reads_as_absent_and_known_fields_decode() {
    assert_eq!(
        reaction(json!({"convId":CONV,"messageId":MSG,"emoji":"👍","by":"someone"})),
        Some(Envelope::Reaction(plain("👍")))
    );
    let data =
        json!({"convId":CONV,"messageId":MSG,"emoji":"👍","by":"agent","remove":true,"future":1});
    let Some(Envelope::Reaction(known)) = reaction(data) else {
        panic!("reaction expected")
    };
    assert_eq!(known.by, Some(By::Agent));
    assert_eq!(known.remove, Some(true));
    let mut null_remove = plain("👍");
    null_remove.by = Some(By::User);
    assert_eq!(
        reaction(json!({"convId":CONV,"messageId":MSG,"emoji":"👍","by":"user","remove":null})),
        Some(Envelope::Reaction(null_remove))
    );
    for other_kinds in [
        json!({"convId":CONV,"messageId":MSG,"emoji":"👍","before":null}),
        json!({"convId":CONV,"messageId":MSG,"emoji":"👍","ts":"x","after":{}}),
    ] {
        assert_eq!(
            reaction(other_kinds.clone()),
            Some(Envelope::Reaction(plain("👍"))),
            "{other_kinds}"
        );
    }
    for bad in [
        json!({"convId":"x","messageId":MSG,"emoji":"👍"}),
        json!({"convId":CONV,"emoji":"👍"}),
        json!({"convId":CONV,"messageId":MSG,"emoji":1}),
        json!({"convId":CONV,"messageId":MSG,"emoji":"👍","remove":"yes"}),
    ] {
        assert_eq!(reaction(bad.clone()), None, "{bad}");
    }
}

#[test]
fn client_encodes_without_author_and_advertises_capability() {
    let mut r = plain("👍");
    r.remove = Some(true);
    assert_eq!(
        serde_json::to_value(Envelope::Reaction(r)).unwrap(),
        json!({"kind":"reaction","data":{"convId":CONV,"messageId":MSG,"emoji":"👍","remove":true}})
    );
    let capabilities = PeerInfo::client("pc").capabilities;
    assert!(capabilities.iter().any(|c| c == CAPABILITY));
}

#[test]
fn history_items_carry_reactions_and_bad_ones_drop_the_item() {
    let event=Envelope::decode(&serde_json::to_vec(&json!({"kind":"history","data":{"convId":CONV,"more":false,"items":[
        {"kind":"agent","id":MSG,"seq":1,"ts":1,"text":"a","reactions":{"agent":"🎉","user":"👍"}},
        {"kind":"user","id":CONV,"seq":2,"ts":2,"text":"b","reactions":{"user":5}},
        {"kind":"user","id":CONV,"seq":3,"ts":3,"text":"c"}
    ]}})).unwrap()).unwrap();
    let Envelope::History(h) = event else {
        panic!("history expected")
    };
    let items = h.items.unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(
        items[0].reactions,
        Some(Reactions {
            user: Some("👍".into()),
            agent: Some("🎉".into())
        })
    );
    assert_eq!(items[1].reactions, None);
}

#[test]
fn a_history_item_without_reactions_omits_the_key() {
    let item = Item::live("user", MSG, "hi", 1);
    let encoded = serde_json::to_string(&item).unwrap();
    assert!(!encoded.contains("\"reactions\":null"), "{encoded}");
    assert!(serde_json::to_value(&item)
        .unwrap()
        .get("reactions")
        .is_none());
    let history = serde_json::to_string(&Envelope::History(History {
        request_id: None,
        conv_id: CONV.into(),
        items: Some(vec![item]),
        more: false,
        before: None,
    }))
    .unwrap();
    assert!(!history.contains("\"reactions\":null"), "{history}");
}

#[test]
fn history_reactions_must_be_a_keyed_object() {
    let event = Envelope::decode(
        &serde_json::to_vec(
            &json!({"kind":"history","data":{"convId":CONV,"more":false,"items":[
                {"kind":"agent","id":MSG,"seq":1,"ts":1,"text":"a","reactions":{"agent":"🎉"}},
                {"kind":"user","id":CONV,"seq":2,"ts":2,"text":"b","reactions":["👍","🎉"]},
                {"kind":"user","id":CONV,"seq":3,"ts":3,"text":"c","reactions":null}
            ]}}),
        )
        .unwrap(),
    )
    .unwrap();
    let Envelope::History(h) = event else {
        panic!("history expected")
    };
    let items = h.items.unwrap();
    assert_eq!(
        items.iter().map(|i| i.seq).collect::<Vec<_>>(),
        [Some(1), Some(3)]
    );
    assert_eq!(
        items[0].reactions,
        Some(Reactions {
            user: None,
            agent: Some("🎉".into())
        })
    );
    assert_eq!(items[1].reactions, None);
}

fn by(e: &str, who: By, remove: bool) -> Envelope {
    let mut r = plain(e);
    r.by = Some(who);
    r.remove = remove.then_some(true);
    Envelope::Reaction(r)
}

fn reactions(m: &Machine) -> Option<Reactions> {
    m.open.as_ref().unwrap().items[0].reactions.clone()
}

fn reconnect(m: &mut Machine, o: &outbox::Machine, item: &Item) {
    m.step(Event::SessionLost, o, 0);
    m.step(Event::SessionOpened(false), o, 0);
    m.step(
        Event::Live(Envelope::ConvList(ConvList {
            conversations: Some(vec![]),
            raw: 0,
        })),
        o,
        0,
    );
    m.step(
        Event::Live(Envelope::History(History {
            request_id: None,
            conv_id: CONV.into(),
            before: None,
            items: Some(vec![item.clone()]),
            more: false,
        })),
        o,
        0,
    );
}

#[test]
fn live_reactions_fill_one_slot_per_person_and_a_page_replaces_them() {
    let o = outbox::Machine::default();
    let mut m = Machine::default();
    m.step(Event::Open(Some(CONV.into())), &o, 0);
    let mut item = Item::live("agent", MSG, "hi", 1);
    item.seq = Some(1);
    reconnect(&mut m, &o, &item);
    assert_eq!(reactions(&m), None);
    let effects = m.step(Event::Live(by("👍", By::User, false)), &o, 2);
    let [Effect::Reacted { reactions: got, .. }] = &effects[..] else {
        panic!("one reaction effect expected")
    };
    assert_eq!(got.user.as_deref(), Some("👍"));
    m.step(Event::Live(by("🎉", By::Agent, false)), &o, 3);
    m.step(Event::Live(by("❤️", By::User, false)), &o, 4);
    let both = Reactions {
        user: Some("❤️".into()),
        agent: Some("🎉".into()),
    };
    assert_eq!(reactions(&m), Some(both));
    let stale = m.step(Event::Live(by("👍", By::User, true)), &o, 5);
    assert!(stale.is_empty());
    let anonymous = m.step(Event::Live(Envelope::Reaction(plain("👍"))), &o, 5);
    assert!(anonymous.is_empty());
    m.step(Event::Live(by("❤️", By::User, true)), &o, 6);
    m.step(Event::Live(by("🎉", By::Agent, true)), &o, 7);
    assert_eq!(reactions(&m), None);
    m.step(Event::Live(by("🎉", By::Agent, false)), &o, 8);
    assert!(reactions(&m).is_some());
    let mut other = plain("👍");
    other.by = Some(By::User);
    other.message_id = CONV.into();
    let missing = m.step(Event::Live(Envelope::Reaction(other)), &o, 9);
    assert!(missing.is_empty());
    reconnect(&mut m, &o, &item);
    assert_eq!(reactions(&m), None);
}
