//! The kind of a file, from its extension. The grouping is by name only: the scan never reads a file to tell what it is.

use serde::Serialize;

/// The groups of the space-by-type table, in the order the view shows them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Category {
    Video,
    Images,
    Audio,
    Documents,
    Archives,
    DiskImages,
    Applications,
    Other,
}

impl Category {
    pub(crate) const ALL: [Self; 8] = [
        Self::Video,
        Self::Images,
        Self::Audio,
        Self::Documents,
        Self::Archives,
        Self::DiskImages,
        Self::Applications,
        Self::Other,
    ];

    /// The category of a file name. A name without an extension, or one that only starts with a dot, is other.
    pub(crate) fn of(name: &str) -> Self {
        let Some((stem, extension)) = name.rsplit_once('.') else {
            return Self::Other;
        };
        if stem.is_empty() {
            return Self::Other;
        }
        match extension.to_ascii_lowercase().as_str() {
            "mp4" | "m4v" | "mov" | "avi" | "mkv" | "webm" | "wmv" | "flv" | "mpg" | "mpeg"
            | "m2ts" | "ts" | "vob" => Self::Video,
            "jpg" | "jpeg" | "png" | "gif" | "heic" | "heif" | "webp" | "tif" | "tiff" | "bmp"
            | "raw" | "cr2" | "cr3" | "nef" | "arw" | "dng" | "psd" | "svg" => Self::Images,
            "mp3" | "m4a" | "aac" | "wav" | "flac" | "aiff" | "aif" | "ogg" | "opus" | "wma"
            | "alac" => Self::Audio,
            "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "txt" | "md" | "rtf"
            | "odt" | "ods" | "odp" | "pages" | "numbers" | "key" | "csv" | "epub" => {
                Self::Documents
            }
            "zip" | "rar" | "7z" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "zst" | "cab" => {
                Self::Archives
            }
            "dmg" | "iso" | "img" | "sparseimage" | "sparsebundle" | "vmdk" | "vdi" | "qcow2"
            | "vhd" | "vhdx" | "ova" | "ovf" | "pvm" | "utm" => Self::DiskImages,
            "app" | "exe" | "msi" | "pkg" | "deb" | "rpm" | "apk" | "ipa" => Self::Applications,
            _ => Self::Other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Category;

    #[test]
    fn groups_by_extension_ignoring_case_and_names_without_one() {
        assert_eq!(Category::of("Holiday.MOV"), Category::Video);
        assert_eq!(Category::of("scan.pdf"), Category::Documents);
        assert_eq!(Category::of("backup.tar.gz"), Category::Archives);
        assert_eq!(Category::of("install.dmg"), Category::DiskImages);
        assert_eq!(Category::of("setup.exe"), Category::Applications);
        assert_eq!(Category::of("notes"), Category::Other);
        assert_eq!(Category::of(".profile"), Category::Other);
        assert_eq!(Category::of("data.unknownext"), Category::Other);
    }
}
