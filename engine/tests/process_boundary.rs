//! Tests of the thin binary shell itself (`main.rs`): exactly one JSON
//! value on stdout, and a non-zero exit status on failure. Library-level
//! error behavior is covered by `build.rs`/`render.rs`/`import.rs`; this
//! file is the one place that actually spawns the compiled binary.

use std::process::Command;

fn engine_binary() -> &'static str {
    env!("CARGO_BIN_EXE_audio-engine")
}

#[test]
fn unknown_command_prints_one_error_json_object_and_exits_nonzero() {
    let output = Command::new(engine_binary())
        .arg("frobnicate")
        .output()
        .expect("engine binary should run");
    assert!(!output.status.success());
    assert_eq!(output.status.code(), Some(1));
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(
        stdout.lines().count(),
        1,
        "stdout must be exactly one line: {stdout}"
    );
    let value: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(value["ok"], false);
    assert_eq!(value["error"]["code"], "INVALID_COMMAND");
    assert!(value["error"]["message"].is_string());
}

#[test]
fn missing_required_argument_prints_one_error_json_object_and_exits_nonzero() {
    let output = Command::new(engine_binary())
        .args(["build"])
        .output()
        .expect("engine binary should run");
    assert!(!output.status.success());
    assert_eq!(output.status.code(), Some(1));
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(stdout.lines().count(), 1);
    let value: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(value["ok"], false);
    assert_eq!(value["error"]["code"], "INVALID_COMMAND");
}

#[test]
fn build_of_missing_file_prints_one_error_json_object_and_exits_nonzero() {
    let output = Command::new(engine_binary())
        .args(["build", "--ir", "/nonexistent/project.ir.json"])
        .output()
        .expect("engine binary should run");
    assert!(!output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(stdout.lines().count(), 1);
    let value: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(value["ok"], false);
    assert_eq!(value["error"]["code"], "IO_ERROR");
}

#[test]
fn successful_build_prints_one_json_object_and_exits_zero() {
    let ir_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/tone-project.ir.json");
    let output = Command::new(engine_binary())
        .arg("build")
        .arg("--ir")
        .arg(ir_path)
        .output()
        .expect("engine binary should run");
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(stdout.lines().count(), 1);
    let value: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(value["ok"], true);
}

#[test]
fn dev_preparation_matches_separate_native_build_and_estimate_at_every_rate() {
    let root = std::env::temp_dir().join(format!("audiocode-dev-prepare-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let options = root.join("options.json");
    for fixture in [
        "tone-project.ir.json",
        "playable-sustained.ir.json",
        "arrangement-sections.ir.json",
    ] {
        let ir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(fixture);
        for rate in [44_100, 48_000, 96_000] {
            std::fs::write(
                &options,
                serde_json::to_vec(&serde_json::json!({
                    "range":"all", "quality":"preview", "intent":"preview", "seed":0,
                    "sampleRate":rate, "encoding":"wav-f32", "tail":"truncate"
                }))
                .unwrap(),
            )
            .unwrap();
            let run = |command: &str| {
                let mut child = Command::new(engine_binary());
                child.arg(command).arg("--ir").arg(&ir);
                if command != "build" {
                    child
                        .arg("--target")
                        .arg("master")
                        .arg("--project-root")
                        .arg(&root)
                        .arg("--artifact-root")
                        .arg(&root)
                        .arg("--options")
                        .arg(&options);
                }
                let output = child.output().unwrap();
                assert!(
                    output.status.success(),
                    "{} {}: {}",
                    command,
                    fixture,
                    String::from_utf8_lossy(&output.stdout)
                );
                serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()
            };
            let combined = run("dev-prepare");
            assert_eq!(combined["build"], run("build"));
            assert_eq!(combined["estimate"], run("estimate"));
        }
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn dev_preparation_preserves_native_ir_options_and_asset_rejections() {
    let root = std::env::temp_dir().join(format!(
        "audiocode-dev-prepare-errors-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let ir = root.join("invalid.ir.json");
    let options = root.join("options.json");
    let valid_options = serde_json::json!({"range":"all", "quality":"preview", "intent":"preview", "seed":0,
        "sampleRate":48000, "encoding":"wav-f32", "tail":"truncate"});
    std::fs::write(&options, serde_json::to_vec(&valid_options).unwrap()).unwrap();
    let error = |command: &str, path: &std::path::Path| {
        let output = Command::new(engine_binary())
            .arg(command)
            .arg("--ir")
            .arg(path)
            .arg("--target")
            .arg("master")
            .arg("--project-root")
            .arg(&root)
            .arg("--artifact-root")
            .arg(&root)
            .arg("--options")
            .arg(&options)
            .output()
            .unwrap();
        assert!(!output.status.success());
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()["error"].clone()
    };
    let mut malformed: serde_json::Value =
        serde_json::from_slice(&std::fs::read(fixtures.join("tone-project.ir.json")).unwrap())
            .unwrap();
    malformed["schemaVersion"] = serde_json::json!("invalid");
    std::fs::write(&ir, serde_json::to_vec(&malformed).unwrap()).unwrap();
    assert_eq!(error("dev-prepare", &ir), error("estimate", &ir));
    let missing_asset = fixtures.join("arrangement-clips.ir.json");
    assert_eq!(
        error("dev-prepare", &missing_asset),
        error("estimate", &missing_asset)
    );
    let mut invalid_options = valid_options;
    invalid_options["sampleRate"] = serde_json::json!(123);
    std::fs::write(&options, serde_json::to_vec(&invalid_options).unwrap()).unwrap();
    let tone = fixtures.join("tone-project.ir.json");
    assert_eq!(error("dev-prepare", &tone), error("estimate", &tone));
    std::fs::remove_dir_all(root).unwrap();
}
