//! The interface of the readers that list the sessions of platforms without `loginctl`.

use super::Inventory;
use crate::section_wire::SourceStatus;

/// A reader of the sessions that are active on the machine.
pub(crate) trait Lister: Send + 'static {
    /// Lists the sessions, or says why it could not.
    fn list(&self) -> Result<Inventory, SourceStatus>;
}
