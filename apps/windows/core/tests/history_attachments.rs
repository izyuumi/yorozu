use serde_json::{json, Value};
use yorozu_core::{
    events::{Envelope, History, Message},
    frame::MAX_COUNTER,
    model::Item,
    transfer::{MAX_LABEL, MAX_PER_MESSAGE},
};
fn decode(item: Value) -> Item {
    let value = json!({"kind":"history","data":{"convId":"00000000-0000-4000-8000-0000000000c1","items":[item],"more":false}});
    let Some(Envelope::History(History { items, .. })) = Envelope::from_value(&value) else {
        panic!("history did not decode");
    };
    let mut items = items.expect("items");
    assert_eq!(items.len(), 1);
    items.remove(0)
}
fn row(extra: Value) -> Value {
    let mut v = json!({"kind":"user","id":"00000000-0000-4000-8000-000000000001","seq":1,"ts":1,"text":"keep this text"});
    if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
        o.extend(e.clone());
    }
    v
}
fn good(n: usize) -> Value {
    json!({"id":format!("00000000-0000-4000-8000-{n:012x}"),"name":"f.txt","mime":"text/plain","size":3})
}
fn live(kind: &str, attachments: Value) -> Value {
    json!({"kind":kind,"data":{
        "convId":"00000000-0000-4000-8000-0000000000c1",
        "messageId":"00000000-0000-4000-8000-000000000001",
        "ts":1,"text":"keep this text","attachments":attachments
    }})
}
fn check_live(attachments: Value, expected: Value) {
    for kind in ["message", "reply"] {
        let value = live(kind, attachments.clone());
        let (text, files) = match Envelope::from_value(&value) {
            Some(Envelope::Message(m)) if kind == "message" => (m.text, m.attachments),
            Some(Envelope::Reply(r)) if kind == "reply" => (r.text, r.attachments),
            _ => panic!("{kind} did not decode"),
        };
        assert_eq!(text, "keep this text");
        assert_eq!(json!(files.unwrap_or_default()), expected);
    }
}
#[test]
fn a_bad_attachment_entry_is_skipped_and_the_rest_and_text_stay() {
    for bad in [
        json!(null),
        json!("file"),
        json!([good(3)["id"], "a", "b", 1]),
        json!({"id":"bad","name":"a","mime":"b","size":1}),
        json!({"id":good(3)["id"],"name":"a".repeat(MAX_LABEL + 1),"mime":"b","size":1}),
        json!({"id":good(3)["id"],"name":"a","mime":"b".repeat(MAX_LABEL + 1),"size":1}),
        json!({"id":good(3)["id"],"name":"a","mime":"b","size":MAX_COUNTER + 1}),
        json!({"id":"00000000-0000-4000-8000-0000000000b0","name":"","mime":"text/plain","size":3}),
        json!({"id":"00000000-0000-4000-8000-0000000000b0","name":"f","mime":"text/plain"}),
    ] {
        let files = json!([good(2), bad, good(1)]);
        let expected = json!([good(2), good(1)]);
        let it = decode(row(json!({"attachments":files})));
        assert_eq!(it.text, "keep this text");
        assert_eq!(json!(it.attachments), expected);
        check_live(files, expected);
    }
}
#[test]
fn too_many_attachments_truncate_and_keep_the_text() {
    let mut list: Vec<Value> = (0..=MAX_PER_MESSAGE).map(good).collect();
    list.insert(1, Value::Null);
    let expected: Vec<Value> = (0..MAX_PER_MESSAGE).map(good).collect();
    let it = decode(row(json!({"attachments":list})));
    assert_eq!(it.text, "keep this text");
    assert_eq!(json!(it.attachments), json!(expected));
    check_live(json!(list), json!(expected));
}
#[test]
fn non_array_attachments_keep_the_text() {
    for files in [json!("file"), json!(1), good(1)] {
        let it = decode(row(json!({"attachments":files})));
        assert_eq!(it.text, "keep this text");
        assert!(it.attachments.is_empty());
        check_live(files, json!([]));
    }
}
#[test]
fn persisted_message_still_rejects_malformed_attachments() {
    let value = live("message", json!([null]));
    assert!(serde_json::from_value::<Message>(value["data"].clone()).is_err());
}
#[test]
fn null_or_absent_attachments_keep_the_text() {
    for extra in [json!({"attachments":null}), json!({})] {
        let it = decode(row(extra));
        assert_eq!(it.text, "keep this text");
        assert!(it.attachments.is_empty());
    }
}
