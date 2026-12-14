use super::*;
use crate::config;
use std::collections::HashMap;

fn lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let map: HashMap<String, String> = pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect();
    move |key| map.get(key).cloned()
}

fn settings(host: &str, port: Option<u16>, ups: Option<&str>) -> NutSettings {
    NutSettings {
        host: host.into(),
        port,
        ups: ups.map(str::to_owned),
    }
}

#[test]
fn the_table_is_parsed_from_config_toml() {
    let ConfigState::Loaded(file) =
        config::parse("[nut]\nhost = \"10.0.0.5\"\nport = 3494\nups = \"rack\"\n")
    else {
        panic!("the file must parse");
    };
    assert_eq!(
        file.nut,
        Some(settings("10.0.0.5", Some(3494), Some("rack")))
    );
}

#[test]
fn an_unknown_key_in_the_table_is_rejected_like_everywhere_else() {
    let ConfigState::Invalid(reason) = config::parse("[nut]\nhost = \"a\"\npassword = \"x\"\n")
    else {
        panic!("an unknown key must invalidate the file");
    };
    assert!(reason.contains("password"), "{reason}");
}

#[test]
fn without_a_table_or_environment_nothing_is_configured() {
    assert_eq!(NutSettings::from_env(&lookup(&[])), Ok(None));
    assert_eq!(
        NutSettings::resolve(&ConfigState::Missing, &Ok(FileConfig::default())),
        None
    );
}

#[test]
fn the_environment_overrides_the_file() {
    let file = ConfigState::Loaded(FileConfig {
        nut: Some(settings("file-host", None, None)),
        ..FileConfig::default()
    });
    let env = Ok(FileConfig {
        nut: NutSettings::from_env(&lookup(&[(ENV_HOST, "env-host"), (ENV_PORT, " 3500 ")]))
            .unwrap(),
        ..FileConfig::default()
    });
    assert_eq!(
        NutSettings::resolve(&file, &env),
        Some(settings("env-host", Some(3500), None))
    );
    assert_eq!(
        NutSettings::resolve(&file, &Ok(FileConfig::default())),
        Some(settings("file-host", None, None))
    );
}

#[test]
fn a_broken_configuration_never_opens_a_connection() {
    let broken = ConfigState::Invalid("broken".into());
    assert_eq!(NutSettings::resolve(&broken, &Err("bad".into())), None);
    let loaded = ConfigState::Loaded(FileConfig {
        nut: Some(settings("file-host", None, None)),
        ..FileConfig::default()
    });
    assert_eq!(
        NutSettings::resolve(&loaded, &Err("bad".into())),
        Some(settings("file-host", None, None)),
        "a bad environment must not discard a valid file"
    );
}

#[test]
fn a_port_or_ups_without_a_host_in_the_environment_is_a_mistake() {
    assert!(NutSettings::from_env(&lookup(&[(ENV_PORT, "3493")])).is_err());
    assert!(NutSettings::from_env(&lookup(&[(ENV_UPS, "ups")])).is_err());
    assert!(NutSettings::from_env(&lookup(&[(ENV_HOST, "h"), (ENV_PORT, "many")])).is_err());
}

#[test]
fn the_endpoint_fills_the_default_port() {
    let endpoint = settings(" localhost ", None, Some("ups1"))
        .endpoint()
        .unwrap();
    assert_eq!(endpoint.host, "localhost");
    assert_eq!(endpoint.port, DEFAULT_PORT);
    assert_eq!(endpoint.ups.as_deref(), Some("ups1"));
}

#[test]
fn hosts_and_names_that_could_inject_protocol_lines_are_refused() {
    for host in ["", "a b", "host\nLOGIN x", "ho\"st", &"h".repeat(300)] {
        assert!(settings(host, None, None).endpoint().is_err(), "{host:?}");
    }
    for ups in ["", "a b", "ups\nSET VAR", "u\"ps", &"u".repeat(100)] {
        assert!(
            settings("h", None, Some(ups)).endpoint().is_err(),
            "{ups:?}"
        );
    }
    assert!(settings("h", Some(0), None).endpoint().is_err());
    assert!(settings("::1", None, None).endpoint().is_ok());
}
