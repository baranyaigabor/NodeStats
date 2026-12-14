//! The source of a platform without any means to read connections.

use super::model::{Attribution, Method, Reading, Source, Support, Wanted};
use crate::engine_access::Access;

/// Reports that the platform cannot be read.
pub(super) struct Unavailable;

impl Source for Unavailable {
    fn support(&self) -> Support {
        Support {
            method: Method::None,
            attribution: Attribution::Unsupported,
        }
    }

    fn read(&self, _wanted: &[Wanted]) -> Result<Reading, Access> {
        Err(Access::Unsupported)
    }
}
