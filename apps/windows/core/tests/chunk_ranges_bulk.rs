use std::collections::BTreeSet;
use yorozu_core::{frame::MAX_COUNTER, transfer::ChunkRanges};

#[test]
fn bulk_ranges_match_incremental_canonicalization() {
    let cases = [
        vec![
            (8, 9),
            (5, 7),
            (1, 3),
            (7, 8),
            (3, 5),
            (9, 10),
            (8, 9),
            (4, 4),
        ],
        vec![(8, 1), (1, 2), (1, 5), (6, 9), (10, 10), (0, 1)],
        vec![
            (MAX_COUNTER - 1, MAX_COUNTER),
            (MAX_COUNTER - 3, MAX_COUNTER - 2),
        ],
    ];
    for ranges in cases {
        let mut incremental = ChunkRanges::new();
        for (start, end) in ranges.iter().copied() {
            incremental.insert_range(start, end);
        }
        assert_eq!(ChunkRanges::from_ranges(ranges), incremental);
    }
    let mut seed = 231u64;
    for _ in 0..256 {
        let mut input = Vec::new();
        let mut reference = BTreeSet::new();
        for _ in 0..32 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let start = (seed >> 32) % 64;
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let end = (seed >> 32) % 64;
            input.push((start, end));
            reference.extend(start..end);
        }
        let normalized = ChunkRanges::from_ranges(input.clone());
        let valid: Vec<_> = input.into_iter().filter(|&(s, e)| s <= e).collect();
        let decoded: ChunkRanges = serde_json::from_value(serde_json::json!(valid)).unwrap();
        assert_eq!(normalized, decoded);
        assert_eq!(normalized.covered(), reference.len() as u64);
        for index in 0..64 {
            assert_eq!(normalized.contains(index), reference.contains(&index));
        }
        for count in [0, 8, 31, 64] {
            let clamped = normalized.clamp(count);
            assert_eq!(
                clamped.covered(),
                reference.iter().filter(|&&n| n < count).count() as u64
            );
            assert_eq!(
                clamped.missing(count),
                (0..count)
                    .filter(|n| !reference.contains(n))
                    .collect::<Vec<_>>()
            );
        }
    }
}

#[test]
fn bulk_wire_validation_retains_bounds_and_shape() {
    for bad in [
        "[[2,1]]",
        "[[1,2,3]]",
        "[[1]]",
        "[[-1,2]]",
        "[[0,1.5]]",
        "null",
        "[null]",
    ] {
        assert!(serde_json::from_str::<ChunkRanges>(bad).is_err(), "{bad}");
    }
    assert!(serde_json::from_value::<ChunkRanges>(serde_json::json!([[
        MAX_COUNTER,
        MAX_COUNTER + 1
    ]]))
    .is_err());
    let valid: ChunkRanges = serde_json::from_value(serde_json::json!([
        [MAX_COUNTER, MAX_COUNTER],
        [MAX_COUNTER - 1, MAX_COUNTER]
    ]))
    .unwrap();
    assert_eq!(valid.ranges(), &[(MAX_COUNTER - 1, MAX_COUNTER)]);
}

#[test]
fn disjoint_wire_ranges_remain_sorted_and_complete() {
    for n in [4096u64, 8192, 16384] {
        let raw =
            serde_json::to_string(&(0..n).rev().map(|i| [i * 2, i * 2 + 1]).collect::<Vec<_>>())
                .unwrap();
        let start = std::time::Instant::now();
        let got: ChunkRanges = serde_json::from_str(&raw).unwrap();
        let took = start.elapsed();
        assert_eq!(got.ranges().len(), n as usize);
        assert_eq!(got.covered(), n);
        assert_eq!(got.ranges().first(), Some(&(0, 1)));
        assert_eq!(got.ranges().last(), Some(&((n - 1) * 2, (n - 1) * 2 + 1)));
        assert_eq!(got.first_missing(n * 2, &BTreeSet::new()), Some(1));
        eprintln!("decode {n} ranges, {} bytes: {took:?}", raw.len());
    }
}

#[test]
fn large_upload_state_envelope_canonicalizes_disjoint_ranges() {
    let input: Vec<_> = (0..16384u64).rev().map(|i| [i * 2, i * 2 + 1]).collect();
    let value = serde_json::json!({"kind":"upload_state","data":{
        "attachmentId":"00000000-0000-4000-8000-0000000000c1","done":false,"have":input
    }});
    let wire = serde_json::to_vec(&value).unwrap();
    assert!(wire.len() < 256 * 1024);
    let Some(yorozu_core::events::Envelope::UploadState(state)) =
        yorozu_core::events::Envelope::decode(&wire)
    else {
        panic!("upload state did not decode");
    };
    assert_eq!(state.have.ranges().len(), 16384);
    assert_eq!(state.have.covered(), 16384);
    assert_eq!(state.have.first_missing(32768, &BTreeSet::new()), Some(1));
    assert_eq!(
        state.have.clamp(8).ranges(),
        &[(0, 1), (2, 3), (4, 5), (6, 7)]
    );
}
