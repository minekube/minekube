//! Minecraft's VarInt: seven bits per byte, least significant group first, at most five bytes.

use bytes::{Buf, BufMut};

/// Appends `value` as a VarInt.
pub fn put(buf: &mut impl BufMut, value: i32) {
    let mut value = value as u32;
    loop {
        if value & !0x7f == 0 {
            buf.put_u8(value as u8);
            return;
        }
        buf.put_u8((value as u8 & 0x7f) | 0x80);
        value >>= 7;
    }
}

/// Reads a VarInt, or `None` when `buf` ends first or the VarInt is longer than five bytes.
pub fn get(buf: &mut impl Buf) -> Option<i32> {
    let mut value = 0u32;
    for shift in (0..35).step_by(7) {
        if !buf.has_remaining() {
            return None;
        }
        let byte = buf.get_u8();
        value |= u32::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Some(value as i32);
        }
    }
    None
}

/// The number of bytes `value` takes as a VarInt.
pub fn len(value: i32) -> usize {
    let mut buf = Vec::with_capacity(5);
    put(&mut buf, value);
    buf.len()
}

/// Appends a length-prefixed byte string.
pub fn put_bytes(buf: &mut impl BufMut, bytes: &[u8]) {
    put(buf, bytes.len() as i32);
    buf.put_slice(bytes);
}

/// Reads a length-prefixed byte string of at most `max` bytes.
pub fn get_bytes(buf: &mut impl Buf, max: usize) -> Option<Vec<u8>> {
    let len = usize::try_from(get(buf)?).ok()?;
    if len > max || buf.remaining() < len {
        return None;
    }
    let mut bytes = vec![0; len];
    buf.copy_to_slice(&mut bytes);
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn round_trips(value: i32) {
            let mut buf = Vec::new();
            super::put(&mut buf, value);
            prop_assert_eq!(buf.len(), super::len(value));
            prop_assert_eq!(super::get(&mut buf.as_slice()), Some(value));
        }
    }

    #[test]
    fn known_encodings() {
        for (value, bytes) in [
            (0, vec![0x00]),
            (127, vec![0x7f]),
            (128, vec![0x80, 0x01]),
            (25565, vec![0xdd, 0xc7, 0x01]),
            (-1, vec![0xff, 0xff, 0xff, 0xff, 0x0f]),
        ] {
            let mut buf = Vec::new();
            super::put(&mut buf, value);
            assert_eq!(buf, bytes, "{value}");
        }
    }

    #[test]
    fn rejects_six_bytes() {
        assert_eq!(super::get(&mut [0x80u8, 0x80, 0x80, 0x80, 0x80, 0x01].as_slice()), None);
    }
}
