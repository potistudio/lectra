fn main() {
    // `build.rs` runs on the host: decide by the *target* OS so cross builds stay correct.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/macos_bridge.m");
        // No hard-coded `-mmacosx-version-min`: cc follows MACOSX_DEPLOYMENT_TARGET (tauri sets
        // it from `minimumSystemVersion`), and every 14.2+ API in the bridge is `@available`-
        // guarded / weak-linked, so `cargo test` with the default deployment target links too.
        cc::Build::new()
            .file("src/macos_bridge.m")
            .flag("-fobjc-arc")
            .flag("-fmodules")
            .flag("-Wall")
            .flag("-Wunguarded-availability-new")
            .compile("lectra_macos_bridge");
        for fw in ["Foundation", "AVFoundation", "CoreAudio", "CoreGraphics", "AppKit", "ApplicationServices"] {
            println!("cargo:rustc-link-lib=framework={fw}");
        }
    }
    tauri_build::build()
}
