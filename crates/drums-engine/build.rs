fn main() {
    cc::Build::new()
        .cpp(true)
        .file("src/stretch_bridge.cpp")
        .include("third_party/signalsmith-stretch")
        .flag("-std=c++11")
        .opt_level(3)
        .compile("drums_stretch_bridge");
    println!("cargo:rerun-if-changed=src/stretch_bridge.cpp");
    println!("cargo:rerun-if-changed=third_party/signalsmith-stretch/signalsmith-stretch.h");

    #[cfg(target_os = "macos")]
    {
        cc::Build::new()
            .file("src/macos/bridge.c")
            .flag("-std=c11")
            .compile("drums_macos_bridge");

        println!("cargo:rustc-link-lib=framework=CoreAudio");
        println!("cargo:rustc-link-lib=framework=CoreMIDI");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
        println!("cargo:rustc-link-lib=framework=IOKit");
        println!("cargo:rerun-if-changed=src/macos/bridge.c");
    }
}
