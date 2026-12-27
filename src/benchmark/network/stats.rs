//! Pure arithmetic of the network speed test: the figures of a sample set and the choice of a phase result.
//!
//! Nothing here touches a socket or a clock, so each rule of the specification is tested on its own. Values that
//! are not finite are dropped first, so no function returns NaN, and an empty input gives `None`.

/// The share of the lowest counted samples that the trimmed mean drops.
const TRIM_LOW: f64 = 0.20;
/// The share of the highest counted samples that the trimmed mean drops.
const TRIM_HIGH: f64 = 0.10;
/// Counted samples below which a phase result is an estimate.
pub(crate) const MIN_COUNTED: usize = 10;
/// Samples the stability check looks at.
pub(crate) const STABLE_WINDOW: usize = 20;
/// Coefficient of variation below which a transfer phase counts as stable.
pub(crate) const STABLE_CV: f64 = 0.03;
/// The seed used when a caller asks for a block with the zero seed, which xorshift cannot leave.
const FALLBACK_SEED: u64 = 0x9E37_79B9_7F4A_7C15;

/// The finite values of `values`, in their order.
fn finite(values: &[f64]) -> Vec<f64> {
    values
        .iter()
        .copied()
        .filter(|value| value.is_finite())
        .collect()
}

/// The arithmetic mean of the finite values, or `None` when there are none.
pub(crate) fn mean(values: &[f64]) -> Option<f64> {
    let values = finite(values);
    if values.is_empty() {
        return None;
    }
    Some(values.iter().sum::<f64>() / values.len() as f64)
}

/// The median of the finite values: the middle one, or the mean of the two middle ones.
pub(crate) fn median(values: &[f64]) -> Option<f64> {
    let mut sorted = finite(values);
    if sorted.is_empty() {
        return None;
    }
    sorted.sort_by(f64::total_cmp);
    let middle = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        Some(sorted[middle])
    } else {
        Some((sorted[middle - 1] + sorted[middle]) / 2.0)
    }
}

/// The smallest of the finite values, or `None` when there are none. The ping is the lowest round trip.
pub(crate) fn minimum(values: &[f64]) -> Option<f64> {
    finite(values).into_iter().reduce(f64::min)
}

/// The trimmed mean: sorted, the lowest 20 % and the highest 10 % are dropped and the rest averaged. One value
/// is its own trimmed mean.
pub(crate) fn trimmed_mean(values: &[f64]) -> Option<f64> {
    let mut sorted = finite(values);
    if sorted.is_empty() {
        return None;
    }
    sorted.sort_by(f64::total_cmp);
    let count = sorted.len();
    let low = (count as f64 * TRIM_LOW).floor() as usize;
    let high = (count as f64 * TRIM_HIGH).floor() as usize;
    if low + high >= count {
        return None;
    }
    mean(&sorted[low..count - high])
}

/// The coefficient of variation (population standard deviation over the mean) of the finite values. A zero mean
/// has no coefficient, so it is `None` and never counts as stable.
pub(crate) fn coefficient_of_variation(values: &[f64]) -> Option<f64> {
    let values = finite(values);
    let average = mean(&values)?;
    if average == 0.0 {
        return None;
    }
    let variance = values
        .iter()
        .map(|value| (value - average).powi(2))
        .sum::<f64>()
        / values.len() as f64;
    Some(variance.sqrt() / average.abs())
}

/// Whether the last [`STABLE_WINDOW`] samples are stable: their coefficient of variation is below [`STABLE_CV`].
/// Fewer samples, or any value that is not finite, is never stable.
pub(crate) fn is_stable(values: &[f64]) -> bool {
    if values.len() < STABLE_WINDOW {
        return false;
    }
    let window = &values[values.len() - STABLE_WINDOW..];
    if !window.iter().all(|value| value.is_finite()) {
        return false;
    }
    coefficient_of_variation(window).is_some_and(|cv| cv < STABLE_CV)
}

/// The jitter of round trips: the mean of the absolute differences of neighbouring samples,
/// `J = sum(|RTT[i] - RTT[i-1]|) / (N - 1)`. It needs two samples.
pub(crate) fn jitter(round_trips: &[f64]) -> Option<f64> {
    let values = finite(round_trips);
    if values.len() < 2 {
        return None;
    }
    let total: f64 = values
        .windows(2)
        .map(|pair| (pair[1] - pair[0]).abs())
        .sum();
    Some(total / (values.len() - 1) as f64)
}

/// The figure of a transfer phase and whether it rests on too few samples.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Selection {
    pub mbps: f64,
    pub low_confidence: bool,
}

/// Chooses the result of a transfer phase from its samples in time order. The first `warmup` samples are drawn
/// but never counted. With fewer than [`MIN_COUNTED`] counted samples the later half of all samples is used
/// and the result says so.
pub(crate) fn select(samples: &[f64], warmup: usize) -> Option<Selection> {
    let counted = finite(&samples[warmup.min(samples.len())..]);
    if counted.len() >= MIN_COUNTED {
        return Some(Selection {
            mbps: trimmed_mean(&counted)?,
            low_confidence: false,
        });
    }
    let later = finite(&samples[samples.len() / 2..]);
    Some(Selection {
        mbps: trimmed_mean(&later)?,
        low_confidence: true,
    })
}

/// The speed of `bytes` moved in `elapsed_seconds`, in megabits per second. A zero or invalid time gives zero.
pub(crate) fn mbps(bytes: u64, elapsed_seconds: f64) -> f64 {
    if !elapsed_seconds.is_finite() || elapsed_seconds <= 0.0 {
        return 0.0;
    }
    8.0 * bytes as f64 / (elapsed_seconds * 1_000_000.0)
}

/// One step of the xorshift64 generator. The state must not be zero.
pub(crate) fn xorshift64(state: &mut u64) -> u64 {
    let mut value = *state;
    value ^= value << 13;
    value ^= value >> 7;
    value ^= value << 17;
    *state = value;
    value
}

/// A block of `length` pseudo-random bytes from `seed`. The same seed always gives the same block.
pub(crate) fn random_block(seed: u64, length: usize) -> Vec<u8> {
    let mut state = if seed == 0 { FALLBACK_SEED } else { seed };
    let mut block = Vec::with_capacity(length);
    while block.len() < length {
        let word = xorshift64(&mut state).to_le_bytes();
        let take = (length - block.len()).min(word.len());
        block.extend_from_slice(&word[..take]);
    }
    block
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(left: f64, right: f64) -> bool {
        (left - right).abs() < 1e-9
    }

    #[test]
    fn empty_input_gives_no_figure() {
        assert_eq!(mean(&[]), None);
        assert_eq!(median(&[]), None);
        assert_eq!(trimmed_mean(&[]), None);
        assert_eq!(coefficient_of_variation(&[]), None);
        assert_eq!(jitter(&[]), None);
        assert_eq!(select(&[], 0), None);
    }

    #[test]
    fn one_sample_is_its_own_figure() {
        assert_eq!(mean(&[4.0]), Some(4.0));
        assert_eq!(median(&[4.0]), Some(4.0));
        assert_eq!(trimmed_mean(&[4.0]), Some(4.0));
        assert_eq!(jitter(&[4.0]), None, "jitter needs two samples");
        assert_eq!(coefficient_of_variation(&[4.0]), Some(0.0));
    }

    #[test]
    fn non_finite_values_are_dropped_never_propagated() {
        let values = [1.0, f64::NAN, f64::INFINITY, 3.0];
        assert_eq!(mean(&values), Some(2.0));
        assert_eq!(median(&values), Some(2.0));
        assert_eq!(trimmed_mean(&values), Some(2.0));
        assert_eq!(jitter(&values), Some(2.0));
        assert!(mean(&[f64::NAN]).is_none());
    }

    #[test]
    fn median_takes_the_middle_value_of_each_length() {
        assert_eq!(median(&[3.0, 1.0, 2.0]), Some(2.0));
        assert_eq!(median(&[4.0, 1.0, 3.0, 2.0]), Some(2.5));
    }

    #[test]
    fn trimmed_mean_drops_the_lowest_fifth_and_highest_tenth() {
        // Ten values: the two lowest (1, 2) and the highest (10) are dropped, leaving 3..=9 (sum 42, seven values).
        let values: Vec<f64> = (1..=10).map(f64::from).collect();
        assert!(close(trimmed_mean(&values).unwrap(), 6.0));
    }

    #[test]
    fn trimmed_mean_ignores_extreme_outliers() {
        let mut values = vec![100.0; 18];
        values.push(0.0);
        values.push(10_000.0);
        assert!(close(trimmed_mean(&values).unwrap(), 100.0));
    }

    #[test]
    fn coefficient_of_variation_refuses_a_zero_mean() {
        assert_eq!(coefficient_of_variation(&[0.0, 0.0, 0.0]), None);
        assert_eq!(
            coefficient_of_variation(&[-1.0, 1.0]),
            None,
            "a mean of zero has no coefficient"
        );
    }

    #[test]
    fn constant_samples_are_stable_and_short_runs_are_not() {
        assert!(is_stable(&[50.0; 20]));
        assert!(
            !is_stable(&[50.0; 19]),
            "fewer than the window is never stable"
        );
        let mut noisy = vec![50.0; 19];
        noisy.push(80.0);
        assert!(!is_stable(&noisy));
        assert!(
            !is_stable(&[0.0; 25]),
            "a zero speed never counts as stable"
        );
        let mut with_nan = [50.0; 20];
        with_nan[3] = f64::NAN;
        assert!(!is_stable(&with_nan));
    }

    #[test]
    fn jitter_is_the_mean_of_neighbouring_differences() {
        // Differences 2, 2 and 4: sum 8 over three steps.
        assert!(close(jitter(&[10.0, 12.0, 14.0, 18.0]).unwrap(), 8.0 / 3.0));
        assert_eq!(jitter(&[5.0, 5.0, 5.0]), Some(0.0));
    }

    #[test]
    fn select_counts_after_warmup_when_there_are_enough_samples() {
        let mut samples = vec![1.0; 3];
        samples.extend(vec![100.0; 12]);
        let selection = select(&samples, 3).unwrap();
        assert!(!selection.low_confidence);
        assert!(close(selection.mbps, 100.0));
    }

    #[test]
    fn select_uses_the_later_half_and_flags_low_confidence() {
        // Nine counted samples are too few: the later half of all samples decides.
        let mut samples = vec![10.0; 5];
        samples.extend(vec![40.0; 5]);
        let selection = select(&samples, 1).unwrap();
        assert!(selection.low_confidence);
        assert!(close(selection.mbps, 40.0));
    }

    #[test]
    fn select_handles_a_single_sample_with_low_confidence() {
        let selection = select(&[7.0], 0).unwrap();
        assert_eq!(
            selection,
            Selection {
                mbps: 7.0,
                low_confidence: true
            }
        );
    }

    #[test]
    fn select_ignores_warmup_longer_than_the_samples() {
        let selection = select(&[5.0, 6.0], 9).unwrap();
        assert!(selection.low_confidence);
        assert!(close(selection.mbps, 6.0));
    }

    #[test]
    fn speed_uses_the_measured_elapsed_time() {
        // 1 MB in one second is 8 Mbps; the same bytes in half a second is 16 Mbps.
        assert!(close(mbps(1_000_000, 1.0), 8.0));
        assert!(close(mbps(1_000_000, 0.5), 16.0));
        assert_eq!(mbps(1_000_000, 0.0), 0.0);
        assert_eq!(mbps(1_000_000, -1.0), 0.0);
        assert_eq!(mbps(1_000_000, f64::NAN), 0.0);
    }

    #[test]
    fn xorshift_never_leaves_the_nonzero_state() {
        let mut state = 1;
        for _ in 0..10_000 {
            assert_ne!(xorshift64(&mut state), 0);
        }
        assert_ne!(state, 0);
    }

    #[test]
    fn random_block_has_the_length_and_repeats_for_one_seed() {
        let first = random_block(42, 256 * 1024 + 3);
        assert_eq!(first.len(), 256 * 1024 + 3);
        assert_eq!(first, random_block(42, 256 * 1024 + 3));
        assert_ne!(first, random_block(43, 256 * 1024 + 3));
        assert!(
            random_block(0, 16).iter().any(|byte| *byte != 0),
            "the zero seed falls back"
        );
        assert!(random_block(7, 0).is_empty());
    }
}
