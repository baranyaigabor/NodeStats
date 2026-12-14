//! The IOReport library of macOS, loaded at run time.
//!
//! The library is opened with `dlopen` and never linked, so an agent still starts on a system
//! that does not ship it. Only the energy counters of the `Energy Model` group are subscribed.
//! The block based `IOReportIterate` is not used: the channels of a delta sample are read from
//! the plain array the library returns.

use super::energy::{self, Channel, ENERGY_GROUP, Window};
use crate::hardware::SourceState;
use core_foundation::{
    array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef},
    base::{CFType, TCFType},
    dictionary::{CFDictionaryGetValue, CFDictionaryRef},
    string::{CFString, CFStringRef},
};
use libloading::Library;
use std::{
    os::raw::c_void,
    ptr, thread,
    time::{Duration, Instant},
};

const LIBRARY_PATH: &str = "/usr/lib/libIOReport.dylib";
const CHANNELS_KEY: &str = "IOReportChannels";
const FORMAT_SIMPLE: u8 = 1;
const MAX_CHANNELS: isize = 4096;
const MAX_TEXT_CHARS: usize = 64;
const PRIMING_WINDOW: Duration = Duration::from_millis(250);

type Ref = *const c_void;
type CopyChannelsInGroup = unsafe extern "C" fn(Ref, Ref, u64, u64, u64) -> Ref;
type CreateSubscription = unsafe extern "C" fn(Ref, Ref, *mut Ref, u64, Ref) -> Ref;
type CreateSamples = unsafe extern "C" fn(Ref, Ref, Ref) -> Ref;
type CreateSamplesDelta = unsafe extern "C" fn(Ref, Ref, Ref) -> Ref;
type ChannelString = unsafe extern "C" fn(Ref) -> Ref;
type SimpleIntegerValue = unsafe extern "C" fn(Ref, i32) -> i64;
type ChannelFormat = unsafe extern "C" fn(Ref) -> u8;

/// Why IOReport could not deliver a window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum IoReportError {
    /// The library or the channel group does not exist on this system.
    Unavailable(String),
    /// The system refused the subscription to this account.
    Refused(String),
    /// A sample could not be taken this time.
    Failed(String),
}

impl IoReportError {
    /// The state of the energy source this error stands for.
    pub(crate) fn into_state(self) -> SourceState {
        match self {
            Self::Unavailable(reason) => SourceState::unsupported(reason),
            Self::Refused(reason) => SourceState::denied(reason),
            Self::Failed(reason) => SourceState::unknown(reason),
        }
    }
}

struct Api {
    copy_channels_in_group: CopyChannelsInGroup,
    create_subscription: CreateSubscription,
    create_samples: CreateSamples,
    create_samples_delta: CreateSamplesDelta,
    channel_group: ChannelString,
    channel_name: ChannelString,
    channel_unit: ChannelString,
    simple_integer_value: SimpleIntegerValue,
    channel_format: ChannelFormat,
    _library: Library,
}

impl Api {
    fn load() -> Result<Self, IoReportError> {
        let library = unsafe { Library::new(LIBRARY_PATH) }.map_err(|error| {
            IoReportError::Unavailable(format!("IOReport is not available: {error}"))
        })?;
        Ok(Self {
            copy_channels_in_group: symbol(&library, b"IOReportCopyChannelsInGroup\0")?,
            create_subscription: symbol(&library, b"IOReportCreateSubscription\0")?,
            create_samples: symbol(&library, b"IOReportCreateSamples\0")?,
            create_samples_delta: symbol(&library, b"IOReportCreateSamplesDelta\0")?,
            channel_group: symbol(&library, b"IOReportChannelGetGroup\0")?,
            channel_name: symbol(&library, b"IOReportChannelGetChannelName\0")?,
            channel_unit: symbol(&library, b"IOReportChannelGetUnitLabel\0")?,
            simple_integer_value: symbol(&library, b"IOReportSimpleGetIntegerValue\0")?,
            channel_format: symbol(&library, b"IOReportChannelGetFormat\0")?,
            _library: library,
        })
    }
}

fn symbol<T: Copy>(library: &Library, name: &'static [u8]) -> Result<T, IoReportError> {
    unsafe { library.get::<T>(name) }
        .map(|symbol| *symbol)
        .map_err(|error| IoReportError::Unavailable(format!("IOReport lacks a function: {error}")))
}

fn owned(reference: Ref) -> Option<CFType> {
    (!reference.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(reference) })
}

fn borrowed(reference: Ref) -> Option<CFType> {
    (!reference.is_null()).then(|| unsafe { CFType::wrap_under_get_rule(reference) })
}

fn text(reference: Ref) -> Option<String> {
    if reference.is_null() {
        return None;
    }
    let string = unsafe { CFString::wrap_under_get_rule(reference as CFStringRef) };
    Some(string.to_string().chars().take(MAX_TEXT_CHARS).collect())
}

struct Snapshot {
    samples: CFType,
    taken: Instant,
}

/// A subscription to the energy counters of the chip.
pub(crate) struct IoReport {
    api: Api,
    subscription: CFType,
    subscribed: CFType,
    _channels: CFType,
    previous: Option<Snapshot>,
}

/// The subscription is only ever used through `&mut self`, so it is never touched by two threads
/// at once, and Core Foundation objects may be moved between threads.
unsafe impl Send for IoReport {}

impl IoReport {
    /// Loads the library and subscribes to the energy counters.
    pub(crate) fn open() -> Result<Self, IoReportError> {
        let api = Api::load()?;
        let group = CFString::from_static_string(ENERGY_GROUP);
        let channels = owned(unsafe {
            (api.copy_channels_in_group)(group.as_concrete_TypeRef().cast(), ptr::null(), 0, 0, 0)
        })
        .ok_or_else(|| {
            IoReportError::Unavailable("the energy model channel group is not published".into())
        })?;
        let mut subscribed: Ref = ptr::null();
        let subscription = owned(unsafe {
            (api.create_subscription)(
                ptr::null(),
                channels.as_CFTypeRef(),
                &mut subscribed,
                0,
                ptr::null(),
            )
        })
        .ok_or_else(|| {
            IoReportError::Refused("the system refused the IOReport subscription".into())
        })?;
        let subscribed = borrowed(subscribed).ok_or_else(|| {
            IoReportError::Failed("the IOReport subscription has no channels".into())
        })?;
        Ok(Self {
            api,
            subscription,
            subscribed,
            _channels: channels,
            previous: None,
        })
    }

    /// The energy used since the previous call.
    ///
    /// The first call has no previous sample and waits a short priming window to take one.
    pub(crate) fn window(&mut self) -> Result<Window, IoReportError> {
        let previous = match self.previous.take() {
            Some(snapshot) => snapshot,
            None => {
                let first = self.snapshot()?;
                thread::sleep(PRIMING_WINDOW);
                first
            }
        };
        let current = self.snapshot()?;
        let elapsed = current.taken.duration_since(previous.taken);
        let delta = self.delta(&previous, &current)?;
        let channels = self.channels_of(&delta);
        self.previous = Some(current);
        Ok(Window { channels, elapsed })
    }

    fn snapshot(&self) -> Result<Snapshot, IoReportError> {
        let samples = owned(unsafe {
            (self.api.create_samples)(
                self.subscription.as_CFTypeRef(),
                self.subscribed.as_CFTypeRef(),
                ptr::null(),
            )
        })
        .ok_or_else(|| IoReportError::Failed("IOReport returned no sample".into()))?;
        Ok(Snapshot {
            samples,
            taken: Instant::now(),
        })
    }

    fn delta(&self, previous: &Snapshot, current: &Snapshot) -> Result<CFType, IoReportError> {
        owned(unsafe {
            (self.api.create_samples_delta)(
                previous.samples.as_CFTypeRef(),
                current.samples.as_CFTypeRef(),
                ptr::null(),
            )
        })
        .ok_or_else(|| IoReportError::Failed("IOReport returned no delta".into()))
    }

    fn channels_of(&self, delta: &CFType) -> Vec<Channel> {
        let key = CFString::from_static_string(CHANNELS_KEY);
        let array = unsafe {
            CFDictionaryGetValue(
                delta.as_CFTypeRef() as CFDictionaryRef,
                key.as_concrete_TypeRef().cast(),
            )
        } as CFArrayRef;
        if array.is_null() {
            return Vec::new();
        }
        let count = unsafe { CFArrayGetCount(array) }.clamp(0, MAX_CHANNELS);
        (0..count)
            .filter_map(|index| self.channel(unsafe { CFArrayGetValueAtIndex(array, index) }))
            .collect()
    }

    fn channel(&self, reference: Ref) -> Option<Channel> {
        if unsafe { (self.api.channel_format)(reference) } != FORMAT_SIMPLE {
            return None;
        }
        let name = text(unsafe { (self.api.channel_name)(reference) })?;
        if !energy::is_tracked(&name) {
            return None;
        }
        Some(Channel {
            group: text(unsafe { (self.api.channel_group)(reference) })?,
            name,
            unit: text(unsafe { (self.api.channel_unit)(reference) })?,
            value: unsafe { (self.api.simple_integer_value)(reference, 0) },
        })
    }
}
