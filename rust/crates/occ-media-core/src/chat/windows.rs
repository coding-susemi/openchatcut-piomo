use super::runs::{Record, Scratch, Sorted, Sorter};
use crate::{Cancel, Error, Result, check, json::quote};
use occ_time::TICKS_PER_SECOND as S;

struct Moment {
    start: i64,
    raw: i64,
    count: u32,
    samples: Vec<Record>,
}
impl Moment {
    fn sample(&mut self, r: Record, caption: bool) {
        if caption {
            if r.flags != 0 && self.samples.is_empty() {
                self.samples.push(r);
            }
        } else {
            // Keep the highest-ranked representative, not just the first duplicate.
            let rank = |r: &Record| (r.flags, r.rank, std::cmp::Reverse(r.key));
            if let Some(i) = self.samples.iter().position(|x| x.text == r.text) {
                if rank(&self.samples[i]) >= rank(&r) {
                    return;
                }
                self.samples.remove(i);
            }
            let i = self.samples.partition_point(|x| rank(x) >= rank(&r));
            if i < 3 {
                self.samples.insert(i, r);
                self.samples.truncate(3);
            }
        }
    }
}
pub fn score(events: Sorted, caption: bool, tmp: &mut Scratch, c: &Cancel) -> Result<Vec<String>> {
    let (width, offset, min, percent, scale, signal) = if caption {
        (10 * S, 2 * S, 2, 40, 30.0, "captions")
    } else {
        (15 * S, 15 * S / 2, 3, 35, 55.0, "live_chat")
    };
    let mut ranked = Sorter::default();
    let mut right = events.iter()?;
    let mut next = right.next().transpose()?;
    let (mut count, mut raw, mut prev) = (0u32, 0i64, None);
    for left in events.iter()? {
        check(c)?;
        let left = left?;
        let start = left.key.0;
        let end = start
            .checked_add(width)
            .ok_or(Error::Limit("window tick overflow"))?;
        while next.as_ref().is_some_and(|r| r.key.0 < end) {
            check(c)?;
            let r = next.take().ok_or(Error::Invalid("missing window record"))?;
            count += 1;
            raw += i64::from(r.weight);
            next = right.next().transpose()?;
        }
        // Scores are positive. Among starts tied at this tick only the first
        // can survive the JS severity ranking and 60s suppression step.
        if prev != Some(start) && raw >= min {
            ranked.push(
                Record {
                    key: (-raw, start as u64),
                    weight: count,
                    ..Record::default()
                },
                tmp,
            )?;
        }
        prev = Some(start);
        count -= 1;
        raw -= i64::from(left.weight);
    }
    let ranked = ranked.finish(tmp, c)?;
    let mut max = 0;
    let mut moments = Vec::<Moment>::new();
    for r in ranked.iter()? {
        check(c)?;
        let r = r?;
        let raw = -r.key.0;
        let start = r.key.1 as i64;
        max = max.max(raw);
        if raw * 100 < max * percent {
            break;
        }
        if moments
            .iter()
            .all(|m| m.start.abs_diff(start) >= (60 * S) as u64)
        {
            moments.push(Moment {
                start,
                raw,
                count: r.weight,
                samples: vec![],
            });
            if moments.len() == 40 {
                break;
            }
        }
    }
    moments.sort_unstable_by_key(|m| m.start);
    let mut i = 0;
    for r in events.iter()? {
        check(c)?;
        let r = r?;
        while i < moments.len() && r.key.0 >= moments[i].start + width {
            i += 1;
        }
        if i == moments.len() {
            break;
        }
        if r.key.0 >= moments[i].start {
            moments[i].sample(r, caption);
        }
    }
    Ok(moments.into_iter().map(|m| {
        let tick=m.start+offset;
        let quote_text = if caption { m.samples.first().map(|r|quote(&r.text)) } else { None };
        let samples=if caption { String::new() } else { m.samples.iter().map(|r|quote(&r.text)).collect::<Vec<_>>().join(",") };
        format!(r#"{{"tick":"{tick}","atSeconds":{},"score":{},"signal":"{signal}","chatCount":{},"samples":[{samples}],"quote":{}}}"#,
            tick as f64/S as f64,scale*m.raw as f64/max as f64,if caption {0} else {m.count},quote_text.as_deref().unwrap_or("null"))
    }).collect())
}
