//! Frames of the login phase, for a relay that holds a player before any instance takes them: whole frames, length
//! prefix included, so what it buffers goes on unchanged. Before `Set Compression` and encryption a login frame is
//! plain: a length, a packet id and its body.

use bytes::{Buf, Bytes, BytesMut};
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::varint;

/// The serverbound packet id of `Login Plugin Response` (1.13 and newer).
pub const PLUGIN_RESPONSE: i32 = 2;

/// One frame as received.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub id: i32,
    /// The whole frame, length prefix included.
    pub raw: Bytes,
    /// Where the body starts in `raw`, after the length and the packet id.
    body: usize,
}

impl Frame {
    pub fn body(&self) -> &[u8] {
        &self.raw[self.body..]
    }

    /// The message id of a `Login Plugin Response`, which the client sends back as it was asked.
    pub fn plugin_response(&self) -> Option<i32> {
        if self.id != PLUGIN_RESPONSE {
            return None;
        }
        varint::get(&mut self.body())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// A frame longer than the reader takes.
    TooLarge,
    /// A length or packet id that is no VarInt, or an empty frame.
    Malformed,
    Io(std::io::ErrorKind),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooLarge => write!(f, "login frame too large"),
            Self::Malformed => write!(f, "malformed login frame"),
            Self::Io(kind) => write!(f, "reading a login frame failed: {kind}"),
        }
    }
}

impl std::error::Error for Error {}

/// Reads login frames of at most `max` bytes each, length prefix included. [`Reader::frame`] is cancel safe: a frame
/// begun when its future is dropped is finished by the next call, so it can wait in a `select!`.
pub struct Reader {
    buf: BytesMut,
    max: usize,
}

impl Reader {
    pub fn new(max: usize) -> Self {
        Self {
            buf: BytesMut::with_capacity(max.min(512)),
            max,
        }
    }

    /// The next frame, or `None` when the connection ended between frames.
    pub async fn frame(&mut self, reader: &mut (impl AsyncRead + Unpin)) -> Result<Option<Frame>, Error> {
        loop {
            if let Some(frame) = self.take()? {
                return Ok(Some(frame));
            }
            // Never more than one frame's worth: what follows stays in the socket. With no room left at all, one byte
            // still tells whether the connection ended or sent more than fits.
            let room = self.max.saturating_sub(self.buf.len());
            if room == 0 && !self.buf.is_empty() {
                return Err(Error::TooLarge);
            }
            let mut limited = (&mut *reader).take(room.max(1) as u64);
            match limited.read_buf(&mut self.buf).await {
                Ok(0) if self.buf.is_empty() => return Ok(None),
                Ok(0) => return Err(Error::Io(std::io::ErrorKind::UnexpectedEof)),
                Ok(_) => {}
                Err(error) => return Err(Error::Io(error.kind())),
            }
        }
    }

    /// Takes frames of at most `max` bytes from now on, counting what is read and not taken yet, so a caller that keeps
    /// frames bounds them and what follows together. With `max` 0 the reader still sees the connection end; any byte
    /// is too much.
    pub fn limit(&mut self, max: usize) {
        self.max = max;
    }

    /// What was read but is no whole frame yet, to pass on with the rest of the connection.
    pub fn into_remaining(self) -> Bytes {
        self.buf.freeze()
    }

    /// A whole frame from the start of the buffer, if it is there.
    fn take(&mut self) -> Result<Option<Frame>, Error> {
        let mut peek = &self.buf[..];
        let Some(len) = varint::get(&mut peek) else {
            // Five bytes and still no end is no VarInt; fewer may be one still coming.
            return if self.buf.len() >= 5 { Err(Error::Malformed) } else { Ok(None) };
        };
        let prefix = self.buf.len() - peek.len();
        let len = usize::try_from(len).map_err(|_| Error::Malformed)?;
        if len == 0 {
            return Err(Error::Malformed);
        }
        if prefix + len > self.max {
            return Err(Error::TooLarge);
        }
        if self.buf.len() < prefix + len {
            return Ok(None);
        }
        let raw = self.buf.split_to(prefix + len).freeze();
        let mut payload = &raw[prefix..];
        let id = varint::get(&mut payload).ok_or(Error::Malformed)?;
        let body = raw.len() - payload.remaining();
        Ok(Some(Frame { id, raw, body }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::BufMut;
    use proptest::prelude::*;

    fn frame(id: i32, body: &[u8]) -> Vec<u8> {
        let mut payload = Vec::new();
        varint::put(&mut payload, id);
        payload.put_slice(body);
        let mut frame = Vec::new();
        varint::put(&mut frame, payload.len() as i32);
        frame.extend(payload);
        frame
    }

    #[tokio::test]
    async fn reads_frames_one_by_one_and_leaves_the_rest() {
        let start = frame(0, b"\x05Steve");
        let response = frame(PLUGIN_RESPONSE, &[0x07, 0x00]);
        let input = [start.as_slice(), &response, b"\x01"].concat();
        let mut stream = input.as_slice();
        let mut reader = Reader::new(4096);
        let first = reader.frame(&mut stream).await.unwrap().unwrap();
        assert_eq!((first.id, first.raw.as_ref(), first.body()), (0, start.as_slice(), &b"\x05Steve"[..]));
        assert_eq!(first.plugin_response(), None);
        let second = reader.frame(&mut stream).await.unwrap().unwrap();
        assert_eq!(second.plugin_response(), Some(7));
        // A frame cut off by the end of the connection.
        assert_eq!(reader.frame(&mut stream).await, Err(Error::Io(std::io::ErrorKind::UnexpectedEof)));
    }

    #[tokio::test]
    async fn ends_cleanly_between_frames() {
        let mut reader = Reader::new(64);
        assert_eq!(reader.frame(&mut [].as_slice()).await, Ok(None));
    }

    #[tokio::test]
    async fn refuses_frames_past_the_limit() {
        let big = frame(0, &[0; 100]);
        assert_eq!(Reader::new(64).frame(&mut big.as_slice()).await, Err(Error::TooLarge));
        assert_eq!(
            Reader::new(64).frame(&mut [0x80u8, 0x80, 0x80, 0x80, 0x80, 0x01].as_slice()).await,
            Err(Error::Malformed)
        );
        assert_eq!(Reader::new(64).frame(&mut [0x00u8].as_slice()).await, Err(Error::Malformed));
    }

    #[tokio::test]
    async fn resumes_a_frame_whose_read_was_cancelled() {
        let start = frame(0, b"\x05Steve");
        let (mut client, mut relay) = tokio::io::duplex(64);
        let mut reader = Reader::new(4096);
        use tokio::io::AsyncWriteExt;
        client.write_all(&start[..3]).await.unwrap();
        let waited = tokio::time::timeout(std::time::Duration::from_millis(50), reader.frame(&mut relay)).await;
        assert!(waited.is_err(), "a partial frame came out");
        client.write_all(&start[3..]).await.unwrap();
        assert_eq!(reader.frame(&mut relay).await.unwrap().unwrap().raw.as_ref(), start.as_slice());
        // Half of the next frame stays with the reader until it is handed on.
        client.write_all(&start[..4]).await.unwrap();
        let waited = tokio::time::timeout(std::time::Duration::from_millis(50), reader.frame(&mut relay)).await;
        assert!(waited.is_err(), "a partial frame came out");
        assert_eq!(reader.into_remaining().as_ref(), &start[..4]);
    }

    #[tokio::test]
    async fn without_room_sees_the_end_and_refuses_any_byte() {
        let mut reader = Reader::new(64);
        reader.limit(0);
        assert_eq!(reader.frame(&mut [].as_slice()).await, Ok(None));
        let mut reader = Reader::new(64);
        reader.limit(0);
        assert_eq!(reader.frame(&mut [0x01u8, 0x00].as_slice()).await, Err(Error::TooLarge));
    }

    proptest! {
        #[test]
        fn never_panics(bytes in proptest::collection::vec(any::<u8>(), 0..64)) {
            let runtime = tokio::runtime::Builder::new_current_thread().build().unwrap();
            runtime.block_on(async {
                let mut reader = Reader::new(32);
                let mut stream = bytes.as_slice();
                while let Ok(Some(_)) = reader.frame(&mut stream).await {}
            });
        }
    }
}
