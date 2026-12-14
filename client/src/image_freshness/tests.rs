use super::*;
use crate::{
    config::{self, CONFIG_FILE, ConfigState, FileConfig, Sampling},
    image_reference::ImageRef,
    policy::{self, EntryPoint, Flags},
};
use registry::{Challenge, Method, Request, Response, parse_challenge};
use serde_json::json;
use std::{collections::VecDeque, fs, sync::Mutex};

fn digest(character: char) -> String {
    format!("sha256:{}", character.to_string().repeat(64))
}

fn reference(text: &str) -> ImageRef {
    ImageRef::parse(text).unwrap()
}

struct Script {
    answers: Mutex<VecDeque<Option<Response>>>,
    seen: Mutex<Vec<Request>>,
}

impl Script {
    fn new(answers: Vec<Option<Response>>) -> Self {
        Self {
            answers: Mutex::new(answers.into()),
            seen: Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<Request> {
        self.seen.lock().unwrap().clone()
    }
}

impl Transport for Script {
    fn send(&self, request: &Request) -> Option<Response> {
        self.seen.lock().unwrap().push(request.clone());
        self.answers.lock().unwrap().pop_front().flatten()
    }
}

fn status(status: u16) -> Option<Response> {
    Some(Response {
        status,
        ..Response::default()
    })
}

fn manifest(digest: &str) -> Option<Response> {
    Some(Response {
        status: 200,
        headers: [("docker-content-digest".to_owned(), digest.to_owned())].into(),
        body: Vec::new(),
    })
}

fn challenge(header: &str) -> Option<Response> {
    Some(Response {
        status: 401,
        headers: [("www-authenticate".to_owned(), header.to_owned())].into(),
        body: Vec::new(),
    })
}

fn token(body: &str) -> Option<Response> {
    Some(Response {
        status: 200,
        headers: Default::default(),
        body: body.as_bytes().to_vec(),
    })
}

const HUB_CHALLENGE: &str = r#"Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull""#;

#[test]
fn a_bearer_challenge_is_parsed_with_quoted_commas() {
    let parsed = parse_challenge(HUB_CHALLENGE).unwrap();
    assert_eq!(parsed.realm, "https://auth.docker.io/token");
    assert_eq!(parsed.service.as_deref(), Some("registry.docker.io"));
    assert_eq!(
        parsed.scope.as_deref(),
        Some("repository:library/nginx:pull")
    );

    let multiple = parse_challenge(
        r#"Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:a/b:pull,push""#,
    )
    .unwrap();
    assert_eq!(multiple.scope.as_deref(), Some("repository:a/b:pull,push"));
}

#[test]
fn other_authentication_schemes_and_broken_challenges_are_not_bearer_challenges() {
    assert_eq!(parse_challenge(r#"Basic realm="registry""#), None);
    assert_eq!(parse_challenge("Bearer service=\"x\""), None);
    assert_eq!(parse_challenge("Bearer realm"), None);
    assert_eq!(parse_challenge(""), None);
}

#[test]
fn an_open_registry_answers_with_the_manifest_digest() {
    let script = Script::new(vec![manifest(&digest('a'))]);
    let found = manifest_digest(&script, &reference("ghcr.io/acme/api:v3"));
    assert_eq!(found, Ok(digest('a')));
    let requests = script.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, Method::Head);
    assert_eq!(requests[0].url, "https://ghcr.io/v2/acme/api/manifests/v3");
    assert!(
        requests[0]
            .accept
            .unwrap()
            .contains("manifest.list.v2+json")
    );
    assert_eq!(requests[0].bearer, None);
}

#[test]
fn docker_hub_uses_its_api_host_and_the_official_namespace() {
    let script = Script::new(vec![manifest(&digest('b'))]);
    manifest_digest(&script, &reference("nginx")).unwrap();
    assert_eq!(
        script.requests()[0].url,
        "https://registry-1.docker.io/v2/library/nginx/manifests/latest"
    );
}

#[test]
fn an_anonymous_token_is_fetched_when_the_registry_asks_for_one() {
    let script = Script::new(vec![
        challenge(HUB_CHALLENGE),
        token(r#"{"token":"abc"}"#),
        manifest(&digest('c')),
    ]);
    assert_eq!(
        manifest_digest(&script, &reference("nginx")),
        Ok(digest('c'))
    );
    let requests = script.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[1].method, Method::Get);
    assert!(requests[1].url.starts_with("https://auth.docker.io/token?"));
    assert!(requests[1].url.contains("service=registry.docker.io"));
    assert!(
        requests[1]
            .url
            .contains("scope=repository%3Alibrary%2Fnginx%3Apull")
    );
    assert_eq!(requests[1].bearer, None);
    assert_eq!(requests[2].bearer.as_deref(), Some("abc"));
}

#[test]
fn the_scope_defaults_to_pull_of_the_repository() {
    let script = Script::new(vec![
        challenge(r#"Bearer realm="https://auth.example.com/token",service="reg""#),
        token(r#"{"access_token":"t"}"#),
        manifest(&digest('d')),
    ]);
    manifest_digest(&script, &reference("registry.example.com/team/app:1")).unwrap();
    assert!(
        script.requests()[1]
            .url
            .contains("scope=repository%3Ateam%2Fapp%3Apull")
    );
}

#[test]
fn an_unreachable_registry_is_unknown_not_current() {
    let script = Script::new(vec![None]);
    assert_eq!(
        manifest_digest(&script, &reference("nginx")),
        Err(Reason::RegistryUnreachable)
    );
    let broken_token = Script::new(vec![challenge(HUB_CHALLENGE), None]);
    assert_eq!(
        manifest_digest(&broken_token, &reference("nginx")),
        Err(Reason::RegistryUnreachable)
    );
    let server_error = Script::new(vec![status(503)]);
    assert_eq!(
        manifest_digest(&server_error, &reference("nginx")),
        Err(Reason::RegistryUnreachable)
    );
}

#[test]
fn refusals_missing_tags_and_rate_limits_have_their_own_reasons() {
    let cases = [
        (vec![status(403)], Reason::AuthRequired),
        (vec![status(404)], Reason::NotFound),
        (vec![status(429)], Reason::RateLimited),
        (vec![status(307)], Reason::UnexpectedResponse),
        (vec![challenge(r#"Basic realm="x""#)], Reason::AuthRequired),
        (
            vec![challenge(HUB_CHALLENGE), status(401)],
            Reason::AuthRequired,
        ),
        (
            vec![challenge(HUB_CHALLENGE), token(r#"{"unexpected":true}"#)],
            Reason::AuthRequired,
        ),
        (
            vec![challenge(HUB_CHALLENGE), token("not json")],
            Reason::UnexpectedResponse,
        ),
        (
            vec![
                challenge(HUB_CHALLENGE),
                token(r#"{"token":"t"}"#),
                status(401),
            ],
            Reason::AuthRequired,
        ),
    ];
    for (answers, expected) in cases {
        let script = Script::new(answers);
        assert_eq!(
            manifest_digest(&script, &reference("nginx")),
            Err(expected),
            "{expected:?}"
        );
    }
}

#[test]
fn a_success_without_a_valid_digest_header_is_not_trusted() {
    let missing = Script::new(vec![status(200)]);
    assert_eq!(
        manifest_digest(&missing, &reference("nginx")),
        Err(Reason::UnexpectedResponse)
    );
    let malformed = Script::new(vec![manifest("sha256:short")]);
    assert_eq!(
        manifest_digest(&malformed, &reference("nginx")),
        Err(Reason::UnexpectedResponse)
    );
}

#[test]
fn internal_hosts_are_never_contacted() {
    for text in [
        "192.168.1.5:5000/app:1",
        "localhost:5000/app:1",
        "[::1]:5000/app:1",
    ] {
        let script = Script::new(vec![manifest(&digest('a'))]);
        assert_eq!(
            manifest_digest(&script, &reference(text)),
            Err(Reason::UnsupportedRegistry),
            "{text}"
        );
        assert!(script.requests().is_empty(), "{text}");
    }
}

#[test]
fn a_token_service_must_be_a_secure_named_host() {
    for realm in [
        "http://auth.example.com/token",
        "https://169.254.169.254/token",
        "https://localhost/token",
    ] {
        let script = Script::new(vec![challenge(&format!(r#"Bearer realm="{realm}""#))]);
        assert_eq!(
            manifest_digest(&script, &reference("registry.example.com/a:1")),
            Err(Reason::UnsupportedRegistry),
            "{realm}"
        );
        assert_eq!(script.requests().len(), 1, "{realm}");
    }
}

#[test]
fn a_reference_without_a_tag_cannot_be_looked_up() {
    let pinned = reference(&format!("acme/api@{}", digest('a')));
    let script = Script::new(vec![]);
    assert_eq!(
        manifest_digest(&script, &pinned),
        Err(Reason::UnexpectedResponse)
    );
}

fn running(text: &str, digest: Option<String>) -> Running {
    Running {
        reference: reference(text),
        digest,
    }
}

#[test]
fn the_digest_a_tag_was_pulled_as_is_found_through_the_image_documents() {
    let containers = vec![
        json!({"State": {"Running": true}, "Config": {"Image": "nginx:1.27"}, "Image": "sha256:img1"}),
        json!({"State": {"Running": false}, "Config": {"Image": "redis"}, "Image": "sha256:img2"}),
        json!({"State": {"Running": true}, "Config": {"Image": "local/app"}, "Image": "sha256:img3"}),
    ];
    let images = vec![
        json!({"Id": "sha256:img1", "RepoDigests": [
            format!("other/thing@{}", digest('0')),
            format!("nginx@{}", digest('a'))
        ]}),
        json!({"Id": "sha256:img3", "RepoDigests": []}),
    ];
    assert_eq!(
        candidates::docker_image_ids(&containers),
        vec!["sha256:img1".to_owned(), "sha256:img3".to_owned()]
    );
    let found = candidates::from_docker(&containers, &images);
    assert_eq!(found.len(), 2);
    assert_eq!(found[0].digest, Some(digest('a')));
    assert_eq!(found[1].digest, None);
}

#[test]
fn pods_report_the_digest_of_their_running_containers_only() {
    let pods = vec![
        json!({
            "status": {"phase": "Running", "containerStatuses": [
                {"name": "app", "state": {"running": {}}, "image": "docker.io/acme/api:2",
                 "imageID": format!("docker.io/acme/api@{}", digest('b'))},
                {"name": "stopped", "state": {"waiting": {}}, "image": "acme/x:1",
                 "imageID": format!("docker.io/acme/x@{}", digest('c'))},
                {"name": "foreign", "state": {"running": {}}, "image": "acme/y:1",
                 "imageID": format!("docker.io/other/y@{}", digest('d'))}
            ]},
            "spec": {"containers": [
                {"name": "app", "image": "acme/api:2"},
                {"name": "foreign", "image": "acme/y:1"}
            ]}
        }),
        json!({"status": {"phase": "Pending"}}),
    ];
    let found = candidates::from_pods(&pods);
    assert_eq!(found.len(), 2);
    assert_eq!(found[0].digest, Some(digest('b')));
    assert_eq!(found[1].digest, None);
}

#[test]
fn running_containers_group_by_tag_and_pinned_references_are_skipped() {
    let grouped = candidates::group([
        running("nginx:1.27", Some(digest('a'))),
        running("docker.io/library/nginx:1.27", Some(digest('b'))),
        running("redis", None),
        running(&format!("acme/api@{}", digest('c')), Some(digest('c'))),
    ]);
    assert_eq!(grouped.len(), 2);
    let nginx = &grouped[0];
    assert_eq!(nginx.workloads, 2);
    assert_eq!(nginx.running_digests.len(), 2);
    assert!(grouped[1].running_digests.is_empty());
}

#[test]
fn freshness_compares_every_running_digest_with_the_registry() {
    let running = |digests: &[char]| digests.iter().map(|c| digest(*c)).collect::<BTreeSet<_>>();
    let registry = Ok(digest('a'));
    assert_eq!(
        classify(&running(&['a']), &registry),
        (Freshness::Current, None)
    );
    assert_eq!(
        classify(&running(&['b']), &registry),
        (Freshness::Outdated, None)
    );
    assert_eq!(
        classify(&running(&['a', 'b']), &registry),
        (Freshness::Outdated, None)
    );
    assert_eq!(
        classify(&running(&[]), &registry),
        (Freshness::Unknown, Some(Reason::NoRunningDigest))
    );
    assert_eq!(
        classify(&running(&['a']), &Err(Reason::RegistryUnreachable)),
        (Freshness::Unknown, Some(Reason::RegistryUnreachable))
    );
}

fn entry(lookup: Result<String, Reason>, checked: Instant) -> Entry {
    Entry {
        lookup,
        checked,
        checked_at: OffsetDateTime::UNIX_EPOCH,
    }
}

#[test]
fn answers_are_reused_until_the_interval_and_failures_are_retried_sooner() {
    let mut cache = Cache::default();
    let start = Instant::now();
    let interval = Duration::from_secs(6 * 3600);
    assert!(cache.due("a", start, interval));
    cache.store("a".into(), entry(Ok(digest('a')), start));
    cache.store("b".into(), entry(Err(Reason::RegistryUnreachable), start));
    let later = start + Duration::from_secs(31 * 60);
    assert!(!cache.due("a", later, interval));
    assert!(cache.due("b", later, interval));
    assert!(cache.due("a", start + interval, interval));
    let keep: BTreeSet<String> = ["a".to_owned()].into();
    cache.retain(&keep);
    assert!(cache.get("b").is_none());
    cache.clear();
    assert!(cache.get("a").is_none());
}

fn candidate(text: &str, running: &[char]) -> Candidate {
    Candidate {
        reference: reference(text),
        running_digests: running.iter().map(|c| digest(*c)).collect(),
        workloads: 1,
    }
}

#[test]
fn a_collection_asks_each_registry_once_and_a_second_one_uses_the_cache() {
    let mut cache = Cache::default();
    let candidates = vec![candidate("nginx", &['a'])];
    let script = Script::new(vec![manifest(&digest('a'))]);
    let interval = Duration::from_secs(3600);
    refresh(&mut cache, &candidates, &script, interval, Instant::now());
    refresh(&mut cache, &candidates, &script, interval, Instant::now());
    assert_eq!(script.requests().len(), 1);
    let report = report(&cache, &candidates, interval, true);
    assert_eq!(report.images[0].state, Freshness::Current);
    assert_eq!(report.images[0].registry_digest, Some(digest('a')));
    assert!(report.images[0].checked_at.is_some());
}

#[test]
fn the_number_of_lookups_per_collection_is_bounded() {
    let mut cache = Cache::default();
    let candidates: Vec<Candidate> = (0..MAX_LOOKUPS_PER_COLLECTION + 5)
        .map(|index| candidate(&format!("acme/app{index}:1"), &['a']))
        .collect();
    let answers = (0..candidates.len())
        .map(|_| manifest(&digest('a')))
        .collect();
    let script = Script::new(answers);
    refresh(
        &mut cache,
        &candidates,
        &script,
        Duration::from_secs(3600),
        Instant::now(),
    );
    assert_eq!(script.requests().len(), MAX_LOOKUPS_PER_COLLECTION);
    let report = report(&cache, &candidates, Duration::from_secs(3600), true);
    let unchecked = report
        .images
        .iter()
        .filter(|image| image.reason == Some(Reason::NotChecked))
        .count();
    assert_eq!(unchecked, 5);
}

#[test]
fn an_outdated_and_an_unreachable_image_are_reported_apart() {
    let mut cache = Cache::default();
    let candidates = vec![
        candidate("acme/old:1", &['b']),
        candidate("acme/offline:1", &['a']),
    ];
    let script = Script::new(vec![manifest(&digest('a')), None]);
    refresh(
        &mut cache,
        &candidates,
        &script,
        Duration::from_secs(3600),
        Instant::now(),
    );
    let report = report(&cache, &candidates, Duration::from_secs(3600), true);
    let by_reference = |name: &str| {
        report
            .images
            .iter()
            .find(|image| image.reference.contains(name))
            .unwrap()
    };
    assert_eq!(by_reference("old").state, Freshness::Outdated);
    assert_eq!(by_reference("offline").state, Freshness::Unknown);
    assert_eq!(
        by_reference("offline").reason,
        Some(Reason::RegistryUnreachable)
    );
    assert_eq!(by_reference("offline").registry_digest, None);
}

#[test]
fn the_report_is_incomplete_when_a_source_failed_or_the_list_was_cut() {
    let cache = Cache::default();
    assert!(!report(&cache, &[], Duration::from_secs(3600), false).complete);
    let many: Vec<Candidate> = (0..MAX_IMAGES + 1)
        .map(|index| candidate(&format!("acme/app{index}:1"), &[]))
        .collect();
    let cut = report(&cache, &many, Duration::from_secs(3600), true);
    assert_eq!(cut.images.len(), MAX_IMAGES);
    assert!(!cut.complete);
}

#[test]
fn the_registry_check_is_off_by_default_and_read_from_its_table() {
    let ConfigState::Loaded(empty) = config::parse("read_only = false\n") else {
        panic!("a configuration without the table is valid");
    };
    assert_eq!(empty.registry_check, None);
    assert!(!Sampling::default().registry_check.enabled);

    let ConfigState::Loaded(file) =
        config::parse("[registry_check]\nenabled = true\ninterval_secs = 7200\n")
    else {
        panic!("the table must parse");
    };
    let sampling = Sampling::resolve(&ConfigState::Loaded(file), &Ok(FileConfig::default()));
    assert!(sampling.registry_check.enabled);
    assert_eq!(
        sampling.registry_check.interval(),
        Duration::from_secs(7200)
    );

    let ConfigState::Loaded(partial) = config::parse("[registry_check]\nenabled = true\n") else {
        panic!("a partial table must parse");
    };
    assert_eq!(
        partial.registry_check.unwrap().interval_secs,
        DEFAULT_INTERVAL_SECS
    );
}

#[test]
fn unknown_keys_of_the_table_and_extreme_intervals_are_handled() {
    assert!(matches!(
        config::parse("[registry_check]\nenabled = true\nregistry = \"x\"\n"),
        ConfigState::Invalid(_)
    ));
    let eager = RegistryCheck {
        enabled: true,
        interval_secs: 1,
    };
    assert_eq!(eager.interval(), MIN_INTERVAL);
    let lazy = RegistryCheck {
        enabled: true,
        interval_secs: u64::MAX,
    };
    assert_eq!(lazy.interval(), MAX_INTERVAL);
}

#[test]
fn a_disabled_check_reports_only_that_and_never_touches_the_network() {
    let (_dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let script = Script::new(vec![]);
    let mut provider = ImageFreshness::with_transport(policy, Box::new(script));
    let context = Context {
        interval: Duration::from_secs(300),
    };
    let section = provider.collect(&context).unwrap();
    assert_eq!(section["enabled"], false);
    assert_eq!(section["images"], json!([]));
    assert_eq!(section["complete"], true);
    assert_eq!(provider.name(), "imageFreshness");
    assert_eq!(provider.tier(), Tier::Slow);
    assert!(matches!(provider.delivery(), Delivery::OnChange { .. }));
}

#[test]
fn enabling_the_check_in_the_file_reaches_the_provider() {
    let (dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
    fs::write(
        dir.path().join(CONFIG_FILE),
        "[registry_check]\nenabled = true\ninterval_secs = 3600\n",
    )
    .unwrap();
    policy.fresh();
    assert!(policy.sampling().registry_check.enabled);
}

#[test]
fn a_challenge_value_without_a_service_still_builds_a_token_request() {
    let parsed = Challenge {
        realm: "https://auth.example.com/token".into(),
        service: None,
        scope: None,
    };
    assert_eq!(
        parse_challenge(r#"Bearer realm="https://auth.example.com/token""#),
        Some(parsed)
    );
}
