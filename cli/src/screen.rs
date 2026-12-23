//! What a built app shows, read from outside through the macOS Accessibility API. Read-only: nothing is pressed,
//! focused or typed. NSH gives a view's `testID` as its `AXIdentifier`, so probes name the same ids as in
//! `nsh-chaos.toml`.
//!
//! Only states and ids are kept. The app's texts are looked at to match a probe or tell a blank screen, and
//! dropped: they may be private.

use serde_json::{Value, json};
use std::collections::BTreeMap;

use crate::secs;

/// How often the screen is read (ms).
pub const INTERVAL: u64 = 1_000;
/// Readings further apart than this (ms) are not joined: nobody saw what the screen showed in between.
const GAP: u64 = 5_000;

/// A probe, in the form of an `nsh/test` selector.
#[derive(Clone, Debug, PartialEq)]
pub enum Selector {
    Id(String),
    Label(String),
    Text(String),
    /// A bare string: an id, a label or a text.
    Any(String),
}

pub fn parse_selector(s: &str) -> Result<Selector, String> {
    let (make, rest): (fn(String) -> Selector, &str) = if let Some(r) = s.strip_prefix("id:") {
        (Selector::Id, r)
    } else if let Some(r) = s.strip_prefix("label:") {
        (Selector::Label, r)
    } else if let Some(r) = s.strip_prefix("text:") {
        (Selector::Text, r)
    } else {
        (Selector::Any, s)
    };
    if rest.trim().is_empty() { Err("empty selector (use id:<testID>, label:<label> or text:<text>)".into()) } else { Ok(make(rest.to_string())) }
}

/// A view inside one of the app's windows. The window's own frame and buttons are left out.
#[derive(Clone, Debug, Default)]
pub struct Node {
    pub id: String,
    pub label: String,
    pub text: String,
    pub busy: bool,
}

impl Selector {
    fn matches(&self, n: &Node) -> bool {
        match self {
            Selector::Id(s) => n.id == *s,
            Selector::Label(s) => n.label == *s,
            Selector::Text(s) => n.text == *s,
            Selector::Any(s) => n.id == *s || n.label == *s || n.text == *s,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Probes {
    pub loading: Option<Selector>,
    pub error: Option<Selector>,
    pub ready: Option<Selector>,
}

impl Probes {
    pub fn any(&self) -> bool {
        self.loading.is_some() || self.error.is_some() || self.ready.is_some()
    }
}

/// One reading of the screen that was complete.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shot {
    pub t: u64,
    /// Whether the app had a window open (not minimized).
    pub window: bool,
    pub loading: bool,
    pub error: bool,
    pub ready: bool,
    pub busy: bool,
    pub blank: bool,
}

impl Shot {
    /// The same order as `probe` in src/run.ts.
    pub fn state(&self) -> &'static str {
        match self {
            s if !s.window => "no window",
            s if s.error => "error",
            s if s.loading => "loading",
            s if s.ready => "ready",
            s if s.blank => "blank",
            _ => "other",
        }
    }
}

#[derive(Default)]
pub struct Screen {
    /// Why the screen could not be read at all (no permission, not macOS).
    pub unavailable: Option<String>,
    pub shots: Vec<Shot>,
    /// Readings the app did not answer in time, or whose tree was too big to finish. They say nothing.
    pub missed: usize,
    /// Readings made while the Mac was locked: macOS hides every app's windows then.
    pub locked: usize,
    /// testIDs seen: first and last time.
    pub ids: BTreeMap<String, (u64, u64)>,
}

impl Screen {
    /// `nodes` is None when the app has no window open.
    pub fn record(&mut self, t: u64, nodes: Option<&[Node]>, probes: &Probes) {
        let list = nodes.unwrap_or_default();
        let shows = |s: &Option<Selector>| s.as_ref().is_some_and(|s| list.iter().any(|n| s.matches(n)));
        let busy = list.iter().any(|n| n.busy);
        self.shots.push(Shot {
            t,
            window: nodes.is_some(),
            loading: if probes.loading.is_some() { shows(&probes.loading) } else { busy },
            error: shows(&probes.error),
            ready: shows(&probes.ready),
            busy,
            blank: nodes.is_some() && list.iter().all(|n| n.text.trim().is_empty() && n.label.trim().is_empty()),
        });
        for n in list.iter().filter(|n| !n.id.is_empty()) {
            self.ids.entry(n.id.clone()).or_insert((t, t)).1 = t;
        }
    }

    /// The readings where the state changed.
    pub fn changes(&self) -> Vec<(u64, &'static str)> {
        let mut out: Vec<(u64, &'static str)> = Vec::new();
        for s in &self.shots {
            if out.last().is_none_or(|l| l.1 != s.state()) {
                out.push((s.t, s.state()));
            }
        }
        out
    }
}

pub struct ScreenLimits {
    /// All in ms; 0 turns the oracle off.
    pub max_loading: u64,
    pub max_blank: u64,
    pub recover_within: u64,
}

#[derive(Default)]
pub struct Verdict {
    pub violations: Vec<Value>,
    /// Oracles this run could not judge, and why.
    pub skipped: BTreeMap<&'static str, String>,
    pub max_loading: u64,
    pub max_blank: u64,
    pub recovery: Option<u64>,
}

/// The longest stretch of readings in a row where `on` holds, and the first to last longer than `limit`:
/// (longest, (its start, how long it lasted in all)). It is timed from reading to reading, so it is never
/// longer than what the screen showed. A long gap between readings ends a stretch.
fn stretch(shots: &[Shot], limit: u64, on: impl Fn(&Shot) -> bool) -> (u64, Option<(u64, u64)>) {
    // Switching desktops hides a window for a moment: that is a gap, not the end of what it showed.
    let shots: Vec<&Shot> = shots.iter().filter(|s| s.window).collect();
    let (mut longest, mut hit) = (0, None);
    let mut i = 0;
    while i < shots.len() {
        if !on(shots[i]) {
            i += 1;
            continue;
        }
        let start = shots[i].t;
        while i + 1 < shots.len() && on(shots[i + 1]) && shots[i + 1].t - shots[i].t <= GAP {
            i += 1;
        }
        let len = shots[i].t - start;
        longest = longest.max(len);
        if len > limit && hit.is_none() {
            hit = Some((start, len));
        }
        i += 1;
    }
    (longest, hit)
}

/// `calm` is when the last fault stopped affecting connections.
pub fn check_screen(limits: &ScreenLimits, probes: &Probes, screen: &Screen, calm: u64) -> Verdict {
    let mut v = Verdict::default();
    let violation = |oracle: &str, t: u64, message: String| json!({ "oracle": oracle, "t": t, "message": message });
    let shots = &screen.shots;
    let unreadable = screen.unavailable.clone().or_else(|| match shots {
        s if s.is_empty() && screen.locked > 0 => Some("the Mac was locked: macOS hides windows then; unlock it and keep it awake".to_string()),
        s if s.is_empty() => Some("the app never answered a reading of its screen".to_string()),
        s if s.iter().all(|s| !s.window) => Some("the app showed no window".to_string()),
        _ => None,
    });

    let (longest, hit) = stretch(shots, limits.max_loading, |s| s.loading);
    v.max_loading = longest;
    if limits.max_loading > 0 {
        if let Some(why) = &unreadable {
            v.skipped.insert("loading-timeout", why.clone());
        } else if probes.loading.is_none() && !shots.iter().any(|s| s.busy) {
            v.skipped.insert("loading-timeout", "no --loading, and no view reported it was busy".into());
        } else if let Some((since, len)) = hit {
            let via = if probes.loading.is_some() { "" } else { " (a view reported it was busy)" };
            v.violations.push(violation(
                "loading-timeout",
                since + limits.max_loading,
                format!("loading shown for {} without a break{via} (limit {}), since {}", secs(len as f64), secs(limits.max_loading as f64), secs(since as f64)),
            ));
        }
    }

    let (longest, hit) = stretch(shots, limits.max_blank, |s| s.blank);
    v.max_blank = longest;
    if limits.max_blank > 0 {
        if let Some(why) = &unreadable {
            v.skipped.insert("blank-screen", why.clone());
        } else if let Some((since, len)) = hit {
            v.violations.push(violation(
                "blank-screen",
                since + limits.max_blank,
                format!("a window with no text for {} (limit {}), since {}", secs(len as f64), secs(limits.max_blank as f64), secs(since as f64)),
            ));
        }
    }

    if limits.recover_within > 0 {
        if let Some(why) = &unreadable {
            v.skipped.insert("recovery", why.clone());
        } else if !probes.any() {
            v.skipped.insert("recovery", "no --ready, --loading or --error to tell the app is back".into());
        } else {
            let back = |s: &&Shot| s.window && !s.error && if probes.ready.is_some() { s.ready } else { !s.loading && !s.blank };
            let after = || shots.iter().filter(|s| s.t >= calm && s.window);
            let first_back = after().find(back).map(|s| s.t);
            v.recovery = first_back.map(|t| t - calm);
            // A reading past the limit that still did not show the app back. Being back between two readings
            // gets the benefit of the doubt.
            let late = after().take_while(|s| !back(s)).filter(|s| s.t > calm + limits.recover_within).last();
            match (late, first_back) {
                (Some(_), Some(t)) => v.violations.push(violation(
                    "recovery",
                    calm + limits.recover_within,
                    format!("back only {} after the faults stopped (limit {})", secs((t - calm) as f64), secs(limits.recover_within as f64)),
                )),
                (Some(last), None) => {
                    let never = if probes.ready.is_some() && !shots.iter().any(|s| s.ready) { "; --ready was never shown in this run" } else { "" };
                    v.violations.push(violation(
                        "recovery",
                        calm + limits.recover_within,
                        format!(
                            "not back {} after the faults stopped at {} (limit {}); last state: {}{never}",
                            secs((last.t - calm) as f64),
                            secs(calm as f64),
                            secs(limits.recover_within as f64),
                            last.state()
                        ),
                    ))
                }
                (None, Some(_)) => {}
                (None, None) if after().next().is_none() => {
                    v.skipped.insert("recovery", "no reading of the app's window after the faults stopped".into());
                }
                (None, None) => {
                    v.skipped.insert("recovery", "the run ended before --recover-within had passed without faults".into());
                }
            }
        }
    }
    v
}

pub enum Reading {
    Nodes(Vec<Node>),
    NoWindow,
    /// The Mac is locked.
    Locked,
    /// No answer in time, or a tree too big to read whole.
    Missed,
}

#[cfg(not(target_os = "macos"))]
pub fn unavailable() -> Option<String> {
    Some("the screen can only be read on macOS".into())
}

#[cfg(not(target_os = "macos"))]
pub fn read(_pid: u32) -> Reading {
    Reading::Missed
}

#[cfg(target_os = "macos")]
pub use mac::{read, unavailable};

#[cfg(target_os = "macos")]
mod mac {
    use super::{Node, Reading};
    use std::ffi::{c_char, c_void};
    use std::ptr;
    use std::time::{Duration, Instant};

    type Ref = *const c_void;
    const UTF8: u32 = 0x0800_0100;
    const CANNOT_COMPLETE: i32 = -25204;
    const NO_VALUE: i32 = -25212;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> u8;
        fn AXUIElementCreateApplication(pid: i32) -> Ref;
        fn AXUIElementSetMessagingTimeout(element: Ref, seconds: f32) -> i32;
        fn AXUIElementCopyAttributeValue(element: Ref, attribute: Ref, value: *mut Ref) -> i32;
        fn AXUIElementCopyMultipleAttributeValues(element: Ref, attributes: Ref, options: u32, values: *mut Ref) -> i32;
        fn AXUIElementGetTypeID() -> usize;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFTypeArrayCallBacks: c_void;
        fn CFRelease(r: Ref);
        fn CFEqual(a: Ref, b: Ref) -> u8;
        fn CFRetain(r: Ref) -> Ref;
        fn CFGetTypeID(r: Ref) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFArrayGetTypeID() -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFBooleanGetValue(r: Ref) -> u8;
        fn CFStringCreateWithBytes(alloc: Ref, bytes: *const u8, len: isize, encoding: u32, external: u8) -> Ref;
        fn CFStringGetLength(r: Ref) -> isize;
        fn CFStringGetMaximumSizeForEncoding(len: isize, encoding: u32) -> isize;
        fn CFStringGetCString(r: Ref, buf: *mut c_char, size: isize, encoding: u32) -> u8;
        fn CFArrayCreate(alloc: Ref, values: *const Ref, n: isize, callbacks: *const c_void) -> Ref;
        fn CFArrayGetCount(r: Ref) -> isize;
        fn CFArrayGetValueAtIndex(r: Ref, i: isize) -> Ref;
    }

    /// An owned, non-null Core Foundation reference.
    struct Cf(Ref);

    impl Drop for Cf {
        fn drop(&mut self) {
            unsafe { CFRelease(self.0) }
        }
    }

    impl Cf {
        fn owned(r: Ref) -> Option<Cf> {
            (!r.is_null()).then_some(Cf(r))
        }
        fn string(s: &str) -> Option<Cf> {
            Cf::owned(unsafe { CFStringCreateWithBytes(ptr::null(), s.as_ptr(), s.len() as isize, UTF8, 0) })
        }
        fn is(&self, type_id: usize) -> bool {
            unsafe { CFGetTypeID(self.0) == type_id }
        }
        /// The items of an array; none for anything else (a missing attribute comes back as an error value).
        fn items(&self) -> Vec<Cf> {
            unsafe {
                if !self.is(CFArrayGetTypeID()) {
                    return Vec::new();
                }
                (0..CFArrayGetCount(self.0)).filter_map(|i| Some(CFArrayGetValueAtIndex(self.0, i)).filter(|r| !r.is_null()).map(|r| Cf(CFRetain(r)))).collect()
            }
        }
        fn text(&self) -> String {
            unsafe {
                if !self.is(CFStringGetTypeID()) {
                    return String::new();
                }
                let size = CFStringGetMaximumSizeForEncoding(CFStringGetLength(self.0), UTF8) + 1;
                let mut buf = vec![0u8; size as usize];
                if CFStringGetCString(self.0, buf.as_mut_ptr().cast(), size, UTF8) == 0 {
                    return String::new();
                }
                buf.truncate(buf.iter().position(|b| *b == 0).unwrap_or(0));
                String::from_utf8(buf).unwrap_or_default()
            }
        }
        fn truth(&self) -> bool {
            unsafe { self.is(CFBooleanGetTypeID()) && CFBooleanGetValue(self.0) != 0 }
        }
    }

    pub fn unavailable() -> Option<String> {
        (unsafe { AXIsProcessTrusted() } == 0)
            .then(|| "no permission to read the screen: allow your terminal in System Settings → Privacy & Security → Accessibility".into())
    }

    const ATTRS: [&str; 9] = ["AXRole", "AXSubrole", "AXIdentifier", "AXTitle", "AXDescription", "AXValue", "AXElementBusy", "AXMinimized", "AXChildren"];

    pub fn read(pid: u32) -> Reading {
        walk(pid).unwrap_or(Reading::Missed)
    }

    fn walk(pid: u32) -> Option<Reading> {
        let deadline = Instant::now() + Duration::from_secs(3);
        let app = Cf::owned(unsafe { AXUIElementCreateApplication(pid as i32) })?;
        unsafe { AXUIElementSetMessagingTimeout(app.0, 1.0) };
        let name = Cf::string("AXWindows")?;
        let mut value: Ref = ptr::null();
        match unsafe { AXUIElementCopyAttributeValue(app.0, name.0, &mut value) } {
            0 => {}
            NO_VALUE => return Some(Reading::NoWindow),
            _ => return None,
        }
        let windows = Cf::owned(value)?.items();
        // On a locked Mac the app itself stands in for each of its windows.
        if windows.iter().any(|w| unsafe { CFEqual(w.0, app.0) } != 0) {
            return Some(Reading::Locked);
        }
        let names: Vec<Cf> = ATTRS.iter().map(|a| Cf::string(a)).collect::<Option<_>>()?;
        let raw: Vec<Ref> = names.iter().map(|n| n.0).collect();
        let attrs = Cf::owned(unsafe { CFArrayCreate(ptr::null(), raw.as_ptr(), raw.len() as isize, &raw const kCFTypeArrayCallBacks) })?;

        let mut nodes = Vec::new();
        let mut open = false;
        let mut left = 5_000;
        // With each view, the title of the window it sits directly in, if it does.
        let mut stack: Vec<(Cf, bool, Option<String>)> = windows.into_iter().map(|w| (w, true, None)).collect();
        while let Some((element, is_window, window_title)) = stack.pop() {
            if left == 0 || Instant::now() > deadline {
                return None;
            }
            left -= 1;
            if !element.is(unsafe { AXUIElementGetTypeID() }) {
                continue;
            }
            unsafe { AXUIElementSetMessagingTimeout(element.0, 1.0) };
            let mut value: Ref = ptr::null();
            match unsafe { AXUIElementCopyMultipleAttributeValues(element.0, attrs.0, 0, &mut value) } {
                0 => {}
                CANNOT_COMPLETE => return None,
                // The view went away while the tree was being read.
                _ => continue,
            }
            let got = Cf::owned(value)?.items();
            let [role, subrole, id, title, description, value, busy, minimized, children] = got.as_slice() else { continue };
            let mut own_title = None;
            if is_window {
                if minimized.truth() {
                    continue;
                }
                open = true;
                own_title = Some(title.text());
            } else {
                if matches!(subrole.text().as_str(), "AXCloseButton" | "AXMinimizeButton" | "AXZoomButton" | "AXFullScreenButton") {
                    continue;
                }
                let (title, value) = (title.text(), value.text());
                let text = if value.is_empty() { title } else { value };
                let id = id.text();
                // The title bar's text is the window's, not something the app shows.
                if id.is_empty() && window_title.is_some_and(|w| w == text) && role.text() == "AXStaticText" {
                    continue;
                }
                nodes.push(Node { id, label: description.text(), text, busy: busy.truth() });
            }
            stack.extend(children.items().into_iter().map(|c| (c, false, own_title.clone())));
        }
        Some(if open { Reading::Nodes(nodes) } else { Reading::NoWindow })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: ScreenLimits = ScreenLimits { max_loading: 15_000, max_blank: 5_000, recover_within: 10_000 };

    fn probes() -> Probes {
        Probes { loading: Some(Selector::Id("loading".into())), error: Some(Selector::Id("error".into())), ready: Some(Selector::Id("feed".into())) }
    }

    fn view(id: &str, text: &str) -> Node {
        Node { id: id.into(), text: text.into(), ..Default::default() }
    }

    /// One reading a second; `at` gives the id shown at each (`""`: an empty window).
    fn screen(p: &Probes, seconds: u64, at: impl Fn(u64) -> &'static str) -> Screen {
        let mut s = Screen::default();
        for t in 0..seconds {
            let nodes = match at(t) {
                "" => vec![Node::default()],
                id => vec![view(id, "text")],
            };
            s.record(t * 1000, Some(&nodes), p);
        }
        s
    }

    fn oracles(v: &Verdict) -> Vec<&str> {
        v.violations.iter().map(|v| v["oracle"].as_str().unwrap()).collect()
    }

    #[test]
    fn selectors_parse_and_match() {
        let n = Node { id: "send".into(), label: "Send".into(), text: "Go".into(), busy: false };
        for (s, hit) in [("id:send", true), ("label:Send", true), ("text:Go", true), ("Go", true), ("send", true), ("id:Send", false), ("text:G", false)] {
            assert_eq!(parse_selector(s).unwrap().matches(&n), hit, "{s}");
        }
        assert!(parse_selector("id:").is_err());
    }

    #[test]
    fn an_app_that_loads_and_recovers_passes() {
        let p = probes();
        let s = screen(&p, 60, |t| if t < 3 || (20..30).contains(&t) { "loading" } else if t < 47 && t >= 30 { "error" } else { "feed" });
        let v = check_screen(&LIMITS, &p, &s, 45_000);
        assert!(v.violations.is_empty() && v.skipped.is_empty(), "{:?} {:?}", v.violations, v.skipped);
        assert_eq!((v.recovery, v.max_loading), (Some(2_000), 9_000));
        assert_eq!(s.changes().iter().map(|c| c.1).collect::<Vec<_>>(), ["loading", "ready", "loading", "error", "ready"]);
    }

    #[test]
    fn endless_loading_breaks_loading_timeout_and_recovery() {
        let p = probes();
        let v = check_screen(&LIMITS, &p, &screen(&p, 60, |t| if t < 5 { "feed" } else { "loading" }), 45_000);
        assert_eq!(oracles(&v), ["loading-timeout", "recovery"]);
        assert_eq!(v.violations[0]["t"], 20_000);
    }

    #[test]
    fn a_late_recovery_fails_and_one_between_readings_does_not() {
        let p = probes();
        let back_at = |s: u64| check_screen(&LIMITS, &p, &screen(&p, 60, |t| if t < s { "error" } else { "feed" }), 45_000);
        assert_eq!(oracles(&back_at(58)), ["recovery"]);
        // Not back at the limit, back at the next reading: it may have been in time.
        assert!(back_at(56).violations.is_empty());
    }

    #[test]
    fn too_short_a_calm_is_not_evaluated() {
        let p = probes();
        let v = check_screen(&LIMITS, &p, &screen(&p, 50, |_| "error"), 45_000);
        assert!(v.violations.is_empty() && v.skipped.contains_key("recovery"));
    }

    #[test]
    fn a_blank_window_fails_and_a_closed_one_does_not() {
        let p = Probes::default();
        let v = check_screen(&LIMITS, &p, &screen(&p, 20, |t| if t < 8 { "" } else { "x" }), 10_000);
        assert_eq!(oracles(&v), ["blank-screen"]);
        // No probes: the other two say so.
        assert_eq!(v.skipped.keys().copied().collect::<Vec<_>>(), ["loading-timeout", "recovery"]);

        let mut s = screen(&p, 3, |_| "x");
        (3..20).for_each(|t| s.record(t * 1000, None, &p));
        assert!(check_screen(&LIMITS, &p, &s, 10_000).violations.is_empty());
        assert_eq!(s.changes().last(), Some(&(3_000, "no window")));
    }

    #[test]
    fn an_unreadable_screen_never_passes_silently() {
        let p = probes();
        let denied = Screen { unavailable: Some("no permission".into()), ..Default::default() };
        for s in [denied, Screen { locked: 60, ..Default::default() }, Screen { missed: 60, ..Default::default() }] {
            let v = check_screen(&LIMITS, &p, &s, 45_000);
            assert!(v.violations.is_empty());
            assert_eq!(v.skipped.len(), 3);
        }
    }

    #[test]
    fn a_long_gap_between_readings_is_not_counted_as_shown() {
        let p = probes();
        let mut s = Screen::default();
        for t in (0..10).chain(30..40) {
            s.record(t * 1000, Some(&[view("loading", "wait")]), &p);
        }
        let v = check_screen(&LIMITS, &p, &s, 45_000);
        assert!(v.violations.is_empty(), "{:?}", v.violations);
        assert_eq!(v.max_loading, 9_000);
        assert!(v.skipped["recovery"].starts_with("no reading"));
    }

    #[test]
    fn a_window_hidden_for_a_moment_does_not_end_a_stretch() {
        let p = probes();
        let mut s = Screen::default();
        for t in 0..20 {
            let nodes = [view("loading", "wait")];
            s.record(t * 1000, (t != 10).then_some(&nodes[..]), &p);
        }
        assert!(oracles(&check_screen(&LIMITS, &p, &s, 45_000)).contains(&"loading-timeout"));
    }

    #[test]
    fn a_busy_view_counts_as_loading_without_a_probe() {
        let p = Probes::default();
        let mut s = Screen::default();
        (0..20).for_each(|t| s.record(t * 1000, Some(&[Node { busy: true, ..view("x", "wait") }]), &p));
        assert_eq!(oracles(&check_screen(&LIMITS, &p, &s, 10_000)), ["loading-timeout"]);
    }
}
