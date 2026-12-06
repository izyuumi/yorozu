use serde_json::{json, Value};
use yorozu_core::{
    events::{Envelope, PeerInfo},
    model::{Attachment, Item},
    presentation::{Block, Finite, Presentation, Tone, MAX_FALLBACK_BYTES},
};

fn fixture(name: &str) -> Vec<u8> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../plugins/openclaw-yorozu/test/fixtures/genui-wire.json"
    );
    let bytes = std::fs::read(path).unwrap();
    let all: Value = serde_json::from_slice(&bytes).unwrap();
    all[name].as_str().unwrap().as_bytes().to_vec()
}

fn reply(name: &str) -> yorozu_core::events::Reply {
    match Envelope::decode(&fixture(name)) {
        Some(Envelope::Reply(reply)) => reply,
        other => panic!("{other:?}"),
    }
}

fn card(blocks: &str) -> Presentation {
    let raw = format!(r#"{{"blocks":[{blocks}]}}"#);
    let value: Value = serde_json::from_str(&raw).unwrap();
    Presentation::from_value(&value).unwrap()
}

fn shape(card: &Presentation) -> Value {
    serde_json::to_value(card).unwrap()
}

fn trip() -> Value {
    json!({"title":"Trip costs","tone":"info","blocks":[
        {"type":"text","text":"Totals per traveler."},
        {"type":"divider"},
        {"type":"table","caption":"Costs","headers":["Traveler","Paid"],"rows":[["Traveler A",120.0],["Traveler B",80.0]],"rowHeaderColumnIndex":0,"alt":"Costs\nTraveler, Paid\nTraveler A, 120\nTraveler B, 80"},
        {"type":"chart","chartType":"bar","title":"Paid","categories":["Traveler A","Traveler B"],"series":[{"name":"Paid","values":[120.0,80.0]}],"alt":"Paid\nPaid: 120, 80"},
        {"type":"context","text":"As of today."}
    ]})
}

#[test]
fn fixture_reply_decodes_the_card_next_to_its_text() {
    let reply = reply("reply");
    assert_eq!(reply.text, "Here are the costs.");
    let card = reply.presentation.unwrap();
    assert_eq!(shape(&card), trip());
    let (shown, only) = card.shown(&reply.text).unwrap();
    assert!(!only);
    assert_eq!(shown, card);
}

#[test]
fn fixture_reply_without_card_decodes_the_same_fields() {
    let old = reply("replyOldApp");
    let new = reply("reply");
    assert_eq!(old.presentation, None);
    assert_eq!(old.text, new.text);
    assert_eq!(old.message_id, new.message_id);
    assert_eq!(old.ts, new.ts);
}

#[test]
fn fixture_history_puts_the_card_on_the_agent_item() {
    let Some(Envelope::History(history)) = Envelope::decode(&fixture("history")) else {
        panic!("history");
    };
    let items = history.items.unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].presentation, None);
    assert_eq!(shape(items[1].presentation.as_ref().unwrap()), trip());
    assert_eq!(items[1].card().map(|c| c.1), Some(false));
}

#[test]
fn client_advertises_the_capability() {
    let peer = PeerInfo::client("pc");
    assert!(peer.capabilities.iter().any(|c| c == "presentation"));
}

#[test]
fn bad_card_is_dropped_and_the_reply_still_decodes() {
    let ids = r#""convId":"00000000-0000-4000-8000-000000003000","messageId":"00000000-0000-4000-8000-000000003001","text":"hi","ts":1"#;
    let huge = "x".repeat(70_000);
    for bad in [
        json!("card"),
        json!(null),
        json!({"title": "T"}),
        json!({"blocks": "x"}),
        json!({"blocks": [{"type": "text", "text": huge, "alt": ""}]}),
    ] {
        let raw = format!(r#"{{"kind":"reply","data":{{{ids},"presentation":{bad}}}}}"#);
        let Some(Envelope::Reply(reply)) = Envelope::decode(raw.as_bytes()) else {
            panic!("{raw}");
        };
        assert_eq!(reply.text, "hi");
        assert_eq!(reply.presentation, None, "{bad}");
    }
}

#[test]
fn title_and_tone_are_lenient() {
    let value = json!({"title": 5, "tone": "loud", "blocks": [{"type": "divider", "alt": ""}]});
    let card = Presentation::from_value(&value).unwrap();
    assert_eq!((card.title.clone(), card.tone), (None, None));
    assert!(!card.renders());
    assert_eq!(card.shown("text"), None);
    let value = json!({"title": "T", "tone": "warning", "blocks": []});
    let card = Presentation::from_value(&value).unwrap();
    assert_eq!(card.tone, Some(Tone::Warning));
    assert!(!card.renders());
}

#[test]
fn charts_decode_by_type() {
    let card = card(
        r#"{"type":"chart","chartType":"pie","title":"Share","segments":[{"label":"A","value":3},{"label":"B","value":1}],"alt":"Share"},
        {"type":"chart","chartType":"line","title":"Trend","categories":["Mon","Tue"],"series":[{"name":"Steps","values":[1,2.5]}],"xLabel":"Day","yLabel":"Count","alt":"Trend"},
        {"type":"chart","chartType":"area","title":"Load","categories":["Mon"],"series":[{"name":"One","values":[-1]},{"name":"Two","values":[4]}],"alt":"Load"}"#,
    );
    let want = json!([
        {"type":"chart","chartType":"pie","title":"Share","segments":[{"label":"A","value":3.0},{"label":"B","value":1.0}],"alt":"Share"},
        {"type":"chart","chartType":"line","title":"Trend","categories":["Mon","Tue"],"series":[{"name":"Steps","values":[1.0,2.5]}],"xLabel":"Day","yLabel":"Count","alt":"Trend"},
        {"type":"chart","chartType":"area","title":"Load","categories":["Mon"],"series":[{"name":"One","values":[-1.0]},{"name":"Two","values":[4.0]}],"alt":"Load"}
    ]);
    assert_eq!(shape(&card)["blocks"], want);
}

#[test]
fn unknown_block_type_falls_back_to_its_alt() {
    let card = card(
        r#"{"type":"buttons","buttons":[{"label":"Yes"}],"alt":"Yes / No"},{"type":"text","text":"Hi","alt":"Hi"},7,{"type":"select"}"#,
    );
    let want = json!([
        {"type":"unknown","alt":"Yes / No"},
        {"type":"text","text":"Hi"},
        {"type":"unknown"},
        {"type":"unknown"}
    ]);
    assert_eq!(shape(&card)["blocks"], want);
    let kinds: Vec<_> = card.drawn().iter().map(Block::kind).collect();
    assert_eq!(kinds, ["unknown", "text"]);
    assert!(card.renders());
}

#[test]
fn invalid_block_falls_back_to_its_alt() {
    for json in [
        r#"{"type":"table","caption":"T","headers":["A","B"],"rows":[["x",1],["y"]],"alt":"alt"}"#,
        r#"{"type":"table","caption":"T","headers":["A"],"rows":[[null]],"alt":"alt"}"#,
        r#"{"type":"table","caption":"T","headers":["A"],"rows":[[true]],"alt":"alt"}"#,
        r#"{"type":"table","caption":"T","headers":[],"rows":[],"alt":"alt"}"#,
        r#"{"type":"chart","chartType":"bar","title":"C","categories":["A","B"],"series":[{"name":"S","values":[1]}],"alt":"alt"}"#,
        r#"{"type":"chart","chartType":"line","title":"C","categories":["A"],"series":[{"name":"S","values":[null]}],"alt":"alt"}"#,
        r#"{"type":"chart","chartType":"pie","title":"C","segments":[{"label":"A","value":-1}],"alt":"alt"}"#,
        r#"{"type":"chart","chartType":"pie","title":"C","segments":[],"alt":"alt"}"#,
        r#"{"type":"chart","chartType":"pie","title":"C","segments":[{"label":"A","value":2},{"label":"B","value":0}],"alt":"alt"}"#,
        r#"{"type":"chart","chartType":"radar","title":"C","alt":"alt"}"#,
        r#"{"type":"text","alt":"alt"}"#,
    ] {
        let card = card(json);
        let want = json!([{"type":"unknown","alt":"alt"}]);
        assert_eq!(shape(&card)["blocks"], want, "{json}");
        assert!(card.renders());
    }
}

#[test]
fn row_header_index_outside_the_headers_is_ignored() {
    let card = card(
        r#"{"type":"table","caption":"T","headers":["A"],"rows":[["x"]],"rowHeaderColumnIndex":3,"alt":"alt"}"#,
    );
    assert_eq!(shape(&card)["blocks"][0].get("rowHeaderColumnIndex"), None);
}

#[test]
fn card_only_reply_shows_only_the_card() {
    let card = reply("reply").presentation.unwrap();
    let fallback = card.fallback_text();
    assert!(fallback.starts_with("Trip costs\n\nTotals per traveler.\n\nCosts\n"));
    assert!(fallback.ends_with("Paid: 120, 80\n\nAs of today."));
    assert_eq!(card.shown(&fallback).map(|s| s.1), Some(true));
    assert_eq!(card.shown("").map(|s| s.1), Some(true));
    assert_eq!(card.shown("Here").map(|s| s.1), Some(false));
}

#[test]
fn fallback_text_is_cut_at_the_limit() {
    let block = json!({"type": "text", "text": "é".repeat(20_000)});
    let card = card(&block.to_string());
    let text = card.fallback_text();
    assert!(text.ends_with("…(truncated)"));
    assert!(text.len() <= MAX_FALLBACK_BYTES);
}

#[test]
fn card_only_row_keeps_its_attachment_notices() {
    let card = reply("reply").presentation.unwrap();
    let mut item = Item::live("agent", "a", &card.fallback_text(), 1);
    item.presentation = Some(card.clone());
    item.attachments = vec![Attachment {
        id: "att-presentation".into(),
        name: "report.txt".into(),
        mime: "application/pdf".into(),
        size: 1,
        uploaded: None,
        failure: None,
    }];
    let (text, shown) = item.view();
    assert_eq!(text, "(Attachment: report.txt; update Yorozu to open it.)");
    assert_eq!(shown, Some(card));
    item.text = "Here".into();
    assert_eq!(
        item.view().0,
        "Here\n\n(Attachment: report.txt; update Yorozu to open it.)"
    );
}

#[test]
fn numbers_are_finite_on_every_path() {
    assert!(Finite::try_from(f64::NAN).is_err());
    assert!(Finite::try_from(f64::INFINITY).is_err());
    assert_eq!(Finite::try_from(2.5).map(Finite::get), Ok(2.5));
    assert!(serde_json::from_value::<Finite>(json!(1.0)).is_ok());
    assert!(serde_json::from_value::<Finite>(json!(f64::NAN)).is_err());
    let card = card(r#"{"type":"table","headers":["A"],"rows":[[1.5]],"alt":"alt"}"#);
    assert_eq!(shape(&card)["blocks"][0]["rows"], json!([[1.5]]));
}

#[test]
fn live_item_starts_without_a_card() {
    assert_eq!(Item::live("agent", "a", "t", 1).card(), None);
}
