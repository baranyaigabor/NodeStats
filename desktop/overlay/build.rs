fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/window_frames.m");
        cc::Build::new()
            .file("src/window_frames.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("window_frames");
        for framework in [
            "ScreenCaptureKit",
            "CoreMedia",
            "CoreGraphics",
            "QuartzCore",
            "AppKit",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
}
