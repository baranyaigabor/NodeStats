//! Resolves the account behind a Windows security identifier.

use std::ptr;
use windows_sys::Win32::{
    Foundation::{HLOCAL, LocalFree},
    Security::{Authorization::ConvertStringSidToSidW, LookupAccountSidW, PSID, SID_NAME_USE},
};

/// The longest account or domain name the lookup accepts, in UTF-16 units.
const NAME_CAPACITY: usize = 512;

/// The `DOMAIN\name` of the account that owns `sid`, which is given in its string form such as
/// `S-1-5-18`. Returns `None` when the text is not a valid identifier or no account has it.
pub(crate) fn account_name(sid: &str) -> Option<String> {
    let wide: Vec<u16> = sid.encode_utf16().chain(Some(0)).collect();
    let mut raw: PSID = ptr::null_mut();
    if unsafe { ConvertStringSidToSidW(wide.as_ptr(), &mut raw) } == 0 {
        return None;
    }
    let account = lookup(raw);
    unsafe { LocalFree(raw as HLOCAL) };
    account
}

fn lookup(sid: PSID) -> Option<String> {
    let mut name = [0u16; NAME_CAPACITY];
    let mut domain = [0u16; NAME_CAPACITY];
    let mut name_length = u32::try_from(NAME_CAPACITY).ok()?;
    let mut domain_length = name_length;
    let mut kind: SID_NAME_USE = 0;
    let found = unsafe {
        LookupAccountSidW(
            ptr::null(),
            sid,
            name.as_mut_ptr(),
            &mut name_length,
            domain.as_mut_ptr(),
            &mut domain_length,
            &mut kind,
        )
    };
    if found == 0 {
        return None;
    }
    let name = String::from_utf16_lossy(name.get(..usize::try_from(name_length).ok()?)?);
    let domain = String::from_utf16_lossy(domain.get(..usize::try_from(domain_length).ok()?)?);
    Some(if domain.is_empty() {
        name
    } else {
        format!("{domain}\\{name}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_well_known_identifier_resolves_to_an_account_with_its_domain() {
        for sid in ["S-1-5-18", "S-1-5-19", "S-1-5-32-544"] {
            let account = account_name(sid).unwrap();
            assert!(account.contains('\\'), "{sid}: {account}");
            assert!(!account.starts_with("S-1-"), "{sid}: {account}");
        }
    }

    #[test]
    fn text_that_is_not_an_identifier_has_no_account() {
        for text in ["", "root", "Uid(Sid { sid: [1, 1] })", "S-1-"] {
            assert_eq!(account_name(text), None, "{text}");
        }
    }

    #[test]
    fn an_unassigned_identifier_has_no_account() {
        assert_eq!(account_name("S-1-5-21-1-2-3-999999"), None);
    }
}
