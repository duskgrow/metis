//! Minimal binary PPM reading and a difference hash for the pick gate.
//!
//! `scripts/design-capture.mjs` writes `shot.ppm` beside `shot.png` for variant
//! captures. PPM is uncompressed, so the zero-dependency xtask can compare how
//! different three rendered directions actually look without decoding PNG.
//!
//! The hash covers a caller-supplied region (the surface under review) at a
//! 17×16 luma grid. Hashing the whole window would drown the dock in the
//! unchanged navigation and timeline.

#[derive(Clone, Debug, PartialEq)]
pub struct Ppm {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<[u8; 3]>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Region {
    pub x: usize,
    pub y: usize,
    pub width: usize,
    pub height: usize,
}

/// Parse a binary P6 PPM with maxval 255. Comments are allowed between header
/// tokens; photographic data is not scanned for `#`.
pub fn parse(bytes: &[u8]) -> Result<Ppm, String> {
    let mut cursor = 0usize;
    let magic = token(bytes, &mut cursor).ok_or_else(|| "empty PPM".to_owned())?;
    if magic != b"P6" {
        return Err(format!(
            "unsupported PPM magic {:?}; expected P6",
            String::from_utf8_lossy(magic)
        ));
    }
    let width = number(bytes, &mut cursor, "width")?;
    let height = number(bytes, &mut cursor, "height")?;
    let maxval = number(bytes, &mut cursor, "maxval")?;
    if maxval != 255 {
        return Err(format!("unsupported PPM maxval {maxval}; expected 255"));
    }
    if width == 0 || height == 0 {
        return Err(format!("invalid PPM size {width}x{height}"));
    }
    // Exactly one whitespace byte separates the header from binary data.
    match bytes.get(cursor) {
        Some(b'\r') if bytes.get(cursor + 1) == Some(&b'\n') => cursor += 2,
        Some(byte) if byte.is_ascii_whitespace() => cursor += 1,
        _ => return Err("PPM header is not followed by a whitespace byte".to_owned()),
    }
    let expected = width
        .checked_mul(height)
        .and_then(|pixels| pixels.checked_mul(3))
        .ok_or_else(|| "PPM size overflows".to_owned())?;
    let data = bytes
        .get(cursor..)
        .ok_or_else(|| "PPM data is truncated".to_owned())?;
    if data.len() != expected {
        return Err(format!(
            "PPM data has {} bytes; expected {expected}",
            data.len()
        ));
    }
    let (pixels, remainder) = data.as_chunks::<3>();
    debug_assert!(remainder.is_empty(), "PPM length was checked above");
    let pixels = pixels
        .iter()
        .map(|pixel| [pixel[0], pixel[1], pixel[2]])
        .collect();
    Ok(Ppm {
        width,
        height,
        pixels,
    })
}

impl Ppm {
    // Bounds are validated finite/positive and clamped to the capture size
    // before conversion, so the f32→usize casts cannot truncate or flip sign.
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_precision_loss
    )]
    pub fn region(&self, x: f32, y: f32, width: f32, height: f32) -> Result<Region, String> {
        if !(x.is_finite() && y.is_finite() && width.is_finite() && height.is_finite()) {
            return Err("surface bounds are not finite".to_owned());
        }
        if width <= 0.0 || height <= 0.0 {
            return Err(format!("surface bounds {width}x{height} are empty"));
        }
        let x0 = x.max(0.0).floor() as usize;
        let y0 = y.max(0.0).floor() as usize;
        let x1 = (x + width).min(self.width as f32).ceil() as usize;
        let y1 = (y + height).min(self.height as f32).ceil() as usize;
        if x1 <= x0 || y1 <= y0 {
            return Err("surface bounds fall outside the capture".to_owned());
        }
        Ok(Region {
            x: x0,
            y: y0,
            width: x1 - x0,
            height: y1 - y0,
        })
    }
}

fn token<'a>(bytes: &'a [u8], cursor: &mut usize) -> Option<&'a [u8]> {
    while *cursor < bytes.len() {
        match bytes[*cursor] {
            b'#' => {
                while *cursor < bytes.len() && bytes[*cursor] != b'\n' {
                    *cursor += 1;
                }
            }
            byte if byte.is_ascii_whitespace() => *cursor += 1,
            _ => break,
        }
    }
    let start = *cursor;
    while *cursor < bytes.len() && !bytes[*cursor].is_ascii_whitespace() && bytes[*cursor] != b'#' {
        *cursor += 1;
    }
    (*cursor > start).then(|| &bytes[start..*cursor])
}

fn number(bytes: &[u8], cursor: &mut usize, label: &str) -> Result<usize, String> {
    let token = token(bytes, cursor).ok_or_else(|| format!("missing PPM {label}"))?;
    let text = std::str::from_utf8(token).map_err(|_| format!("PPM {label} is not ASCII"))?;
    text.parse()
        .map_err(|_| format!("invalid PPM {label} {text:?}"))
}

const HASH_COLUMNS: usize = 17;
const HASH_ROWS: usize = 16;
const HASH_BITS: u32 = 256;

/// A 256-bit difference hash. 17 columns give 16 neighbour pairs per row and
/// 16 rows keep 256 bits, which does not fit `u128`; four words keep the
/// ordering stable without a big-integer dependency.
pub type Hash = [u64; 4];

/// 256-bit difference hash over `region`: one bit per horizontal neighbour pair
/// after box-downsampling to a 17×16 luma grid. Similar images share most bits;
/// a different composition changes a substantial number.
pub fn difference_hash(ppm: &Ppm, region: Region) -> Result<Hash, String> {
    if region.x + region.width > ppm.width || region.y + region.height > ppm.height {
        return Err("hash region falls outside the capture".to_owned());
    }
    let mut luma = [[0u32; HASH_COLUMNS]; HASH_ROWS];
    for (row, cells) in luma.iter_mut().enumerate() {
        for (column, cell) in cells.iter_mut().enumerate() {
            let x0 = region.x + column * region.width / HASH_COLUMNS;
            let x1 = region.x + (column + 1) * region.width / HASH_COLUMNS;
            let y0 = region.y + row * region.height / HASH_ROWS;
            let y1 = region.y + (row + 1) * region.height / HASH_ROWS;
            let mut sum = 0u64;
            let mut count = 0u64;
            for y in y0..y1 {
                for x in x0..x1 {
                    let [red, green, blue] = ppm.pixels[y * ppm.width + x];
                    sum += u64::from(red) * 299 + u64::from(green) * 587 + u64::from(blue) * 114;
                    count += 1;
                }
            }
            *cell = u32::try_from(sum / count.max(1) / 1000).unwrap_or(u32::MAX);
        }
    }
    let mut hash = [0u64; 4];
    let mut bit = 0usize;
    for row in &luma {
        for pair in row.windows(2) {
            if pair[0] > pair[1] {
                hash[bit / 64] |= 1 << (63 - bit % 64);
            }
            bit += 1;
        }
    }
    Ok(hash)
}

pub fn distance(left: &Hash, right: &Hash) -> u32 {
    left.iter()
        .zip(right)
        .map(|(left, right)| (left ^ right).count_ones())
        .sum()
}

pub fn hex(hash: &Hash) -> String {
    format!(
        "{:016x}{:016x}{:016x}{:016x}",
        hash[0], hash[1], hash[2], hash[3]
    )
}

pub fn bits() -> u32 {
    HASH_BITS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(width: usize, height: usize, value: u8) -> Ppm {
        Ppm {
            width,
            height,
            pixels: vec![[value, value, value]; width * height],
        }
    }

    fn gradient(width: usize, height: usize, reverse: bool) -> Ppm {
        let mut pixels = Vec::with_capacity(width * height);
        for _ in 0..height {
            for x in 0..width {
                let level = u8::try_from(x * 255 / (width - 1)).expect("gradient level");
                pixels.push([level, level, level]);
            }
        }
        if reverse {
            for pixel in &mut pixels {
                pixel[0] = 255 - pixel[0];
                pixel[1] = pixel[0];
                pixel[2] = pixel[0];
            }
        }
        Ppm {
            width,
            height,
            pixels,
        }
    }

    fn full(ppm: &Ppm) -> Region {
        Region {
            x: 0,
            y: 0,
            width: ppm.width,
            height: ppm.height,
        }
    }

    #[test]
    fn parses_a_minimal_ppm() {
        let mut bytes = b"P6\n2 1\n255\n".to_vec();
        bytes.extend_from_slice(&[1, 2, 3, 4, 5, 6]);
        let ppm = parse(&bytes).expect("valid PPM");
        assert_eq!(ppm.width, 2);
        assert_eq!(ppm.height, 1);
        assert_eq!(ppm.pixels, vec![[1, 2, 3], [4, 5, 6]]);
    }

    #[test]
    fn rejects_truncation_and_bad_magic() {
        assert!(parse(b"P3\n1 1\n255\n\0\0\0").is_err());
        assert!(parse(b"P6\n2 1\n255\n\0\0\0").is_err());
    }

    #[test]
    fn flat_images_hash_to_zero_and_match() {
        let flat = solid(90, 80, 128);
        let hash = difference_hash(&flat, full(&flat)).expect("hash");
        assert_eq!(hash, [0; 4]);
        assert_eq!(distance(&hash, &hash), 0);
    }

    #[test]
    fn opposite_gradients_differ_in_every_bit() {
        let rising = gradient(90, 80, false);
        let falling = gradient(90, 80, true);
        let rising = difference_hash(&rising, full(&rising)).expect("hash rising");
        let falling = difference_hash(&falling, full(&falling)).expect("hash falling");
        assert_eq!(distance(&rising, &falling), bits());
    }

    #[test]
    fn regions_are_clamped_to_the_capture() {
        let flat = solid(100, 100, 0);
        let region = flat.region(90.0, 90.0, 50.0, 50.0).expect("region");
        assert_eq!(
            region,
            Region {
                x: 90,
                y: 90,
                width: 10,
                height: 10
            }
        );
        assert!(flat.region(200.0, 0.0, 10.0, 10.0).is_err());
    }
}
