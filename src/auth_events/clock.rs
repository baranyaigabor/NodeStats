//! Conversion of local wall clock readings, which log formats without a zone use.

/// Converts a local wall clock reading to seconds since the Unix epoch.
///
/// The `tm` value handed to `mktime` is zero-initialised and then filled field by field, which is
/// a valid state for the plain data struct. The conversion of the result is only an identity on
/// targets whose `time_t` is already 64 bits wide.
#[cfg(unix)]
#[allow(clippy::useless_conversion)]
pub(crate) fn local_epoch(
    year: i32,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
    second: u8,
) -> Option<i64> {
    let mut parts: libc::tm = unsafe { std::mem::zeroed() };
    parts.tm_year = year - 1900;
    parts.tm_mon = i32::from(month) - 1;
    parts.tm_mday = i32::from(day);
    parts.tm_hour = i32::from(hour);
    parts.tm_min = i32::from(minute);
    parts.tm_sec = i32::from(second);
    parts.tm_isdst = -1;
    let epoch = unsafe { libc::mktime(&mut parts) };
    (epoch != -1).then_some(i64::from(epoch))
}

/// Without a local zone database the reading is taken as UTC.
#[cfg(not(unix))]
pub(crate) fn local_epoch(
    year: i32,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
    second: u8,
) -> Option<i64> {
    let date =
        time::Date::from_calendar_date(year, time::Month::try_from(month).ok()?, day).ok()?;
    let clock = time::Time::from_hms(hour, minute, second).ok()?;
    Some(date.with_time(clock).assume_utc().unix_timestamp())
}
