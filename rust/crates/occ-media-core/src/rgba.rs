//! Straight sRGB RGBA8 at the boundary; premultiplied linear f32 in the oracle.
//! Normal-over and stochastic dissolve follow FilmCraft render/src/blend.rs
//! (see THIRD_PARTY_NOTICES/FILMCRAFT.txt). Cross-dissolve is a transition.
use crate::{Cancel, Error, Reply, Result, check, json::Json};
type Pixel = [f32; 4];
fn dims(w: usize, h: usize) -> Result<usize> {
    if w == 0 || h == 0 || w > 8192 || h > 8192 || w * h > 4096 * 2160 {
        return Err(Error::Limit("RGBA dimensions"));
    }
    Ok(w * h * 4)
}
fn linear(v: f32) -> f32 {
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}
fn srgb(v: f32) -> f32 {
    if v <= 0.0031308 {
        12.92 * v
    } else {
        1.055 * v.powf(1. / 2.4) - 0.055
    }
}
fn decode(b: &[u8], i: usize, lut: &[f32; 256]) -> Pixel {
    let a = f32::from(b[i + 3]) / 255.;
    [
        lut[b[i] as usize] * a,
        lut[b[i + 1] as usize] * a,
        lut[b[i + 2] as usize] * a,
        a,
    ]
}
fn encode(out: &mut Vec<u8>, p: Pixel) {
    let byte = |v: f32| (v.clamp(0., 1.) * 255.).round() as u8;
    let a = p[3];
    if a <= 0. {
        out.extend([0; 4]);
        return;
    }
    out.extend([
        byte(srgb(p[0] / a)),
        byte(srgb(p[1] / a)),
        byte(srgb(p[2] / a)),
        byte(a),
    ]);
}
fn mix(a: Pixel, b: Pixel, t: f32) -> Pixel {
    std::array::from_fn(|i| a[i] * (1. - t) + b[i] * t)
}
fn axis(i: usize, src: usize, dst: usize) -> (usize, usize, f32) {
    let p = ((i as f32 + 0.5) * src as f32 / dst as f32 - 0.5).clamp(0., (src - 1) as f32);
    let lo = p.floor() as usize;
    (lo, (lo + 1).min(src - 1), p - lo as f32)
}
fn noise(x: usize, y: usize) -> f32 {
    let mut v = (x as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15)
        ^ (y as u64).wrapping_mul(0xc2b2_ae3d_27d4_eb4f);
    v ^= v >> 31;
    v = v.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    v ^= v >> 29;
    (v >> 40) as f32 / 16777216.
}
pub fn process(h: &Json, data: &[u8], c: &Cancel) -> Result<Reply> {
    let (w, yh) = (h.size("width")?, h.size("height")?);
    let n = dims(w, yh)?;
    let mode = h.text("mode")?;
    let lut = std::array::from_fn(|i| linear(i as f32 / 255.));
    let (ow, oh, out) = if mode == "resize" {
        if data.len() != n {
            return Err(Error::Invalid("expected one RGBA8 image"));
        }
        let (ow, oh) = (h.size("outWidth")?, h.size("outHeight")?);
        let mut out = Vec::with_capacity(dims(ow, oh)?);
        for y in 0..oh {
            check(c)?;
            let (y0, y1, fy) = axis(y, yh, oh);
            for x in 0..ow {
                let (x0, x1, fx) = axis(x, w, ow);
                let row = |r| {
                    mix(
                        decode(data, (r * w + x0) * 4, &lut),
                        decode(data, (r * w + x1) * 4, &lut),
                        fx,
                    )
                };
                encode(&mut out, mix(row(y0), row(y1), fy));
            }
        }
        (ow, oh, out)
    } else {
        if !matches!(mode, "over" | "crossDissolve" | "dissolve") {
            return Err(Error::Unsupported("unknown RGBA mode"));
        }
        if data.len() != n * 2 {
            return Err(Error::Invalid("expected backdrop then source RGBA8 images"));
        }
        let t = match h.get("opacity") {
            None => 1.,
            Some(Json::Num(s)) => s.parse::<f32>().map_err(|_| Error::Invalid("opacity"))?,
            _ => return Err(Error::Invalid("opacity")),
        };
        if !(0.0..=1.0).contains(&t) {
            return Err(Error::Invalid("opacity out of range"));
        }
        let mut out = Vec::with_capacity(n);
        for y in 0..yh {
            check(c)?;
            for x in 0..w {
                let i = (y * w + x) * 4;
                let a = decode(data, i, &lut);
                let b = decode(data, n + i, &lut);
                let p = match mode {
                    "crossDissolve" => mix(a, b, t),
                    "dissolve" if noise(x, y) >= b[3] * t => a,
                    "dissolve" => [b[0] / b[3], b[1] / b[3], b[2] / b[3], 1.],
                    _ => std::array::from_fn(|k| b[k] * t + a[k] * (1. - b[3] * t)),
                };
                encode(&mut out, p);
            }
        }
        (w, yh, out)
    };
    Ok(Reply::ok(
        format!(r#","width":{ow},"height":{oh},"format":"rgba8""#),
        out,
    ))
}
