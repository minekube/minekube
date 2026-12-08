//! Warnings about a server that leaves a player unanswered, which the relay and the connector both write. A
//! server answers a login or a ping at once, but nothing to a bare handshake: the wait starts only once the
//! player has sent something past it, so a scanner that connects and stays silent blames no server.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

/// How long a server may take to answer a player who sent it something past the handshake before the side
/// waiting on it warns: a longer silence is a join that hangs.
pub const ANSWER_WARNING: Duration = Duration::from_secs(10);

/// The most often one instance is warned about: a server that hangs leaves every player unanswered, and one
/// line a minute says so as well as one per player.
pub const WARNING_INTERVAL: Duration = Duration::from_secs(60);

/// The most instances a [`Limiter`] tracks. When it is full, those not warned about within the interval make
/// room; a warning about an instance that still finds none is written without holding back the next.
const MAX_KEYS: usize = 10_000;

/// Holds back repeated warnings: at most one per key (an instance) per interval, the next one counting those
/// held back meanwhile.
#[derive(Debug)]
pub struct Limiter {
    interval: Duration,
    keys: Mutex<HashMap<String, Held>>,
}

#[derive(Debug)]
struct Held {
    /// When the last warning about this key was written.
    at: Instant,
    /// Warnings held back since.
    held: u64,
}

impl Default for Limiter {
    fn default() -> Self {
        Self::new(WARNING_INTERVAL)
    }
}

impl Limiter {
    pub fn new(interval: Duration) -> Self {
        Self {
            interval,
            keys: Mutex::default(),
        }
    }

    /// Whether a warning about `key` may be written at `now`: `Some` with how many were held back since the last
    /// one, `None` when this one is held back too.
    pub fn allow(&self, key: &str, now: Instant) -> Option<u64> {
        let mut keys = self.keys.lock().expect("limiter lock");
        if let Some(held) = keys.get_mut(key) {
            if now.duration_since(held.at) < self.interval {
                held.held += 1;
                return None;
            }
            let count = std::mem::take(&mut held.held);
            held.at = now;
            return Some(count);
        }
        if keys.len() >= MAX_KEYS {
            keys.retain(|_, held| now.duration_since(held.at) < self.interval);
        }
        if keys.len() < MAX_KEYS {
            keys.insert(key.to_owned(), Held { at: now, held: 0 });
        }
        Some(0)
    }
}

/// What a warning adds about those held back before it: nothing for none.
pub fn held_back(count: u64) -> String {
    match count {
        0 => String::new(),
        count => format!(" ({count} more like it since the last one)"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_one_warning_per_instance_and_interval_and_counts_the_rest() {
        let limiter = Limiter::new(Duration::from_secs(60));
        let start = Instant::now();
        assert_eq!(limiter.allow("a", start), Some(0));
        assert_eq!(limiter.allow("a", start + Duration::from_secs(1)), None);
        assert_eq!(limiter.allow("a", start + Duration::from_secs(59)), None);
        // Another instance has its own interval.
        assert_eq!(limiter.allow("b", start + Duration::from_secs(2)), Some(0));
        assert_eq!(limiter.allow("a", start + Duration::from_secs(60)), Some(2));
        assert_eq!(limiter.allow("a", start + Duration::from_secs(61)), None);
        assert_eq!(held_back(0), "");
        assert_eq!(held_back(2), " (2 more like it since the last one)");
    }

    #[test]
    fn makes_room_for_new_instances_once_full() {
        let limiter = Limiter::new(Duration::from_secs(60));
        let start = Instant::now();
        for n in 0..MAX_KEYS {
            limiter.allow(&n.to_string(), start);
        }
        // Full of instances warned about just now: a new one is written, but not tracked.
        assert_eq!(limiter.allow("new", start), Some(0));
        assert_eq!(limiter.allow("new", start), Some(0));
        // Once the others are past the interval, they make room.
        let later = start + Duration::from_secs(60);
        assert_eq!(limiter.allow("new", later), Some(0));
        assert_eq!(limiter.allow("new", later), None);
        assert_eq!(limiter.keys.lock().unwrap().len(), 1);
    }
}
