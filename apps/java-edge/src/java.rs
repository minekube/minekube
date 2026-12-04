use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const MAX_HANDSHAKE: usize = 2048;
const STATUS_NEXT_STATE: i32 = 1;
const STATUS: &str = concat!(
    r#"{"version":{"name":"Java 26.3","protocol":777},"players":{"max":0,"online":0},"#,
    r#""description":{"text":"Minekube edge scaffold (status only)"}}"#,
);

pub async fn serve_status(stream: &mut (impl AsyncRead + AsyncWrite + Unpin)) -> io::Result<()> {
    let mut buffer = [0; MAX_HANDSHAKE];
    let mut handshake = read_packet(stream, &mut buffer).await?;
    if read_varint(&mut handshake).await? != 0 {
        return Err(invalid("expected Java handshake"));
    }

    let _protocol = read_varint(&mut handshake).await?;
    let host_length = packet_length(read_varint(&mut handshake).await?, 765)?;
    if handshake.len() < host_length + 2 {
        return Err(invalid("truncated handshake"));
    }

    let mut next_state = &handshake[host_length + 2..];
    let state = read_varint(&mut next_state).await?;
    if !next_state.is_empty() {
        return Err(invalid("unexpected trailing handshake bytes"));
    }
    if state != STATUS_NEXT_STATE {
        return Ok(());
    }

    if read_packet(stream, &mut buffer[..1]).await? != [0] {
        return Err(invalid("expected status request"));
    }

    let mut response = Vec::with_capacity(2 + STATUS.len());
    response.push(0);
    append_varint(&mut response, STATUS.len() as u32);
    response.extend_from_slice(STATUS.as_bytes());
    write_packet(stream, &response).await?;

    let ping = match read_packet(stream, &mut buffer[..9]).await {
        Ok(ping) => ping,
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
        Err(error) => return Err(error),
    };
    if ping.len() != 9 || ping[0] != 1 {
        return Err(invalid("expected ping packet"));
    }
    write_packet(stream, ping).await
}

async fn read_packet<'a>(
    stream: &mut (impl AsyncRead + Unpin),
    buffer: &'a mut [u8],
) -> io::Result<&'a [u8]> {
    let length = packet_length(read_varint(stream).await?, buffer.len())?;
    stream.read_exact(&mut buffer[..length]).await?;
    Ok(&buffer[..length])
}

async fn read_varint(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<i32> {
    let mut value = 0u32;
    for shift in (0..32).step_by(7) {
        let byte = stream.read_u8().await?;
        if shift == 28 && byte > 0x0f {
            break;
        }
        value |= u32::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Ok(value as i32);
        }
    }
    Err(invalid("invalid VarInt"))
}

fn packet_length(value: i32, maximum: usize) -> io::Result<usize> {
    let length = usize::try_from(value).map_err(|_| invalid("negative length"))?;
    if length > maximum {
        return Err(invalid("length exceeds limit"));
    }
    Ok(length)
}

fn append_varint(bytes: &mut Vec<u8>, mut value: u32) {
    while value >= 0x80 {
        bytes.push((value as u8 & 0x7f) | 0x80);
        value >>= 7;
    }
    bytes.push(value as u8);
}

async fn write_packet(stream: &mut (impl AsyncWrite + Unpin), packet: &[u8]) -> io::Result<()> {
    let mut frame = Vec::with_capacity(5 + packet.len());
    append_varint(&mut frame, packet.len() as u32);
    frame.extend_from_slice(packet);
    stream.write_all(&frame).await
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    #[tokio::test]
    async fn answers_java_status_and_echoes_ping() -> io::Result<()> {
        let (mut client, mut server) = duplex(1024);
        let task = tokio::spawn(async move { serve_status(&mut server).await });

        // Handshake: protocol 777, hostname "test", port 25565, status intent.
        client
            .write_all(&[
                11, 0, 0x89, 0x06, 4, b't', b'e', b's', b't', 0x63, 0xdd, 1, 1, 0,
            ])
            .await?;
        let mut buffer = [0; 512];
        let mut response = read_packet(&mut client, &mut buffer).await?;
        assert_eq!(response.read_u8().await?, 0);
        assert_eq!(read_varint(&mut response).await? as usize, response.len());
        assert_eq!(response, STATUS.as_bytes());

        let ping = [9, 1, 0, 1, 2, 3, 4, 5, 6, 7];
        client.write_all(&ping).await?;
        let mut pong = [0; 10];
        client.read_exact(&mut pong).await?;
        assert_eq!(pong, ping);
        task.await??;
        Ok(())
    }

    #[tokio::test]
    async fn rejects_oversized_packets_without_reading_the_body() -> io::Result<()> {
        let (mut client, mut server) = duplex(32);
        client.write_all(&[0x81, 0x10]).await?;
        let error = serve_status(&mut server).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        Ok(())
    }
}
