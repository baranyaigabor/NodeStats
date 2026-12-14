//! The time constants of the control channel in one place, so tests can run them fast.

use std::time::Duration;

/// Timeouts and cadences of the connection manager and of a session.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Tuning {
    /// The longest wait for the TCP connection to one address.
    pub(crate) connect_timeout: Duration,
    /// The longest wait for the TLS and WebSocket handshake.
    pub(crate) handshake_timeout: Duration,
    /// The longest wait for one write to the socket.
    pub(crate) write_timeout: Duration,
    /// The socket read timeout, which is also the pace of the session loop.
    pub(crate) poll_interval: Duration,
    /// The longest wait for `welcome` after `hello`.
    pub(crate) welcome_timeout: Duration,
    /// The shortest heartbeat interval the agent accepts from a server.
    pub(crate) min_heartbeat: Duration,
    /// How often the session looks for a change of the capabilities.
    pub(crate) capability_check: Duration,
    /// How long a connection must live before the reconnect delay starts over.
    pub(crate) stable_after: Duration,
    /// The pause between two looks at the enable switch while the channel is off.
    pub(crate) disabled_check: Duration,
    /// The pause before another attempt when the server has no control channel.
    pub(crate) unsupported_retry: Duration,
    /// The pause before another attempt when the server refused the credential.
    pub(crate) unauthorized_retry: Duration,
    /// The longest `Retry-After` the agent honours.
    pub(crate) retry_after_ceiling: Duration,
    /// How long the agent waits for the close handshake after it asked to stop.
    pub(crate) close_grace: Duration,
}

impl Default for Tuning {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(10),
            handshake_timeout: Duration::from_secs(15),
            write_timeout: Duration::from_secs(10),
            poll_interval: Duration::from_millis(100),
            welcome_timeout: Duration::from_secs(15),
            min_heartbeat: Duration::from_secs(1),
            capability_check: Duration::from_secs(2),
            stable_after: Duration::from_secs(30),
            disabled_check: Duration::from_secs(5),
            unsupported_retry: Duration::from_secs(300),
            unauthorized_retry: Duration::from_secs(60),
            retry_after_ceiling: Duration::from_secs(300),
            close_grace: Duration::from_secs(2),
        }
    }
}

#[cfg(test)]
impl Tuning {
    /// Short timeouts for loopback tests.
    pub(crate) fn fast() -> Self {
        Self {
            connect_timeout: Duration::from_secs(2),
            handshake_timeout: Duration::from_secs(2),
            write_timeout: Duration::from_secs(2),
            poll_interval: Duration::from_millis(10),
            welcome_timeout: Duration::from_secs(2),
            min_heartbeat: Duration::from_millis(50),
            capability_check: Duration::from_millis(50),
            stable_after: Duration::from_millis(400),
            disabled_check: Duration::from_millis(50),
            unsupported_retry: Duration::from_millis(300),
            unauthorized_retry: Duration::from_millis(300),
            retry_after_ceiling: Duration::from_millis(500),
            close_grace: Duration::from_millis(200),
        }
    }
}
