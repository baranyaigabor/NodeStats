use super::*;

#[test]
fn every_variant_of_a_generation_is_recognised() {
    let cases = [
        ("Apple M1", "M1", ChipVariant::Base),
        ("Apple M2 Pro", "M2", ChipVariant::Pro),
        ("Apple M3 Max", "M3", ChipVariant::Max),
        ("Apple M1 Ultra", "M1", ChipVariant::Ultra),
        ("Apple M5 Pro", "M5", ChipVariant::Pro),
        ("Apple M10", "M10", ChipVariant::Base),
    ];
    for (brand, family, variant) in cases {
        let chip = Chip::identify(Some(brand), true);
        assert_eq!(chip.family.as_deref(), Some(family), "{brand}");
        assert_eq!(chip.variant, Some(variant), "{brand}");
        assert_eq!(chip.name.as_deref(), Some(brand));
        assert!(chip.apple_silicon);
    }
}

#[test]
fn a_virtual_machine_suffix_does_not_change_the_family() {
    let chip = Chip::identify(Some("Apple M2 Pro (Virtual)"), true);

    assert_eq!(chip.family.as_deref(), Some("M2"));
    assert_eq!(chip.variant, Some(ChipVariant::Pro));
}

#[test]
fn an_intel_mac_is_not_apple_silicon_and_has_no_family() {
    let chip = Chip::identify(Some("Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz"), false);

    assert!(!chip.apple_silicon);
    assert_eq!(chip.family, None);
    assert_eq!(chip.variant, None);
    assert!(chip.name.is_some());
}

#[test]
fn an_unknown_naming_scheme_keeps_the_name_without_a_family() {
    let chip = Chip::identify(Some("Apple Processor"), true);

    assert!(chip.apple_silicon);
    assert_eq!(chip.name.as_deref(), Some("Apple Processor"));
    assert_eq!(chip.family, None);
}

#[test]
fn a_missing_or_blank_brand_has_no_name() {
    assert_eq!(Chip::identify(None, true).name, None);
    assert_eq!(Chip::identify(Some("  \n"), true).name, None);
}

#[test]
fn a_long_brand_is_cut_and_control_characters_are_dropped() {
    let brand = format!("Apple M1\u{7}{}", "x".repeat(200));

    let chip = Chip::identify(Some(&brand), true);

    assert_eq!(chip.name.as_deref().map(str::len), Some(MAX_NAME_CHARS));
    assert!(!chip.name.unwrap().contains('\u{7}'));
}

#[test]
fn serialization_leaves_out_unknown_fields() {
    let json = serde_json::to_value(Chip::identify(None, false)).unwrap();

    assert_eq!(json, serde_json::json!({ "appleSilicon": false }));
}
