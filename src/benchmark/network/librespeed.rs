//! The public server list of LibreSpeed: its fetch, the reading of its entries and the choice of the nearest servers.
//!
//! The list is a JSON array of `{name, server, dlURL, ulURL, pingURL, sponsorName}`. `server` may start with `//` and may
//! or may not end with `/`, and the three paths are relative to it. An entry that does not fit is skipped, never the
//! whole list. An entry counts only when its server is https and its address passes the policy of `endpoint`.

use super::{
    endpoint::Origin,
    http::{self, Payload},
    server::{Paths, Plan, refused},
};
use rustls::RootCertStore;
use serde_json::Value;
use std::{
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use url::Url;

/// The most bytes of the list that are read. A list is a few tens of kilobytes.
pub(crate) const MAX_LIST_BYTES: usize = 256 * 1024;
/// The most servers of the list that are used. The rest of the list is not read.
pub(crate) const MAX_SERVERS: usize = 40;
/// The most characters of a public name that are kept.
const MAX_NAME_CHARS: usize = 120;
/// The size query of every download request, in megabytes.
const DOWNLOAD_SIZE_QUERY: &str = "ckSize=100";
/// The pings each server answers while the nearest one is chosen.
const PROBE_PINGS: usize = 2;
/// The stack of a probe thread. A probe needs little stack.
const PROBE_STACK_BYTES: usize = 512 * 1024;
const MAX_PING_BODY_BYTES: usize = 64 * 1024;

/// One entry of the list that passed the checks of this agent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Listed {
    pub origin: Origin,
    pub server_name: Option<String>,
    pub paths: Paths,
}

/// A server that answered the probe, with the lowest of its probe round trips.
pub(crate) struct Ranked {
    pub plan: Plan,
    pub round_trip_ms: f64,
}

/// Reads the list at `list_url` and returns its usable entries, in the order of the list.
pub(crate) fn fetch(
    list_url: &str,
    roots: &RootCertStore,
    abort: http::Abort<'_>,
) -> Result<Vec<Listed>, String> {
    let url =
        Url::parse(list_url).map_err(|_| String::from("The server list address is not a URL"))?;
    let origin = origin_of(&url, !cfg!(test))?;
    let path = path_and_query(&url);
    // The list is fetched with the ping path of its own origin; the other paths are not used.
    let plan = Plan::new(
        &origin,
        None,
        Paths {
            ping: path.clone(),
            download: String::new(),
            upload: String::new(),
        },
        roots,
    )?;
    let mut connection = plan.connect(abort).map_err(|error| error.to_string())?;
    let head = connection
        .request("GET", &path, &[], Payload::Empty, abort)
        .map_err(|error| error.to_string())?;
    if !(200..300).contains(&head.status) {
        return Err(refused(&head));
    }
    let mut body = Vec::new();
    let mut chunk = [0_u8; 8 * 1024];
    loop {
        let read = connection
            .read_body(&mut chunk, abort)
            .map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
        if body.len() > MAX_LIST_BYTES {
            return Err(String::from("The server list is larger than 256 KiB"));
        }
    }
    parse(&String::from_utf8_lossy(&body), !cfg!(test))
}

/// The usable entries of a list. An entry that does not fit is skipped, and at most [`MAX_SERVERS`] are kept.
pub(crate) fn parse(text: &str, require_https: bool) -> Result<Vec<Listed>, String> {
    let value: Value = serde_json::from_str(text)
        .map_err(|_| String::from("The server list is not valid JSON"))?;
    let Value::Array(entries) = value else {
        return Err(String::from("The server list is not a list of servers"));
    };
    Ok(entries
        .iter()
        .filter_map(|entry| listed(entry, require_https))
        .take(MAX_SERVERS)
        .collect())
}

fn listed(entry: &Value, require_https: bool) -> Option<Listed> {
    let fields = entry.as_object()?;
    let field = |key: &str| fields.get(key).and_then(Value::as_str);
    let base = server_base(field("server")?, require_https)?;
    let origin = origin_of(&base, require_https).ok()?;
    let ping = relative(&base, field("pingURL")?)?;
    let download = with_size(&relative(&base, field("dlURL")?)?);
    let upload = relative(&base, field("ulURL")?)?;
    Some(Listed {
        origin,
        server_name: display_name(
            field("name").unwrap_or(""),
            field("sponsorName").unwrap_or(""),
        ),
        paths: Paths {
            ping,
            download,
            upload,
        },
    })
}

/// The base of a server: its absolute URL with a trailing slash, so the relative paths join onto it.
fn server_base(text: &str, require_https: bool) -> Option<Url> {
    let text = text.trim();
    let absolute = if text.starts_with("//") {
        format!("https:{text}")
    } else {
        text.to_owned()
    };
    let mut url = Url::parse(&absolute).ok()?;
    if url.query().is_some() {
        return None;
    }
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    origin_of(&url, require_https).ok()?;
    Some(url)
}

/// The origin of an absolute URL. Credentials and fragments are refused, and so is plain http when https is required.
pub(super) fn origin_of(url: &Url, require_https: bool) -> Result<Origin, String> {
    let https = match url.scheme() {
        "https" => true,
        "http" => false,
        _ => return Err(String::from("The server must use http or https")),
    };
    if require_https && !https {
        return Err(String::from("The server must use https"));
    }
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(String::from(
            "The server address must not carry a credential",
        ));
    }
    let host = url
        .host_str()
        .map(|host| host.trim_matches(|c| c == '[' || c == ']'))
        .filter(|host| !host.is_empty())
        .ok_or_else(|| String::from("The server has no host name"))?
        .to_owned();
    let port = url
        .port_or_known_default()
        .ok_or_else(|| String::from("The server has no port"))?;
    Ok(Origin { https, host, port })
}

/// A path of a list entry, resolved against the base of its server. It must stay on that origin: an absolute URL, a
/// protocol-relative address and a parent segment are refused.
fn relative(base: &Url, path: &str) -> Option<String> {
    let path = path.trim();
    if path.is_empty()
        || path.starts_with("//")
        || path.contains(['\\', '#'])
        || path.chars().any(char::is_control)
    {
        return None;
    }
    if Url::parse(path).is_ok() {
        return None;
    }
    let route = path.split('?').next().unwrap_or_default();
    if route.split('/').any(is_parent_segment) {
        return None;
    }
    let joined = base.join(path).ok()?;
    if joined.origin() != base.origin() {
        return None;
    }
    Some(path_and_query(&joined))
}

fn is_parent_segment(segment: &str) -> bool {
    segment.to_ascii_lowercase().replace("%2e", ".") == ".."
}

/// The download path with the size query. A path that already has a query keeps it.
fn with_size(path: &str) -> String {
    let separator = if path.contains('?') { '&' } else { '?' };
    format!("{path}{separator}{DOWNLOAD_SIZE_QUERY}")
}

fn path_and_query(url: &Url) -> String {
    match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_owned(),
    }
}

/// The public name of a server: its name and its sponsor, without control characters and at most 120 characters.
fn display_name(name: &str, sponsor: &str) -> Option<String> {
    let name = clean(name);
    let sponsor = clean(sponsor);
    let text = match (name.is_empty(), sponsor.is_empty()) {
        (true, true) => return None,
        (false, true) => name,
        // Most names of the public list already end with the operator.
        (false, false) if name.to_lowercase().contains(&sponsor.to_lowercase()) => name,
        (true, false) => sponsor,
        (false, false) => format!("{name} ({sponsor})"),
    };
    Some(clean(&text)).filter(|text| !text.is_empty())
}

fn clean(text: &str) -> String {
    text.chars()
        .filter(|character| !character.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_NAME_CHARS)
        .collect()
}

/// Probes the servers at the same time, each in its own thread, for at most `window`. Every server answers two pings,
/// and its figure is the lower one. The result is the servers that answered, nearest first. A server that is not
/// answering in time is left out, and so is one whose address the policy refuses.
pub(crate) fn rank(
    listed: &[Listed],
    roots: &RootCertStore,
    abort: http::Abort<'_>,
    window: Duration,
) -> Vec<Ranked> {
    let deadline = Instant::now() + window;
    let probe_abort = move || abort() || Instant::now() >= deadline;
    let (sender, receiver) = mpsc::channel::<Ranked>();
    let mut ranked = thread::scope(|scope| {
        for server in listed {
            let sender = sender.clone();
            let probe_abort = &probe_abort;
            // A probe thread that cannot start is simply one server that does not answer.
            let _ = thread::Builder::new()
                .stack_size(PROBE_STACK_BYTES)
                .spawn_scoped(scope, move || {
                    if let Some(found) = probe(server, roots, probe_abort, deadline) {
                        let _ = sender.send(found);
                    }
                });
        }
        drop(sender);
        let mut found = Vec::new();
        while let Ok(item) =
            receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            found.push(item);
        }
        found
    });
    ranked.sort_by(|left, right| left.round_trip_ms.total_cmp(&right.round_trip_ms));
    ranked
}

fn probe(
    server: &Listed,
    roots: &RootCertStore,
    abort: http::Abort<'_>,
    deadline: Instant,
) -> Option<Ranked> {
    let plan = Plan::new(
        &server.origin,
        server.server_name.clone(),
        server.paths.clone(),
        roots,
    )
    .ok()?;
    let timeout = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(1));
    let mut connection = plan.connect_within(abort, timeout).ok()?;
    let mut best: Option<f64> = None;
    for _ in 0..PROBE_PINGS {
        let started = Instant::now();
        let head = connection
            .request("GET", plan.ping_path(), &[], Payload::Empty, abort)
            .ok()?;
        if !(200..300).contains(&head.status) {
            return None;
        }
        connection.drain(MAX_PING_BODY_BYTES, abort).ok()?;
        let round_trip = started.elapsed().as_secs_f64() * 1000.0;
        best = Some(best.map_or(round_trip, |value| value.min(round_trip)));
    }
    Some(Ranked {
        round_trip_ms: best?,
        plan,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_operator_that_the_name_already_states_is_not_repeated() {
        let name = |name: &str, sponsor: &str| display_name(name, sponsor).unwrap();
        assert_eq!(
            name("Springfield (Example Net)", "example net"),
            "Springfield (Example Net)"
        );
        assert_eq!(
            name("Springfield", "Example Net"),
            "Springfield (Example Net)"
        );
    }

    fn list(entries: &str) -> String {
        format!("[{entries}]")
    }

    fn entry(server: &str, name: &str, sponsor: &str) -> String {
        format!(
            r#"{{"name":"{name}","server":"{server}","dlURL":"garbage.php","ulURL":"empty.php","pingURL":"empty.php","sponsorName":"{sponsor}"}}"#
        )
    }

    #[test]
    fn a_valid_list_keeps_its_good_entries_and_skips_the_bad_ones() {
        let text = list(&format!(
            "{},{},{},{}",
            entry("https://one.example.test/", "One", "Sponsor"),
            r#"{"name":"no server fields"}"#,
            "42",
            entry("https://two.example.test", "Two", "")
        ));
        let parsed = parse(&text, true).unwrap();
        let names: Vec<_> = parsed
            .iter()
            .map(|listed| listed.server_name.clone().unwrap_or_default())
            .collect();
        assert_eq!(names, ["One (Sponsor)", "Two"]);
    }

    #[test]
    fn the_server_forms_of_the_list_become_https_origins_with_relative_paths() {
        let text = list(&format!(
            "{},{}",
            entry("//protocol.example.test/speed", "Relative", ""),
            entry("https://slash.example.test/a/b/", "Slash", "")
        ));
        let parsed = parse(&text, true).unwrap();
        assert_eq!(parsed[0].origin.host, "protocol.example.test");
        assert!(parsed[0].origin.https);
        assert_eq!(parsed[0].origin.port, 443);
        assert_eq!(parsed[0].paths.ping, "/speed/empty.php");
        assert_eq!(parsed[0].paths.download, "/speed/garbage.php?ckSize=100");
        assert_eq!(parsed[1].paths.upload, "/a/b/empty.php");
    }

    #[test]
    fn a_path_that_leaves_the_origin_is_refused() {
        for bad in [
            r#""dlURL":"https://other.example.test/garbage.php""#,
            r#""dlURL":"//other.example.test/garbage.php""#,
            r#""dlURL":"../garbage.php""#,
            r#""dlURL":"a/%2e%2e/../garbage.php""#,
            r#""dlURL":"a/%2E%2E/garbage.php""#,
            r#""dlURL":"c:garbage.php""#,
            r#""dlURL":"back\\slash.php""#,
        ] {
            let text = list(&format!(
                r#"{{"name":"Bad","server":"https://bad.example.test/","ulURL":"empty.php","pingURL":"empty.php",{bad}}}"#
            ));
            assert!(
                parse(&text, true).unwrap().is_empty(),
                "{bad} must be refused"
            );
        }
    }

    #[test]
    fn plain_http_is_refused_when_https_is_required() {
        let text = list(&entry("http://plain.example.test/", "Plain", ""));
        assert!(parse(&text, true).unwrap().is_empty());
        assert_eq!(parse(&text, false).unwrap().len(), 1);
    }

    #[test]
    fn names_lose_control_characters_and_are_trimmed_to_120_characters() {
        let long = "n".repeat(300);
        let text = list(&entry(
            "https://names.example.test/",
            &format!("  Tab\\tName {long}  "),
            "Spon\\u0007sor",
        ));
        let name = parse(&text, true).unwrap()[0].server_name.clone().unwrap();
        assert!(name.chars().count() <= 120, "{}", name.chars().count());
        assert!(!name.chars().any(char::is_control));
        assert!(name.starts_with("Tab"));
    }

    #[test]
    fn at_most_forty_servers_are_used() {
        let entries: Vec<String> = (0..50)
            .map(|index| entry(&format!("https://s{index}.example.test/"), "S", ""))
            .collect();
        let parsed = parse(&list(&entries.join(",")), true).unwrap();
        assert_eq!(parsed.len(), MAX_SERVERS);
        assert_eq!(parsed[0].origin.host, "s0.example.test");
    }

    #[test]
    fn a_list_that_is_not_an_array_is_refused() {
        assert!(parse("{\"servers\":[]}", true).is_err());
        assert!(parse("not json", true).is_err());
    }

    #[test]
    fn the_size_query_joins_an_existing_query_with_an_ampersand() {
        assert_eq!(with_size("/garbage.php"), "/garbage.php?ckSize=100");
        assert_eq!(with_size("/dl.php?x=1"), "/dl.php?x=1&ckSize=100");
    }
}
