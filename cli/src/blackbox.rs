//! `nsh-chaos blackbox`: chaos runs against a built app (a `.app`, a `.dmg` or an executable) with no source.
//!
//! The app is launched with `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` pointing at a proxy this command runs. A seed
//! draws a fault schedule (resets, refusals, delays, blackholes, stalls, throttling, mid-stream cuts), and the
//! proxy applies it to the app's connections as they come. HTTPS stays encrypted end to end: the proxy sees a
//! host, a port, timing and byte counts, never a URL or a status. So the oracles judge connections, not
//! requests, plus what the process itself shows: an early exit, a panic in its log, a CPU spin. On macOS the
//! screen is read through the Accessibility API (screen.rs): blank, stuck loading, not back after the faults.
//!
//! What this cannot do, against `nsh-chaos run`: time is real (a 60 s scenario takes 60 s, and a seed fixes the
//! fault schedule, not what the app does with it, so a rerun may not fail again), there is no minimization
//! and there are no user actions.

use clap::Args;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::screen::{self, Probes, Reading, Screen, ScreenLimits, Selector, check_screen, parse_selector};
use crate::{Fail, exit_description, secs};

pub const PRESETS: &[(&str, &str)] = &[
    ("flaky-network", "~20% of connections are reset and ~40% take 0.3–3 s to open, for most of the run"),
    ("outage", "every connection is reset for 5–20 s"),
    ("upstream-down", "the proxy refuses ~90% of connections (502) for 10–30 s"),
    ("slow-loris", "for 10–30 s, half the connections never open and the others take 5–20 s"),
    ("stream-stall", "for 10–30 s, half the connections stop delivering after 2–64 KB without closing"),
    ("throttle", "for 10–30 s, every connection delivers 2–20 KB/s"),
    ("mid-stream-cut", "for 10–30 s, ~30% of connections are closed after 1–32 KB"),
];

#[derive(Args)]
pub struct BlackboxArgs {
    /// The app: a macOS `.app` bundle, a `.dmg` holding one (mounted read-only), or an executable.
    app: PathBuf,
    /// How many seeds to run, one after another (each takes --duration of real time).
    #[arg(short = 'n', long, default_value_t = 5)]
    seeds: u64,
    /// The first seed.
    #[arg(long, default_value_t = 1)]
    seed: u64,
    /// Seconds each scenario runs.
    #[arg(long, default_value_t = 60)]
    duration: u64,
    /// Seconds at the end of each scenario with no faults.
    #[arg(long, default_value_t = 15)]
    recovery: u64,
    /// Only these presets (comma-separated; default: all).
    #[arg(long, value_delimiter = ',')]
    preset: Option<Vec<String>>,
    /// Only fault connections to hosts matching one of these (comma-separated; `*` matches any text).
    #[arg(long, value_delimiter = ',')]
    target: Option<Vec<String>>,
    /// Where the report goes.
    #[arg(long, default_value = ".nsh-chaos/blackbox")]
    out: PathBuf,
    /// An extra environment variable for the app (KEY=VALUE; repeatable).
    #[arg(long = "env", value_name = "KEY=VALUE")]
    envs: Vec<String>,
    /// An argument for the app (repeatable).
    #[arg(long = "arg", value_name = "ARG", allow_hyphen_values = true)]
    app_args: Vec<String>,
    /// Most connections to one host in any second.
    #[arg(long, default_value_t = 10)]
    max_host_rate: usize,
    /// Most connections in all in any second.
    #[arg(long, default_value_t = 30)]
    max_total_rate: usize,
    /// Most connections open at once.
    #[arg(long, default_value_t = 16)]
    max_open: i64,
    /// Least median wait (ms) before reconnecting to a host whose connections keep failing.
    #[arg(long, default_value_t = 200)]
    min_backoff: u64,
    /// Seconds of ≥90% CPU in a row that count as a spin (0 turns the oracle off).
    #[arg(long, default_value_t = 10)]
    cpu_spin: u64,
    /// What the app shows while it loads: id:<testID>, label:<label>, text:<text>, or any of these (macOS; your
    /// terminal needs the Accessibility permission, as for the other screen checks).
    #[arg(long, value_name = "SELECTOR", value_parser = parse_selector)]
    loading: Option<Selector>,
    /// What the app shows when something failed.
    #[arg(long, value_name = "SELECTOR", value_parser = parse_selector)]
    error: Option<Selector>,
    /// What the app shows when it works: it is back once this shows.
    #[arg(long, value_name = "SELECTOR", value_parser = parse_selector)]
    ready: Option<Selector>,
    /// Most seconds loading may show without a break (0 turns the oracle off).
    #[arg(long, default_value_t = 15)]
    max_loading: u64,
    /// Most seconds a window may show no text (0 turns the oracle off).
    #[arg(long, default_value_t = 5)]
    max_blank: u64,
    /// Seconds the app has to be back once the faults stop (0 turns the oracle off).
    #[arg(long, default_value_t = 10)]
    recover_within: u64,
    /// Also snapshot and restore this file or folder (repeatable). The app's own data under ~/Library and its
    /// preferences are included by default for a `.app`.
    #[arg(long = "state", value_name = "PATH")]
    state: Vec<PathBuf>,
    /// Do not snapshot or restore the app's state: each seed starts where the last one left it.
    #[arg(long)]
    no_state: bool,
    /// Put back the app's state saved by a run that was interrupted before it could, then exit.
    #[arg(long)]
    restore_state: bool,
    /// Print the app's log as it runs.
    #[arg(short, long)]
    verbose: bool,
}

impl BlackboxArgs {
    fn probes(&self) -> Probes {
        Probes { loading: self.loading.clone(), error: self.error.clone(), ready: self.ready.clone() }
    }
}

// ----- randomness: the same mulberry32 and hash32 as src/rng.ts -----

fn hash32(parts: &[&str]) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for part in parts {
        for c in part.encode_utf16() {
            h ^= c as u32;
            h = h.wrapping_mul(0x01000193);
        }
        h ^= 0x1f;
        h = h.wrapping_mul(0x01000193);
    }
    h ^= h >> 16;
    h = h.wrapping_mul(0x85ebca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2ae35);
    h ^= h >> 16;
    h
}

struct Rng {
    seed: u32,
    state: u32,
}

impl Rng {
    fn new(seed: u32) -> Self {
        Rng { seed, state: seed }
    }
    fn next(&mut self) -> f64 {
        self.state = self.state.wrapping_add(0x6d2b79f5);
        let mut t = self.state;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        ((t ^ (t >> 14)) as f64) / 4294967296.0
    }
    fn range(&mut self, (min, max): (u64, u64)) -> u64 {
        min + (self.next() * ((max - min + 1) as f64)).floor() as u64
    }
    fn chance(&mut self, p: f64) -> bool {
        self.next() < p
    }
    fn fork(&self, label: &str) -> Rng {
        Rng::new(hash32(&[&self.seed.to_string(), label]))
    }
}

// ----- scenarios -----

#[derive(Clone, Debug, PartialEq)]
enum Fault {
    /// Close the connection before it opens.
    Reset,
    /// Answer the CONNECT with 502.
    Refuse,
    /// Wait this long before opening.
    Delay(u64),
    /// Never answer; hold the connection until the app gives up.
    Blackhole,
    /// Stop delivering after this many bytes from the server, without closing.
    Stall(u64),
    /// Deliver this many bytes a second.
    Throttle(u64),
    /// Close after this many bytes from the server.
    Cut(u64),
}

impl Fault {
    fn name(&self) -> &'static str {
        match self {
            Fault::Reset => "reset",
            Fault::Refuse => "refuse",
            Fault::Delay(_) => "delay",
            Fault::Blackhole => "blackhole",
            Fault::Stall(_) => "stall",
            Fault::Throttle(_) => "throttle",
            Fault::Cut(_) => "cut",
        }
    }
    fn describe(&self) -> String {
        match self {
            Fault::Delay(ms) => format!("delay {ms} ms"),
            Fault::Stall(b) => format!("stall after {b} B"),
            Fault::Throttle(bps) => format!("throttle {bps} B/s"),
            Fault::Cut(b) => format!("cut after {b} B"),
            other => other.name().to_string(),
        }
    }
    fn json(&self) -> Value {
        match self {
            Fault::Delay(ms) => json!({ "kind": "delay", "ms": ms }),
            Fault::Stall(b) => json!({ "kind": "stall", "afterBytes": b }),
            Fault::Throttle(bps) => json!({ "kind": "throttle", "bytesPerSecond": bps }),
            Fault::Cut(b) => json!({ "kind": "cut", "afterBytes": b }),
            other => json!({ "kind": other.name() }),
        }
    }
    /// A fault that makes the connection fail, as the app sees it.
    fn fails(&self) -> bool {
        matches!(self, Fault::Reset | Fault::Refuse | Fault::Blackhole | Fault::Stall(_) | Fault::Cut(_))
    }
}

/// A fault drawn afresh for each connection (delays and byte counts vary within the preset's range).
#[derive(Clone, Debug)]
enum FaultSpec {
    Reset,
    Refuse,
    Delay((u64, u64)),
    Blackhole,
    Stall((u64, u64)),
    Throttle((u64, u64)),
    Cut((u64, u64)),
}

impl FaultSpec {
    fn draw(&self, rng: &mut Rng) -> Fault {
        match self {
            FaultSpec::Reset => Fault::Reset,
            FaultSpec::Refuse => Fault::Refuse,
            FaultSpec::Delay(r) => Fault::Delay(rng.range(*r)),
            FaultSpec::Blackhole => Fault::Blackhole,
            FaultSpec::Stall(r) => Fault::Stall(rng.range(*r)),
            FaultSpec::Throttle(r) => Fault::Throttle(rng.range(*r)),
            FaultSpec::Cut(r) => Fault::Cut(rng.range(*r)),
        }
    }
    fn json(&self) -> Value {
        match self {
            FaultSpec::Delay((a, b)) => json!({ "kind": "delay", "ms": [a, b] }),
            FaultSpec::Stall((a, b)) => json!({ "kind": "stall", "afterBytes": [a, b] }),
            FaultSpec::Throttle((a, b)) => json!({ "kind": "throttle", "bytesPerSecond": [a, b] }),
            FaultSpec::Cut((a, b)) => json!({ "kind": "cut", "afterBytes": [a, b] }),
            FaultSpec::Reset => json!({ "kind": "reset" }),
            FaultSpec::Refuse => json!({ "kind": "refuse" }),
            FaultSpec::Blackhole => json!({ "kind": "blackhole" }),
        }
    }
}

#[derive(Clone, Debug)]
struct Episode {
    id: usize,
    preset: &'static str,
    start: u64,
    end: u64,
    p: f64,
    fault: FaultSpec,
}

impl Episode {
    fn json(&self) -> Value {
        json!({ "id": self.id, "preset": self.preset, "start": self.start, "end": self.end, "p": self.p, "fault": self.fault.json() })
    }
}

struct Scenario {
    duration: u64,
    presets: Vec<&'static str>,
    episodes: Vec<Episode>,
}

/// A window starting in `start` lasting `len` (ms), cut at the end of faults; two in five start at 0, so the
/// faults meet the connections an app makes as it opens (as `span` in src/presets.ts).
fn span(rng: &mut Rng, fault_end: u64, start: (u64, u64), len: (u64, u64)) -> (u64, u64) {
    let s = if rng.chance(0.4) { 0 } else { rng.range(start).min(fault_end.saturating_sub(1000)) };
    (s, fault_end.min(s + rng.range(len)))
}

fn draw_preset(name: &'static str, rng: &mut Rng, fault_end: u64) -> Vec<(f64, FaultSpec, u64, u64)> {
    let mid = (5_000, fault_end.saturating_sub(10_000).max(5_000));
    match name {
        "flaky-network" => {
            let (s, e) = span(rng, fault_end, (0, 10_000), (fault_end, fault_end));
            vec![(0.2, FaultSpec::Reset, s, e), (0.4, FaultSpec::Delay((300, 3_000)), s, e)]
        }
        "outage" => {
            let (s, e) = span(rng, fault_end, mid, (5_000, 20_000));
            vec![(1.0, FaultSpec::Reset, s, e)]
        }
        "upstream-down" => {
            let (s, e) = span(rng, fault_end, mid, (10_000, 30_000));
            vec![(0.9, FaultSpec::Refuse, s, e)]
        }
        "slow-loris" => {
            let (s, e) = span(rng, fault_end, mid, (10_000, 30_000));
            vec![(0.5, FaultSpec::Blackhole, s, e), (1.0, FaultSpec::Delay((5_000, 20_000)), s, e)]
        }
        "stream-stall" => {
            let (s, e) = span(rng, fault_end, mid, (10_000, 30_000));
            vec![(0.5, FaultSpec::Stall((2_048, 65_536)), s, e)]
        }
        "throttle" => {
            let (s, e) = span(rng, fault_end, mid, (10_000, 30_000));
            vec![(1.0, FaultSpec::Throttle((2_048, 20_480)), s, e)]
        }
        "mid-stream-cut" => {
            let (s, e) = span(rng, fault_end, mid, (10_000, 30_000));
            vec![(0.3, FaultSpec::Cut((1_024, 32_768)), s, e)]
        }
        _ => Vec::new(),
    }
}

fn draw_scenario(seed: u64, duration: u64, recovery: u64, presets: &[&'static str]) -> Scenario {
    let root = Rng::new(hash32(&["nsh-chaos-blackbox", &seed.to_string()]));
    let fault_end = duration.saturating_sub(recovery).max(1_000);
    // A random non-empty subset of the presets, so runs explore their combinations too.
    let mut pick = root.fork("presets");
    let mut chosen: Vec<&'static str> = presets.iter().copied().filter(|_| pick.chance(0.5)).collect();
    if chosen.is_empty() {
        chosen.push(presets[(pick.next() * presets.len() as f64) as usize]);
    }
    let mut episodes = Vec::new();
    for name in &chosen {
        let mut rng = root.fork(name);
        for (p, fault, start, end) in draw_preset(name, &mut rng, fault_end) {
            if end > start {
                episodes.push(Episode { id: episodes.len(), preset: name, start, end, p, fault });
            }
        }
    }
    Scenario { duration, presets: chosen, episodes }
}

fn glob(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == text;
    }
    let mut rest = text;
    for (i, part) in parts.iter().enumerate() {
        if i == 0 {
            match rest.strip_prefix(part) {
                Some(r) => rest = r,
                None => return false,
            }
        } else if i == parts.len() - 1 {
            return rest.ends_with(part);
        } else {
            match rest.find(part) {
                Some(at) => rest = &rest[at + part.len()..],
                None => return false,
            }
        }
    }
    true
}

// ----- the proxy -----

#[derive(Clone, Debug, Default)]
struct Conn {
    id: u64,
    t: u64,
    host: String,
    port: u16,
    /// `CONNECT` for a tunnel, else the method of a plain HTTP request.
    method: String,
    /// The URL of a plain HTTP request (a tunnel shows none).
    url: Option<String>,
    fault: Option<(usize, Fault)>,
    /// When the tunnel opened (or the request was forwarded).
    opened: Option<u64>,
    end: Option<u64>,
    up: u64,
    down: u64,
    /// Why it failed: a fault, or the upstream could not be reached.
    error: Option<String>,
}

impl Conn {
    fn failed(&self) -> bool {
        self.error.is_some() || self.fault.as_ref().is_some_and(|(_, f)| f.fails())
    }
    fn json(&self) -> Value {
        json!({
            "id": self.id, "t": self.t, "host": self.host, "port": self.port, "method": self.method, "url": self.url,
            "fault": self.fault.as_ref().map(|(ep, f)| { let mut v = f.json(); v["episode"] = json!(ep); v }),
            "opened": self.opened, "end": self.end, "up": self.up, "down": self.down, "error": self.error,
            "failed": self.failed(),
        })
    }
}

struct Proxy {
    t0: Instant,
    episodes: Vec<Episode>,
    targets: Option<Vec<String>>,
    seed: u32,
    conns: Mutex<Vec<Conn>>,
    open: AtomicI64,
    /// Most connections open at once, and when.
    peak_open: Mutex<(i64, u64)>,
    stop: AtomicBool,
}

impl Proxy {
    fn now(&self) -> u64 {
        self.t0.elapsed().as_millis() as u64
    }
    fn update(&self, id: u64, f: impl FnOnce(&mut Conn)) {
        let mut conns = self.conns.lock().unwrap();
        if let Some(c) = conns.iter_mut().find(|c| c.id == id) {
            f(c);
        }
    }
    /// The fault this connection meets: each episode active now that targets its host rolls in turn, and the
    /// first that hits wins. The roll comes from the seed and the connection's number.
    fn decide(&self, id: u64, t: u64, host: &str) -> Option<(usize, Fault)> {
        if let Some(targets) = &self.targets
            && !targets.iter().any(|p| glob(p, host))
        {
            return None;
        }
        let mut rng = Rng::new(hash32(&[&self.seed.to_string(), "conn", &id.to_string()]));
        for ep in &self.episodes {
            if ep.start <= t && t < ep.end && rng.chance(ep.p) {
                return Some((ep.id, ep.fault.draw(&mut rng)));
            }
        }
        None
    }
    fn opened(&self) {
        let n = self.open.fetch_add(1, Ordering::SeqCst) + 1;
        let mut peak = self.peak_open.lock().unwrap();
        if n > peak.0 {
            *peak = (n, self.now());
        }
    }
    fn closed(&self) {
        self.open.fetch_sub(1, Ordering::SeqCst);
    }
}

fn read_head(stream: &mut TcpStream) -> std::io::Result<Vec<u8>> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if stream.read(&mut byte)? == 0 || head.len() > 64 * 1024 {
            return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "no request head"));
        }
        head.push(byte[0]);
    }
    Ok(head)
}

fn split_host_port(s: &str, default_port: u16) -> (String, u16) {
    if let Some(rest) = s.strip_prefix('[') {
        // [v6]:port
        if let Some((h, p)) = rest.split_once("]:") {
            return (h.to_string(), p.parse().unwrap_or(default_port));
        }
        return (rest.trim_end_matches(']').to_string(), default_port);
    }
    match s.rsplit_once(':') {
        Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) => (h.to_string(), p.parse().unwrap_or(default_port)),
        _ => (s.to_string(), default_port),
    }
}

fn handle(proxy: Arc<Proxy>, mut client: TcpStream, id: u64) {
    let _ = client.set_nodelay(true);
    let Ok(head) = read_head(&mut client) else { return };
    let text = String::from_utf8_lossy(&head).to_string();
    let first = text.lines().next().unwrap_or("").to_string();
    let mut words = first.split_whitespace();
    let (method, target) = (words.next().unwrap_or("").to_string(), words.next().unwrap_or("").to_string());
    let tunnel = method.eq_ignore_ascii_case("CONNECT");
    let (host, port, url, forward_head) = if tunnel {
        let (h, p) = split_host_port(&target, 443);
        (h, p, None, Vec::new())
    } else {
        // A plain HTTP request in absolute form: forward it in origin form.
        let Some(rest) = target.strip_prefix("http://") else {
            let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
            return;
        };
        let (authority, path) = match rest.find('/') {
            Some(at) => (&rest[..at], &rest[at..]),
            None => (rest, "/"),
        };
        let (h, p) = split_host_port(authority, 80);
        // One request per connection: a client that kept this one alive could send its next request, for
        // another host, down a relay that only leads to this one.
        let mut head2 = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\n").into_bytes();
        for line in text.split("\r\n").skip(1).filter(|l| !l.is_empty()) {
            let name = line.split(':').next().unwrap_or("").trim();
            if name.eq_ignore_ascii_case("connection") || name.eq_ignore_ascii_case("proxy-connection") {
                continue;
            }
            head2.extend_from_slice(line.as_bytes());
            head2.extend_from_slice(b"\r\n");
        }
        head2.extend_from_slice(b"\r\n");
        (h, p, Some(target.clone()), head2)
    };
    let t = proxy.now();
    let fault = proxy.decide(id, t, &host);
    proxy.conns.lock().unwrap().push(Conn { id, t, host: host.clone(), port, method, url, fault: fault.clone(), ..Default::default() });
    proxy.opened();
    let finish = |proxy: &Proxy, up: u64, down: u64, error: Option<String>| {
        let end = proxy.now();
        proxy.update(id, |c| {
            c.end = Some(end);
            c.up += up;
            c.down += down;
            if error.is_some() {
                c.error = error;
            }
        });
        proxy.closed();
    };
    let fault = fault.map(|(_, f)| f);
    match &fault {
        Some(Fault::Reset) => {
            let _ = client.shutdown(Shutdown::Both);
            return finish(&proxy, 0, 0, None);
        }
        Some(Fault::Refuse) => {
            let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            let _ = client.shutdown(Shutdown::Both);
            return finish(&proxy, 0, 0, None);
        }
        Some(Fault::Blackhole) => {
            // Hold it until the app gives up (or the run ends and the app goes away).
            let mut sink = [0u8; 4096];
            let mut up = 0;
            while let Ok(n) = client.read(&mut sink) {
                if n == 0 || proxy.stop.load(Ordering::Relaxed) {
                    break;
                }
                up += n as u64;
            }
            return finish(&proxy, up, 0, None);
        }
        Some(Fault::Delay(ms)) => thread::sleep(Duration::from_millis(*ms)),
        _ => {}
    }
    let upstream = match TcpStream::connect((host.as_str(), port)) {
        Ok(s) => s,
        Err(e) => {
            let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            let _ = client.shutdown(Shutdown::Both);
            return finish(&proxy, 0, 0, Some(format!("upstream: {e}")));
        }
    };
    let _ = upstream.set_nodelay(true);
    if tunnel {
        if client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").is_err() {
            return finish(&proxy, 0, 0, None);
        }
    } else if (&upstream).write_all(&forward_head).is_err() {
        return finish(&proxy, 0, 0, Some("upstream: write failed".into()));
    }
    let opened_at = proxy.now();
    proxy.update(id, |c| c.opened = Some(opened_at));
    let (up, down) = relay(client, upstream, fault.as_ref());
    finish(&proxy, up, down, None);
}

/// Copies both ways until either side closes, applying a byte-level fault to what the server sends.
fn relay(client: TcpStream, upstream: TcpStream, fault: Option<&Fault>) -> (u64, u64) {
    let (c2, u2) = (client.try_clone(), upstream.try_clone());
    let (Ok(c2), Ok(u2)) = (c2, u2) else { return (0, 0) };
    let up = thread::spawn(move || {
        let (mut from, mut to) = (c2, u2);
        let mut buf = [0u8; 16 * 1024];
        let mut n_total = 0u64;
        while let Ok(n) = from.read(&mut buf) {
            if n == 0 || to.write_all(&buf[..n]).is_err() {
                break;
            }
            n_total += n as u64;
        }
        let _ = to.shutdown(Shutdown::Both);
        let _ = from.shutdown(Shutdown::Both);
        n_total
    });
    let (mut from, mut to) = (upstream, client);
    let mut buf = [0u8; 16 * 1024];
    let mut down = 0u64;
    let chunk = match fault {
        Some(Fault::Throttle(bps)) => ((*bps / 10).max(1) as usize).min(buf.len()),
        _ => buf.len(),
    };
    loop {
        let limit = match fault {
            Some(Fault::Stall(after)) | Some(Fault::Cut(after)) => ((after.saturating_sub(down)) as usize).clamp(1, chunk),
            _ => chunk,
        };
        let n = match from.read(&mut buf[..limit]) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        if to.write_all(&buf[..n]).is_err() {
            break;
        }
        down += n as u64;
        match fault {
            Some(Fault::Throttle(bps)) => thread::sleep(Duration::from_millis(n as u64 * 1000 / (*bps).max(1))),
            Some(Fault::Stall(after)) if down >= *after => {
                // Deliver nothing more and leave the connection open: the app's timeout must notice.
                return (up.join().unwrap_or(0), down);
            }
            Some(Fault::Cut(after)) if down >= *after => {
                let _ = to.shutdown(Shutdown::Both);
                let _ = from.shutdown(Shutdown::Both);
                break;
            }
            _ => {}
        }
    }
    let _ = to.shutdown(Shutdown::Both);
    let _ = from.shutdown(Shutdown::Both);
    (up.join().unwrap_or(0), down)
}

fn serve(proxy: Arc<Proxy>, listener: TcpListener) {
    let next = AtomicU64::new(0);
    for stream in listener.incoming() {
        if proxy.stop.load(Ordering::Relaxed) {
            break;
        }
        let Ok(stream) = stream else { continue };
        let id = next.fetch_add(1, Ordering::Relaxed);
        let p = proxy.clone();
        thread::spawn(move || handle(p, stream, id));
    }
}

// ----- the app -----

struct Mounted {
    point: PathBuf,
}

impl Drop for Mounted {
    fn drop(&mut self) {
        let _ = Command::new("hdiutil").args(["detach", "-quiet"]).arg(&self.point).status();
        let _ = fs::remove_dir(&self.point);
    }
}

struct Target {
    exe: PathBuf,
    label: String,
    bundle_id: Option<String>,
    _mount: Option<Mounted>,
}

fn plist_value(plist: &Path, key: &str) -> Option<String> {
    let out = Command::new("plutil").args(["-extract", key, "raw", "-o", "-"]).arg(plist).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string()).filter(|s| !s.is_empty())
}

fn bundle_target(app: &Path, mount: Option<Mounted>) -> Result<Target, Fail> {
    let plist = app.join("Contents/Info.plist");
    let exe_name = plist_value(&plist, "CFBundleExecutable").or_else(|| {
        let dir = fs::read_dir(app.join("Contents/MacOS")).ok()?;
        dir.flatten().map(|e| e.file_name().to_string_lossy().to_string()).next()
    });
    let exe = app.join("Contents/MacOS").join(exe_name.ok_or_else(|| format!("{}: no executable in Contents/MacOS", app.display()))?);
    let id = plist_value(&plist, "CFBundleIdentifier").unwrap_or_default();
    let version = plist_value(&plist, "CFBundleShortVersionString").unwrap_or_default();
    let name = app.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let label = if id.is_empty() { name } else { format!("{name} ({id} {version})").replace(" )", ")") };
    Ok(Target { exe, label, bundle_id: (!id.is_empty()).then_some(id), _mount: mount })
}

fn find_app(dir: &Path) -> Option<PathBuf> {
    fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == "app"))
}

/// Where this disk image is mounted already, if it is.
fn existing_mount(image: &Path) -> Option<PathBuf> {
    let image = fs::canonicalize(image).ok()?;
    let plist = Command::new("hdiutil").args(["info", "-plist"]).output().ok()?;
    let mut conv = Command::new("plutil").args(["-convert", "json", "-o", "-", "-"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().ok()?;
    conv.stdin.take()?.write_all(&plist.stdout).ok()?;
    let info: Value = serde_json::from_slice(&conv.wait_with_output().ok()?.stdout).ok()?;
    info["images"].as_array()?.iter().find_map(|img| {
        let path = fs::canonicalize(img["image-path"].as_str()?).ok()?;
        if path != image {
            return None;
        }
        img["system-entities"].as_array()?.iter().find_map(|e| e["mount-point"].as_str().map(PathBuf::from))
    })
}

fn resolve(app: &Path) -> Result<Target, Fail> {
    if !app.exists() {
        return Err(format!("{}: no such file", app.display()));
    }
    let ext = app.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if ext == "dmg" {
        // Already mounted (opened in Finder, say): use it there, and leave it mounted.
        if let Some(point) = existing_mount(app) {
            let bundle = find_app(&point).ok_or_else(|| format!("{}: no .app inside", app.display()))?;
            return bundle_target(&bundle, None);
        }
        let point = std::env::temp_dir().join(format!("nsh-chaos-dmg-{}", std::process::id()));
        fs::create_dir_all(&point).map_err(|e| e.to_string())?;
        let status = Command::new("hdiutil")
            .args(["attach", "-readonly", "-nobrowse", "-noautoopen", "-quiet", "-mountpoint"])
            .arg(&point)
            .arg(app)
            .status()
            .map_err(|e| format!("hdiutil: {e}"))?;
        if !status.success() {
            return Err(format!("{}: hdiutil could not mount it", app.display()));
        }
        let mount = Mounted { point: point.clone() };
        let bundle = find_app(&point).ok_or_else(|| format!("{}: no .app inside", app.display()))?;
        return bundle_target(&bundle, Some(mount));
    }
    if ext == "app" || app.join("Contents/Info.plist").exists() {
        return bundle_target(app, None);
    }
    Ok(Target { exe: app.to_path_buf(), label: app.display().to_string(), bundle_id: None, _mount: None })
}

#[derive(Default)]
struct Watch {
    log: Vec<(u64, &'static str, String)>,
    /// (t, cpu %, rss KB)
    samples: Vec<(u64, f64, u64)>,
    /// Remote endpoints the app reached without the proxy, and when first seen.
    bypass: BTreeMap<String, u64>,
}

fn strip_ansi(s: &str) -> String {
    crate::strip_ansi(s)
}

fn capture(stream: impl Read + Send + 'static, name: &'static str, t0: Instant, watch: Arc<Mutex<Watch>>, verbose: bool) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        for line in BufReader::new(stream).lines().map_while(Result::ok) {
            let line = strip_ansi(&line);
            let t = t0.elapsed().as_millis() as u64;
            if verbose {
                eprintln!("  {} {name}: {line}", secs(t as f64));
            }
            watch.lock().unwrap().log.push((t, name, line));
        }
    })
}

/// Samples the process once a second: CPU, memory, and TCP connections that do not go through the proxy.
fn sample(pid: u32, proxy_port: u16, t0: Instant, watch: Arc<Mutex<Watch>>, done: Arc<AtomicBool>) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        while !done.load(Ordering::Relaxed) {
            let t = t0.elapsed().as_millis() as u64;
            if let Ok(out) = Command::new("ps").args(["-o", "%cpu=,rss=", "-p", &pid.to_string()]).output() {
                let text = String::from_utf8_lossy(&out.stdout);
                let mut it = text.split_whitespace();
                if let (Some(cpu), Some(rss)) = (it.next().and_then(|s| s.parse().ok()), it.next().and_then(|s| s.parse().ok())) {
                    watch.lock().unwrap().samples.push((t, cpu, rss));
                }
            }
            if let Ok(out) = Command::new("lsof").args(["-nP", "-a", "-p", &pid.to_string(), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"]).output() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    let Some(name) = line.strip_prefix('n') else { continue };
                    let Some((_, remote)) = name.split_once("->") else { continue };
                    let local = remote.starts_with("127.") || remote.starts_with("[::1]") || remote.starts_with("localhost");
                    if remote.ends_with(&format!(":{proxy_port}")) && local {
                        continue;
                    }
                    if !local {
                        watch.lock().unwrap().bypass.entry(remote.to_string()).or_insert(t);
                    }
                }
            }
            let next = Instant::now() + Duration::from_millis(1000);
            while Instant::now() < next && !done.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(50));
            }
        }
    })
}

/// Reads the app's screen once a second. On a thread of its own: an app that hangs answers late or not at all.
fn watch_screen(pid: u32, probes: Probes, t0: Instant, done: Arc<AtomicBool>) -> thread::JoinHandle<Screen> {
    thread::spawn(move || {
        let mut seen = Screen { unavailable: screen::unavailable(), ..Default::default() };
        while seen.unavailable.is_none() && !done.load(Ordering::Relaxed) {
            let started = Instant::now();
            let t = t0.elapsed().as_millis() as u64;
            let reading = screen::read(pid);
            if done.load(Ordering::Relaxed) {
                break; // the app was being stopped meanwhile
            }
            match reading {
                Reading::Nodes(nodes) => seen.record(t, Some(&nodes), &probes),
                Reading::NoWindow => seen.record(t, None, &probes),
                Reading::Locked => seen.locked += 1,
                Reading::Missed => seen.missed += 1,
            }
            while started.elapsed() < Duration::from_millis(screen::INTERVAL) && !done.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(50));
            }
        }
        seen
    })
}

/// Signals the app's whole process group (it was started in one of its own), so helpers it spawned go too.
fn signal_group(child: &Child, signal: &str) {
    let _ = Command::new("kill").args([signal, "--", &format!("-{}", child.id())]).stderr(Stdio::null()).status();
}

/// Asks the app to quit, and kills it after 5 s; then makes sure nothing of its process group is left.
fn stop_child(child: &mut Child) -> Option<std::process::ExitStatus> {
    signal_group(child, "-TERM");
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut status = None;
    while Instant::now() < deadline {
        if let Ok(Some(s)) = child.try_wait() {
            status = Some(s);
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    signal_group(child, "-KILL");
    status.or_else(|| child.wait().ok())
}

struct Outcome {
    conns: Vec<Conn>,
    peak_open: (i64, u64),
    watch: Watch,
    screen: Screen,
    /// Set when the app exited on its own before the run ended.
    early_exit: Option<(u64, String)>,
}

fn run_scenario(args: &BlackboxArgs, target: &Target, scenario: &Scenario, seed32: u32) -> Result<Outcome, Fail> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("proxy: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let t0 = Instant::now();
    let proxy = Arc::new(Proxy {
        t0,
        episodes: scenario.episodes.clone(),
        targets: args.target.clone(),
        seed: seed32,
        conns: Mutex::new(Vec::new()),
        open: AtomicI64::new(0),
        peak_open: Mutex::new((0, 0)),
        stop: AtomicBool::new(false),
    });
    let server = {
        let p = proxy.clone();
        thread::spawn(move || serve(p, listener))
    };
    let url = format!("http://127.0.0.1:{port}");
    let mut cmd = Command::new(&target.exe);
    cmd.args(&args.app_args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"] {
        cmd.env(key, &url);
    }
    for key in ["NO_PROXY", "no_proxy"] {
        cmd.env_remove(key);
    }
    for kv in &args.envs {
        let (k, v) = kv.split_once('=').ok_or_else(|| format!("--env {kv}: expected KEY=VALUE"))?;
        cmd.env(k, v);
    }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = cmd.spawn().map_err(|e| format!("{}: {e}", target.exe.display()))?;
    let watch = Arc::new(Mutex::new(Watch::default()));
    let readers = [
        capture(child.stdout.take().unwrap(), "stdout", t0, watch.clone(), args.verbose),
        capture(child.stderr.take().unwrap(), "stderr", t0, watch.clone(), args.verbose),
    ];
    let done = Arc::new(AtomicBool::new(false));
    let sampler = sample(child.id(), port, t0, watch.clone(), done.clone());
    let viewer = watch_screen(child.id(), args.probes(), t0, done.clone());

    let deadline = t0 + Duration::from_millis(scenario.duration);
    let mut early_exit = None;
    while Instant::now() < deadline {
        // Ctrl-C reaches the app too, so check it first: its exit is then not the app's doing.
        if INTERRUPTED.load(Ordering::Relaxed) {
            break;
        }
        if let Ok(Some(status)) = child.try_wait() {
            early_exit = Some((t0.elapsed().as_millis() as u64, exit_description(&status)));
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
    done.store(true, Ordering::Relaxed);
    if early_exit.is_none() {
        stop_child(&mut child);
    } else {
        // The app is gone; helpers it left behind would keep its output open.
        signal_group(&child, "-KILL");
    }
    let interrupted = INTERRUPTED.load(Ordering::Relaxed);
    let _ = sampler.join();
    let screen = viewer.join().unwrap_or_default();
    // A process outside the group (one that started its own) may still hold the app's output open: stop
    // waiting for its last lines after 2 s.
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline && !readers.iter().all(|r| r.is_finished()) {
        thread::sleep(Duration::from_millis(20));
    }
    // Let the relays see the app's sockets close, then stop the proxy.
    thread::sleep(Duration::from_millis(300));
    proxy.stop.store(true, Ordering::Relaxed);
    let _ = TcpStream::connect(("127.0.0.1", port));
    let _ = server.join();
    let mut conns = proxy.conns.lock().unwrap().clone();
    conns.sort_by_key(|c| (c.t, c.id));
    let peak_open = *proxy.peak_open.lock().unwrap();
    // Taken, not unwrapped: a reader still waiting on a helper's open pipe holds a reference.
    let watch = std::mem::take(&mut *watch.lock().unwrap());
    if interrupted {
        return Err("interrupted".into());
    }
    Ok(Outcome { conns, peak_open, watch, screen, early_exit })
}

// ----- the app's state: saved before the run, put back before each seed and after the last -----

static INTERRUPTED: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Debug, PartialEq)]
enum StateKind {
    /// A file or folder.
    Path(PathBuf),
    /// A preferences domain, through `defaults`: cfprefsd caches preferences, so writing the plist file behind
    /// its back does not stick.
    Defaults(String),
}

struct StateItem {
    kind: StateKind,
    existed: bool,
}

/// The app's state as it was before the run, kept in a folder of its own outside the report, so an interrupted
/// run can still put it back (`--restore-state`). `manifest.json` is written last: a folder without one holds
/// no complete snapshot.
struct Snapshot {
    dir: PathBuf,
    items: Vec<StateItem>,
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

fn snapshot_dir(key: &str) -> PathBuf {
    let base = if cfg!(target_os = "macos") { home().join("Library/Application Support/nsh-chaos/state") } else { home().join(".local/share/nsh-chaos/state") };
    base.join(key.replace(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')), "_"))
}

/// Where a macOS app keeps its own data. Places that do not exist yet are listed too: one the run creates is
/// removed again.
fn default_state(bundle_id: &str) -> Vec<StateKind> {
    let lib = home().join("Library");
    let mut kinds: Vec<StateKind> =
        ["Application Support", "Caches", "HTTPStorages", "WebKit", "Containers"].iter().map(|d| StateKind::Path(lib.join(d).join(bundle_id))).collect();
    kinds.push(StateKind::Path(lib.join("Saved Application State").join(format!("{bundle_id}.savedState"))));
    kinds.push(StateKind::Defaults(bundle_id.to_string()));
    kinds
}

fn exists(p: &Path) -> bool {
    p.symlink_metadata().is_ok()
}

fn remove_path(p: &Path) -> std::io::Result<()> {
    match p.symlink_metadata() {
        Ok(m) if m.is_dir() => fs::remove_dir_all(p),
        Ok(_) => fs::remove_file(p),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = from.symlink_metadata()?;
    if meta.file_type().is_symlink() {
        #[cfg(unix)]
        std::os::unix::fs::symlink(fs::read_link(from)?, to)?;
    } else if meta.is_dir() {
        fs::create_dir_all(to)?;
        fs::set_permissions(to, meta.permissions())?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
    } else {
        fs::copy(from, to)?;
    }
    Ok(())
}

fn tree_size(p: &Path) -> u64 {
    match p.symlink_metadata() {
        Ok(m) if m.is_dir() => fs::read_dir(p).map(|d| d.flatten().map(|e| tree_size(&e.path())).sum()).unwrap_or(0),
        Ok(m) => m.len(),
        Err(_) => 0,
    }
}

fn defaults(args: &[&str]) -> bool {
    Command::new("defaults").args(args).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

impl Snapshot {
    fn saved(&self, i: usize) -> PathBuf {
        self.dir.join(i.to_string())
    }

    fn take(dir: &Path, kinds: &[StateKind]) -> Result<Snapshot, Fail> {
        let _ = fs::remove_dir_all(dir);
        fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let mut snap = Snapshot { dir: dir.to_path_buf(), items: Vec::new() };
        for (i, kind) in kinds.iter().enumerate() {
            let saved = snap.saved(i);
            let existed = match kind {
                StateKind::Path(p) => {
                    let existed = exists(p);
                    if existed
                        && let Err(e) = copy_tree(p, &saved)
                    {
                        let _ = fs::remove_dir_all(dir);
                        return Err(format!("could not save {}: {e} (leave it out with --no-state, or name what to save with --state)", p.display()));
                    }
                    existed
                }
                StateKind::Defaults(domain) => {
                    let existed = defaults(&["read", domain]);
                    if existed && !defaults(&["export", domain, &saved.display().to_string()]) {
                        let _ = fs::remove_dir_all(dir);
                        return Err(format!("could not save the preferences of {domain} (defaults export failed)"));
                    }
                    existed
                }
            };
            snap.items.push(StateItem { kind: kind.clone(), existed });
        }
        let manifest = json!({
            "items": snap.items.iter().map(|it| match &it.kind {
                StateKind::Path(p) => json!({ "path": p.display().to_string(), "existed": it.existed }),
                StateKind::Defaults(d) => json!({ "defaults": d, "existed": it.existed }),
            }).collect::<Vec<_>>(),
        });
        fs::write(dir.join("manifest.json"), serde_json::to_string_pretty(&manifest).unwrap()).map_err(|e| e.to_string())?;
        Ok(snap)
    }

    fn load(dir: &Path) -> Result<Option<Snapshot>, Fail> {
        let Ok(text) = fs::read_to_string(dir.join("manifest.json")) else { return Ok(None) };
        let manifest: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", dir.join("manifest.json").display()))?;
        let items = manifest["items"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|it| {
                let kind = match (it["path"].as_str(), it["defaults"].as_str()) {
                    (Some(p), _) => StateKind::Path(PathBuf::from(p)),
                    (None, Some(d)) => StateKind::Defaults(d.to_string()),
                    _ => return Err(format!("{}: an item names no path or domain", dir.display())),
                };
                Ok(StateItem { kind, existed: it["existed"].as_bool().unwrap_or(false) })
            })
            .collect::<Result<_, _>>()?;
        Ok(Some(Snapshot { dir: dir.to_path_buf(), items }))
    }

    /// Puts every item back as it was; what did not exist is removed.
    fn restore(&self) -> Result<(), Fail> {
        let mut errors = Vec::new();
        for (i, it) in self.items.iter().enumerate() {
            let saved = self.saved(i);
            match &it.kind {
                StateKind::Path(p) => {
                    let result = remove_path(p).and_then(|_| if it.existed { copy_tree(&saved, p) } else { Ok(()) });
                    if let Err(e) = result {
                        errors.push(format!("{}: {e}", p.display()));
                    }
                }
                StateKind::Defaults(domain) => {
                    // `defaults import` merges, so empty the domain first.
                    defaults(&["delete", domain]);
                    if it.existed && !defaults(&["import", domain, &saved.display().to_string()]) {
                        errors.push(format!("the preferences of {domain}: defaults import failed"));
                    }
                }
            }
        }
        if errors.is_empty() { Ok(()) } else { Err(errors.join("; ")) }
    }

    fn size(&self) -> u64 {
        tree_size(&self.dir)
    }

    fn discard(self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Instances of the app already running: a new one may hand off to them, and both read and write the same
/// data, so the run would test the wrong process and restoring the state would pull it from under them.
fn running_instances(target: &Target) -> Vec<String> {
    let Some(name) = target.exe.file_name().map(|n| n.to_string_lossy().to_string()) else { return Vec::new() };
    let mut pids = BTreeSet::new();
    let mut ask = |args: &[&str]| {
        if let Ok(o) = Command::new("pgrep").args(args).output() {
            pids.extend(String::from_utf8_lossy(&o.stdout).split_whitespace().map(str::to_string));
        }
    };
    ask(&["-x", &name]);
    if target.bundle_id.is_some() {
        // Process names are cut at 16 characters: match a bundle's executable by its path too.
        let escaped: String = name.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_string() } else { format!("\\{c}") }).collect();
        ask(&["-f", &format!("/Contents/MacOS/{escaped}( |$)")]);
    }
    pids.into_iter().collect()
}

fn refuse_if_running(target: &Target) -> Result<(), Fail> {
    let pids = running_instances(target);
    if pids.is_empty() {
        return Ok(());
    }
    let name = target.exe.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    Err(format!(
        "{name} is already running (pid {}): quit it first. Instances share the app's data and a new one may hand off to the running one, so the run would test the wrong process",
        pids.join(", ")
    ))
}

fn human_bytes(n: u64) -> String {
    match n {
        n if n >= 1 << 30 => format!("{:.1} GB", n as f64 / (1u64 << 30) as f64),
        n if n >= 1 << 20 => format!("{:.1} MB", n as f64 / (1u64 << 20) as f64),
        n if n >= 1 << 10 => format!("{:.0} KB", n as f64 / 1024.0),
        n => format!("{n} B"),
    }
}

// ----- oracles -----

struct Limits {
    max_host_rate: usize,
    max_total_rate: usize,
    max_open: i64,
    min_gap: u64,
    min_streak: usize,
    growth: f64,
    cap: u64,
    cpu_spin: u64,
}

fn peak_rate(times: &[u64], width: u64) -> (usize, u64) {
    let (mut peak, mut at, mut lo) = (0, 0, 0);
    for hi in 0..times.len() {
        while times[hi] - times[lo] >= width {
            lo += 1;
        }
        if hi - lo + 1 > peak {
            peak = hi - lo + 1;
            at = times[hi];
        }
    }
    (peak, at)
}

fn median(xs: &[u64]) -> u64 {
    let mut s = xs.to_vec();
    s.sort_unstable();
    if s.is_empty() { 0 } else { s[(s.len() - 1) / 2] }
}

fn mean(xs: &[u64]) -> f64 {
    xs.iter().sum::<u64>() as f64 / xs.len().max(1) as f64
}

fn violation(oracle: &str, t: u64, message: String) -> Value {
    json!({ "oracle": oracle, "t": t, "message": message })
}

/// Bursts: each starts with a connection and takes those opened within 100 ms of it. Parallel requests open
/// their connections in the same instant, even when a fault ends some of them at once.
fn bursts<'a>(sorted: &[&'a Conn]) -> Vec<Vec<&'a Conn>> {
    let mut groups: Vec<Vec<&'a Conn>> = Vec::new();
    for c in sorted {
        match groups.last_mut() {
            Some(g) if c.t - g[0].t <= 100 => g.push(c),
            _ => groups.push(vec![c]),
        }
    }
    groups
}

/// The most connections opened in any second, leaving out the biggest burst in it (as layout-thrash leaves out a
/// second's heaviest tick): an app that starts 13 requests at once is not storming, one that keeps opening
/// connections is.
fn peak_rate_beyond_burst(sorted: &[&Conn]) -> (usize, u64) {
    let groups = bursts(sorted);
    let (mut peak, mut at) = (0, 0);
    for (i, g) in groups.iter().enumerate() {
        let window = groups[i..].iter().take_while(|h| h[0].t - g[0].t < 1000);
        let (total, biggest) = window.fold((0, 0), |(t, b), h| (t + h.len(), b.max(h.len())));
        if total - biggest > peak {
            peak = total - biggest;
            at = g[0].t;
        }
    }
    (peak, at)
}

/// Connection-level oracles: the request-level ones of src/oracles.ts, judged on what a proxy can see of TLS.
fn check_conns(limits: &Limits, conns: &[Conn], peak_open: (i64, u64)) -> Vec<Value> {
    let mut out = Vec::new();
    let mut by_host: BTreeMap<String, Vec<&Conn>> = BTreeMap::new();
    for c in conns {
        by_host.entry(format!("{}:{}", c.host, c.port)).or_default().push(c);
    }
    let all: Vec<&Conn> = conns.iter().collect();
    let (peak, at) = peak_rate_beyond_burst(&all);
    if peak > limits.max_total_rate {
        out.push(violation("total-connect-rate", at, format!("{peak} connections opened in 1 s besides its biggest burst (limit {})", limits.max_total_rate)));
    }
    for (host, list) in &by_host {
        let (peak, at) = peak_rate_beyond_burst(list);
        if peak > limits.max_host_rate {
            out.push(violation("host-connect-rate", at, format!("{host}: {peak} connections opened in 1 s besides its biggest burst (limit {})", limits.max_host_rate)));
        }
    }
    // Backoff: a burst is a retry when the last connection to the host that ended before it failed; its gap
    // is the time from that end to it (as retry-backoff in src/oracles.ts, with connections for requests).
    for (host, all_list) in &by_host {
        let groups = bursts(all_list);
        let mut streaks: Vec<(u64, Vec<u64>)> = Vec::new();
        let mut current: Option<usize> = None;
        for group in &groups {
            let cur = group[0];
            // Not the burst's own connections: a reset one ends in the millisecond it opens.
            let last = all_list
                .iter()
                .filter(|p| p.end.is_some_and(|e| e <= cur.t) && !group.iter().any(|m| m.id == p.id))
                .max_by_key(|p| p.end.unwrap());
            match last {
                Some(last) if last.failed() => {
                    let idx = *current.get_or_insert_with(|| {
                        streaks.push((last.t, Vec::new()));
                        streaks.len() - 1
                    });
                    streaks[idx].1.push(cur.t - last.end.unwrap());
                }
                _ => current = None,
            }
        }
        let mut first: Option<Value> = None;
        let mut reported = 0;
        for (at, gaps) in &streaks {
            let mut message = None;
            if gaps.len() >= limits.min_streak {
                let med = median(gaps);
                if med < limits.min_gap {
                    message = Some(format!("{host}: reconnected {} times in a row while connections failed, waiting {med} ms (median) after each failure; at least {} ms expected", gaps.len(), limits.min_gap));
                }
            }
            // Growth is asked only of quick reconnects (every wait under the cap): slower gaps between connections
            // to one host are as likely the app's independent requests as one request's retries.
            if message.is_none() && gaps.len() >= 2 * limits.min_streak && gaps[..2 * limits.min_streak].iter().all(|g| *g < limits.cap) {
                let early = mean(&gaps[..limits.min_streak]);
                let later = mean(&gaps[limits.min_streak..2 * limits.min_streak]);
                if later < limits.growth * early {
                    message = Some(format!(
                        "{host}: reconnected {} times in a row while connections failed, each within {} ms, without backing off: mean wait {} ms over the first {}, {} ms over the next {} (expected ×{})",
                        gaps.len(), limits.cap, early.round(), limits.min_streak, later.round(), limits.min_streak, limits.growth
                    ));
                }
            }
            if let Some(message) = message {
                reported += 1;
                first.get_or_insert_with(|| violation("reconnect-backoff", *at, message));
            }
        }
        if let Some(mut v) = first {
            if reported > 1 {
                let m = format!("{} (and {} more streaks like it)", v["message"].as_str().unwrap_or(""), reported - 1);
                v["message"] = json!(m);
            }
            out.push(v);
        }
    }
    if peak_open.0 > limits.max_open {
        out.push(violation("max-open-connections", peak_open.1, format!("{} connections open at once (limit {})", peak_open.0, limits.max_open)));
    }
    out
}

fn check_process(limits: &Limits, outcome: &Outcome) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some((t, how)) = &outcome.early_exit {
        let last = outcome.watch.log.iter().rev().map(|(_, _, l)| l.trim()).find(|l| !l.is_empty());
        let tail = last.map(|l| format!("; its last log line: {l}")).unwrap_or_default();
        out.push(violation("app-exit", *t, format!("the app {how} before the run ended{tail}")));
    }
    if let Some((t, _, line)) = outcome.watch.log.iter().find(|(_, _, l)| l.contains("panicked at")) {
        out.push(violation("panic", *t, line.trim().to_string()));
    }
    if limits.cpu_spin > 0 {
        let mut run_start: Option<u64> = None;
        for &(t, cpu, _) in &outcome.watch.samples {
            if cpu >= 90.0 {
                let s = *run_start.get_or_insert(t);
                if t - s >= limits.cpu_spin * 1000 {
                    out.push(violation("cpu-spin", s, format!("CPU at 90% or more for {} s in a row, since {}", (t - s) / 1000, secs(s as f64))));
                    break;
                }
            } else {
                run_start = None;
            }
        }
    }
    out
}

/// When the faults stopped being felt: the end of the last fault window, or later. A connection opened just before the last fault window ends can still be
/// waiting out its delay, or be throttled until it closes: the app is not late to recover until those are over.
/// A blackholed or stalled one does not count: noticing it is the app's job.
fn calm_from(episodes: &[Episode], duration: u64, conns: &[Conn]) -> u64 {
    let fault_end = episodes.iter().map(|e| e.end).max().unwrap_or(0);
    conns
        .iter()
        .filter_map(|c| match c.fault {
            Some((_, Fault::Delay(_))) => Some(c.opened.or(c.end).unwrap_or(duration)),
            Some((_, Fault::Throttle(_))) => Some(c.end.unwrap_or(duration)),
            _ => None,
        })
        .fold(fault_end, u64::max)
}

fn log_level(line: &str) -> Option<&'static str> {
    let l = line.trim_start();
    // tracing ("ERROR target: …", "2026-…Z ERROR …") and plain "error:" prefixes.
    for (word, level) in [("ERROR", "error"), ("WARN", "warn")] {
        if l.starts_with(word) || l.split_whitespace().take(3).any(|w| w == word) {
            return Some(level);
        }
    }
    None
}

fn extract_urls(line: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let mut rest = line;
    while let Some(at) = rest.find("http") {
        let s = &rest[at..];
        if s.starts_with("http://") || s.starts_with("https://") {
            let end = s.find(|c: char| c.is_whitespace() || matches!(c, ')' | '"' | '\'' | '>' | ',')).unwrap_or(s.len());
            urls.push(s[..end].to_string());
            rest = &s[end..];
        } else {
            rest = &s[4..];
        }
    }
    urls
}

// ----- the run -----

/// The run as lines in time order. Runs of alike lines in a row (the same host meeting the same fault with the
/// same result, the same log line) fold into their first, with `×N until`.
fn timeline(scenario: &Scenario, outcome: &Outcome, violations: &[Value]) -> Vec<(u64, String)> {
    let mut lines: Vec<(u64, String, Option<String>)> = Vec::new();
    for ep in &scenario.episodes {
        let f = ep.fault.json();
        lines.push((ep.start, format!("▶ fault #{} {} {} p={}", ep.id, ep.preset, f, ep.p), None));
        lines.push((ep.end, format!("■ fault #{} {}", ep.id, ep.preset), None));
    }
    for c in &outcome.conns {
        let what = c.url.clone().unwrap_or_else(|| format!("{}:{}", c.host, c.port));
        let fault = c.fault.as_ref().map(|(ep, f)| format!(" [{} #{ep}]", f.describe())).unwrap_or_default();
        let (how, class) = match (&c.error, c.end, c.opened) {
            (Some(e), _, _) => (format!("✗ {e}"), "error"),
            (None, Some(end), Some(opened)) => (
                format!("open in {} ms, closed after {} ({} B up, {} B down)", opened - c.t, secs((end - c.t) as f64), c.up, c.down),
                "closed",
            ),
            (None, Some(end), None) => (format!("closed after {}", secs((end - c.t) as f64)), "never-opened"),
            (None, None, _) => ("still open at the end".to_string(), "open"),
        };
        let kind = c.fault.as_ref().map(|(ep, f)| format!("{}#{ep}", f.name())).unwrap_or_default();
        let key = format!("conn {} {what} {kind} {class}", c.method);
        lines.push((c.t, format!("{} {what}{fault} → {how}", c.method), Some(key)));
    }
    for (t, stream, line) in &outcome.watch.log {
        if log_level(line).is_some() || line.contains("panicked at") {
            let text = format!("◆ {stream}: {}", line.trim());
            lines.push((*t, text.clone(), Some(text)));
        }
    }
    for (t, remote) in outcome.watch.bypass.iter().map(|(r, t)| (t, r)) {
        lines.push((*t, format!("⚠ direct connection to {remote}, around the proxy"), None));
    }
    for (t, state) in outcome.screen.changes() {
        lines.push((t, format!("◆ screen: {state}"), None));
    }
    for v in violations {
        lines.push((v["t"].as_u64().unwrap_or(0), format!("✗ {}: {}", v["oracle"].as_str().unwrap_or(""), v["message"].as_str().unwrap_or("")), None));
    }
    if let Some((t, how)) = &outcome.early_exit {
        lines.push((*t, format!("■ the app {how}"), None));
    }
    lines.sort_by_key(|l| l.0);
    let mut out: Vec<(u64, String)> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let (t, text, key) = &lines[i];
        let mut j = i + 1;
        if key.is_some() {
            while j < lines.len() && lines[j].2 == *key {
                j += 1;
            }
        }
        if j - i > 1 {
            out.push((*t, format!("{text} ×{} until {}", j - i, secs(lines[j - 1].0 as f64))));
        } else {
            out.push((*t, text.clone()));
        }
        i = j;
    }
    out
}

pub fn run(args: BlackboxArgs) -> Result<bool, Fail> {
    let names: Vec<&'static str> = PRESETS.iter().map(|(n, _)| *n).collect();
    let presets: Vec<&'static str> = match &args.preset {
        None => names.clone(),
        Some(list) => list
            .iter()
            .map(|p| names.iter().copied().find(|n| n == p).ok_or_else(|| format!("unknown preset {p} (see nsh-chaos presets)")))
            .collect::<Result<_, _>>()?,
    };
    if presets.is_empty() {
        return Err("no presets".into());
    }
    if args.duration <= args.recovery {
        return Err(format!("--duration ({} s) must be longer than --recovery ({} s)", args.duration, args.recovery));
    }
    let limits = Limits {
        max_host_rate: args.max_host_rate,
        max_total_rate: args.max_total_rate,
        max_open: args.max_open,
        min_gap: args.min_backoff,
        min_streak: 3,
        growth: 1.5,
        // Gaps between connections to one host mix the app's independent requests, so only streaks of short
        // waits (each under 1 s) are taken as a retry policy that must grow; request-level retry-backoff allows 5 s.
        cap: 1_000,
        cpu_spin: args.cpu_spin,
    };
    let target = resolve(&args.app)?;
    let key = target.bundle_id.clone().unwrap_or_else(|| target.exe.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default());
    let snap_dir = snapshot_dir(&key);
    if args.restore_state {
        let snap = Snapshot::load(&snap_dir)?.ok_or_else(|| format!("no saved state to put back ({} holds none)", snap_dir.display()))?;
        refuse_if_running(&target)?;
        snap.restore()?;
        println!("put back the app's state saved before the interrupted run ({} items)", snap.items.len());
        snap.discard();
        return Ok(true);
    }
    if Snapshot::load(&snap_dir)?.is_some() {
        return Err(format!(
            "a run was interrupted before it put the app's state back. What it saved is in {}.\n  put it back:  nsh-chaos blackbox {} --restore-state\n  or keep the app's state as it is now: delete that folder",
            snap_dir.display(),
            args.app.display()
        ));
    }
    refuse_if_running(&target)?;
    let mut kinds = Vec::new();
    if !args.no_state {
        if let Some(id) = &target.bundle_id {
            kinds.extend(default_state(id));
        }
        for p in &args.state {
            let p = if p.is_absolute() { p.clone() } else { std::env::current_dir().map_err(|e| e.to_string())?.join(p) };
            kinds.push(StateKind::Path(p));
        }
    }
    let _ = ctrlc::set_handler(|| INTERRUPTED.store(true, Ordering::Relaxed));
    let snapshot = if kinds.is_empty() { None } else { Some(Snapshot::take(&snap_dir, &kinds)?) };
    let result = run_seeds(&args, &target, &limits, &presets, snapshot.as_ref());
    if let Some(snap) = snapshot {
        // The app was opened meanwhile: putting its data back would pull it from under that instance.
        let pids = running_instances(&target);
        if !pids.is_empty() {
            let why = result.err().unwrap_or_else(|| "the app is running".into());
            return Err(format!(
                "{why}\n  the app's state was not put back while it runs (pid {}). What was saved before the run is in {}.\n  quit the app, then: nsh-chaos blackbox {} --restore-state",
                pids.join(", "),
                snap.dir.display(),
                args.app.display()
            ));
        }
        if let Err(e) = snap.restore() {
            return Err(format!(
                "could not put the app's state back: {e}\n  what was saved before the run is in {}: nsh-chaos blackbox {} --restore-state",
                snap.dir.display(),
                args.app.display()
            ));
        }
        snap.discard();
    }
    if INTERRUPTED.load(Ordering::Relaxed) {
        println!("\n  interrupted: the app's state is back as it was before the run");
    }
    result
}

fn run_seeds(args: &BlackboxArgs, target: &Target, limits: &Limits, presets: &[&'static str], snapshot: Option<&Snapshot>) -> Result<bool, Fail> {
    let out = args.out.clone();
    let _ = fs::remove_dir_all(out.join("failures"));
    let _ = fs::remove_dir_all(out.join("traces"));
    fs::create_dir_all(out.join("failures")).map_err(|e| format!("{}: {e}", out.display()))?;
    fs::create_dir_all(out.join("traces")).map_err(|e| e.to_string())?;

    let (first, count) = (args.seed, args.seeds.max(1));
    println!(
        "nsh-chaos blackbox · {count} scenarios (seeds {first}–{}) · {} s each, real time · {}",
        first + count - 1,
        args.duration,
        target.label
    );
    println!("  connection-level only: HTTPS stays encrypted, so faults and oracles see hosts and timing, not URLs");
    match snapshot {
        Some(snap) => {
            let present = snap.items.iter().filter(|it| it.existed).count();
            println!("  app state: {present} places saved ({}), put back before each seed and after the run", human_bytes(snap.size()));
        }
        None => println!("  app state: not saved (each seed starts where the last one left it)"),
    }
    let started = Instant::now();
    let mut results: Vec<Value> = Vec::new();
    let mut seen_hosts: BTreeMap<String, usize> = BTreeMap::new();
    let mut bypass_all: BTreeSet<String> = BTreeSet::new();
    let mut urls_in_log: BTreeMap<String, usize> = BTreeMap::new();
    let probes = args.probes();
    let screen_limits = ScreenLimits { max_loading: args.max_loading * 1000, max_blank: args.max_blank * 1000, recover_within: args.recover_within * 1000 };
    // Per oracle and reason, the seeds it could not judge.
    let mut skipped_all: BTreeMap<(&'static str, String), usize> = BTreeMap::new();
    let mut test_ids: BTreeMap<String, usize> = BTreeMap::new();
    let (mut readings, mut missed, mut locked) = (0, 0, 0);
    let mut shown = [false; 3];
    for seed in first..first + count {
        if INTERRUPTED.load(Ordering::Relaxed) {
            return Err("interrupted".into());
        }
        if seed > first {
            // Someone may have opened the app between seeds.
            refuse_if_running(target)?;
            if let Some(snap) = snapshot {
                snap.restore().map_err(|e| format!("could not put the app's state back before seed {seed}: {e}"))?;
            }
        }
        let scenario = draw_scenario(seed, args.duration * 1000, args.recovery * 1000, presets);
        let seed32 = hash32(&["nsh-chaos-blackbox-conn", &seed.to_string()]);
        let outcome = run_scenario(args, target, &scenario, seed32)?;
        let mut violations = check_conns(limits, &outcome.conns, outcome.peak_open);
        violations.extend(check_process(limits, &outcome));
        let calm = calm_from(&scenario.episodes, scenario.duration, &outcome.conns);
        let verdict = check_screen(&screen_limits, &probes, &outcome.screen, calm);
        violations.extend(verdict.violations);
        for (oracle, why) in &verdict.skipped {
            *skipped_all.entry((oracle, why.clone())).or_default() += 1;
        }
        for id in outcome.screen.ids.keys() {
            *test_ids.entry(id.clone()).or_default() += 1;
        }
        readings += outcome.screen.shots.len();
        missed += outcome.screen.missed;
        locked += outcome.screen.locked;
        for s in &outcome.screen.shots {
            shown = [shown[0] || s.loading, shown[1] || s.error, shown[2] || s.ready];
        }
        violations.sort_by_key(|v| v["t"].as_u64().unwrap_or(0));
        let passed = violations.is_empty();
        print!("{}", if passed { "." } else { "F" });
        let _ = std::io::stdout().flush();

        for c in &outcome.conns {
            *seen_hosts.entry(format!("{}:{}", c.host, c.port)).or_default() += 1;
        }
        bypass_all.extend(outcome.watch.bypass.keys().cloned());
        let (mut warn, mut error) = (0, 0);
        for (_, _, line) in &outcome.watch.log {
            match log_level(line) {
                Some("warn") => warn += 1,
                Some("error") => error += 1,
                _ => {}
            }
            if log_level(line).is_some() {
                for u in extract_urls(line) {
                    *urls_in_log.entry(u).or_default() += 1;
                }
            }
        }
        let times: Vec<u64> = outcome.conns.iter().map(|c| c.t).collect();
        let metrics = json!({
            "connections": outcome.conns.len(),
            "faulted": outcome.conns.iter().filter(|c| c.fault.is_some()).count(),
            "failed": outcome.conns.iter().filter(|c| c.failed()).count(),
            "hosts": outcome.conns.iter().map(|c| format!("{}:{}", c.host, c.port)).collect::<BTreeSet<_>>().len(),
            "maxTotalRate": peak_rate(&times, 1000).0,
            "maxOpen": outcome.peak_open.0,
            "logWarn": warn,
            "logError": error,
            "peakCpu": outcome.watch.samples.iter().map(|s| s.1).fold(0.0, f64::max),
            "peakRssMb": outcome.watch.samples.iter().map(|s| s.2).max().unwrap_or(0) / 1024,
            "bypassed": outcome.watch.bypass.len(),
            "maxLoadingMs": verdict.max_loading,
            "maxBlankMs": verdict.max_blank,
            "recoveryMs": verdict.recovery,
        });
        let lines = timeline(&scenario, &outcome, &violations);
        let trace = json!({
            "mode": "blackbox",
            "app": target.label,
            "executable": target.exe.display().to_string(),
            "seed": seed,
            "passed": passed,
            "scenario": { "seed": seed, "duration": scenario.duration, "presets": scenario.presets, "episodes": scenario.episodes.iter().map(Episode::json).collect::<Vec<_>>() },
            "violations": violations,
            "skipped": verdict.skipped,
            "metrics": metrics,
            "screen": {
                "changes": outcome.screen.changes().iter().map(|(t, s)| json!({ "t": t, "state": s })).collect::<Vec<_>>(),
                "readings": outcome.screen.shots.len(),
                "missed": outcome.screen.missed,
                "locked": outcome.screen.locked,
                "testIds": outcome.screen.ids.iter().map(|(id, (a, b))| (id.clone(), json!([a, b]))).collect::<serde_json::Map<_, _>>(),
            },
            "connections": outcome.conns.iter().map(Conn::json).collect::<Vec<_>>(),
            "log": outcome.watch.log.iter().map(|(t, s, l)| json!({ "t": t, "stream": s, "line": l })).collect::<Vec<_>>(),
            "samples": outcome.watch.samples.iter().map(|(t, c, r)| json!({ "t": t, "cpu": c, "rssKb": r })).collect::<Vec<_>>(),
            "bypassed": outcome.watch.bypass,
            "exit": outcome.early_exit.as_ref().map(|(t, how)| json!({ "t": t, "how": how })),
        });
        let text = serde_json::to_string_pretty(&trace).unwrap();
        fs::write(out.join("traces").join(format!("seed-{seed}.json")), &text).map_err(|e| e.to_string())?;
        let timeline_text: String = lines.iter().map(|(t, l)| format!("{:>9}  {l}\n", secs(*t as f64))).collect();
        fs::write(out.join("traces").join(format!("seed-{seed}.timeline.txt")), &timeline_text).map_err(|e| e.to_string())?;
        if !passed {
            fs::write(out.join("failures").join(format!("seed-{seed}.json")), &text).map_err(|e| e.to_string())?;
            fs::write(out.join("failures").join(format!("seed-{seed}.timeline.txt")), &timeline_text).map_err(|e| e.to_string())?;
        }
        results.push(trace);
        if seed + 1 < first + count {
            // Let the app's last instance go away before the next starts.
            thread::sleep(Duration::from_millis(1000));
        }
    }
    println!();
    let wall = started.elapsed().as_secs_f64();
    let failed: Vec<&Value> = results.iter().filter(|r| r["passed"] != json!(true)).collect();
    let passed_n = results.len() - failed.len();
    println!(
        "\n  {}  {passed_n} passed · {} failed · {:.0}s",
        if failed.is_empty() { "PASSED" } else { "FAILED" },
        failed.len(),
        wall
    );

    let mut by_oracle: BTreeMap<String, Vec<(u64, String)>> = BTreeMap::new();
    for r in &results {
        for v in r["violations"].as_array().into_iter().flatten() {
            by_oracle
                .entry(v["oracle"].as_str().unwrap_or("").to_string())
                .or_default()
                .push((r["seed"].as_u64().unwrap_or(0), v["message"].as_str().unwrap_or("").to_string()));
        }
    }
    if !by_oracle.is_empty() {
        println!();
        for (oracle, hits) in &by_oracle {
            let seeds: BTreeSet<u64> = hits.iter().map(|h| h.0).collect();
            println!("  {oracle:<22} {:>3} seeds   e.g. seed {}: {}", seeds.len(), hits[0].0, hits[0].1);
        }
    }
    for r in failed.iter().take(5) {
        let seed = r["seed"].as_u64().unwrap_or(0);
        let oracles: BTreeSet<&str> = r["violations"].as_array().into_iter().flatten().filter_map(|v| v["oracle"].as_str()).collect();
        println!("\n  seed {seed}  {}", oracles.into_iter().collect::<Vec<_>>().join(", "));
        let presets: Vec<&str> = r["scenario"]["presets"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        println!("    presets: {}", presets.join(", "));
        println!("    timeline: {}", out.join("failures").join(format!("seed-{seed}.timeline.txt")).display());
        // What the seed draws depends on these too.
        let mut same = format!("--duration {} --recovery {}", args.duration, args.recovery);
        if let Some(list) = &args.preset {
            same.push_str(&format!(" --preset {}", list.join(",")));
        }
        if let Some(list) = &args.target {
            same.push_str(&format!(" --target '{}'", list.join(",")));
        }
        println!("    rerun: nsh-chaos blackbox {} --seed {seed} -n 1 {same}  (add your other options; real time: the same faults, not always the same failure)", args.app.display());
    }

    if !skipped_all.is_empty() {
        println!("\n  not evaluated");
        for ((oracle, why), n) in &skipped_all {
            println!("  {oracle:<22} {n:>3} seeds   {why}");
        }
    }

    // What the run could see, so a pass is not read as more than it is.
    println!("\n  seen");
    let total: usize = seen_hosts.values().sum();
    println!("    {total} connections through the proxy to {} hosts", seen_hosts.len());
    let mut hosts: Vec<(&String, &usize)> = seen_hosts.iter().collect();
    hosts.sort_by(|a, b| b.1.cmp(a.1));
    for (h, n) in hosts.iter().take(5) {
        println!("      {n:>5}  {h}");
    }
    if hosts.len() > 5 {
        println!("      … and {} more hosts (report.json)", hosts.len() - 5);
    }
    if total == 0 {
        println!("    warning: no connection went through the proxy. The app may ignore HTTP(S)_PROXY, or it made no requests (signed out? idle?): faults reached nothing");
    }
    if !bypass_all.is_empty() {
        let list: Vec<&String> = bypass_all.iter().take(5).collect();
        println!("    warning: {} remote endpoints reached around the proxy (no faults there): {}", bypass_all.len(), list.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", "));
    }
    if !urls_in_log.is_empty() {
        let mut urls: Vec<(&String, &usize)> = urls_in_log.iter().collect();
        urls.sort_by(|a, b| b.1.cmp(a.1));
        println!("    URLs in the app's WARN/ERROR log lines (the only URL-level view a black box gets):");
        for (u, n) in urls.iter().take(5) {
            println!("      {n:>5}  {u}");
        }
    }
    if locked > 0 {
        println!("    warning: the Mac was locked for {locked} readings of the screen, which showed nothing");
    }
    if readings + missed > 0 {
        println!("    the screen, {readings} times ({missed} readings unanswered); {} testIDs (report.json)", test_ids.len());
        for (name, probe, was) in [("--loading", &probes.loading, shown[0]), ("--error", &probes.error, shown[1]), ("--ready", &probes.ready, shown[2])] {
            if readings > 0 && probe.is_some() && !was {
                println!("    note: {name} never showed; if you expected it to, check the selector");
            }
        }
    }
    let report = json!({
        "mode": "blackbox",
        "app": target.label,
        "seeds": [first, first + count - 1],
        "duration": args.duration,
        "wall": wall,
        "passed": passed_n,
        "failed": failed.len(),
        "hosts": seen_hosts,
        "bypassed": bypass_all,
        "logUrls": urls_in_log,
        "testIds": test_ids,
        "results": results.iter().map(|r| json!({ "seed": r["seed"], "passed": r["passed"], "presets": r["scenario"]["presets"], "violations": r["violations"], "skipped": r["skipped"], "metrics": r["metrics"] })).collect::<Vec<_>>(),
    });
    fs::write(out.join("report.json"), serde_json::to_string_pretty(&report).unwrap()).map_err(|e| e.to_string())?;
    println!("\n  report: {}", out.join("report.json").display());
    Ok(failed.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn(id: u64, t: u64, end: u64, failed: bool) -> Conn {
        Conn {
            id,
            t,
            host: "api.example.com".into(),
            port: 443,
            method: "CONNECT".into(),
            end: Some(end),
            fault: failed.then_some((0, Fault::Reset)),
            ..Default::default()
        }
    }

    fn limits() -> Limits {
        Limits { max_host_rate: 10, max_total_rate: 30, max_open: 16, min_gap: 200, min_streak: 3, growth: 1.5, cap: 1_000, cpu_spin: 10 }
    }

    #[test]
    fn rng_matches_the_typescript_one() {
        // mulberry32(1) and hash32("a") as src/rng.ts computes them.
        let mut r = Rng::new(1);
        assert!((r.next() - 0.6270739405881613).abs() < 1e-12);
        assert_eq!(hash32(&["a"]), 483_993_982);
        assert_eq!(hash32(&["7", "conn", "3"]), 2_474_059_077);
        assert_ne!(hash32(&["ab", "c"]), hash32(&["a", "bc"]));
    }

    #[test]
    fn a_seed_draws_the_same_scenario_every_time() {
        let names: Vec<&'static str> = PRESETS.iter().map(|(n, _)| *n).collect();
        let a = draw_scenario(7, 60_000, 15_000, &names);
        let b = draw_scenario(7, 60_000, 15_000, &names);
        assert_eq!(a.presets, b.presets);
        assert_eq!(a.episodes.iter().map(Episode::json).collect::<Vec<_>>(), b.episodes.iter().map(Episode::json).collect::<Vec<_>>());
        assert!(!a.presets.is_empty());
        for ep in &a.episodes {
            assert!(ep.end <= 45_000, "faults end before the recovery: {ep:?}");
        }
    }

    #[test]
    fn recovery_is_timed_from_when_the_faults_stop_being_felt() {
        let ep = |end| Episode { id: 0, preset: "outage", start: 0, end, p: 1.0, fault: FaultSpec::Reset };
        let with = |fault, opened, end| Conn { fault: Some((0, fault)), opened, end, ..conn(0, 16_000, 0, false) };
        let calm = |conns: &[Conn]| calm_from(&[ep(5_000), ep(17_000)], 40_000, conns);
        assert_eq!(calm(&[]), 17_000);
        assert_eq!(calm(&[with(Fault::Delay(9_000), Some(25_000), Some(39_000))]), 25_000);
        assert_eq!(calm(&[with(Fault::Throttle(2_048), Some(16_100), None)]), 40_000);
        assert_eq!(calm(&[with(Fault::Blackhole, None, Some(31_000))]), 17_000);
    }

    #[test]
    fn reconnecting_at_once_after_failures_breaks_backoff() {
        // Each connection fails 10 ms after it opens; the next comes 140 ms later, again and again.
        let conns: Vec<Conn> = (0..12).map(|i| conn(i, i * 150, i * 150 + 10, true)).collect();
        let v = check_conns(&limits(), &conns, (1, 0));
        assert!(v.iter().any(|v| v["oracle"] == "reconnect-backoff"), "{v:?}");
    }

    #[test]
    fn exponential_backoff_passes() {
        let mut t = 0;
        let mut conns = Vec::new();
        for i in 0..8 {
            conns.push(conn(i, t, t + 10, true));
            t += 10 + 250 * 2u64.pow(i as u32);
        }
        let v = check_conns(&limits(), &conns, (1, 0));
        assert!(v.is_empty(), "{v:?}");
    }

    #[test]
    fn a_connect_storm_breaks_the_rate() {
        // 60 connections, one after another, over 0.9 s.
        let conns: Vec<Conn> = (0..60).map(|i| conn(i, i * 15, i * 15 + 5, false)).collect();
        let v = check_conns(&limits(), &conns, (1, 0));
        assert!(v.iter().any(|v| v["oracle"] == "host-connect-rate"), "{v:?}");
        assert!(!v.iter().any(|v| v["oracle"] == "reconnect-backoff"), "healthy connections are not retries: {v:?}");
    }

    #[test]
    fn a_startup_fan_out_is_one_burst() {
        // 13 requests at once, each on its own pooled connection (Allsum at boot), then quiet.
        let conns: Vec<Conn> = (0..13).map(|i| conn(i, 2_190 + i % 3 * 10, 60_000, false)).collect();
        let v = check_conns(&limits(), &conns, (13, 2_210));
        assert!(!v.iter().any(|v| v["oracle"] == "host-connect-rate" || v["oracle"] == "total-connect-rate"), "{v:?}");
    }

    #[test]
    fn independent_requests_seconds_apart_are_not_a_retry_storm() {
        // After a failure, separate loaders each open a connection seconds apart, and some fail.
        let gaps = [2_000, 4_500, 2_300, 3_700, 4_100, 4_900, 3_900];
        let mut t = 0;
        let mut conns = vec![conn(0, 0, 10_000, true)];
        let mut last_end = 10_000;
        for (i, g) in gaps.iter().enumerate() {
            t = last_end + g;
            last_end = t + 10;
            conns.push(conn(i as u64 + 1, t, last_end, true));
        }
        let _ = t;
        let v = check_conns(&limits(), &conns, (1, 0));
        assert!(v.is_empty(), "{v:?}");
    }

    #[test]
    fn a_connection_reset_at_once_is_not_its_own_retry() {
        // Each connection is reset in the millisecond it opens; the app tries again 2 s later, three times.
        let conns: Vec<Conn> = (0..4).map(|i| conn(i, i * 2_000, i * 2_000, true)).collect();
        let v = check_conns(&limits(), &conns, (1, 0));
        assert!(v.is_empty(), "{v:?}");
    }

    #[test]
    fn a_fan_out_cut_short_by_resets_is_one_burst() {
        // Boot fans out 13 requests within 20 ms; the proxy resets every other one at once (Allsum, seed 9).
        let conns: Vec<Conn> = (0..13).map(|i| if i % 2 == 0 { conn(i, 6_480 + i, 6_480 + i, true) } else { conn(i, 6_480 + i, 60_000, false) }).collect();
        let v = check_conns(&limits(), &conns, (7, 6_480));
        assert!(v.is_empty(), "{v:?}");
    }

    #[test]
    fn a_fixed_quick_retry_without_growth_breaks_backoff() {
        // Reconnects 500 ms after each failure, forever: over the minimum wait, but never backing off.
        let conns: Vec<Conn> = (0..8).map(|i| conn(i, i * 510, i * 510 + 10, true)).collect();
        let v = check_conns(&limits(), &conns, (1, 0));
        assert!(v.iter().any(|v| v["oracle"] == "reconnect-backoff"), "{v:?}");
    }

    fn scratch(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("nsh-chaos-bb-{label}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_snapshot_puts_files_back_and_removes_what_the_run_added() {
        let root = scratch("state");
        let app = root.join("app");
        fs::create_dir_all(app.join("drafts")).unwrap();
        fs::write(app.join("storage.json"), "before").unwrap();
        fs::write(app.join("drafts/1.txt"), "draft").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("storage.json", app.join("link")).unwrap();
        let fresh = root.join("created-by-the-run");
        let snap = Snapshot::take(&root.join("snap"), &[StateKind::Path(app.clone()), StateKind::Path(fresh.clone())]).unwrap();

        fs::write(app.join("storage.json"), "after").unwrap();
        fs::remove_dir_all(app.join("drafts")).unwrap();
        fs::write(app.join("new.lock"), "").unwrap();
        fs::create_dir_all(&fresh).unwrap();

        // A later process finds the snapshot from its manifest alone.
        let loaded = Snapshot::load(&root.join("snap")).unwrap().unwrap();
        loaded.restore().unwrap();
        assert_eq!(fs::read_to_string(app.join("storage.json")).unwrap(), "before");
        assert_eq!(fs::read_to_string(app.join("drafts/1.txt")).unwrap(), "draft");
        assert!(!app.join("new.lock").exists());
        assert!(!exists(&fresh), "what did not exist before the run is removed");
        #[cfg(unix)]
        assert_eq!(fs::read_link(app.join("link")).unwrap(), PathBuf::from("storage.json"));
        snap.discard();
        assert!(Snapshot::load(&root.join("snap")).unwrap().is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_snapshot_puts_preferences_back_exactly() {
        let domain = format!("dev.nsh-chaos.test-{}", std::process::id());
        assert!(defaults(&["write", &domain, "kept", "-int", "1"]));
        let root = scratch("prefs");
        let snap = Snapshot::take(&root.join("snap"), &[StateKind::Defaults(domain.clone())]).unwrap();
        assert!(defaults(&["write", &domain, "added", "-int", "2"]));
        assert!(defaults(&["delete", &domain, "kept"]));
        snap.restore().unwrap();
        assert!(defaults(&["read", &domain, "kept"]));
        assert!(!defaults(&["read", &domain, "added"]), "import alone would have kept the added key");
        defaults(&["delete", &domain]);
        snap.discard();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn globs_match_hosts() {
        assert!(glob("*", "a.b"));
        assert!(glob("*.allsum.ai", "app.allsum.ai"));
        assert!(!glob("*.allsum.ai", "allsum.ai.evil.com"));
        assert!(glob("api.*.com", "api.example.com"));
    }

    #[test]
    fn log_lines_give_levels_and_urls() {
        let line = "WARN allsum_native::updater::engine: updater: feed unreachable: error sending request for url (https://download.allsum.ai/release/install.json)";
        assert_eq!(log_level(line), Some("warn"));
        assert_eq!(extract_urls(line), vec!["https://download.allsum.ai/release/install.json"]);
        assert_eq!(log_level("2026-12-21T10:00:00Z ERROR app: boom"), Some("error"));
        assert_eq!(log_level("all fine"), None);
    }

    #[test]
    fn the_proxy_applies_faults_end_to_end() {
        // A local "upstream" that answers each connection with 100 KB.
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_port = upstream.local_addr().unwrap().port();
        thread::spawn(move || {
            for s in upstream.incoming().flatten() {
                thread::spawn(move || {
                    let mut s = s;
                    let _ = s.write_all(&vec![b'x'; 100_000]);
                });
            }
        });
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let proxy = Arc::new(Proxy {
            t0: Instant::now(),
            episodes: vec![Episode { id: 0, preset: "mid-stream-cut", start: 0, end: 60_000, p: 1.0, fault: FaultSpec::Cut((1_000, 1_000)) }],
            targets: None,
            seed: 1,
            conns: Mutex::new(Vec::new()),
            open: AtomicI64::new(0),
            peak_open: Mutex::new((0, 0)),
            stop: AtomicBool::new(false),
        });
        let p = proxy.clone();
        thread::spawn(move || serve(p, listener));
        let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
        c.write_all(format!("CONNECT 127.0.0.1:{up_port} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).unwrap();
        let mut got = Vec::new();
        let _ = c.read_to_end(&mut got);
        let body = got.len() - "HTTP/1.1 200 Connection Established\r\n\r\n".len();
        assert_eq!(body, 1_000, "cut after 1000 bytes");
        thread::sleep(Duration::from_millis(200));
        let conns = proxy.conns.lock().unwrap();
        assert_eq!(conns.len(), 1);
        assert!(conns[0].failed());
        assert_eq!(conns[0].down, 1_000);
    }
}
