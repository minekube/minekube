//! What the relay writes on a player's stream before the player's own bytes: who the player is and what
//! the handshake said. The connector reads it and passes everything after it on unchanged.
//!
//! Layout: a `u16` length (big endian), then the body: version (`u8`), the client's address (family `4`
//! or `6`, the IP's bytes, port as `u16`), the host as typed, the network, the handshake bytes (each a
//! VarInt length and its bytes).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use bytes::{Buf, BufMut, Bytes, BytesMut};
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::varint;

/// The preamble version this build writes, also the number in [`crate::ALPN_PLAY`].
pub const VERSION: u8 = 0;
/// The most bytes a preamble body may take.
pub const MAX_LEN: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Preamble {
    /// The player's address as the relay saw it.
    pub client: SocketAddr,
    /// The host the player typed, normalized (see [`crate::handshake::normalize_host`]).
    pub host: String,
    /// The network the relay routed the player to.
    pub network: String,
    /// The handshake frame the relay already read, to be passed on first. Empty when the stream
    /// carries a connection from its start (Velocity to a backend).
    pub handshake: Bytes,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    UnknownVersion(u8),
    TooLarge,
    Malformed(&'static str),
    Io(std::io::ErrorKind),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownVersion(version) => write!(f, "unknown preamble version {version}"),
            Self::TooLarge => write!(f, "preamble larger than {MAX_LEN} bytes"),
            Self::Malformed(what) => write!(f, "malformed preamble: {what}"),
            Self::Io(kind) => write!(f, "reading the preamble failed: {kind}"),
        }
    }
}

impl std::error::Error for Error {}

impl Preamble {
    pub fn encode(&self) -> Bytes {
        let mut body = BytesMut::with_capacity(64 + self.handshake.len());
        body.put_u8(VERSION);
        match self.client.ip() {
            IpAddr::V4(ip) => {
                body.put_u8(4);
                body.put_slice(&ip.octets());
            }
            IpAddr::V6(ip) => {
                body.put_u8(6);
                body.put_slice(&ip.octets());
            }
        }
        body.put_u16(self.client.port());
        varint::put_bytes(&mut body, self.host.as_bytes());
        varint::put_bytes(&mut body, self.network.as_bytes());
        varint::put_bytes(&mut body, &self.handshake);
        let mut frame = BytesMut::with_capacity(2 + body.len());
        frame.put_u16(body.len() as u16);
        frame.put(body);
        frame.freeze()
    }

    /// Decodes a body (without its length prefix).
    pub fn decode(mut body: &[u8]) -> Result<Self, Error> {
        if !body.has_remaining() {
            return Err(Error::Malformed("empty"));
        }
        let version = body.get_u8();
        if version != VERSION {
            return Err(Error::UnknownVersion(version));
        }
        let ip = match (body.try_get_u8().ok(), body.remaining()) {
            (Some(4), n) if n >= 4 => {
                let mut octets = [0; 4];
                body.copy_to_slice(&mut octets);
                IpAddr::V4(Ipv4Addr::from(octets))
            }
            (Some(6), n) if n >= 16 => {
                let mut octets = [0; 16];
                body.copy_to_slice(&mut octets);
                IpAddr::V6(Ipv6Addr::from(octets))
            }
            _ => return Err(Error::Malformed("address")),
        };
        let port = body.try_get_u16().map_err(|_| Error::Malformed("port"))?;
        let text = |body: &mut &[u8], what| {
            varint::get_bytes(body, MAX_LEN)
                .and_then(|bytes| String::from_utf8(bytes).ok())
                .ok_or(Error::Malformed(what))
        };
        let host = text(&mut body, "host")?;
        let network = text(&mut body, "network")?;
        let handshake = varint::get_bytes(&mut body, MAX_LEN).ok_or(Error::Malformed("handshake"))?;
        if body.has_remaining() {
            return Err(Error::Malformed("trailing bytes"));
        }
        Ok(Self {
            client: SocketAddr::new(ip, port),
            host,
            network,
            handshake: handshake.into(),
        })
    }

    /// Reads one preamble from the start of a stream.
    pub async fn read(reader: &mut (impl AsyncRead + Unpin)) -> Result<Self, Error> {
        let io = |error: std::io::Error| Error::Io(error.kind());
        let len = usize::from(reader.read_u16().await.map_err(io)?);
        if len > MAX_LEN {
            return Err(Error::TooLarge);
        }
        let mut body = vec![0; len];
        reader.read_exact(&mut body).await.map_err(io)?;
        Self::decode(&body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn round_trips(v6: bool, octets: [u8; 16], port: u16, host in ".{0,100}", network in "[a-z0-9-]{0,40}", handshake in proptest::collection::vec(any::<u8>(), 0..300)) {
            let ip = if v6 { IpAddr::V6(Ipv6Addr::from(octets)) } else { IpAddr::V4(Ipv4Addr::new(octets[0], octets[1], octets[2], octets[3])) };
            let preamble = Preamble { client: SocketAddr::new(ip, port), host, network, handshake: handshake.into() };
            let encoded = preamble.encode();
            prop_assert_eq!(usize::from(u16::from_be_bytes([encoded[0], encoded[1]])), encoded.len() - 2);
            prop_assert_eq!(Preamble::decode(&encoded[2..]), Ok(preamble));
        }

        #[test]
        fn never_panics(bytes in proptest::collection::vec(any::<u8>(), 0..64)) {
            let _ = Preamble::decode(&bytes);
        }
    }

    #[tokio::test]
    async fn reads_from_a_stream_and_stops_there() {
        let preamble = Preamble {
            client: "203.0.113.7:51000".parse().unwrap(),
            host: "lobby.net".into(),
            network: "net".into(),
            handshake: Bytes::from_static(b"\x01\x00"),
        };
        let input = [preamble.encode().as_ref(), b"rest"].concat();
        let mut reader = input.as_slice();
        assert_eq!(Preamble::read(&mut reader).await, Ok(preamble));
        assert_eq!(reader, b"rest");
    }

    #[test]
    fn rejects_unknown_versions() {
        assert_eq!(Preamble::decode(&[1, 4, 0, 0, 0, 0, 0, 0]), Err(Error::UnknownVersion(1)));
    }
}
