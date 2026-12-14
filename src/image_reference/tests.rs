use super::*;

fn parse(text: &str) -> ImageRef {
    ImageRef::parse(text).unwrap_or_else(|| panic!("{text} must parse"))
}

fn digest(character: char) -> String {
    format!("sha256:{}", character.to_string().repeat(64))
}

#[test]
fn official_docker_hub_images_get_their_registry_and_namespace() {
    let reference = parse("nginx");
    assert_eq!(reference.canonical(), "docker.io/library/nginx:latest");
    assert_eq!(reference.api_host(), "registry-1.docker.io");
    assert_eq!(
        parse("nginx:1.27").canonical(),
        "docker.io/library/nginx:1.27"
    );
}

#[test]
fn user_repositories_and_hub_aliases_normalize_to_one_form() {
    for text in [
        "acme/api:2",
        "docker.io/acme/api:2",
        "index.docker.io/acme/api:2",
        "registry-1.docker.io/acme/api:2",
    ] {
        assert_eq!(parse(text).canonical(), "docker.io/acme/api:2", "{text}");
    }
}

#[test]
fn other_registries_keep_their_host_and_port() {
    let reference = parse("ghcr.io/acme/api:v3");
    assert_eq!(reference.registry(), "ghcr.io");
    assert_eq!(reference.repository(), "acme/api");
    assert_eq!(reference.api_host(), "ghcr.io");
    let local = parse("localhost:5000/team/app");
    assert_eq!(local.registry(), "localhost:5000");
    assert_eq!(local.canonical(), "localhost:5000/team/app:latest");
    assert_eq!(
        parse("registry.example.com:8443/a/b:1").registry(),
        "registry.example.com:8443"
    );
}

#[test]
fn a_pinned_reference_has_no_default_tag() {
    let pinned = parse(&format!("acme/api@{}", digest('a')));
    assert_eq!(pinned.tag(), None);
    assert_eq!(pinned.digest(), Some(digest('a').as_str()));
    let both = parse(&format!("acme/api:2@{}", digest('b')));
    assert_eq!(both.tag(), Some("2"));
    assert_eq!(both.digest(), Some(digest('b').as_str()));
}

#[test]
fn malformed_references_are_rejected() {
    for text in [
        "",
        " ",
        "UPPER/case",
        "acme//api",
        "acme/api:",
        "acme/api:-bad",
        "acme/api@sha256:short",
        "acme/api@md5:abc",
        "has space/api",
        "acme/api:tag with space",
    ] {
        assert_eq!(ImageRef::parse(text), None, "{text:?}");
    }
    assert_eq!(ImageRef::parse(&"a".repeat(300)), None);
}

#[test]
fn repo_digests_of_runtimes_resolve_to_a_repository_and_a_digest() {
    let entry = format!("docker.io/library/nginx@{}", digest('c'));
    let (reference, found) = repo_digest(&entry).unwrap();
    assert!(reference.same_repository(&parse("nginx:1.27")));
    assert_eq!(found, digest('c'));

    let pullable = format!("docker-pullable://nginx@{}", digest('d'));
    assert_eq!(repo_digest(&pullable).unwrap().1, digest('d'));
    assert_eq!(repo_digest(&digest('e')), None);
    assert_eq!(repo_digest("nginx@sha256:nothex"), None);
}

#[test]
fn only_sha256_hex_strings_are_digests() {
    assert!(is_digest(&digest('0')));
    assert!(!is_digest(&digest('G')));
    assert!(!is_digest("sha256:abc"));
}

#[test]
fn repositories_of_different_registries_are_different() {
    assert!(!parse("ghcr.io/acme/api").same_repository(&parse("acme/api")));
    assert!(parse("acme/api:1").same_repository(&parse("acme/api:2")));
}

#[test]
fn a_bare_image_id_names_no_repository() {
    let hex = "a".repeat(64);
    assert_eq!(ImageRef::parse(&format!("sha256:{hex}")), None);
    assert_eq!(ImageRef::parse(&hex), None);
    assert!(ImageRef::parse(&format!("{hex}:latest")).is_some());
    assert!(ImageRef::parse(&format!("app@sha256:{hex}")).is_some());
}
