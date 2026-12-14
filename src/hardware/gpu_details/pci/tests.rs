use super::*;

#[test]
fn every_spelling_of_one_address_normalizes_to_the_same_key() {
    for raw in [
        "0000:0A:00.0",
        "00000000:0a:00.0",
        "0a:00.0",
        " 0000:0a:00.0\n",
    ] {
        assert_eq!(normalize(raw).as_deref(), Some("0000:0a:00.0"), "{raw:?}");
    }
}

#[test]
fn a_real_domain_is_kept() {
    assert_eq!(normalize("0001:03:00.1").as_deref(), Some("0001:03:00.1"));
}

#[test]
fn text_that_is_not_an_address_is_rejected() {
    for raw in [
        "",
        "card0",
        "0000:0a:00",
        "0000:0a:00.00",
        "zz:00.0",
        "1:00.0",
        "0000:0a:0.0",
        "123456789:0a:00.0",
        "00010000:0a:00.0",
    ] {
        assert_eq!(normalize(raw), None, "{raw:?}");
    }
}
