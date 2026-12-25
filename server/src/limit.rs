//! How often someone may do something. Counts live in memory, so a restart forgets them.

use std::collections::{HashMap, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const LONGEST: Duration = Duration::from_secs(3600);

#[derive(Default)]
pub struct Limiter {
    seen: Mutex<HashMap<(&'static str, u64), VecDeque<Instant>>>,
}

impl Limiter {
    /// Count one more `action` by `who`. False when that is more than `max` within `window`
    /// (an hour at most). Refused tries don't count, so waiting always helps.
    pub fn allow(&self, action: &'static str, who: u64, max: usize, window: Duration) -> bool {
        let mut seen = self.seen.lock().unwrap();
        let times = seen.entry((action, who)).or_default();
        while times.front().is_some_and(|t| t.elapsed() >= window) {
            times.pop_front();
        }
        if times.len() >= max {
            return false;
        }
        times.push_back(Instant::now());
        true
    }

    pub fn cleanup(&self) {
        let mut seen = self.seen.lock().unwrap();
        seen.retain(|_, times| times.back().is_some_and(|t| t.elapsed() < LONGEST));
    }
}

/// An address as a key. One home or server usually has a whole IPv6 /64, so that counts as one.
pub fn ip_key(ip: Option<IpAddr>) -> u64 {
    let mut hash = DefaultHasher::new();
    match ip {
        Some(IpAddr::V6(v6)) => v6.segments()[..4].hash(&mut hash),
        other => other.hash(&mut hash),
    }
    hash.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_each_action_and_person_apart() {
        let limiter = Limiter::default();
        let minute = Duration::from_secs(60);
        assert!(limiter.allow("a", 1, 2, minute));
        assert!(limiter.allow("a", 1, 2, minute));
        assert!(!limiter.allow("a", 1, 2, minute));
        assert!(limiter.allow("a", 2, 2, minute));
        assert!(limiter.allow("b", 1, 2, minute));
        assert!(limiter.allow("a", 1, 2, Duration::ZERO)); // the window has passed
    }

    #[test]
    fn one_ipv6_network_is_one_visitor() {
        let key = |s: &str| ip_key(Some(s.parse().unwrap()));
        assert_eq!(key("2001:db8:1:2::1"), key("2001:db8:1:2:ffff::9"));
        assert_ne!(key("2001:db8:1:2::1"), key("2001:db8:1:3::1"));
        assert_ne!(key("192.0.2.1"), key("192.0.2.2"));
    }
}
