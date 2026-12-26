fn main() {
    println!("cargo:rerun-if-changed=../../native/stretch");
    cc::Build::new()
        .cpp(true)
        .std("c++14")
        .opt_level(3)
        .flag_if_supported("-ffp-contract=off")
        .file("../../native/stretch/stretch.cpp")
        .include("../../native/stretch/vendor")
        .compile("audiocode_stretch");
}
