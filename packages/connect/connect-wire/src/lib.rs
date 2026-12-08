//! What Minekube relays and connectors say to each other.
//!
//! A relay reads a player's [`handshake`], picks an endpoint, opens a stream to its connector with
//! [`ALPN_PLAY`], writes a [`preamble::Preamble`] and then copies bytes both ways. When no endpoint is
//! reachable it answers with a [`reply`] itself.

pub mod handshake;
pub mod login;
pub mod preamble;
pub mod registry;
pub mod reply;
pub mod varint;

/// The ALPN of player streams; the number is the [`preamble::VERSION`].
pub const ALPN_PLAY: &[u8] = b"minekube/play/0";
