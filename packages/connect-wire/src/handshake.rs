//! The first packet of every Java connection: the handshake, which names the host the player typed.
//!
//! Only this packet is read; everything after it passes through untouched. The reader takes no more
//! than [`MAX_FRAME`] bytes, and the caller bounds the time it waits ([`TIMEOUT`]).

use std::{fmt, time::Duration};

use bytes::{Buf, BufMut, Bytes, BytesMut};
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::varint;

/// The most bytes a handshake frame may take, its length prefix included.
pub const MAX_FRAME: usize = 1024;
/// How long a connection may take to send its handshake.
pub const TIMEOUT: Duration = Duration::from_secs(5);

/// What the client wants after the handshake.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Intent {
    /// A server list ping.
    Status,
    /// Joining.
    Login,
    /// Joining after a `Transfer` packet (1.20.5 and newer).
    Transfer,
    /// A state this reader does not know; passed through like a login.
    Other(i32),
}

impl Intent {
    fn from_id(id: i32) -> Self {
        match id {
            1 => Self::Status,
            2 => Self::Login,
            3 => Self::Transfer,
            other => Self::Other(other),
        }
    }

    fn id(self) -> i32 {
        match self {
            Self::Status => 1,
            Self::Login => 2,
            Self::Transfer => 3,
            Self::Other(id) => id,
        }
    }
}

/// A parsed handshake and the exact bytes it came in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handshake {
    pub protocol: i32,
    /// The host as typed, normalized: without what mods and proxies append, without a trailing dot, in lowercase.
    pub host: String,
    /// What followed the host in the same field (Forge's `\0FML…\0`, BungeeCord or TCPShield data), unchanged.
    pub host_suffix: String,
    pub port: u16,
    pub intent: Intent,
    /// The whole frame as received, length prefix included, to pass on unchanged.
    pub raw: Bytes,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// The pre-1.7 server list ping (`0xFE`), which has no handshake.
    Legacy,
    /// The frame is larger than [`MAX_FRAME`].
    TooLarge,
    /// Not a handshake packet.
    Malformed(&'static str),
    /// The connection ended before the handshake was complete.
    Eof,
    Io(std::io::ErrorKind),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Legacy => write!(f, "legacy server list ping"),
            Self::TooLarge => write!(f, "handshake larger than {MAX_FRAME} bytes"),
            Self::Malformed(what) => write!(f, "malformed handshake: {what}"),
            Self::Eof => write!(f, "connection closed during the handshake"),
            Self::Io(kind) => write!(f, "reading the handshake failed: {kind}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        if error.kind() == std::io::ErrorKind::UnexpectedEof {
            Self::Eof
        } else {
            Self::Io(error.kind())
        }
    }
}

/// Splits what the client sent in the host field into the normalized host and what was appended to it.
pub fn normalize_host(field: &str) -> (String, String) {
    let cut = [field.find('\0'), field.find("///")].into_iter().flatten().min().unwrap_or(field.len());
    let (host, suffix) = field.split_at(cut);
    (host.trim_end_matches('.').to_ascii_lowercase(), suffix.to_string())
}

/// Parses one complete handshake frame (length prefix included).
pub fn parse(frame: Bytes) -> Result<Handshake, Error> {
    let mut buf = frame.clone();
    let len = varint::get(&mut buf).ok_or(Error::Malformed("length"))?;
    if usize::try_from(len).ok() != Some(buf.remaining()) {
        return Err(Error::Malformed("length does not match"));
    }
    if varint::get(&mut buf) != Some(0) {
        return Err(Error::Malformed("not packet 0"));
    }
    let protocol = varint::get(&mut buf).ok_or(Error::Malformed("protocol"))?;
    let field = varint::get_bytes(&mut buf, MAX_FRAME).ok_or(Error::Malformed("host"))?;
    let field = String::from_utf8(field).map_err(|_| Error::Malformed("host is not UTF-8"))?;
    if buf.remaining() < 2 {
        return Err(Error::Malformed("port"));
    }
    let port = buf.get_u16();
    let intent = Intent::from_id(varint::get(&mut buf).ok_or(Error::Malformed("intent"))?);
    if buf.has_remaining() {
        return Err(Error::Malformed("trailing bytes"));
    }
    let (host, host_suffix) = normalize_host(&field);
    Ok(Handshake {
        protocol,
        host,
        host_suffix,
        port,
        intent,
        raw: frame,
    })
}

/// Reads exactly one handshake frame from `reader`, leaving whatever follows unread.
pub async fn read(reader: &mut (impl AsyncRead + Unpin)) -> Result<Handshake, Error> {
    let mut frame = BytesMut::with_capacity(64);
    let mut len = 0usize;
    for shift in (0..21).step_by(7) {
        let byte = reader.read_u8().await?;
        if frame.is_empty() && byte == 0xfe {
            return Err(Error::Legacy);
        }
        frame.put_u8(byte);
        len |= usize::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            if len + frame.len() > MAX_FRAME {
                return Err(Error::TooLarge);
            }
            let start = frame.len();
            frame.resize(start + len, 0);
            reader.read_exact(&mut frame[start..]).await?;
            return parse(frame.freeze());
        }
    }
    Err(Error::TooLarge)
}

/// Encodes a handshake frame, as a client sends it.
pub fn encode(protocol: i32, host: &str, port: u16, intent: Intent) -> Bytes {
    let mut body = BytesMut::new();
    varint::put(&mut body, 0);
    varint::put(&mut body, protocol);
    varint::put_bytes(&mut body, host.as_bytes());
    body.put_u16(port);
    varint::put(&mut body, intent.id());
    let mut frame = BytesMut::with_capacity(body.len() + 3);
    varint::put(&mut frame, body.len() as i32);
    frame.put(body);
    frame.freeze()
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// Protocol numbers of the versions the client matrix covers, 1.20.6 to 26.3.
    const PROTOCOLS: [i32; 10] = [766, 767, 768, 769, 770, 771, 772, 773, 774, 775];

    #[tokio::test]
    async fn reads_a_handshake_and_leaves_the_rest() {
        let frame = encode(775, "Lobby.Example.NET.", 25565, Intent::Login);
        let input = [frame.as_ref(), &[0x05, 0x00, 0x03, b'B', b'o', b't']].concat();
        let mut reader = input.as_slice();
        let handshake = read(&mut reader).await.unwrap();
        assert_eq!(handshake.host, "lobby.example.net");
        assert_eq!(handshake.port, 25565);
        assert_eq!(handshake.intent, Intent::Login);
        assert_eq!(handshake.raw, frame);
        assert_eq!(reader, &[0x05, 0x00, 0x03, b'B', b'o', b't']);
    }

    #[test]
    fn splits_what_mods_and_proxies_append() {
        assert_eq!(normalize_host("play.net\0FML3\0"), ("play.net".into(), "\0FML3\0".into()));
        assert_eq!(normalize_host("play.net.\0FML2\0"), ("play.net".into(), "\0FML2\0".into()));
        assert_eq!(
            normalize_host("Play.Net///1.2.3.4:5///1700000000///sig"),
            ("play.net".into(), "///1.2.3.4:5///1700000000///sig".into())
        );
        assert_eq!(
            normalize_host("play.net\x00203.0.113.7\x00uuid"),
            ("play.net".into(), "\x00203.0.113.7\x00uuid".into())
        );
        assert_eq!(normalize_host("localhost"), ("localhost".into(), "".into()));
    }

    #[tokio::test]
    async fn rejects_legacy_ping_and_oversized_frames() {
        assert_eq!(read(&mut [0xfeu8, 0x01].as_slice()).await, Err(Error::Legacy));
        let mut huge = Vec::new();
        varint::put(&mut huge, 4096);
        assert_eq!(read(&mut huge.as_slice()).await, Err(Error::TooLarge));
        assert_eq!(read(&mut [0x10u8, 0x00].as_slice()).await, Err(Error::Eof));
    }

    #[tokio::test]
    async fn reads_every_matrix_version() {
        for protocol in PROTOCOLS {
            for intent in [Intent::Status, Intent::Login, Intent::Transfer] {
                let frame = encode(protocol, "localhost", 25577, intent);
                let handshake = read(&mut frame.as_ref()).await.unwrap();
                assert_eq!((handshake.protocol, handshake.intent), (protocol, intent));
            }
        }
    }

    proptest! {
        #[test]
        fn round_trips(protocol: i32, host in "[a-zA-Z0-9.-]{0,200}", suffix in "(\0FML[23]?\0)?", port: u16, intent in 0i32..5) {
            let field = format!("{host}{suffix}");
            let frame = encode(protocol, &field, port, Intent::from_id(intent));
            let parsed = parse(frame.clone()).unwrap();
            prop_assert_eq!(parsed.protocol, protocol);
            prop_assert_eq!(parsed.host, host.trim_end_matches('.').to_ascii_lowercase());
            prop_assert_eq!(parsed.host_suffix, suffix);
            prop_assert_eq!(parsed.port, port);
            prop_assert_eq!(parsed.raw, frame);
        }

        #[test]
        fn never_panics(bytes in proptest::collection::vec(any::<u8>(), 0..64)) {
            let _ = parse(Bytes::from(bytes));
        }
    }
}
