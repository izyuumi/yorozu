use serde_json::{json, Value};
use yorozu_core::{
    events::{Envelope, History},
    model::Item,
    transfer::MAX_PER_MESSAGE,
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
#[test]
fn a_bad_attachment_entry_is_skipped_and_the_rest_and_text_stay() {
    for bad in [
        json!({"id":"00000000-0000-4000-8000-0000000000b0","name":"","mime":"text/plain","size":3}),
        json!({"id":"00000000-0000-4000-8000-0000000000b0","name":"f","mime":"text/plain"}),
    ] {
        let it = decode(row(json!({"attachments":[bad, good(1)]})));
        assert_eq!(it.text, "keep this text");
        assert_eq!(it.attachments.len(), 1);
        assert_eq!(it.attachments[0].id, "00000000-0000-4000-8000-000000000001");
    }
}
#[test]
fn too_many_attachments_truncate_and_keep_the_text() {
    let list: Vec<Value> = (0..33).map(good).collect();
    let it = decode(row(json!({"attachments":list})));
    assert_eq!(it.text, "keep this text");
    assert_eq!(it.attachments.len(), MAX_PER_MESSAGE);
}
#[test]
fn null_or_absent_attachments_keep_the_text() {
    for extra in [json!({"attachments":null}), json!({})] {
        let it = decode(row(extra));
        assert_eq!(it.text, "keep this text");
        assert!(it.attachments.is_empty());
    }
}
