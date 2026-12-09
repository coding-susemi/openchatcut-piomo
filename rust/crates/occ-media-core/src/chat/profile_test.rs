//! Optional release profile: set OCC_CORE_CHAT_FIXTURE to a real NDJSON file.
use super::*;
use std::hint::black_box;
use std::time::Instant;

#[test]
#[ignore = "requires an external benchmark fixture"]
fn profile_chat() {
    let path = std::env::var("OCC_CORE_CHAT_FIXTURE").unwrap();
    let c = Cancel::new(false);
    let budget = || Budget {
        remaining: MAX_BYTES,
        ordinal: 0,
        end: 0,
        bytes: 0,
    };
    let mut tape = view::Tape::default();
    let mut prev = Instant::now();
    let mut mark = |name| {
        eprintln!("{name}: {:.2} ms", prev.elapsed().as_secs_f64() * 1000.0);
        prev = Instant::now();
    };
    scan(&path, &mut budget(), &c, |s, _| {
        black_box(s);
        Ok(())
    })
    .unwrap();
    mark("scan_only");
    scan(&path, &mut budget(), &c, |s, _| {
        if !s.is_empty() {
            black_box(crate::json::parse(s.as_bytes())?);
        }
        Ok(())
    })
    .unwrap();
    mark("scan_plus_full_json_tree");
    scan(&path, &mut budget(), &c, |s, b| {
        black_box(parse::chat(s, b.ordinal, &mut tape)?);
        Ok(())
    })
    .unwrap();
    mark("scan_plus_parse_and_extract");
    let mut tmp = Scratch::new().unwrap();
    let mut sort = Sorter::default();
    scan(&path, &mut budget(), &c, |s, b| {
        if let Some(r) = parse::chat(s, b.ordinal, &mut tape)? {
            let t = r.key.0;
            b.add(r, t, &mut sort, &mut tmp)?;
        }
        Ok(())
    })
    .unwrap();
    mark("scan_plus_parse_extract_spill");
    let events = sort.finish(&mut tmp, &c).unwrap();
    mark("merge_event_runs");
    black_box(windows::score(events, false, &mut tmp, &c).unwrap());
    mark("score_rank_and_samples");
    drop(tmp);
    mark("scratch_cleanup");
}
