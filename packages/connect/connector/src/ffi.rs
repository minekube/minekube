//! The C ABI the JVM binds through FFM (`java.lang.foreign`).
//!
//! The connector runs on a Tokio runtime of its own with two worker threads. The callbacks are called
//! from those threads; they must copy what they need and return. No call here lets a panic cross the
//! boundary: each catches it and reports a failure instead.
//!
//! Errors are written as UTF-8 and NUL-terminated into a buffer the caller passes (`error`,
//! `error_capacity`), cut between characters to fit, and signalled by the return value.

use std::{
    collections::HashMap,
    ffi::c_void,
    future::Future,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, Mutex, PoisonError},
};

use connect_wire::preamble::Preamble;
use futures_util::FutureExt;
use tracing::{Level, Subscriber, field::Visit};
use tracing_subscriber::{EnvFilter, Layer, layer::Context, prelude::*};

use crate::{Config, Connector, Events};

/// `on_session(id, ip, ip_len, port, host, host_len)`: a new session; `ip` is 4 or 16 bytes, or empty
/// when the stream did not come from a relay.
pub type OnSession = extern "C" fn(u64, *const u8, usize, u16, *const u8, usize);
/// `on_data(id, bytes, len)`: bytes from the player.
pub type OnData = extern "C" fn(u64, *const u8, usize);
/// `on_writable(id)`: the write queue drained.
pub type OnWritable = extern "C" fn(u64);
/// `on_closed(id, reason, len)`: the player side ended.
pub type OnClosed = extern "C" fn(u64, *const u8, usize);
/// `on_log(level, message, len)`: a log line; level 1 error, 2 warn, 3 info, 4 debug, 5 trace.
pub type OnLog = extern "C" fn(i32, *const u8, usize);
/// `on_answer(request, status, retry_after, body, len)`: the API's answer to `mk_api`'s `request`, with its
/// `Retry-After` in seconds or -1; status 0 when none came, with the reason as the body. Never for a request
/// `mk_api_cancel` ended.
pub type OnAnswer = extern "C" fn(u64, i32, i32, *const u8, usize);

struct Callbacks {
    session: OnSession,
    data: OnData,
    writable: OnWritable,
    closed: OnClosed,
}

impl Events for Callbacks {
    fn session(&self, id: u64, preamble: &Preamble) {
        let ip = match preamble.client.ip() {
            ip if ip.is_unspecified() => Vec::new(),
            std::net::IpAddr::V4(ip) => ip.octets().to_vec(),
            std::net::IpAddr::V6(ip) => ip.octets().to_vec(),
        };
        (self.session)(id, ip.as_ptr(), ip.len(), preamble.client.port(), preamble.host.as_ptr(), preamble.host.len());
    }

    fn data(&self, id: u64, bytes: &[u8]) {
        (self.data)(id, bytes.as_ptr(), bytes.len())
    }

    fn writable(&self, id: u64) {
        (self.writable)(id)
    }

    fn closed(&self, id: u64, reason: &str) {
        (self.closed)(id, reason.as_ptr(), reason.len())
    }
}

/// What `mk_start` returns: the connector and the runtime it runs on.
pub struct Handle {
    runtime: tokio::runtime::Runtime,
    connector: Connector,
    asking: InFlight,
}

/// The bundles' requests on their way, by the number the JVM gave each, so `mk_api_cancel` can end one.
#[derive(Clone, Default)]
struct InFlight(Arc<Mutex<HashMap<u64, tokio::task::AbortHandle>>>);

impl InFlight {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u64, tokio::task::AbortHandle>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Runs `asking` on `runtime` as `request`, then `answer` with what it gave, or `None` when it panicked, unless
    /// it was cancelled first. Every request that is not cancelled is answered, so no bundle waits for ever.
    fn spawn<T: Send + 'static>(
        &self,
        runtime: &tokio::runtime::Handle,
        request: u64,
        asking: impl Future<Output = T> + Send + 'static,
        answer: impl FnOnce(Option<T>) + Send + 'static,
    ) {
        // Held until the task is in the map, so the task cannot finish before it is there.
        let mut tasks = self.lock();
        let registry = self.clone();
        let task = runtime.spawn(async move {
            let answered = AssertUnwindSafe(asking).catch_unwind().await.ok();
            // Gone from the map: cancelled meanwhile, and its answer is no one's.
            if registry.lock().remove(&request).is_some() {
                answer(answered);
            }
        });
        tasks.insert(request, task.abort_handle());
    }

    /// Ends `request` and frees its place: dropping it drops its permits. False when it is no longer on its way.
    fn cancel(&self, request: u64) -> bool {
        let task = self.lock().remove(&request);
        task.map(|task| task.abort()).is_some()
    }
}

/// Sends log lines to the platform's logger.
struct LogLayer(OnLog);

impl<S: Subscriber> Layer<S> for LogLayer {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        struct Message(String);
        impl Visit for Message {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                use std::fmt::Write;
                if field.name() == "message" {
                    let _ = write!(self.0, "{value:?}");
                } else {
                    let _ = write!(self.0, " {}={value:?}", field.name());
                }
            }
        }
        let mut message = Message(String::new());
        event.record(&mut message);
        let level = match *event.metadata().level() {
            Level::ERROR => 1,
            Level::WARN => 2,
            Level::INFO => 3,
            Level::DEBUG => 4,
            Level::TRACE => 5,
        };
        (self.0)(level, message.0.as_ptr(), message.0.len());
    }
}

unsafe fn slice<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if ptr.is_null() || len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    }
}

fn report(error: impl std::fmt::Display, buffer: *mut u8, capacity: usize) {
    if buffer.is_null() || capacity == 0 {
        return;
    }
    // Room for the NUL the JVM reads up to, and never half a character.
    let text = error.to_string();
    let len = text.floor_char_boundary(capacity - 1);
    unsafe {
        std::ptr::copy_nonoverlapping(text.as_ptr(), buffer, len);
        *buffer.add(len) = 0;
    }
}

fn guarded<T>(fallback: T, call: impl FnOnce() -> T) -> T {
    catch_unwind(AssertUnwindSafe(call)).unwrap_or(fallback)
}

unsafe fn handle<'a>(handle: *mut c_void) -> Option<&'a Handle> {
    unsafe { (handle as *const Handle).as_ref() }
}

/// Starts a connector from its JSON [`Config`] on `platform` (`paper`, `velocity`) at `version`. Returns a handle, or null with the error written to
/// `error`. Log lines go to `on_log` (filtered by `MINEKUBE_CONNECTOR_LOG`, default `info` for the
/// connector, `warn` for iroh).
///
/// # Safety
/// `config` must point to `config_len` readable bytes, `directory` (the data folder, UTF-8) to
/// `directory_len`, `platform` and `version` (UTF-8) to theirs, and `error` to `error_capacity` writable ones.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn mk_start(
    config: *const u8,
    config_len: usize,
    directory: *const u8,
    directory_len: usize,
    platform: *const u8,
    platform_len: usize,
    version: *const u8,
    version_len: usize,
    on_session: OnSession,
    on_data: OnData,
    on_writable: OnWritable,
    on_closed: OnClosed,
    on_log: OnLog,
    error: *mut u8,
    error_capacity: usize,
) -> *mut c_void {
    let started = guarded(Err("the connector panicked while starting".to_string()), || {
        let filter = EnvFilter::try_from_env("MINEKUBE_CONNECTOR_LOG").unwrap_or_else(|_| EnvFilter::new("info,iroh=warn,noq=warn,noq_proto=warn"));
        let _ = tracing_subscriber::registry().with(LogLayer(on_log).with_filter(filter)).try_init();
        let config: Config = serde_json::from_slice(unsafe { slice(config, config_len) }).map_err(|error| format!("invalid config: {error}"))?;
        let directory = std::str::from_utf8(unsafe { slice(directory, directory_len) }).map_err(|_| "the directory is not UTF-8".to_string())?;
        let text = |bytes, len, what| {
            std::str::from_utf8(unsafe { slice(bytes, len) })
                .map(str::to_string)
                .map_err(|_| format!("the {what} is not UTF-8"))
        };
        let mut config = config.within(std::path::Path::new(directory));
        config.platform = text(platform, platform_len, "platform")?;
        config.version = text(version, version_len, "version")?;
        // No players until the platform says it takes them: its first report follows right after the start.
        config.load = Some(crate::Load {
            ready: false,
            players: 0,
            max_players: 0,
        });
        let bundles = config
            .bundles
            .take()
            .unwrap_or_else(|| (if config.platform == "paper" { "games" } else { "bundles" }).into());
        config.bundles = Some(std::path::Path::new(directory).join(bundles));
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("minekube-connector")
            .enable_all()
            .build()
            .map_err(|error| format!("starting the runtime: {error}"))?;
        let events = Arc::new(Callbacks {
            session: on_session,
            data: on_data,
            writable: on_writable,
            closed: on_closed,
        });
        let connector = runtime.block_on(Connector::start(config, events)).map_err(|error| format!("{error:#}"))?;
        Ok(Box::into_raw(Box::new(Handle {
            runtime,
            connector,
            asking: InFlight::default(),
        })) as *mut c_void)
    });
    started.unwrap_or_else(|message| {
        report(message, error, error_capacity);
        std::ptr::null_mut()
    })
}

/// Writes the instance id (its public key) into `buffer`; returns its length, or -1.
///
/// # Safety
/// `handle` must come from `mk_start` and `buffer` must have `capacity` writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_id(handle: *mut c_void, buffer: *mut u8, capacity: usize) -> i64 {
    guarded(-1, || {
        let Some(handle) = (unsafe { self::handle(handle) }) else { return -1 };
        let id = handle.connector.id().to_string();
        if id.len() > capacity {
            return -1;
        }
        unsafe { std::ptr::copy_nonoverlapping(id.as_ptr(), buffer, id.len()) };
        id.len() as i64
    })
}

/// Queues bytes for the player of session `id`. Returns 1 to keep reading from the platform, 0 when
/// the queue is full (wait for `on_writable`), -1 on failure. The bytes are taken in every case but -1.
///
/// # Safety
/// `handle` must come from `mk_start` and `bytes` must point to `len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_write(handle: *mut c_void, id: u64, bytes: *const u8, len: usize) -> i32 {
    guarded(-1, || match unsafe { self::handle(handle) } {
        Some(handle) => i32::from(handle.connector.write(id, unsafe { slice(bytes, len) })),
        None => -1,
    })
}

/// Stops reading from the player of session `id` until `mk_resume`.
///
/// # Safety
/// `handle` must come from `mk_start`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_pause(handle: *mut c_void, id: u64) {
    guarded((), || {
        if let Some(handle) = unsafe { self::handle(handle) } {
            handle.connector.pause(id, true)
        }
    })
}

/// # Safety
/// `handle` must come from `mk_start`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_resume(handle: *mut c_void, id: u64) {
    guarded((), || {
        if let Some(handle) = unsafe { self::handle(handle) } {
            handle.connector.pause(id, false)
        }
    })
}

/// Ends session `id` from the platform's side once its queue is sent. No `on_closed` follows.
///
/// # Safety
/// `handle` must come from `mk_start`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_close(handle: *mut c_void, id: u64) {
    guarded((), || {
        if let Some(handle) = unsafe { self::handle(handle) } {
            handle.connector.close(id)
        }
    })
}

/// Opens a loopback port that reaches an instance the label `selector` picks; returns the port, or -1
/// with the error written to `error`.
///
/// # Safety
/// `handle` must come from `mk_start`, `selector` must point to `len` readable bytes and `error` to
/// `error_capacity` writable ones.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_forward(handle: *mut c_void, selector: *const u8, len: usize, error: *mut u8, error_capacity: usize) -> i32 {
    guarded(-1, || {
        let Some(handle) = (unsafe { self::handle(handle) }) else { return -1 };
        let selector = String::from_utf8_lossy(unsafe { slice(selector, len) });
        match handle.connector.forward(&selector) {
            Ok(port) => i32::from(port),
            Err(failure) => {
                report(format!("{failure:#}"), error, error_capacity);
                -1
            }
        }
    })
}

/// Signs a short-lived token for `audience` (UTF-8) with the instance's key, issued by its network
/// ([`crate::token`]), and writes it into `buffer`. Returns its length; -2 while the instance belongs to no
/// network (or has no API, whose issuer would list its key); -1 with the error written to `error`; and
/// -3 - n for a token of n bytes that does not fit `capacity`, to ask again with room for it.
///
/// # Safety
/// `handle` must come from `mk_start`, `audience` must point to `audience_len` readable bytes, `buffer` to
/// `capacity` writable ones and `error` to `error_capacity` writable ones.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_token(
    handle: *mut c_void,
    audience: *const u8,
    audience_len: usize,
    buffer: *mut u8,
    capacity: usize,
    error: *mut u8,
    error_capacity: usize,
) -> i64 {
    let signed = guarded(Err("the connector panicked while signing".to_string()), || {
        let handle = unsafe { self::handle(handle) }.ok_or("the connector stopped")?;
        let audience = std::str::from_utf8(unsafe { slice(audience, audience_len) }).map_err(|_| "the audience is not UTF-8")?;
        handle.connector.token(audience).map_err(|failure| format!("{failure:#}"))
    });
    match signed {
        Ok(None) => -2,
        Ok(Some(token)) if token.len() <= capacity => {
            unsafe { std::ptr::copy_nonoverlapping(token.as_ptr(), buffer, token.len()) };
            token.len() as i64
        }
        // Too long for the buffer: its length, as -3 - length, so the caller asks again with room for it.
        Ok(Some(token)) => -3 - token.len() as i64,
        Err(message) => {
            report(message, error, error_capacity);
            -1
        }
    }
}

/// The digests of the bundles the runtime runs now (SHA-256 of each file, hex), one per line, which the connector
/// reports to the API. Returns 0, or -1 with the error written to `error` for one that is no digest.
///
/// # Safety
/// `handle` must come from `mk_start`, `digests` must point to `len` readable bytes and `error` to `error_capacity`
/// writable ones.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_running(handle: *mut c_void, digests: *const u8, len: usize, error: *mut u8, error_capacity: usize) -> i32 {
    let reported = guarded(Err("the connector panicked while taking the bundles".to_string()), || {
        let handle = unsafe { self::handle(handle) }.ok_or("the connector stopped")?;
        let text = std::str::from_utf8(unsafe { slice(digests, len) }).map_err(|_| "the digests are not UTF-8")?;
        handle
            .connector
            .running(text.lines().filter(|line| !line.is_empty()))
            .map_err(|failure| format!("{failure:#}"))
    });
    reported.map_or_else(
        |message| {
            report(message, error, error_capacity);
            -1
        },
        |()| 0,
    )
}

/// Writes whether this is a managed instance and which into `buffer`, as JSON tagged by `_tag`: `Managed` (with `name`,
/// `generation`, `definition`, `input`), `NotManaged`, or `Unknown` until the API said. Returns its length; -1 for a
/// stopped connector; and -2 - n for n bytes that do not fit `capacity`, to ask again with room for them.
///
/// # Safety
/// `handle` must come from `mk_start` and `buffer` must have `capacity` writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_self(handle: *mut c_void, buffer: *mut u8, capacity: usize) -> i64 {
    guarded(-1, || {
        let Some(handle) = (unsafe { self::handle(handle) }) else { return -1 };
        let json = handle.connector.instance();
        if json.len() > capacity {
            return -2 - json.len() as i64;
        }
        unsafe { std::ptr::copy_nonoverlapping(json.as_ptr(), buffer, json.len()) };
        json.len() as i64
    })
}

/// Writes the network the instance is in now into `buffer` ([`Connector::bundle_network`]): the one its bundles' tokens
/// and API requests are for. Returns its length; -2 while it belongs to no network (or has no API); -1 for a stopped
/// connector; and -3 - n for n bytes that do not fit `capacity`, to ask again with room for them.
///
/// # Safety
/// `handle` must come from `mk_start` and `buffer` must have `capacity` writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_network(handle: *mut c_void, buffer: *mut u8, capacity: usize) -> i64 {
    guarded(-1, || {
        let Some(handle) = (unsafe { self::handle(handle) }) else { return -1 };
        let Some(network) = handle.connector.bundle_network() else { return -2 };
        if network.len() > capacity {
            return -3 - network.len() as i64;
        }
        unsafe { std::ptr::copy_nonoverlapping(network.as_ptr(), buffer, network.len()) };
        network.len() as i64
    })
}

/// Asks the API, signed with the instance's key, for what a bundle may ask: its own network's instances
/// ([`crate::api::proxied`]). `method` and `target` (a path with its query) are UTF-8; `body` is JSON when
/// `with_body` is 1. Returns 0 once the request is on its way, its answer to come through `on_answer` with
/// `request`, from a connector thread; -2 while the instance belongs to no network (or has no API); -1 with the
/// refusal written to `error`, and then nothing is sent and `on_answer` is not called.
///
/// # Safety
/// `handle` must come from `mk_start`; `method`, `target` and `body` must point to their lengths of readable bytes
/// and `error` to `error_capacity` writable ones.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn mk_api(
    handle: *mut c_void,
    request: u64,
    method: *const u8,
    method_len: usize,
    target: *const u8,
    target_len: usize,
    body: *const u8,
    body_len: usize,
    with_body: i32,
    on_answer: OnAnswer,
    error: *mut u8,
    error_capacity: usize,
) -> i32 {
    let started = guarded(Err("the connector panicked while asking the API".to_string()), || {
        let handle = unsafe { self::handle(handle) }.ok_or("the connector stopped")?;
        let text = |bytes, len, what| std::str::from_utf8(unsafe { slice(bytes, len) }).map_err(|_| format!("the {what} is not UTF-8"));
        let method = text(method, method_len, "method")?;
        let target = text(target, target_len, "path")?;
        let body = (with_body != 0).then(|| unsafe { slice(body, body_len) });
        let Some(sending) = handle.connector.api_request(method, target, body).map_err(|failure| format!("{failure:#}"))? else {
            return Ok(false);
        };
        handle.asking.spawn(handle.runtime.handle(), request, sending, move |answered| {
            let (status, retry_after, body) = match answered {
                None => (0, -1, b"the connector failed while it asked the API".to_vec()),
                Some(Ok(answer)) => (
                    i32::from(answer.status),
                    answer.retry_after.and_then(|seconds| i32::try_from(seconds).ok()).unwrap_or(-1),
                    answer.body,
                ),
                Some(Err(failure)) => (0, -1, format!("{failure:#}").into_bytes()),
            };
            // A panic here would only end this task; the JVM's side catches its own.
            on_answer(request, status, retry_after, body.as_ptr(), body.len());
        });
        Ok(true)
    });
    match started {
        Ok(true) => 0,
        Ok(false) => -2,
        Err(message) => {
            report(message, error, error_capacity);
            -1
        }
    }
}

/// Ends a bundle's request `mk_api` sent as `request`, whose answer no one waits for any more: its place among the
/// requests in flight is free at once, and `on_answer` never comes for it. Returns 0 when it ended it, -2 when it was
/// no longer on its way, -1 once the connector stopped.
///
/// # Safety
/// `handle` must come from `mk_start` and not be stopped concurrently.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_api_cancel(handle: *mut c_void, request: u64) -> i32 {
    guarded(-1, || match unsafe { self::handle(handle) } {
        None => -1,
        Some(handle) if handle.asking.cancel(request) => 0,
        Some(_) => -2,
    })
}

/// Stops the connector and frees the handle. Sessions end.
///
/// # Safety
/// `handle` must come from `mk_start` and must not be used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_stop(handle: *mut c_void) {
    guarded((), || {
        if handle.is_null() {
            return;
        }
        let Handle { runtime, connector, .. } = *unsafe { Box::from_raw(handle as *mut Handle) };
        runtime.block_on(async {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(3), connector.stop()).await;
        });
        drop(connector);
        runtime.shutdown_timeout(std::time::Duration::from_secs(1));
    })
}

/// Writes the configured server names with their loopback ports into `buffer`, one `name port` per
/// line; returns the length, or -1 when it does not fit.
///
/// # Safety
/// `handle` must come from `mk_start` and `buffer` must have `capacity` writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_servers(handle: *mut c_void, buffer: *mut u8, capacity: usize) -> i64 {
    guarded(-1, || {
        let Some(handle) = (unsafe { self::handle(handle) }) else { return -1 };
        let text: String = handle.connector.servers().iter().map(|(name, port)| format!("{name} {port}\n")).collect();
        if text.len() > capacity {
            return -1;
        }
        unsafe { std::ptr::copy_nonoverlapping(text.as_ptr(), buffer, text.len()) };
        text.len() as i64
    })
}

/// The platform's own count of players and slots (`max_players` 0 for no limit), and whether it takes
/// players. The connector reports it to the API; until the first call it reports its sessions.
///
/// # Safety
/// `handle` must come from `mk_start`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mk_report(handle: *mut c_void, ready: i32, players: i32, max_players: i32) {
    guarded((), || {
        if let Some(handle) = unsafe { self::handle(handle) } {
            handle.connector.report(crate::Load {
                ready: ready != 0,
                players: players.into(),
                max_players: max_players.into(),
            })
        }
    })
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use super::{InFlight, report};

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_cancelled_request_frees_its_place_and_is_never_answered() {
        let places = Arc::new(tokio::sync::Semaphore::new(1));
        let in_flight = InFlight::default();
        let (answered, mut answers) = tokio::sync::mpsc::unbounded_channel();
        // A request that holds its place until the API answers, which it never does.
        let permit = places.clone().try_acquire_owned().unwrap();
        let waiting = {
            let answered = answered.clone();
            move |_: Option<()>| answered.send("hanging").unwrap()
        };
        in_flight.spawn(
            &tokio::runtime::Handle::current(),
            1,
            async move {
                let _held = permit;
                std::future::pending::<()>().await
            },
            waiting,
        );
        assert_eq!(places.available_permits(), 0);
        assert!(in_flight.cancel(1));
        tokio::time::timeout(Duration::from_secs(2), async {
            while places.available_permits() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the cancelled request kept its place");
        assert!(!in_flight.cancel(1), "it is no longer on its way");
        // One that is answered is answered once, and is then no longer on its way.
        in_flight.spawn(&tokio::runtime::Handle::current(), 2, async {}, {
            let answered = answered.clone();
            move |done: Option<()>| answered.send(if done.is_some() { "answered" } else { "panicked" }).unwrap()
        });
        assert_eq!(answers.recv().await, Some("answered"));
        assert!(!in_flight.cancel(2));
        assert!(answers.try_recv().is_err(), "the cancelled request was answered");
        // One that panics is answered all the same, as failed, and is then no longer on its way.
        in_flight.spawn(
            &tokio::runtime::Handle::current(),
            3,
            async { panic!("a bug in the request") },
            move |done: Option<()>| answered.send(if done.is_some() { "answered" } else { "panicked" }).unwrap(),
        );
        assert_eq!(answers.recv().await, Some("panicked"));
        assert!(!in_flight.cancel(3));
    }

    fn reported(text: &str, capacity: usize) -> Vec<u8> {
        let mut buffer = vec![0xff; capacity];
        report(text, buffer.as_mut_ptr(), capacity);
        buffer
    }

    #[test]
    fn errors_always_end_in_nul() {
        assert_eq!(reported("broken", 16)[..7], *b"broken\0");
        assert_eq!(reported("broken", 4), b"bro\0");
        assert_eq!(reported("broken", 1), b"\0");
    }

    #[test]
    fn errors_are_cut_between_characters() {
        // "ü" is two bytes; the cut falls inside it and moves before it.
        let buffer = reported("grün", 4);
        assert_eq!(buffer, b"gr\0\xff");
        let text = std::ffi::CStr::from_bytes_until_nul(&buffer).unwrap();
        assert_eq!(text.to_str().unwrap(), "gr");
    }
}
