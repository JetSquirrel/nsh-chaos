//! `nsh-chaos`: runs an NSH app's chaos scenarios through `nsh test` and reports what broke.
//!
//! It reads `nsh-chaos.toml`, writes the nsh-chaos library and one runner test file per job into the app's
//! `.nsh-chaos/` directory, runs them with `nsh test -j`, collects the result line each scenario prints, and
//! writes a report: `report.json`, a replay file and a JSONL trace per failing seed, and a JUnit file.

mod blackbox;
mod screen;

use clap::{Args, Parser, Subcommand};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::Instant;

const LIB: &[(&str, &str)] = &[
    ("index.ts", include_str!("../../src/index.ts")),
    ("types.ts", include_str!("../../src/types.ts")),
    ("rng.ts", include_str!("../../src/rng.ts")),
    ("util.ts", include_str!("../../src/util.ts")),
    ("config.ts", include_str!("../../src/config.ts")),
    ("presets.ts", include_str!("../../src/presets.ts")),
    ("scenario.ts", include_str!("../../src/scenario.ts")),
    ("network.ts", include_str!("../../src/network.ts")),
    ("oracles.ts", include_str!("../../src/oracles.ts")),
    ("coverage.ts", include_str!("../../src/coverage.ts")),
    ("telemetry.ts", include_str!("../../src/telemetry.ts")),
    ("ws.ts", include_str!("../../src/ws.ts")),
    ("ws-client.ts", include_str!("../../src/ws-client.ts")),
    ("run.ts", include_str!("../../src/run.ts")),
];

const SENTINEL: &str = "@@nsh-chaos result ";
const SENTINEL_RUN_START: &str = "@@nsh-chaos run-start ";
const SENTINEL_RUN_END: &str = "@@nsh-chaos run-end ";
const WORK_DIR: &str = ".nsh-chaos";
/// Keys of nsh-chaos.toml the CLI reads itself; the rest is the library's configuration.
const CLI_KEYS: &[&str] = &["script", "seeds", "seed", "jobs"];

const PRESETS: &[(&str, &str)] = &[
    ("flaky-network", "connection resets on ~20% of requests and slow responses (0.3–3 s) on ~40%, for most of the run"),
    ("upstream-503-storm", "the upstream answers 503 to ~90% of requests for 10–30 s, then 429 with Retry-After for a while"),
    ("slow-loris", "for 10–30 s, half the requests never answer and the others take 5–20 s"),
    ("outage", "the device goes offline for 5–20 s: the network state says so and every request fails"),
    ("lifecycle", "the user leaves the app and comes back, 1–3 times"),
    ("route-churn", "the user acts four times as often as `actionRate` says while requests are in flight (needs `actions`)"),
    ("corrupt-data", "200 responses arrive with missing/null fields, empty payloads, truncated JSON, or GraphQL partial errors"),
    ("stream-stall", "responses arrive in slow chunks and half of them stall mid-stream without closing"),
    ("optional-outage", "non-critical (`optionalTargets`) endpoints fail, hang, or return partial data; core flows must stay healthy"),
    ("clock-skew", "system wall time jumps backward or forward (NTP step, manual clock change, DST)"),
    ("sleep-wake", "the device sleeps and wakes up via fastForward + wake(), firing due timers in a burst"),
    ("image-outage", "all remote images fail to load (`app.failImages`)"),
    ("env-churn", "viewport resizes/rotations and dark/light color scheme switches happen mid-flight"),
    ("a11y-explore", "deterministically presses controls, fuzz-types & submits inputs, scrolls and navigates back via `app.accessibility()`"),
    ("storage-corrupt", "corrupts `open.storage` keys at startup (invalid JSON, empty, truncated, wrong type, null fields) to catch cold-start crashes"),
    ("ws-disconnect-storm", "drops active WebSockets abnormally (1006) and rejects 70–90% of reconnect handshakes for 10–25 s"),
    ("ws-frame-chaos", "injects WebSocket frame jitter (100–1,500 ms), out-of-order delivery, ~15% silent frame drops and ~10% corrupted frames"),
    ("ws-blackhole", "creates a half-open silent WebSocket for 15–30 s (no close frame, pings unanswered) to test heartbeat timeouts"),
];

#[derive(Parser)]
#[command(name = "nsh-chaos", version, about = "Deterministic simulation testing for NSH apps: seeded faults on virtual time, reliability oracles, shrinking and replay")]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run seeded scenarios against the app and report the violations.
    Run(RunArgs),
    /// Run the scenario a failure file holds again (its minimized form unless --full) and print its timeline;
    /// exits 1 when it fails again.
    Replay(ReplayArgs),
    /// Write a starter nsh-chaos.toml next to the app.
    Init {
        /// The app's directory.
        #[arg(default_value = ".")]
        dir: PathBuf,
        /// The app's entry.
        #[arg(long, default_value = "App.tsx")]
        entry: String,
    },
    /// Run seeded connection-level faults against a built app (`.app`, `.dmg` or executable) with no source:
    /// real time, a fault-injecting proxy, and oracles on connections, exits, panics and CPU.
    Blackbox(blackbox::BlackboxArgs),
    /// List the fault presets.
    Presets,
}

#[derive(Args, Clone)]
struct Common {
    /// The app's directory (where nsh-chaos.toml is).
    #[arg(default_value = ".")]
    dir: PathBuf,
    /// The configuration file (default: <dir>/nsh-chaos.toml).
    #[arg(long)]
    config: Option<PathBuf>,
    /// The nsh executable (default: `nsh` on the PATH, or $NSH).
    #[arg(long, env = "NSH")]
    nsh: Option<String>,
    /// Keep the generated runner files in .nsh-chaos/ after the run.
    #[arg(long)]
    keep: bool,
    /// Show nsh test's own output.
    #[arg(short, long)]
    verbose: bool,
}

#[derive(Args)]
struct RunArgs {
    #[command(flatten)]
    common: Common,
    /// How many seeds to run (config `seeds`, else 100).
    #[arg(short = 'n', long)]
    seeds: Option<u64>,
    /// The first seed (config `seed`, else 1).
    #[arg(long)]
    seed: Option<u64>,
    /// Only these presets (comma-separated).
    #[arg(long, value_delimiter = ',')]
    preset: Option<Vec<String>>,
    /// `nsh test` processes run at once, each a share of the seeds (config `jobs`, else the machine's cores, at most 8).
    #[arg(short, long)]
    jobs: Option<usize>,
    /// Where the report goes (default: <dir>/.nsh-chaos/report).
    #[arg(long)]
    out: Option<PathBuf>,
    /// Also write a JUnit XML report here.
    #[arg(long)]
    junit: Option<PathBuf>,
    /// Also write a SARIF 2.1.0 report here (for GitHub Code Scanning / CI).
    #[arg(long)]
    sarif: Option<PathBuf>,
    /// Coverage-guided exploration: mutate scenarios that reach new probe transitions or request outcomes.
    #[arg(long)]
    guided: bool,
    /// Fraction of post-warmup guided runs that mutate a corpus scenario (default 0.7).
    #[arg(long, default_value_t = 0.7)]
    mutate_ratio: f64,
    /// Do not minimize failing scenarios.
    #[arg(long)]
    no_shrink: bool,
    /// Compare the run's metrics with a baseline written by --save-baseline, warning on regressions.
    #[arg(long)]
    baseline: Option<PathBuf>,
    /// How much worse a metric may get before --baseline warns (1.5 = 50% worse).
    #[arg(long, default_value_t = 1.5)]
    baseline_tolerance: f64,
    /// Exit with failure when --baseline finds a regression.
    #[arg(long)]
    fail_on_regression: bool,
    /// Write this run's metrics as a baseline.
    #[arg(long)]
    save_baseline: Option<PathBuf>,
}

#[derive(Args)]
struct ReplayArgs {
    /// A failure file from a report (failures/seed-N.json).
    file: PathBuf,
    /// The configuration file (default: the one saved in the failure file, else <app>/nsh-chaos.toml).
    #[arg(long)]
    config: Option<PathBuf>,
    /// Replay the scenario as the seed drew it, not its minimized form.
    #[arg(long)]
    full: bool,
    /// The most timeline lines to print.
    #[arg(long, default_value_t = 200)]
    limit: usize,
    /// Replay on a real NSH platform host (`nsh test --target <target>`: windows, macos, linux, web, ios, android, tui).
    #[arg(long)]
    target: Option<String>,
    /// Save a screenshot (PNG or TUI cell JSON) on first violation or at scenario end (for use with `--target`).
    #[arg(long)]
    screenshot: Option<PathBuf>,
    /// The nsh executable (default: `nsh` on the PATH, or $NSH).
    #[arg(long, env = "NSH")]
    nsh: Option<String>,
    /// Keep the generated runner files.
    #[arg(long)]
    keep: bool,
    /// Show nsh test's own output.
    #[arg(short, long)]
    verbose: bool,
}

type Fail = String;

fn main() -> ExitCode {
    let cli = Cli::parse();
    let result = match cli.command {
        Cmd::Run(args) => run(args),
        Cmd::Replay(args) => replay(args),
        Cmd::Init { dir, entry } => init(&dir, &entry).map(|_| true),
        Cmd::Blackbox(args) => blackbox::run(args),
        Cmd::Presets => {
            for (name, summary) in PRESETS {
                println!("{name:<20} {summary}");
            }
            println!("\nblack-box presets (nsh-chaos blackbox):");
            for (name, summary) in blackbox::PRESETS {
                println!("{name:<20} {summary}");
            }
            Ok(true)
        }
    };
    match result {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(1),
        Err(message) => {
            eprintln!("error: {message}");
            ExitCode::from(2)
        }
    }
}

// ----- configuration -----

struct Loaded {
    app_dir: PathBuf,
    config_path: PathBuf,
    /// The library's configuration (without the CLI's keys), entry relative to the app directory.
    config: Map<String, Value>,
    script: Option<String>,
    seeds: Option<u64>,
    seed: Option<u64>,
    jobs: Option<usize>,
}

fn clean_path(p: &Path) -> PathBuf {
    let resolved = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    PathBuf::from(resolved.display().to_string().trim_start_matches(r"\\?\"))
}

/// Detects apps that use native Rust `nshm` crates (which `nsh test` executes via a separate headless runner
/// reading compiled bytecode from `<app>/.nsh/test/build/1.nshc`). Running multiple `nsh test` processes at
/// once in such an app races on `1.nshc` and contends on Cargo locks.
fn has_native_modules(app_dir: &Path) -> bool {
    if let Ok(text) = fs::read_to_string(app_dir.join("nsh.json"))
        && let Ok(v) = serde_json::from_str::<Value>(&text)
    {
        if let Some(rust) = v.get("rust") {
            let non_empty = rust.as_array().is_some_and(|a| !a.is_empty())
                || rust.as_object().is_some_and(|o| !o.is_empty());
            if non_empty {
                return true;
            }
        }
    }
    if let Ok(text) = fs::read_to_string(app_dir.join("nsh.lock"))
        && let Ok(v) = serde_json::from_str::<Value>(&text)
        && let Some(pkgs) = v.get("packages").and_then(Value::as_array)
    {
        if pkgs.iter().any(|p| p.get("module").and_then(Value::as_str).is_some_and(|m| !m.is_empty())) {
            return true;
        }
    }
    app_dir.join(".nsh").join("test").join("build").is_dir()
}

fn load(common: &Common) -> Result<Loaded, Fail> {
    let app_dir = fs::canonicalize(&common.dir).map_err(|e| format!("{}: {e}", common.dir.display()))?;
    // Windows' canonical form (\\?\C:\...) is not one every tool takes.
    let app_dir = PathBuf::from(app_dir.display().to_string().trim_start_matches(r"\\?\"));
    let path = common.config.clone().unwrap_or_else(|| app_dir.join("nsh-chaos.toml"));
    let config_path = clean_path(&path);
    let text = fs::read_to_string(&path)
        .map_err(|e| format!("{}: {e} (write one with `nsh-chaos init`)", path.display()))?;
    let parsed: toml::Table = toml::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
    let value = serde_json::to_value(parsed).map_err(|e| e.to_string())?;
    let Value::Object(mut config) = value else { unreachable!() };
    let take_u64 = |config: &mut Map<String, Value>, key: &str| -> Result<Option<u64>, Fail> {
        match config.remove(key) {
            None => Ok(None),
            Some(Value::Number(n)) if n.as_u64().is_some() => Ok(n.as_u64()),
            Some(other) => Err(format!("{}: `{key}` must be a whole number, not {other}", path.display())),
        }
    };
    let seeds = take_u64(&mut config, "seeds")?;
    let seed = take_u64(&mut config, "seed")?;
    let jobs = take_u64(&mut config, "jobs")?.map(|j| j as usize);
    let script = match config.remove("script") {
        None => None,
        Some(Value::String(s)) => Some(s),
        Some(other) => return Err(format!("{}: `script` must be a path, not {other}", path.display())),
    };
    debug_assert!(CLI_KEYS.iter().all(|k| !config.contains_key(*k)));
    match config.get("entry") {
        Some(Value::String(entry)) if app_dir.join(entry).exists() => {}
        Some(Value::String(entry)) => return Err(format!("{}: entry `{entry}` does not exist in {}", path.display(), app_dir.display())),
        _ => return Err(format!("{}: `entry` (the app's entry, such as \"App.tsx\") is required", path.display())),
    }
    if let Some(script) = &script
        && !app_dir.join(script).exists()
    {
        return Err(format!("{}: script `{script}` does not exist in {}", path.display(), app_dir.display()));
    }
    Ok(Loaded { app_dir, config_path, config, script, seeds, seed, jobs })
}

fn slash(path: &str) -> String {
    path.replace('\\', "/")
}

fn strip_ts(path: &str) -> &str {
    path.strip_suffix(".tsx").or_else(|| path.strip_suffix(".ts")).unwrap_or(path)
}

// ----- runner files and nsh test -----

/// What one runner file runs: seeds, or exact scenarios.
enum Work {
    Seeds(Vec<u64>),
    Scenarios(Vec<Value>),
}

fn write_runners(loaded: &Loaded, shards: &[Work], shrink: bool, guided: bool, mutate_ratio: f64) -> Result<PathBuf, Fail> {
    let work = loaded.app_dir.join(WORK_DIR);
    let lib = work.join("lib");
    fs::create_dir_all(&lib).map_err(|e| format!("{}: {e}", lib.display()))?;
    fs::write(work.join(".gitignore"), "*\n").map_err(|e| e.to_string())?;
    for (name, source) in LIB {
        fs::write(lib.join(name), source).map_err(|e| format!("{}: {e}", lib.join(name).display()))?;
    }
    for old in fs::read_dir(&work).map_err(|e| e.to_string())?.flatten() {
        if old.file_name().to_string_lossy().starts_with("shard-") {
            let _ = fs::remove_file(old.path());
        }
    }
    let mut config = loaded.config.clone();
    let entry = config["entry"].as_str().unwrap().to_string();
    config.insert("entry".into(), Value::String(format!("../{}", slash(&entry))));
    if !shrink {
        config.insert("shrink".into(), Value::Bool(false));
    }
    let config_json = serde_json::to_string_pretty(&Value::Object(config)).unwrap();
    for (i, shard) in shards.iter().enumerate() {
        let mut src = String::from("// Generated by nsh-chaos for one run: do not edit (deleted after it unless --keep).\n");
        src.push_str("import { chaos, mergeConfig } from \"./lib/index\";\n");
        if let Some(script) = &loaded.script {
            let _ = writeln!(src, "import script from \"../{}\";", slash(strip_ts(script)));
        } else {
            src.push_str("const script = {};\n");
        }
        let _ = writeln!(src, "const config = {config_json};");
        let run = match shard {
            Work::Seeds(seeds) => if guided {
                json!({ "seeds": seeds, "report": true, "guided": true, "mutateRatio": mutate_ratio })
            } else {
                json!({ "seeds": seeds, "report": true })
            },
            Work::Scenarios(s) => json!({ "scenarios": s, "report": true, "name": "replay" }),
        };
        let _ = writeln!(src, "chaos(mergeConfig(config as any, (script ?? {{}}) as any) as any, {run});");
        fs::write(work.join(format!("shard-{i}.test.tsx")), src).map_err(|e| e.to_string())?;
    }
    Ok(work)
}

fn cleanup(work: &Path) {
    if let Ok(dir) = fs::read_dir(work) {
        for f in dir.flatten() {
            if f.file_name().to_string_lossy().starts_with("shard-") {
                let _ = fs::remove_file(f.path());
            }
        }
    }
    let _ = fs::remove_dir_all(work.join("lib"));
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for ch in chars.by_ref() {
                if ('@'..='~').contains(&ch) {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn attach_unhandled_rejections(result: &mut Value, rejections: Vec<String>) {
    if rejections.is_empty() {
        return;
    }
    let mut order: Vec<String> = Vec::new();
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for msg in rejections {
        let entry = counts.entry(msg.clone()).or_insert_with(|| {
            order.push(msg);
            0
        });
        *entry += 1;
    }
    let t = result["trace"]
        .as_array()
        .and_then(|arr| arr.last())
        .and_then(|ev| ev["t"].as_f64())
        .or_else(|| result["scenario"]["duration"].as_f64())
        .unwrap_or(0.0);

    let mut new_violations = Vec::new();
    for msg in order {
        let count = counts[&msg];
        let formatted = if count > 1 { format!("{msg} (×{count})") } else { msg };
        new_violations.push(json!({
            "oracle": "unhandled-rejection",
            "t": t,
            "message": formatted,
        }));
    }

    if let Some(arr) = result["violations"].as_array_mut() {
        arr.extend(new_violations.iter().cloned());
    } else {
        result["violations"] = Value::Array(new_violations.clone());
    }
    if let Some(trace) = result["trace"].as_array_mut() {
        let insert_at = if trace.last().is_some_and(|e| e["type"] == "end") {
            trace.len() - 1
        } else {
            trace.len()
        };
        for (offset, v) in new_violations.iter().enumerate() {
            trace.insert(
                insert_at + offset,
                json!({
                    "type": "violation",
                    "t": v["t"],
                    "oracle": v["oracle"],
                    "message": v["message"],
                }),
            );
        }
    }
    if let Some(cov) = result["coverage"].as_array_mut()
        && !cov.iter().any(|c| c.as_str() == Some("violation:unhandled-rejection"))
    {
        cov.push(Value::String("violation:unhandled-rejection".into()));
    }
    result["passed"] = Value::Bool(false);
}

#[derive(Default)]
struct RejectionTracker {
    active_seed: Option<u64>,
    current: Option<(String, usize)>,
    rejections: BTreeMap<u64, Vec<String>>,
    ended: std::collections::BTreeSet<u64>,
    pending: BTreeMap<u64, Value>,
}

impl RejectionTracker {
    fn flush_current(&mut self) {
        if let (Some(seed), Some((msg, _))) = (self.active_seed, self.current.take()) {
            self.rejections.entry(seed).or_default().push(msg);
        }
    }

    fn emit_result(&mut self, mut val: Value, capture_enabled: bool, on_result: &mut impl FnMut(Value)) {
        if capture_enabled
            && let Some(seed) = val["seed"].as_u64()
            && let Some(rejs) = self.rejections.remove(&seed)
        {
            attach_unhandled_rejections(&mut val, rejs);
        }
        on_result(val);
    }

    /// Feeds one output line from a shard. Returns `Some(Err)` only on malformed result sentinel;
    /// returns `Ok(true)` if the line was a chaos sentinel, `Ok(false)` if it was regular output.
    fn feed_line(&mut self, line: &str, capture_enabled: bool, on_result: &mut impl FnMut(Value)) -> Result<bool, String> {
        if let Some(at) = line.find(SENTINEL_RUN_START) {
            self.flush_current();
            if let Ok(v) = serde_json::from_str::<Value>(&line[at + SENTINEL_RUN_START.len()..])
                && let Some(seed) = v["seed"].as_u64()
            {
                self.active_seed = Some(seed);
                self.rejections.remove(&seed);
                self.ended.remove(&seed);
            }
            return Ok(true);
        }
        if let Some(at) = line.find(SENTINEL_RUN_END) {
            self.flush_current();
            if let Ok(v) = serde_json::from_str::<Value>(&line[at + SENTINEL_RUN_END.len()..])
                && let Some(seed) = v["seed"].as_u64()
            {
                if self.active_seed == Some(seed) {
                    self.active_seed = None;
                }
                self.ended.insert(seed);
                if let Some(pending) = self.pending.remove(&seed) {
                    self.emit_result(pending, capture_enabled, on_result);
                }
            }
            return Ok(true);
        }
        if let Some(at) = line.find(SENTINEL) {
            let v = serde_json::from_str::<Value>(&line[at + SENTINEL.len()..])
                .map_err(|e| format!("unreadable result line: {e}"))?;
            if let Some(seed) = v["seed"].as_u64()
                && self.active_seed == Some(seed)
                && !self.ended.contains(&seed)
            {
                self.pending.insert(seed, v);
            } else {
                self.emit_result(v, capture_enabled, on_result);
            }
            return Ok(true);
        }

        if self.active_seed.is_some() {
            let clean = strip_ansi(line);
            let trimmed = clean.trim_start();
            if let Some(rest) = trimmed
                .strip_prefix("error unhandled rejection:")
                .or_else(|| trimmed.strip_prefix("unhandled rejection:"))
            {
                self.flush_current();
                self.current = Some((rest.trim().to_string(), 0));
            } else if let Some((ref mut msg, ref mut frames)) = self.current {
                let is_stack_frame = (clean.starts_with(' ') || clean.starts_with('\t')) && trimmed.starts_with("at ");
                if is_stack_frame {
                    if *frames < 3 {
                        msg.push_str("\n  ");
                        msg.push_str(trimmed.trim_end());
                        *frames += 1;
                    }
                } else {
                    self.flush_current();
                }
            }
        }
        Ok(false)
    }

    fn finish(&mut self, capture_enabled: bool, on_result: &mut impl FnMut(Value)) {
        self.flush_current();
        self.active_seed = None;
        let pending = std::mem::take(&mut self.pending);
        for (_, v) in pending {
            self.emit_result(v, capture_enabled, on_result);
        }
    }
}

/// Runs each runner file in an `nsh test` process of its own, all at once, calling `on_result` for each
/// scenario's result as it comes. (`nsh test <dir>` only finds tests in an app's root, which would run the
/// app's own tests too; one process per file keeps the run to the runners.)
fn nsh_test(nsh: &Option<String>, target: Option<&str>, loaded: &Loaded, shards: usize, verbose: bool, mut on_result: impl FnMut(Value)) -> Result<(Vec<std::process::ExitStatus>, String), Fail> {
    let program = nsh.clone().unwrap_or_else(|| "nsh".into());
    let capture_rejections = loaded
        .config
        .get("oracles")
        .and_then(|o| o.get("unhandledRejections"))
        .and_then(Value::as_bool)
        != Some(false);
    let (tx, rx) = std::sync::mpsc::channel::<(usize, Option<String>)>();
    let mut children = Vec::new();
    for i in 0..shards {
        let mut cmd = Command::new(&program);
        cmd.arg("test");
        if let Some(t) = target {
            cmd.args(["--target", t]);
        }
        cmd.arg(format!("{WORK_DIR}/shard-{i}.test.tsx"));
        let mut child = cmd
            .current_dir(&loaded.app_dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("could not run `{program} test`: {e} (install NSH from https://nsh.dev, or pass --nsh)"))?;
        for stream in [Box::new(child.stdout.take().unwrap()) as Box<dyn std::io::Read + Send>, Box::new(child.stderr.take().unwrap())] {
            let tx = tx.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    let _ = tx.send((i, Some(line)));
                }
                let _ = tx.send((i, None));
            });
        }
        children.push(child);
    }
    drop(tx);
    let mut other = String::new();
    let mut trackers: Vec<RejectionTracker> = (0..shards).map(|_| RejectionTracker::default()).collect();
    for (shard, line) in rx {
        let Some(line) = line else { continue };
        match trackers[shard].feed_line(&line, capture_rejections, &mut on_result) {
            Ok(true) => {}
            Ok(false) => {
                if verbose {
                    println!("[shard {shard}] {line}");
                }
                other.push_str(&format!("[shard {shard}] {line}\n"));
            }
            Err(e) => other.push_str(&format!("[shard {shard}] {e}\n")),
        }
    }
    for tracker in &mut trackers {
        tracker.finish(capture_rejections, &mut on_result);
    }
    let mut statuses = Vec::new();
    for mut child in children {
        statuses.push(child.wait().map_err(|e| e.to_string())?);
    }
    Ok((statuses, other))
}

// ----- run -----

fn num(v: &Value, key: &str) -> f64 {
    v.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn secs(ms: f64) -> String {
    format!("{:.2}s", ms / 1000.0)
}

/// A failed result for a seed `nsh test` never reported: its process died (a crash in the engine,
/// a signal) or the seed ran out of time. The run must not pass without it.
fn no_result(seed: u64, status: &std::process::ExitStatus, output: &str, shard: usize) -> Value {
    let prefix = format!("[shard {shard}] ");
    let last = output
        .lines()
        .filter_map(|l| l.strip_prefix(&prefix))
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .last()
        .unwrap_or("");
    let how = exit_description(status);
    let mut message = format!("no result: the nsh test process running this seed {how} before reporting it");
    if !last.is_empty() {
        message.push_str(&format!("; its last output: {last}"));
    }
    json!({
        "seed": seed,
        "passed": false,
        "violations": [{ "oracle": "no-result", "t": 0, "message": message }],
        "scenario": { "seed": seed, "presets": [] },
        "metrics": {},
        "coverage": [],
        "trace": [],
    })
}

fn exit_description(status: &std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            let name = match sig {
                6 => " (SIGABRT, an abort in the engine)",
                9 => " (SIGKILL)",
                11 => " (SIGSEGV, a crash in the engine)",
                15 => " (SIGTERM)",
                _ => "",
            };
            return format!("was killed by signal {sig}{name}");
        }
    }
    match status.code() {
        Some(0) => "ended".to_string(),
        Some(code) => format!("exited with code {code}"),
        None => "ended abnormally".to_string(),
    }
}

fn check_seed_completeness(results: &[Value], first: u64, count: u64) -> (usize, usize, usize) {
    let unique_seeds: std::collections::BTreeSet<u64> = results.iter().filter_map(|r| r["seed"].as_u64()).collect();
    let expected_seeds: std::collections::BTreeSet<u64> = (first..first + count).collect();
    let missing_seeds = expected_seeds.difference(&unique_seeds).count();
    let duplicate_results = results.len().saturating_sub(unique_seeds.len());
    (unique_seeds.len(), missing_seeds, duplicate_results)
}

fn resolve_replay_config(cli_config: &Option<PathBuf>, failure: &Value) -> Option<PathBuf> {
    cli_config
        .clone()
        .or_else(|| failure["config"].as_str().map(PathBuf::from).filter(|p| p.exists()))
}

fn run(args: RunArgs) -> Result<bool, Fail> {
    let mut loaded = load(&args.common)?;
    if let Some(presets) = &args.preset {
        loaded.config.insert("presets".into(), json!(presets));
    }
    let count = args.seeds.or(loaded.seeds).unwrap_or(100).max(1);
    let first = args.seed.or(loaded.seed).unwrap_or(1);
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    // A guided run's corpus lives in one `nsh test` process, so the scenarios it draws depend on how the seeds
    // are shared out. One job unless asked for more keeps a guided run the same on every machine.
    let default_jobs = if args.guided { 1 } else { cores.min(8) };
    let requested_jobs = args.jobs.or(loaded.jobs).unwrap_or(default_jobs).clamp(1, count as usize);
    if args.guided && requested_jobs > 1 {
        eprintln!("note: --guided with {requested_jobs} jobs: each job keeps its own corpus, so the scenarios depend on the job count (rerun with the same -j, or replay from the failure files)");
    }
    let native_modules = has_native_modules(&loaded.app_dir);
    let jobs = if requested_jobs > 1 && native_modules {
        eprintln!("note: using 1 job instead of {requested_jobs} (app has native nshm modules; concurrent `nsh test` processes share .nsh/test/build/1.nshc)");
        1
    } else {
        requested_jobs
    };
    let mut shards: Vec<Vec<u64>> = vec![Vec::new(); jobs];
    for (i, seed) in (first..first + count).enumerate() {
        shards[i % jobs].push(seed);
    }
    let work = write_runners(&loaded, &shards.into_iter().map(Work::Seeds).collect::<Vec<_>>(), !args.no_shrink, args.guided, args.mutate_ratio)?;
    let out = args.out.clone().unwrap_or_else(|| work.join("report"));
    let _ = fs::remove_dir_all(out.join("failures"));
    let _ = fs::remove_dir_all(out.join("traces"));
    fs::create_dir_all(out.join("failures")).map_err(|e| format!("{}: {e}", out.display()))?;
    fs::create_dir_all(out.join("traces")).map_err(|e| e.to_string())?;

    let mode = if args.guided { " · guided" } else { "" };
    println!("nsh-chaos · {count} scenarios (seeds {first}–{}) · {jobs} jobs{mode} · {}", first + count - 1, loaded.app_dir.display());
    let started = Instant::now();
    let mut results: Vec<Value> = Vec::new();
    let mut line_len = 0;
    let (statuses, output) = nsh_test(&args.common.nsh, None, &loaded, jobs, args.common.verbose, |r| {
        if !args.common.verbose {
            print!("{}", if r["passed"].as_bool() == Some(true) { "." } else { "F" });
            line_len += 1;
            if line_len % 80 == 0 {
                println!();
            }
            use std::io::Write;
            let _ = std::io::stdout().flush();
        }
        results.push(r);
    })?;
    if !args.common.verbose && line_len > 0 {
        println!();
    }
    if !args.common.keep {
        cleanup(&work);
    }
    if results.is_empty() {
        let ok = statuses.iter().all(|s| s.success());
        return Err(format!("nsh test reported no scenario results{}:\n{}", if ok { "" } else { " and failed" }, output.trim_end()));
    }
    // A seed with no result failed: its test process died, or it never finished.
    let reported: std::collections::BTreeSet<u64> = results.iter().filter_map(|r| r["seed"].as_u64()).collect();
    let unreported: Vec<Value> = (first..first + count)
        .filter(|seed| !reported.contains(seed))
        .map(|seed| {
            let shard = ((seed - first) as usize) % jobs;
            no_result(seed, &statuses[shard], &output, shard)
        })
        .collect();
    if !unreported.is_empty() && !args.common.verbose {
        println!("{}", "F".repeat(unreported.len()));
    }
    results.extend(unreported);
    results.sort_by_key(|r| r["seed"].as_u64().unwrap_or(0));
    let wall = started.elapsed().as_secs_f64();
    let report = summarize(&loaded, &results, &out, wall)?;
    if let Some(junit) = &args.junit {
        fs::write(junit, junit_xml(&results, &out)).map_err(|e| format!("{}: {e}", junit.display()))?;
    }
    if let Some(sarif) = &args.sarif {
        let doc = sarif_report(&loaded, &results, &out);
        fs::write(sarif, serde_json::to_string_pretty(&doc).unwrap()).map_err(|e| format!("{}: {e}", sarif.display()))?;
        println!("  sarif: {}", sarif.display());
    }
    let mut regressed = false;
    if let Some(path) = &args.baseline {
        regressed = compare_baseline(path, &report["metrics"], args.baseline_tolerance)?;
    }
    if let Some(path) = &args.save_baseline {
        let baseline = json!({ "version": 1, "seeds": [first, first + count - 1], "metrics": report["metrics"] });
        fs::write(path, serde_json::to_string_pretty(&baseline).unwrap()).map_err(|e| format!("{}: {e}", path.display()))?;
        println!("  baseline saved: {}", path.display());
    }
    let (unique_count, missing_seeds, duplicate_results) = check_seed_completeness(&results, first, count);
    if missing_seeds > 0 || duplicate_results > 0 {
        println!(
            "\n  warning: seed mismatch ({unique_count} unique of {count} expected, {missing_seeds} missing, {duplicate_results} duplicate): retry with -j 1 or -v"
        );
    }
    let failed = results.iter().filter(|r| r["passed"].as_bool() != Some(true)).count();
    Ok(failed == 0 && missing_seeds == 0 && duplicate_results == 0 && results.len() == count as usize && !(regressed && args.fail_on_regression))
}

fn describe_episode(e: &Value) -> String {
    let f = &e["fault"];
    let kind = f["kind"].as_str().unwrap_or("?");
    let what = match kind {
        "status" => format!("status {}", f["status"]),
        "latency" => format!("latency {}–{} ms", f["delay"][0], f["delay"][1]),
        "error" => format!("error \"{}\"", f["message"].as_str().unwrap_or("")),
        "corrupt" => format!("corrupt {}", f["mode"].as_str().unwrap_or("partial")),
        "stream" => if f["stall"].as_bool() == Some(true) { "stream stall".into() } else { "stream".into() },
        "module" => format!("module {}.{}", f["module"].as_str().unwrap_or("?"), f["export"].as_str().unwrap_or("?")),
        "storage" => format!("storage {} ({})", f["key"].as_str().unwrap_or(e["match"].as_str().unwrap_or("*")), f["mode"].as_str().unwrap_or("corrupt-json")),
        "ws" => format!("ws {}", f["action"].as_str().unwrap_or("?")),
        k => k.to_string(),
    };
    format!("{} {what} on {} {}–{} p={}", e["source"].as_str().unwrap_or(""), e["match"].as_str().unwrap_or("*"), secs(num(e, "start")), secs(num(e, "end")), e["p"])
}

fn describe_step_with_detail(s: &Value, detail: Option<&str>) -> String {
    let step = &s["step"];
    let text = if let Some(sel) = step.get("press") {
        format!("press {}", sel.as_str().unwrap_or(""))
    } else if let Some(sel) = step.get("type") {
        format!("type {:?} into {}", step["text"].as_str().unwrap_or(""), sel.as_str().unwrap_or(""))
    } else if let Some(l) = step.get("lifecycle") {
        format!("lifecycle {}", l.as_str().unwrap_or(""))
    } else if let Some(ms) = step.get("clockSkew") {
        format!("clockSkew {}ms", ms)
    } else if let Some(ms) = step.get("sleep") {
        format!("sleep {}ms", ms)
    } else if let Some(pat) = step.get("failImages") {
        format!("failImages {}", pat.as_str().unwrap_or("*"))
    } else if let Some(pat) = step.get("failOpenUrls") {
        format!("failOpenUrls {}", pat.as_str().unwrap_or("*"))
    } else if let Some(vp) = step.get("viewport").and_then(Value::as_array) {
        format!("viewport {}×{}", vp.first().unwrap_or(&Value::Null), vp.get(1).unwrap_or(&Value::Null))
    } else if let Some(cs) = step.get("colorScheme") {
        format!("colorScheme {}", cs.as_str().unwrap_or(""))
    } else if step.get("explore").is_some() {
        match detail {
            Some(d) => format!("explore {d}"),
            None => "explore (a11y)".into(),
        }
    } else {
        step.to_string()
    };
    format!("{} {text}", secs(num(s, "t")))
}

fn describe_step(s: &Value) -> String {
    describe_step_with_detail(s, None)
}

fn minimized_summary(m: &Value) -> String {
    let scenario = &m["scenario"];
    let mut explore_details: BTreeMap<String, String> = BTreeMap::new();
    for ev in m["trace"].as_array().into_iter().flatten() {
        if ev["type"].as_str() == Some("step")
            && ev["step"].get("explore").is_some()
            && let Some(d) = ev["detail"].as_str()
        {
            explore_details.insert(ev["step"].to_string(), d.to_string());
        }
    }
    let mut parts: Vec<String> = scenario["episodes"].as_array().into_iter().flatten().map(describe_episode).collect();
    parts.extend(scenario["steps"].as_array().into_iter().flatten().map(|s| {
        let d = explore_details.get(&s["step"].to_string()).map(String::as_str);
        describe_step_with_detail(s, d)
    }));
    if parts.is_empty() {
        "no faults and no steps: it fails on a healthy network".into()
    } else {
        parts.join("; ")
    }
}

/// Computes the 4-axis Frontend Safety Scorecard (Resilience, Recovery, Detection, Isolation & Perf).
fn compute_scorecard(results: &[Value], has_telemetry: bool, recovery_skipped: bool) -> Value {
    let total = results.len();
    let pct = |ok: usize, denom: usize| -> f64 {
        if denom == 0 {
            100.0
        } else {
            ((ok as f64 / denom as f64) * 1000.0).round() / 10.0
        }
    };
    let has_any = |r: &Value, oracles: &[&str]| -> bool {
        r["violations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v["oracle"].as_str())
            .any(|o| oracles.contains(&o) || (oracles.contains(&"invariant") && o.starts_with("invariant:")))
    };
    let resilience_oracles = [
        "app-crash", "unhandled-rejection", "event-loop-stall", "blank-screen", "loading-timeout",
        "endpoint-rate", "total-rate", "retry-backoff", "max-inflight",
        "ws-reconnect-storm", "ws-reconnect-backoff", "invariant",
    ];
    let isolation_oracles = ["dependency-isolation", "render-storm", "layout-thrash"];
    let detection_oracles = [
        "telemetry-blindspot", "telemetry-storm", "telemetry-trace-gap",
        "telemetry-error-context", "telemetry-span-latency",
    ];

    let res_ok = results.iter().filter(|r| !has_any(r, &resilience_oracles)).count();
    let iso_ok = results.iter().filter(|r| !has_any(r, &isolation_oracles)).count();
    let rec_val = if recovery_skipped {
        Value::Null
    } else {
        let rec_ok = results.iter().filter(|r| !has_any(r, &["recovery"])).count();
        json!(pct(rec_ok, total))
    };
    let det_val = if !has_telemetry {
        Value::Null
    } else {
        let det_ok = results.iter().filter(|r| !has_any(r, &detection_oracles)).count();
        json!(pct(det_ok, total))
    };
    let detected_runs = results.iter().filter(|r| r["metrics"]["telemetryDetected"].as_bool() == Some(true)).count();
    let faulted_runs = results.iter().filter(|r| r["metrics"]["telemetryDetected"].is_boolean()).count();

    json!({
        "resilience": pct(res_ok, total),
        "recovery": rec_val,
        "detection": det_val,
        "isolation": pct(iso_ok, total),
        "telemetryDetectedRuns": detected_runs,
        "telemetryEvaluatedRuns": faulted_runs,
    })
}

fn summarize(loaded: &Loaded, results: &[Value], out: &Path, wall: f64) -> Result<Value, Fail> {
    let failed: Vec<&Value> = results.iter().filter(|r| r["passed"].as_bool() != Some(true)).collect();
    let passed = results.len() - failed.len();
    println!();
    if failed.is_empty() {
        println!("  PASSED  {passed} of {} scenarios · {wall:.1}s", results.len());
    } else {
        println!("  FAILED  {passed} passed · {} failed · {wall:.1}s", failed.len());
    }

    // Violations by oracle, with the first seed that shows each.
    let mut by_oracle: BTreeMap<String, (usize, u64, String)> = BTreeMap::new();
    for r in &failed {
        let mut seen = std::collections::BTreeSet::new();
        for v in r["violations"].as_array().into_iter().flatten() {
            let oracle = v["oracle"].as_str().unwrap_or("?").to_string();
            if !seen.insert(oracle.clone()) {
                continue;
            }
            let e = by_oracle.entry(oracle).or_insert((0, r["seed"].as_u64().unwrap_or(0), v["message"].as_str().unwrap_or("").to_string()));
            e.0 += 1;
        }
    }
    if !by_oracle.is_empty() {
        let width = by_oracle.keys().map(|k| k.len()).max().unwrap_or(0);
        println!();
        for (oracle, (n, seed, message)) in &by_oracle {
            println!("  {oracle:<width$} {n:>4} seed{}   e.g. seed {seed}: {message}", if *n == 1 { " " } else { "s" });
        }
    }

    let mut failures = Vec::new();
    for (shown, r) in failed.iter().enumerate() {
        let seed = r["seed"].as_u64().unwrap_or(0);
        let file = out.join("failures").join(format!("seed-{seed}.json"));
        let replay = json!({
            "version": 1,
            "app": loaded.app_dir.display().to_string(),
            "config": loaded.config_path.display().to_string(),
            // As the run had them (--preset included): some defaults depend on the presets.
            "presets": loaded.config.get("presets"),
            "seed": seed,
            "violations": r["violations"],
            "scenario": r["scenario"],
            "minimized": r.get("minimized").map(|m| &m["scenario"]),
            "reproducible": r["reproducible"],
        });
        fs::write(&file, serde_json::to_string_pretty(&replay).unwrap()).map_err(|e| e.to_string())?;
        write_trace(&out.join("traces").join(format!("seed-{seed}.jsonl")), &r["trace"])?;
        if let Some(m) = r.get("minimized") {
            write_trace(&out.join("traces").join(format!("seed-{seed}.min.jsonl")), &m["trace"])?;
        }
        if shown < 10 {
            let oracles: Vec<&str> = r["violations"].as_array().into_iter().flatten().filter_map(|v| v["oracle"].as_str()).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
            println!("\n  seed {seed}  {}", oracles.join(", "));
            if oracles == ["no-result"] {
                println!("    rerun it alone to see why: nsh-chaos run {} --seed {seed} -n 1 --no-shrink -v", loaded.app_dir.display());
                failures.push(json!({ "seed": seed, "violations": r["violations"], "file": file.display().to_string() }));
                continue;
            }
            println!("    presets: {}", r["scenario"]["presets"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", "));
            if let Some(m) = r.get("minimized") {
                let orig_dur = num(&r["scenario"], "duration");
                let min_dur = num(&m["scenario"], "duration");
                let dur_info = if min_dur > 0.0 && min_dur < orig_dur { format!(", {}", secs(min_dur)) } else { String::new() };
                println!("    minimized ({} runs{dur_info}): {}", m["runs"], minimized_summary(m));
            }
            if r["reproducible"] == Value::Bool(false) {
                println!("    NOT reproducible: a second run made other requests or broke other oracles (Math.random, crypto or real time in the app; or, under a request storm, a request recorded one tick later that fell on the other side of a fault window)");
            }
            println!("    replay: nsh-chaos replay {}", file.display());
        }
        failures.push(json!({ "seed": seed, "violations": r["violations"], "file": file.display().to_string() }));
    }
    if failed.len() > 10 {
        println!("\n  … and {} more failing seeds (see the report)", failed.len() - 10);
    }

    // Resiliency score (overall and per preset).
    let total = results.len();
    let overall_score = if total == 0 { 100.0 } else { (passed as f64 / total as f64) * 100.0 };
    let mut by_preset_counts: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for r in results {
        let ok = r["passed"].as_bool() == Some(true);
        for p in r["scenario"]["presets"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            let entry = by_preset_counts.entry(p.to_string()).or_insert((0, 0));
            if ok {
                entry.0 += 1;
            }
            entry.1 += 1;
        }
    }
    let mut by_preset_json = Map::new();
    let mut preset_parts = Vec::new();
    for (name, (p_ok, p_total)) in &by_preset_counts {
        let score = if *p_total == 0 { 100.0 } else { (*p_ok as f64 / *p_total as f64) * 100.0 };
        by_preset_json.insert(name.clone(), json!({ "passed": p_ok, "total": p_total, "score": (score * 10.0).round() / 10.0 }));
        preset_parts.push(format!("{name} {:.0}%", score));
    }
    let resiliency = json!({
        "score": (overall_score * 10.0).round() / 10.0,
        "passed": passed,
        "total": total,
        "byPreset": by_preset_json,
    });

    // Behavioral coverage aggregation across all scenarios.
    let mut cov_all = std::collections::BTreeSet::<String>::new();
    let mut corpus_contributing = 0usize;
    let mut mutated_count = 0usize;
    for r in results {
        if r["mutated"].as_bool() == Some(true) {
            mutated_count += 1;
        }
        let mut added = false;
        for f in r["coverage"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            if cov_all.insert(f.to_string()) {
                added = true;
            }
        }
        if added {
            corpus_contributing += 1;
        }
    }
    let cov_transitions = cov_all.iter().filter(|f| f.starts_with("transition:")).count();
    let cov_requests = cov_all.iter().filter(|f| f.starts_with("req:")).count();
    let cov_steps = cov_all.iter().filter(|f| f.starts_with("step:")).count();
    let cov_modules = cov_all.iter().filter(|f| f.starts_with("mod:")).count();
    let cov_ws = cov_all.iter().filter(|f| f.starts_with("ws:")).count();
    let cov_telemetry = cov_all.iter().filter(|f| f.starts_with("telemetry:")).count();
    let cov_otel = cov_all.iter().filter(|f| f.starts_with("otel:")).count();
    let coverage_json = json!({
        "uniqueFeatures": cov_all.len(),
        "transitions": cov_transitions,
        "endpointOutcomes": cov_requests,
        "steps": cov_steps,
        "modules": cov_modules,
        "ws": cov_ws,
        "telemetry": cov_telemetry,
        "otel": cov_otel,
        "corpusContributing": corpus_contributing,
        "mutatedRuns": mutated_count,
        "features": cov_all.iter().cloned().collect::<Vec<_>>(),
    });

    // Metrics over all seeds.
    let keys = ["requests", "failedRequests", "maxEndpointRate", "maxTotalRate", "maxInflight", "maxLoadingMs", "maxBlankMs", "recoveryMs", "commits", "mountItems", "layouts", "maxCommitRate", "maxLayoutRate", "wsConnects", "wsFailedConnects", "maxWsConnectRate", "wsFramesIn", "wsFramesOut", "wsDroppedFrames", "telemetryExports", "telemetrySpans", "telemetryErrorSpans", "maxTelemetrySpanMs", "unrouted"];
    let mut metrics = Map::new();
    for key in keys {
        let mut xs: Vec<f64> = results.iter().filter_map(|r| r["metrics"][key].as_f64()).collect();
        xs.sort_by(|a, b| a.partial_cmp(b).unwrap());
        if xs.is_empty() {
            continue;
        }
        let pct = |p: f64| xs[((xs.len() - 1) as f64 * p).round() as usize];
        metrics.insert(key.into(), json!({ "p50": pct(0.5), "p95": pct(0.95), "max": xs[xs.len() - 1] }));
    }
    let m = |k: &str, f: &str| metrics.get(k).map(|v| num(v, f)).unwrap_or(0.0);
    let mut skipped: BTreeMap<String, String> = BTreeMap::new();
    for r in results {
        if let Some(s) = r["skipped"].as_object() {
            for (k, v) in s {
                skipped.insert(k.clone(), v.as_str().unwrap_or("").to_string());
            }
        }
    }
    // A script may configure telemetry too, which the TOML does not show: the results say whether it ran.
    let has_telemetry = results.iter().any(|r| r["telemetry"].as_bool() == Some(true));
    let scorecard = compute_scorecard(results, has_telemetry, skipped.contains_key("recovery"));
    let fmt_axis = |v: &Value| v.as_f64().map(|n| format!("{n:.1}%")).unwrap_or_else(|| "n/a".into());
    if preset_parts.is_empty() {
        println!("\n  resiliency: {overall_score:.1}% ({passed}/{total})");
    } else {
        println!("\n  resiliency: {overall_score:.1}% ({passed}/{total}) · {}", preset_parts.join(" · "));
    }
    println!(
        "  scorecard: resilience {} · recovery {} · detection {} · isolation {}",
        fmt_axis(&scorecard["resilience"]),
        fmt_axis(&scorecard["recovery"]),
        fmt_axis(&scorecard["detection"]),
        fmt_axis(&scorecard["isolation"]),
    );
    let mut_note = if mutated_count > 0 { format!(", {mutated_count} mutated") } else { String::new() };
    let otel_note = if cov_otel > 0 { format!(" · {cov_otel} otel spans/edges") } else { String::new() };
    println!(
        "  coverage: {} unique features ({cov_transitions} transitions · {cov_requests} endpoint outcomes · {cov_steps} steps{otel_note} · corpus {corpus_contributing}{mut_note})",
        cov_all.len(),
    );
    let rec_str = if metrics.contains_key("recoveryMs") {
        format!("{}/{}", secs(m("recoveryMs", "p95")), secs(m("recoveryMs", "max")))
    } else {
        "n/a".into()
    };
    println!(
        "  metrics (p95 / max over seeds): endpoint rate {}/{} per s · in flight {}/{} · commits {}/{} per s · loading {}/{} · recovery {rec_str}",
        m("maxEndpointRate", "p95"), m("maxEndpointRate", "max"), m("maxInflight", "p95"), m("maxInflight", "max"),
        m("maxCommitRate", "p95"), m("maxCommitRate", "max"),
        secs(m("maxLoadingMs", "p95")), secs(m("maxLoadingMs", "max")),
    );
    let unrouted = m("unrouted", "max");
    if unrouted > 0.0 {
        println!("  warning: some requests matched no route and failed (up to {unrouted} per scenario): add them to `routes`");
    }
    for (oracle, why) in &skipped {
        println!("  not evaluated: {oracle} ({why})");
    }

    let report = json!({
        "version": 1,
        "tool": format!("nsh-chaos {}", env!("CARGO_PKG_VERSION")),
        "app": loaded.app_dir.display().to_string(),
        "scenarios": results.len(),
        "passed": passed,
        "failed": failed.len(),
        "wallSeconds": wall,
        "oracles": by_oracle.iter().map(|(k, (n, seed, _))| (k.clone(), json!({ "seeds": n, "example": seed }))).collect::<Map<_, _>>(),
        "resiliency": resiliency,
        "scorecard": scorecard,
        "coverage": coverage_json,
        "skipped": skipped,
        "metrics": metrics,
        "failures": failures,
        "results": results.iter().map(|r| json!({ "seed": r["seed"], "passed": r["passed"], "metrics": r["metrics"], "presets": r["scenario"]["presets"], "wallMs": r["wallMs"] })).collect::<Vec<_>>(),
    });
    let path = out.join("report.json");
    fs::write(&path, serde_json::to_string_pretty(&report).unwrap()).map_err(|e| e.to_string())?;
    println!("  report: {}", path.display());
    Ok(report)
}

fn write_trace(path: &Path, trace: &Value) -> Result<(), Fail> {
    let mut text = String::new();
    for event in trace.as_array().into_iter().flatten() {
        text.push_str(&event.to_string());
        text.push('\n');
    }
    fs::write(path, text).map_err(|e| format!("{}: {e}", path.display()))
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// How to run a failing seed's scenario again: from its failure file, which also holds a guided run's mutated
/// scenario (the seed alone would not redraw that one).
fn replay_hint(out: &Path, seed: u64) -> String {
    format!("nsh-chaos replay {}", out.join("failures").join(format!("seed-{seed}.json")).display())
}

fn junit_xml(results: &[Value], out: &Path) -> String {
    let failures = results.iter().filter(|r| r["passed"].as_bool() != Some(true)).count();
    let mut x = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    let _ = writeln!(x, "<testsuite name=\"nsh-chaos\" tests=\"{}\" failures=\"{failures}\">", results.len());
    for r in results {
        let seed = r["seed"].as_u64().unwrap_or(0);
        let time = num(r, "wallMs") / 1000.0;
        let _ = write!(x, "  <testcase classname=\"nsh-chaos\" name=\"seed {seed}\" time=\"{time:.3}\"");
        if r["passed"].as_bool() == Some(true) {
            x.push_str("/>\n");
            continue;
        }
        x.push_str(">\n");
        let violations = r["violations"].as_array().cloned().unwrap_or_default();
        let first = violations.first().map(|v| format!("{}: {}", v["oracle"].as_str().unwrap_or(""), v["message"].as_str().unwrap_or(""))).unwrap_or_default();
        let body: Vec<String> = violations.iter().map(|v| format!("{} at {}: {}", v["oracle"].as_str().unwrap_or(""), secs(num(v, "t")), v["message"].as_str().unwrap_or(""))).collect();
        let _ = writeln!(x, "    <failure message=\"{}\">{}\nreplay: {}</failure>", xml_escape(&first), xml_escape(&body.join("\n")), xml_escape(&replay_hint(out, seed)));
        x.push_str("  </testcase>\n");
    }
    x.push_str("</testsuite>\n");
    x
}

fn sarif_report(loaded: &Loaded, results: &[Value], out: &Path) -> Value {
    let entry = slash(loaded.config["entry"].as_str().unwrap_or("App.tsx"));
    let mut rules_seen = std::collections::BTreeSet::<String>::new();
    let mut sarif_results = Vec::new();
    for r in results {
        let seed = r["seed"].as_u64().unwrap_or(0);
        for v in r["violations"].as_array().into_iter().flatten() {
            let oracle = v["oracle"].as_str().unwrap_or("unknown").to_string();
            rules_seen.insert(oracle.clone());
            let msg = format!(
                "{} (seed {seed} at {})",
                v["message"].as_str().unwrap_or(""),
                secs(num(v, "t"))
            );
            sarif_results.push(json!({
                "ruleId": oracle,
                "level": "error",
                "message": { "text": msg },
                "locations": [{
                    "physicalLocation": {
                        "artifactLocation": { "uri": entry }
                    }
                }],
                "properties": {
                    "seed": seed,
                    "t": num(v, "t"),
                    "replay": replay_hint(out, seed),
                }
            }));
        }
    }
    let rules: Vec<Value> = rules_seen
        .into_iter()
        .map(|id| json!({ "id": id, "shortDescription": { "text": format!("nsh-chaos oracle: {id}") } }))
        .collect();
    json!({
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "version": "2.1.0",
        "runs": [{
            "tool": {
                "driver": {
                    "name": "nsh-chaos",
                    "version": env!("CARGO_PKG_VERSION"),
                    "informationUri": "https://github.com/JetSquirrel/nsh-chaos",
                    "rules": rules
                }
            },
            "results": sarif_results
        }]
    })
}

/// Warns about metrics that got worse than the baseline by more than `tolerance`; true when any did.
fn compare_baseline(path: &Path, metrics: &Value, tolerance: f64) -> Result<bool, Fail> {
    let text = fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let baseline: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut regressed = false;
    println!("\n  baseline {}:", path.display());
    for key in ["requests", "maxEndpointRate", "maxTotalRate", "maxInflight", "maxCommitRate", "maxLayoutRate", "maxLoadingMs", "maxTelemetrySpanMs", "recoveryMs"] {
        for stat in ["p95", "max"] {
            let (Some(before), Some(now)) = (baseline["metrics"][key][stat].as_f64(), metrics[key][stat].as_f64()) else { continue };
            // Small absolute values move by noise; compare against a floor.
            let floor = if key.ends_with("Ms") { 1000.0 } else { 2.0 };
            if now > before.max(floor) * tolerance {
                regressed = true;
                println!("    worse: {key} {stat} {before} → {now} (×{:.2})", now / before.max(1.0));
            }
        }
    }
    if !regressed {
        println!("    no metric worse than ×{tolerance}");
    }
    Ok(regressed)
}

// ----- replay -----

fn replay(args: ReplayArgs) -> Result<bool, Fail> {
    let text = fs::read_to_string(&args.file).map_err(|e| format!("{}: {e}", args.file.display()))?;
    let failure: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", args.file.display()))?;
    let app = failure["app"].as_str().ok_or("the failure file names no app")?;
    let scenario = if args.full || failure["minimized"].is_null() { &failure["scenario"] } else { &failure["minimized"] };
    let config = resolve_replay_config(&args.config, &failure);
    let common = Common { dir: PathBuf::from(app), config, nsh: args.nsh.clone(), keep: args.keep, verbose: args.verbose };
    let mut loaded = load(&common)?;
    if failure["presets"].is_array() {
        loaded.config.insert("presets".into(), failure["presets"].clone());
    }
    loaded.config.insert("traceAll".into(), Value::Bool(true));
    loaded.config.insert("checkReproducible".into(), Value::Bool(false));
    if let Some(shot) = &args.screenshot {
        loaded.config.insert("screenshot".into(), Value::String(slash(&shot.display().to_string())));
    }
    let work = write_runners(&loaded, &[Work::Scenarios(vec![scenario.clone()])], false, false, 0.7)?;
    let target_label = args.target.as_deref().map(|t| format!(" · target={t}")).unwrap_or_default();
    println!(
        "nsh-chaos replay · seed {} ({}){target_label} · {}",
        failure["seed"],
        if args.full || failure["minimized"].is_null() { "as drawn" } else { "minimized" },
        loaded.app_dir.display()
    );
    let mut result: Option<Value> = None;
    let (_, output) = nsh_test(&args.nsh, args.target.as_deref(), &loaded, 1, args.verbose, |r| result = Some(r))?;
    if !args.keep {
        cleanup(&work);
    }
    let result = result.ok_or_else(|| format!("nsh test reported no result:\n{}", output.trim_end()))?;
    print_timeline(&result["trace"], args.limit);
    let passed = result["passed"].as_bool() == Some(true);
    println!("\n  {}", if passed { "PASSED: the failure did not happen this time" } else { "FAILED again" });
    for v in result["violations"].as_array().into_iter().flatten() {
        println!("    {} at {}: {}", v["oracle"].as_str().unwrap_or(""), secs(num(v, "t")), v["message"].as_str().unwrap_or(""));
    }
    Ok(passed)
}

fn outcome(r: &Value) -> String {
    if r["hang"].as_bool() == Some(true) {
        "no answer (hang)".into()
    } else if let Some(e) = r["error"].as_str() {
        format!("error \"{e}\"")
    } else {
        format!("{}", r["status"])
    }
}

/// Prints a trace as a timeline, folding runs of the same request (same URL, outcome and cause) into one line.
fn print_timeline(trace: &Value, limit: usize) {
    let events = trace.as_array().cloned().unwrap_or_default();
    let mut lines: Vec<String> = Vec::new();
    let mut i = 0;
    while i < events.len() {
        let e = &events[i];
        let t = secs(num(e, "t"));
        match e["type"].as_str().unwrap_or("") {
            "request" => {
                let r = &e["request"];
                let key = (r["url"].clone(), outcome(r), r["cause"].clone());
                let mut j = i + 1;
                while j < events.len() && events[j]["type"] == "request" && (events[j]["request"]["url"].clone(), outcome(&events[j]["request"]), events[j]["request"]["cause"].clone()) == key {
                    j += 1;
                }
                let faults = r["faults"].as_array().map(|f| f.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(",")).unwrap_or_default();
                let faults = if faults.is_empty() { String::new() } else { format!(" [{faults}]") };
                let by = if r["cause"] == "step" { " (after a step)" } else { "" };
                if j - i > 1 {
                    lines.push(format!("{t:>8}  {} {} → {}{faults}{by} ×{} until {}", r["method"].as_str().unwrap_or(""), r["url"].as_str().unwrap_or(""), key.1, j - i, secs(num(&events[j - 1], "t"))));
                } else {
                    let took = r["end"].as_f64().map(|end| format!(" in {} ms", end - num(r, "t"))).unwrap_or_default();
                    lines.push(format!("{t:>8}  {} {} → {}{took}{faults}{by}", r["method"].as_str().unwrap_or(""), r["url"].as_str().unwrap_or(""), key.1));
                }
                i = j;
                continue;
            }
            "episode" => {
                let sign = if e["phase"] == "start" { "▶" } else { "■" };
                lines.push(format!("{t:>8}  {sign} fault #{} {} {}", e["episode"], e["source"].as_str().unwrap_or(""), e["fault"]));
            }
            "module" => {
                let outcome = match e["error"].as_str() {
                    Some(err) => format!("error \"{err}\""),
                    None => "ok".into(),
                };
                lines.push(format!("{t:>8}  ⚡ module {}.{} → {outcome}", e["module"].as_str().unwrap_or(""), e["export"].as_str().unwrap_or("")));
            }
            "ws" => {
                let ev = &e["event"];
                let kind = ev["kind"].as_str().unwrap_or("?");
                let url = ev["url"].as_str().unwrap_or("");
                let fault = ev["fault"].as_str().map(|f| format!(" [{f}]")).unwrap_or_default();
                let detail = ev["detail"].as_str().map(|d| format!(" ({d})")).unwrap_or_default();
                lines.push(format!("{t:>8}  ⇄ ws #{} {kind} {url}{fault}{detail}", ev["connId"]));
            }
            "telemetry" => {
                let rec = &e["record"];
                let fmt_name = rec["format"].as_str().unwrap_or("generic");
                let spans = rec["spans"].as_u64().unwrap_or(0);
                let errs = rec["errorSpans"].as_u64().unwrap_or(0);
                let sample = rec["errors"]
                    .as_array()
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .map(|s| format!(": {s}"))
                    .unwrap_or_default();
                let delivered = if rec["delivered"].as_bool() == Some(false) { " [collector faulted]" } else { "" };
                let detail_str = rec["spanDetails"]
                    .as_array()
                    .filter(|arr| !arr.is_empty())
                    .map(|arr| {
                        let preview: Vec<String> = arr
                            .iter()
                            .take(4)
                            .map(|sp| {
                                let name = sp["name"].as_str().unwrap_or("?");
                                let dur = sp["durationMs"].as_f64().map(|d| format!(" ({d:.0}ms)")).unwrap_or_default();
                                let tag = if sp["status"].as_str() == Some("error") { "!" } else { "" };
                                format!("{name}{tag}{dur}")
                            })
                            .collect();
                        let more = if arr.len() > 4 { format!(" +{}", arr.len() - 4) } else { String::new() };
                        let tid = arr
                            .iter()
                            .find_map(|sp| sp["traceId"].as_str())
                            .map(|id| format!(" [trace {}]", &id[..id.len().min(8)]))
                            .unwrap_or_default();
                        format!(" · {}{more}{tid}", preview.join(", "))
                    })
                    .unwrap_or_default();
                lines.push(format!("{t:>8}  📡 telemetry [{fmt_name}] {spans} spans ({errs} error{sample}){detail_str}{delivered}"));
            }
            "step" => {
                let detail = e["detail"].as_str().map(|d| format!(" ({d})")).unwrap_or_default();
                lines.push(format!("{t:>8}  ● {} → {}{detail}", describe_step(e).split_once(' ').map(|x| x.1).unwrap_or(""), e["outcome"].as_str().unwrap_or("")));
            }
            "probe" => lines.push(format!("{t:>8}  ◆ screen: {}", e["state"].as_str().unwrap_or(""))),
            "violation" => lines.push(format!("{t:>8}  ✗ {}: {}", e["oracle"].as_str().unwrap_or(""), e["message"].as_str().unwrap_or(""))),
            _ => {}
        }
        i += 1;
    }
    println!();
    for line in lines.iter().take(limit) {
        println!("{line}");
    }
    if lines.len() > limit {
        println!("   … {} more lines (--limit)", lines.len() - limit);
    }
}

// ----- init -----

fn init(dir: &Path, entry: &str) -> Result<(), Fail> {
    let path = dir.join("nsh-chaos.toml");
    if path.exists() {
        return Err(format!("{} exists already", path.display()));
    }
    let text = format!(
        r#"# nsh-chaos: deterministic simulation tests for this app. Run them with `nsh-chaos run`.
# Every key but `entry` is optional; the schema is schema/nsh-chaos.schema.json in nsh-chaos.

entry = "{entry}"
seeds = 100            # scenarios per run (seeds 1..100)
duration = "60s"       # virtual time per scenario
recovery = "20s"       # healthy time at the end, to see the app come back
# presets = ["flaky-network", "upstream-503-storm", "slow-loris", "outage", "lifecycle", "route-churn"]
# Extra presets: "corrupt-data", "stream-stall", "optional-outage", "clock-skew", "sleep-wake", "image-outage", "env-churn", "a11y-explore" (or ["*"] for all applicable)
# script = "chaos.ts"  # a module whose default export adds routes as functions, invariants, custom actions

# Where faults apply (default: every request).
# target = "https://api.example.com/*"
# Non-critical endpoints (recommendations, telemetry, ads...): their outage must not break core flows.
# optionalTargets = ["https://api.example.com/recommendations*"]

# Healthy answers, by "<METHOD> <URL>" (a bare URL is a GET, * matches anything). Requests no route
# answers fail, and the report says so.
[routes."GET https://api.example.com/*"]
status = 200
body = {{ items = [] }}

# Selectors (id:<testID>, label:..., text:...) that tell what the screen shows.
[probes]
# loading = "id:loading"
# error = "id:error"
# ready = "id:content"

# What a user does while things break.
# [[actions]]
# press = "Refresh"

[oracles]
maxEndpointRate = 10   # requests per second to one endpoint
maxTotalRate = 30
maxInflight = 8
maxLoading = "15s"     # needs probes.loading
maxBlank = "5s"
recoverWithin = "10s"  # needs probes
# backoff = {{ minStreak = 3, minGap = "200ms", growth = 1.5, cap = "5s" }}
"#
    );
    fs::write(&path, text).map_err(|e| format!("{}: {e}", path.display()))?;
    println!("wrote {}", path.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("nsh-chaos-test-{label}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn native_module_detection_distinguishes_js_and_rust_apps() {
        // Pure-JS app with only an `exports` nshm dependency (like nsh-chaos itself).
        let pure_js = temp_dir("pure-js");
        fs::write(pure_js.join("nsh.json"), r#"{"name":"app","dependencies":{"nsh-chaos":{"path":"../.."}}}"#).unwrap();
        fs::write(pure_js.join("nsh.lock"), r#"{"version":2,"packages":[{"name":"nsh-chaos","exports":{"nsh-chaos":"src/index.ts"}}]}"#).unwrap();
        assert!(!has_native_modules(&pure_js));
        let _ = fs::remove_dir_all(&pure_js);

        // App with a native Rust crate declared in `nsh.lock` (`module` field).
        let lock_native = temp_dir("lock-native");
        fs::write(lock_native.join("nsh.json"), r#"{"name":"eta"}"#).unwrap();
        fs::write(lock_native.join("nsh.lock"), r#"{"version":2,"packages":[{"name":"etavatar","module":"etavatar"}]}"#).unwrap();
        assert!(has_native_modules(&lock_native));
        let _ = fs::remove_dir_all(&lock_native);

        // App with local Rust crates declared in `nsh.json` (`rust` field).
        let json_rust = temp_dir("json-rust");
        fs::write(json_rust.join("nsh.json"), r#"{"name":"app","rust":["crates/core"]}"#).unwrap();
        assert!(has_native_modules(&json_rust));
        let _ = fs::remove_dir_all(&json_rust);

        // App with existing `.nsh/test/build` directory from a native headless runner.
        let build_dir = temp_dir("build-dir");
        fs::create_dir_all(build_dir.join(".nsh").join("test").join("build")).unwrap();
        assert!(has_native_modules(&build_dir));
        let _ = fs::remove_dir_all(&build_dir);
    }

    #[test]
    fn a_seed_with_no_result_fails_and_says_why() {
        use std::os::unix::process::ExitStatusExt;
        let output = "[shard 0] ok\n[shard 1] Assertion failed: JS_FreeRuntime\n[shard 1] \n";
        let aborted = std::process::ExitStatus::from_raw(6); // killed by SIGABRT
        let r = no_result(4, &aborted, output, 1);
        assert_eq!(r["passed"], json!(false));
        assert_eq!(r["violations"][0]["oracle"], json!("no-result"));
        let message = r["violations"][0]["message"].as_str().unwrap();
        assert!(message.contains("signal 6 (SIGABRT"), "{message}");
        assert!(message.ends_with("its last output: Assertion failed: JS_FreeRuntime"), "{message}");
        let failed = std::process::ExitStatus::from_raw(1 << 8); // exit code 1
        assert!(no_result(2, &failed, "", 0)["violations"][0]["message"].as_str().unwrap().contains("exited with code 1"));
    }

    #[test]
    fn seed_completeness_catches_duplicates_and_missing_seeds() {
        let complete = vec![json!({"seed": 1}), json!({"seed": 2}), json!({"seed": 3}), json!({"seed": 4})];
        assert_eq!(check_seed_completeness(&complete, 1, 4), (4, 0, 0));

        // Simulates two shards overwriting .nsh/test/build/1.nshc and running seeds 2 & 4 twice.
        let raced = vec![json!({"seed": 2}), json!({"seed": 2}), json!({"seed": 4}), json!({"seed": 4})];
        assert_eq!(check_seed_completeness(&raced, 1, 4), (2, 2, 2));
    }

    #[test]
    fn minimized_summary_uses_resolved_explore_selector_from_trace() {
        let with_detail = json!({
            "scenario": {
                "episodes": [],
                "steps": [{ "t": 0, "step": { "explore": 1901480353 } }]
            },
            "trace": [
                { "type": "step", "t": 0, "step": { "explore": 1901480353 }, "outcome": "failed", "detail": "role:button[待处理]" }
            ]
        });
        assert_eq!(minimized_summary(&with_detail), "0.00s explore role:button[待处理]");

        let without_detail = json!({
            "scenario": {
                "episodes": [],
                "steps": [{ "t": 500, "step": { "explore": 42 } }]
            },
            "trace": []
        });
        assert_eq!(minimized_summary(&without_detail), "0.50s explore (a11y)");
    }

    #[test]
    fn replay_config_resolution_and_cli_parsing() {
        let dir = temp_dir("replay-cfg");
        let saved = dir.join("custom.toml");
        fs::write(&saved, "entry = \"App.tsx\"\n").unwrap();

        let failure = json!({ "config": saved.display().to_string() });
        assert_eq!(resolve_replay_config(&None, &failure), Some(saved.clone()));

        let override_cfg = dir.join("override.toml");
        assert_eq!(resolve_replay_config(&Some(override_cfg.clone()), &failure), Some(override_cfg.clone()));

        let missing = json!({ "config": dir.join("gone.toml").display().to_string() });
        assert_eq!(resolve_replay_config(&None, &missing), None);

        let parsed = Cli::try_parse_from(["nsh-chaos", "replay", "seed-20.json", "--config", "custom.toml"]).unwrap();
        match parsed.command {
            Cmd::Replay(r) => {
                assert_eq!(r.file, PathBuf::from("seed-20.json"));
                assert_eq!(r.config, Some(PathBuf::from("custom.toml")));
            }
            _ => panic!("expected Replay command"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scorecard_computes_four_axes_accurately() {
        let results = vec![
            json!({ "passed": true, "violations": [], "metrics": { "telemetryDetected": true } }),
            json!({ "passed": false, "violations": [{ "oracle": "telemetry-blindspot" }], "metrics": { "telemetryDetected": false } }),
            json!({ "passed": false, "violations": [{ "oracle": "dependency-isolation" }], "metrics": { "telemetryDetected": true } }),
            json!({ "passed": false, "violations": [{ "oracle": "app-crash" }, { "oracle": "recovery" }], "metrics": {} }),
        ];
        let sc = compute_scorecard(&results, true, false);
        assert_eq!(sc["resilience"], json!(75.0));
        assert_eq!(sc["recovery"], json!(75.0));
        assert_eq!(sc["detection"], json!(75.0));
        assert_eq!(sc["isolation"], json!(75.0));
        assert_eq!(sc["telemetryDetectedRuns"], json!(2));
        assert_eq!(sc["telemetryEvaluatedRuns"], json!(3));

        let no_tel = compute_scorecard(&results, false, true);
        assert_eq!(no_tel["detection"], Value::Null);
        assert_eq!(no_tel["recovery"], Value::Null);
    }

    #[test]
    fn rejection_tracker_attributes_primary_run_only_and_deduplicates() {
        let mut tracker = RejectionTracker::default();
        let mut emitted: Vec<Value> = Vec::new();
        let lines = [
            // Noise before run-start must be ignored.
            "error unhandled rejection: stale error",
            r#"@@nsh-chaos run-start {"seed":14}"#,
            "\x1b[31merror\x1b[0m unhandled rejection: TypeError: cannot read property 'slack' of undefined",
            "          at load (hub.ts:408:17)",
            "          at <anonymous> (native)",
            "error unhandled rejection: TypeError: cannot read property 'slack' of undefined",
            "          at load (hub.ts:408:17)",
            "          at <anonymous> (native)",
            r#"@@nsh-chaos run-end {"seed":14}"#,
            // Rejections during shrink / repro after run-end must NOT be double-counted.
            "error unhandled rejection: shrink re-run rejection",
            r#"@@nsh-chaos result {"seed":14,"passed":true,"violations":[],"scenario":{"duration":10000},"trace":[{"type":"end","t":10000}],"coverage":[]}"#,
        ];
        for line in lines {
            tracker.feed_line(line, true, &mut |v| emitted.push(v)).unwrap();
        }
        tracker.finish(true, &mut |v| emitted.push(v));

        assert_eq!(emitted.len(), 1);
        let r = &emitted[0];
        assert_eq!(r["passed"], json!(false));
        let violations = r["violations"].as_array().unwrap();
        assert_eq!(violations.len(), 1);
        assert_eq!(violations[0]["oracle"], json!("unhandled-rejection"));
        let msg = violations[0]["message"].as_str().unwrap();
        assert!(msg.contains("cannot read property 'slack' of undefined"));
        assert!(msg.contains("at load (hub.ts:408:17)"));
        assert!(msg.ends_with("(×2)"));
        // Violation must also be inserted into trace before the trailing `end` event.
        let trace = r["trace"].as_array().unwrap();
        assert_eq!(trace.len(), 2);
        assert_eq!(trace[0]["type"], json!("violation"));
        assert_eq!(trace[1]["type"], json!("end"));
        // Scorecard must penalize resilience on unhandled-rejection.
        let sc = compute_scorecard(&emitted, false, true);
        assert_eq!(sc["resilience"], json!(0.0));
    }

    #[test]
    fn rejection_tracker_respects_opt_out() {
        let mut tracker = RejectionTracker::default();
        let mut emitted: Vec<Value> = Vec::new();
        for line in [
            r#"@@nsh-chaos run-start {"seed":1}"#,
            "error unhandled rejection: boom",
            r#"@@nsh-chaos run-end {"seed":1}"#,
            r#"@@nsh-chaos result {"seed":1,"passed":true,"violations":[],"scenario":{"duration":5000}}"#,
        ] {
            tracker.feed_line(line, false, &mut |v| emitted.push(v)).unwrap();
        }
        tracker.finish(false, &mut |v| emitted.push(v));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0]["passed"], json!(true));
        assert!(emitted[0]["violations"].as_array().unwrap().is_empty());
    }
}
