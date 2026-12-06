//! The few packets a relay answers itself, when no endpoint of a network is reachable: a server list
//! entry that says so, a disconnect with a message for a join, and the query that keeps a held join waiting.

use bytes::{BufMut, Bytes, BytesMut};
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::varint;

fn packet(id: i32, body: &[u8]) -> Bytes {
    let mut payload = BytesMut::with_capacity(body.len() + 5);
    varint::put(&mut payload, id);
    payload.put_slice(body);
    let mut frame = BytesMut::with_capacity(payload.len() + 5);
    varint::put(&mut frame, payload.len() as i32);
    frame.put(payload);
    frame.freeze()
}

fn string_packet(id: i32, text: &str) -> Bytes {
    let mut body = BytesMut::new();
    varint::put_bytes(&mut body, text.as_bytes());
    packet(id, &body)
}

/// The login-state disconnect packet with `message` as plain text.
pub fn login_disconnect(message: &str) -> Bytes {
    string_packet(0, &json!({ "text": message }).to_string())
}

/// A login-state `Login Plugin Request` (1.13 and newer) on `channel` without data. A client answers one on a channel
/// it does not know with "not understood", and every packet it reads restarts its 30 s read timeout: a relay that
/// sends one every few seconds keeps a join waiting on "Logging in…".
pub fn login_plugin_request(message: i32, channel: &str) -> Bytes {
    let mut body = BytesMut::new();
    varint::put(&mut body, message);
    varint::put_bytes(&mut body, channel.as_bytes());
    packet(4, &body)
}

/// The status response a server list shows for a network without a reachable endpoint.
pub fn offline_status(protocol: i32, message: &str) -> Bytes {
    let status = json!({
        "version": { "name": "offline", "protocol": protocol },
        "players": { "max": 0, "online": 0 },
        "description": { "text": message },
    });
    string_packet(0, &status.to_string())
}

/// Reads one packet frame (length, id, body) of at most `max` bytes and returns its id and body.
async fn read_packet(stream: &mut (impl AsyncRead + Unpin), max: usize) -> std::io::Result<(i32, Vec<u8>)> {
    let mut len = 0usize;
    for shift in (0..21).step_by(7) {
        let byte = stream.read_u8().await?;
        len |= usize::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            if len == 0 || len > max {
                break;
            }
            let mut payload = vec![0; len];
            stream.read_exact(&mut payload).await?;
            let mut body = payload.as_slice();
            let id = varint::get(&mut body).ok_or_else(|| std::io::Error::other("packet id"))?;
            return Ok((id, body.to_vec()));
        }
    }
    Err(std::io::Error::other("bad packet length"))
}

/// Answers a server list ping after its handshake: the status request with `status`, then the ping.
pub async fn answer_status(stream: &mut (impl AsyncRead + AsyncWrite + Unpin), status: Bytes) -> std::io::Result<()> {
    let (id, _) = read_packet(stream, 64).await?;
    if id != 0 {
        return Ok(());
    }
    stream.write_all(&status).await?;
    let (id, body) = read_packet(stream, 64).await?;
    if id == 1 {
        stream.write_all(&packet(1, &body)).await?;
    }
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disconnect_is_a_json_string() {
        let packet = login_disconnect("Nobody home");
        let text = br#"{"text":"Nobody home"}"#;
        assert_eq!(packet[0] as usize, packet.len() - 1);
        assert_eq!(&packet[1..3], &[0, text.len() as u8]);
        assert_eq!(&packet[3..], text);
    }

    #[test]
    fn plugin_request_names_its_message_and_channel() {
        let packet = login_plugin_request(300, "minekube:hold");
        assert_eq!(packet[0] as usize, packet.len() - 1);
        assert_eq!(&packet[1..4], &[4, 0xac, 0x02]);
        assert_eq!(&packet[4..], b"\x0dminekube:hold");
    }

    #[tokio::test]
    async fn answers_status_and_ping() {
        let (mut client, mut relay) = tokio::io::duplex(1024);
        let server = tokio::spawn(async move { answer_status(&mut relay, offline_status(775, "offline")).await });
        client.write_all(&[1, 0]).await.unwrap();
        let (id, body) = read_packet(&mut client, 1024).await.unwrap();
        assert_eq!(id, 0);
        assert!(String::from_utf8_lossy(&body).contains(r#""protocol":775"#));
        client.write_all(&[9, 1, 0, 0, 0, 0, 0, 0, 0, 42]).await.unwrap();
        assert_eq!(read_packet(&mut client, 1024).await.unwrap(), (1, vec![0, 0, 0, 0, 0, 0, 0, 42]));
        server.await.unwrap().unwrap();
    }
}
