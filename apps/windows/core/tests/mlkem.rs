#[path = "pq/fixture.rs"]
mod fixture;
use fixture::{bytes, fixture};
use ml_kem::{
    ml_kem_768::{DecapsulationKey, EncapsulationKey},
    Decapsulate, KeyExport,
};

#[test]
#[allow(deprecated)]
fn acvp_mlkem768() {
    use ml_kem::ExpandedKeyEncoding;
    let vectors = fixture("mlkem768-acvp.json");
    for field in ["keyGen", "encapsulation", "decapsulation"] {
        assert!(vectors[field].as_array().unwrap().len() >= 10);
    }
    for v in vectors["keyGen"].as_array().unwrap() {
        let seed = [bytes(v, "d"), bytes(v, "z")].concat();
        let dk = DecapsulationKey::from_seed(seed.as_slice().try_into().unwrap());
        assert_eq!(
            dk.to_expanded_bytes().as_slice(),
            bytes(v, "dk"),
            "{}",
            v["tcId"]
        );
        assert_eq!(
            dk.encapsulation_key().to_bytes().as_slice(),
            bytes(v, "ek"),
            "{}",
            v["tcId"]
        );
    }
    for v in vectors["encapsulation"].as_array().unwrap() {
        let ek = EncapsulationKey::new(bytes(v, "ek").as_slice().try_into().unwrap()).unwrap();
        let (ct, key) = ek.encapsulate_deterministic(bytes(v, "m").as_slice().try_into().unwrap());
        assert_eq!(ct.as_slice(), bytes(v, "c"), "{}", v["tcId"]);
        assert_eq!(key.as_slice(), bytes(v, "k"), "{}", v["tcId"]);
    }
    let decapsulation = vectors["decapsulation"].as_array().unwrap();
    let mut rejected = 0;
    for v in decapsulation {
        let mut encoded = bytes(v, "dk");
        let ciphertext = bytes(v, "c");
        let ct = ciphertext.as_slice().try_into().unwrap();
        let decapsulate = |key: &[u8]| {
            DecapsulationKey::from_expanded_bytes(key.try_into().unwrap())
                .unwrap()
                .decapsulate(ct)
        };
        let shared = decapsulate(&encoded);
        assert_eq!(shared.as_slice(), bytes(v, "k"), "{}", v["tcId"]);
        let rejection_seed_byte = encoded.last_mut().unwrap();
        *rejection_seed_byte ^= 1;
        rejected += usize::from(decapsulate(&encoded) != shared);
    }
    assert!((1..decapsulation.len()).contains(&rejected));
}
