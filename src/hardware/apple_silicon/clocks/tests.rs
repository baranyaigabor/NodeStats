use super::*;

/// Encodes voltage table pairs the way the power manager stores them: little endian frequency in Hz,
/// then voltage. The values are invented.
fn table(hertz: &[u32]) -> Vec<u8> {
    hertz
        .iter()
        .flat_map(|frequency| {
            let mut pair = frequency.to_le_bytes().to_vec();
            pair.extend_from_slice(&600u32.to_le_bytes());
            pair
        })
        .collect()
}

const OFF_THEN_CLOCKS: [u32; 4] = [0, 338_000_000, 486_000_000, 636_000_000];

#[test]
fn a_table_decodes_to_megahertz_and_drops_the_off_entry() {
    assert_eq!(
        decode_table(&table(&OFF_THEN_CLOCKS)),
        Some(vec![338, 486, 636])
    );
    assert_eq!(
        decode_table(&table(&[338_000_000, 486_000_000])),
        Some(vec![338, 486])
    );
}

#[test]
fn a_table_that_does_not_fit_is_rejected_whole() {
    // Not a whole number of pairs.
    assert_eq!(decode_table(&table(&[338_000_000])[..7]), None);
    assert_eq!(decode_table(&[]), None);
    // A frequency that is not a whole megahertz.
    assert_eq!(decode_table(&table(&[338_000_001])), None);
    // Clocks that do not rise, or a value below the plausible range (a voltage-like number).
    assert_eq!(decode_table(&table(&[486_000_000, 338_000_000])), None);
    assert_eq!(decode_table(&table(&[48_761, 39_863])), None);
    // A zero in the middle is not an off entry.
    assert_eq!(decode_table(&table(&[338_000_000, 0, 486_000_000])), None);
}

#[test]
fn a_clock_must_be_a_plausible_graphics_clock() {
    assert_eq!(plausible_mhz(100.0), Some(100));
    assert_eq!(plausible_mhz(10_000.0), Some(10_000));
    assert_eq!(plausible_mhz(99.0), None);
    assert_eq!(plausible_mhz(10_001.0), None);
    assert_eq!(plausible_mhz(1_620.5), None);
    assert_eq!(plausible_mhz(f64::NAN), None);
}

#[test]
fn the_registry_clocks_come_from_the_one_table_of_the_right_size() {
    let thirteen: Vec<u32> = (0..13).map(|index| 338 + index * 100).collect();
    let fourteen: Vec<u32> = (0..14).map(|index| 300 + index * 100).collect();
    let tables = vec![fourteen.clone(), thirteen.clone()];
    assert_eq!(registry_clocks(&tables, 13), thirteen);
    assert_eq!(registry_clocks(&tables, 14), fourteen);
}

#[test]
fn no_registry_clock_is_guessed_when_no_table_or_several_tables_fit() {
    let thirteen: Vec<u32> = (0..13).map(|index| 338 + index * 100).collect();
    let other: Vec<u32> = (0..13).map(|index| 400 + index * 100).collect();
    // No table has fifteen states.
    assert!(registry_clocks(std::slice::from_ref(&thirteen), 15).is_empty());
    // Two tables of the same size disagree, so neither is chosen.
    assert!(registry_clocks(&[thirteen.clone(), other], 13).is_empty());
    // Identical tables of the same size agree.
    assert_eq!(
        registry_clocks(&[thirteen.clone(), thirteen.clone()], 13),
        thirteen
    );
    assert!(registry_clocks(std::slice::from_ref(&thirteen), 0).is_empty());
}
