use super::*;

fn directory(files: &[(&str, &str)]) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for (name, content) in files {
        fs::write(dir.path().join(name), content).unwrap();
    }
    dir
}

#[test]
fn text_is_trimmed_and_numbers_are_parsed() {
    let dir = directory(&[("name", " amdgpu \n"), ("busy", "42\n"), ("bad", "x1")]);
    let mut attributes = Attributes::new(dir.path());
    assert_eq!(attributes.text("name").as_deref(), Some("amdgpu"));
    assert_eq!(attributes.number("busy"), Some(42.0));
    assert_eq!(attributes.unsigned("busy"), Some(42));
    assert_eq!(attributes.number("bad"), None);
    assert_eq!(attributes.number("missing"), None);
    assert!(attributes.refused().is_empty());
}

#[test]
fn an_empty_attribute_is_missing_not_zero() {
    let dir = directory(&[("empty", "\n"), ("zero", "0\n")]);
    let mut attributes = Attributes::new(dir.path());
    assert_eq!(attributes.number("empty"), None);
    assert_eq!(attributes.number("zero"), Some(0.0));
}

#[test]
fn a_negative_number_is_not_unsigned_and_nan_is_not_a_number() {
    let dir = directory(&[("negative", "-5"), ("nan", "NaN")]);
    let mut attributes = Attributes::new(dir.path());
    assert_eq!(attributes.unsigned("negative"), None);
    assert_eq!(attributes.number("negative"), Some(-5.0));
    assert_eq!(attributes.number("nan"), None);
}

#[test]
fn a_huge_file_is_cut_at_the_bound() {
    let dir = directory(&[("big", &"7".repeat(100_000))]);
    let mut attributes = Attributes::new(dir.path());
    assert_eq!(
        attributes.text("big").unwrap().len() as u64,
        MAX_ATTRIBUTE_BYTES
    );
}

#[cfg(unix)]
#[test]
fn a_refused_attribute_is_remembered_by_name() {
    use std::os::unix::fs::PermissionsExt;

    let dir = directory(&[("secret", "1"), ("open", "2")]);
    let path = dir.path().join("secret");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_to_string(&path).is_ok() {
        return;
    }
    let mut attributes = Attributes::new(dir.path());
    assert_eq!(attributes.number("secret"), None);
    assert_eq!(attributes.number("open"), Some(2.0));
    assert_eq!(attributes.refused(), ["secret"]);
}
