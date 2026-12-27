//! The state channels of IOReport that the graphics and Neural Engine readings need.
//!
//! The library is opened with `dlopen`, as the energy reader does, and only the channels that
//! `activity::Subset` selects are subscribed. A missing function or channel fails this reader
//! alone: the energy subscription in `ioreport.rs` is a separate object and never touches it.

use super::{
    activity::{self, StateChannel, StateResidency},
    ioreport::IoReportError,
};
use core_foundation::{
    array::{CFArray, CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef},
    base::{CFType, TCFType},
    dictionary::{CFDictionaryGetValue, CFDictionaryRef, CFMutableDictionary},
    string::{CFString, CFStringRef},
};
use libloading::Library;
use std::{collections::HashMap, os::raw::c_void, ptr, thread, time::Duration};

const LIBRARY_PATH: &str = "/usr/lib/libIOReport.dylib";
const CHANNELS_KEY: &str = "IOReportChannels";
/// The channel format of a state channel, which holds the residency of each state.
const FORMAT_STATE: u8 = 2;
const MAX_CHANNELS: isize = 4096;
/// The longest full channel list that is scanned once at start. A Mac publishes a few thousand channels.
const MAX_ALL_CHANNELS: isize = 1 << 20;
const MAX_STATES: i32 = 64;
const MAX_TEXT_CHARS: usize = 64;
/// The window the first call samples over, as the energy reader does.
const PRIMING_WINDOW: Duration = Duration::from_millis(250);

type Ref = *const c_void;
type CopyAllChannels = unsafe extern "C" fn(u64, u64) -> Ref;
type CreateSubscription = unsafe extern "C" fn(Ref, Ref, *mut Ref, u64, Ref) -> Ref;
type CreateSamples = unsafe extern "C" fn(Ref, Ref, Ref) -> Ref;
type CreateSamplesDelta = unsafe extern "C" fn(Ref, Ref, Ref) -> Ref;
type ChannelText = unsafe extern "C" fn(Ref) -> Ref;
type ChannelFormat = unsafe extern "C" fn(Ref) -> u8;
type StateCount = unsafe extern "C" fn(Ref) -> i32;
type StateName = unsafe extern "C" fn(Ref, i32) -> Ref;
type StateValue = unsafe extern "C" fn(Ref, i32) -> i64;

struct Api {
    copy_all_channels: CopyAllChannels,
    create_subscription: CreateSubscription,
    create_samples: CreateSamples,
    create_samples_delta: CreateSamplesDelta,
    channel_group: ChannelText,
    channel_subgroup: ChannelText,
    channel_name: ChannelText,
    channel_format: ChannelFormat,
    state_count: StateCount,
    state_name: StateName,
    state_residency: StateValue,
    _library: Library,
}

impl Api {
    fn load() -> Result<Self, IoReportError> {
        let library = unsafe { Library::new(LIBRARY_PATH) }.map_err(|error| {
            IoReportError::Unavailable(format!("IOReport is not available: {error}"))
        })?;
        Ok(Self {
            copy_all_channels: symbol(&library, b"IOReportCopyAllChannels\0")?,
            create_subscription: symbol(&library, b"IOReportCreateSubscription\0")?,
            create_samples: symbol(&library, b"IOReportCreateSamples\0")?,
            create_samples_delta: symbol(&library, b"IOReportCreateSamplesDelta\0")?,
            channel_group: symbol(&library, b"IOReportChannelGetGroup\0")?,
            channel_subgroup: symbol(&library, b"IOReportChannelGetSubGroup\0")?,
            channel_name: symbol(&library, b"IOReportChannelGetChannelName\0")?,
            channel_format: symbol(&library, b"IOReportChannelGetFormat\0")?,
            state_count: symbol(&library, b"IOReportStateGetCount\0")?,
            state_name: symbol(&library, b"IOReportStateGetNameForIndex\0")?,
            state_residency: symbol(&library, b"IOReportStateGetResidency\0")?,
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

/// A subscription to the state channels of the graphics cores, the Neural Engine and its throttling.
pub(crate) struct StateReport {
    api: Api,
    subscription: CFType,
    subscribed: CFType,
    _channels: CFType,
    previous: Option<CFType>,
    /// The state names of each channel, by group, subgroup and name.
    names: HashMap<String, Vec<String>>,
    subset: activity::Subset,
}

/// The subscription is only ever used through `&mut self`, so it is never touched by two threads at
/// once, and Core Foundation objects may be moved between threads.
unsafe impl Send for StateReport {}

impl StateReport {
    /// Loads the library and subscribes to the wanted state channels of this Mac.
    pub(crate) fn open(subset: activity::Subset) -> Result<Self, IoReportError> {
        let api = Api::load()?;
        let all = owned(unsafe { (api.copy_all_channels)(0, 0) }).ok_or_else(|| {
            IoReportError::Unavailable("IOReport publishes no channel list".into())
        })?;
        let wanted = wanted_channels(&api, &all, subset);
        if wanted.is_empty() {
            return Err(IoReportError::Unavailable(
                "the GPU and Neural Engine state channels are not published".into(),
            ));
        }
        // The subscription names only the wanted channels, so the library samples nothing else.
        let channels = CFArray::from_CFTypes(&wanted).into_CFType();
        let desired = CFMutableDictionary::from_CFType_pairs(&[(
            CFString::from_static_string(CHANNELS_KEY),
            channels,
        )]);
        let mut subscribed: Ref = ptr::null();
        let subscription = owned(unsafe {
            (api.create_subscription)(
                ptr::null(),
                desired.as_concrete_TypeRef().cast(),
                &mut subscribed,
                0,
                ptr::null(),
            )
        })
        .ok_or_else(|| {
            IoReportError::Refused("the system refused the state subscription".into())
        })?;
        let subscribed = borrowed(subscribed).ok_or_else(|| {
            IoReportError::Failed("the state subscription has no channels".into())
        })?;
        Ok(Self {
            api,
            subscription,
            subscribed,
            _channels: desired.into_CFType(),
            previous: None,
            names: HashMap::new(),
            subset,
        })
    }

    /// The residency of every wanted state channel over the window since the previous call. The first
    /// call takes the earlier sample, waits the priming window like the energy reader, and then reads.
    pub(crate) fn window(&mut self) -> Result<Vec<StateChannel>, IoReportError> {
        let previous = match self.previous.take() {
            Some(previous) => previous,
            None => {
                let first = self.snapshot()?;
                thread::sleep(PRIMING_WINDOW);
                first
            }
        };
        let current = self.snapshot()?;
        let delta = owned(unsafe {
            (self.api.create_samples_delta)(
                previous.as_CFTypeRef(),
                current.as_CFTypeRef(),
                ptr::null(),
            )
        })
        .ok_or_else(|| IoReportError::Failed("IOReport returned no delta".into()))?;
        self.previous = Some(current);
        Ok(self.channels_of(&delta))
    }

    fn snapshot(&self) -> Result<CFType, IoReportError> {
        owned(unsafe {
            (self.api.create_samples)(
                self.subscription.as_CFTypeRef(),
                self.subscribed.as_CFTypeRef(),
                ptr::null(),
            )
        })
        .ok_or_else(|| IoReportError::Failed("IOReport returned no sample".into()))
    }

    fn channels_of(&mut self, delta: &CFType) -> Vec<StateChannel> {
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

    /// One channel with the residency of each state. A channel with a missing name or a negative
    /// residency is dropped whole, so no partly read channel is ever used. The names of the states of
    /// a channel do not change, so they are read once per channel and only the residencies per window.
    fn channel(&mut self, reference: Ref) -> Option<StateChannel> {
        if unsafe { (self.api.channel_format)(reference) } != FORMAT_STATE {
            return None;
        }
        let group = text(unsafe { (self.api.channel_group)(reference) })?;
        let subgroup = text(unsafe { (self.api.channel_subgroup)(reference) })?;
        let name = text(unsafe { (self.api.channel_name)(reference) })?;
        if !self.subset.selects(&group, &subgroup, &name) {
            return None;
        }
        let count = unsafe { (self.api.state_count)(reference) }.clamp(0, MAX_STATES);
        let key = format!("{group}\u{1}{subgroup}\u{1}{name}");
        let names = match self
            .names
            .get(&key)
            .filter(|names| names.len() == count as usize)
        {
            Some(names) => names.clone(),
            None => {
                let names = (0..count)
                    .map(|index| text(unsafe { (self.api.state_name)(reference, index) }))
                    .collect::<Option<Vec<String>>>()?;
                self.names.insert(key, names.clone());
                names
            }
        };
        let mut states = Vec::with_capacity(names.len());
        for (index, state_name) in names.into_iter().enumerate() {
            let residency = unsafe { (self.api.state_residency)(reference, index as i32) };
            states.push(StateResidency {
                name: state_name,
                residency: u64::try_from(residency).ok()?,
            });
        }
        Some(StateChannel {
            group,
            subgroup,
            name,
            states,
        })
    }
}

/// The channels of the full list that this module reads, retained, in list order.
fn wanted_channels(api: &Api, all: &CFType, subset: activity::Subset) -> Vec<CFType> {
    let key = CFString::from_static_string(CHANNELS_KEY);
    let array = unsafe {
        CFDictionaryGetValue(
            all.as_CFTypeRef() as CFDictionaryRef,
            key.as_concrete_TypeRef().cast(),
        )
    } as CFArrayRef;
    if array.is_null() {
        return Vec::new();
    }
    let count = unsafe { CFArrayGetCount(array) }.clamp(0, MAX_ALL_CHANNELS);
    (0..count)
        .filter_map(|index| {
            let reference = unsafe { CFArrayGetValueAtIndex(array, index) };
            // The format of a channel is known only once it is sampled, so the names alone select the list.
            let group = text(unsafe { (api.channel_group)(reference) });
            let subgroup = text(unsafe { (api.channel_subgroup)(reference) });
            let name = text(unsafe { (api.channel_name)(reference) });
            let group = group?;
            let subgroup = subgroup?;
            let name = name?;
            subset
                .selects(&group, &subgroup, &name)
                .then(|| unsafe { CFType::wrap_under_get_rule(reference) })
        })
        .collect()
}
