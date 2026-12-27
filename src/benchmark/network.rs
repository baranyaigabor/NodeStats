//! The network speed test: ping, jitter, download and upload of a host, measured by its agent.
//!
//! It is a kind of benchmark run (`mode: network`) with the same run lock, cancellation and history. It measures to
//! Apple's public network, or to the nearest LibreSpeed server when that fails, and never to a NodeStats server. The behaviour is specified in
//! `docs/plans/network-speed-test-providers.md`, and the wire types are in `shared/src/sections/benchmark-network.ts`.
//!
//! The module uses only the standard library threads, the `rustls` already in the crate and a small HTTP/1.1 client
//! of its own, so no async runtime is needed.

pub(crate) mod engine;
pub(crate) mod live;
pub(crate) mod settings;
pub(crate) mod wire;

mod apple;
mod endpoint;
mod http;
mod librespeed;
mod server;
mod stats;
mod transfer;

#[cfg(test)]
mod tests;

pub(crate) use engine::{Inputs, Timing};
