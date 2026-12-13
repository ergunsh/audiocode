//! Exercise the real internal CLI boundary against ordinary SDK fixtures.
mod common;
use audio_engine::{BuildCommand, build};
use common::{fixture_path, temp_root};
use serde_json::{Value, json};
use std::{fs, process::Command};

#[test]
fn companion_query_cli_is_revision_bound_read_only_and_bounded() {
    let ir = fixture_path("section-transition-state-project.ir.json");
    let built = build(BuildCommand {
        ir_path: ir.clone(),
    })
    .unwrap();
    let original = fs::read(&ir).unwrap();
    let ir_json: Value = serde_json::from_slice(&original).unwrap();
    let source = ir_json["patterns"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap();
    let root = temp_root("companion-query");
    let options = root.join("query.json");
    let request = json!({
        "version":"companion-notes-v1", "projectHash":built.project_hash,
        "sourceId":source, "sampleRate":48000, "startFrame":0,
        "endFrame":480000, "offset":0, "limit":1
    });
    let run = |command: &str| {
        let output = Command::new(env!("CARGO_BIN_EXE_audio-engine"))
            .current_dir(&root)
            .arg(command)
            .arg("--ir")
            .arg(&ir)
            .arg("--options")
            .arg(&options)
            .output()
            .unwrap();
        (
            output.status.success(),
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        )
    };
    fs::write(&options, serde_json::to_vec(&request).unwrap()).unwrap();
    let (ok, page) = run("companion-notes");
    assert!(ok, "{page}");
    assert_eq!(page["notes"].as_array().unwrap().len(), 1);
    assert_eq!(page["notes"][0]["midi"], 57);
    assert_eq!(page["nextOffset"], 1);
    assert_eq!(page["projectHash"], built.project_hash);
    assert_eq!(fs::read(&ir).unwrap(), original);
    // Frozen audio is not prepared; the command creates no cache or artifacts.
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    let mut timeline = request.clone();
    timeline["version"] = json!("companion-timeline-v1");
    timeline.as_object_mut().unwrap().remove("sourceId");
    fs::write(&options, serde_json::to_vec(&timeline).unwrap()).unwrap();
    let (ok, page) = run("companion-timeline");
    assert!(ok, "{page}");
    assert_eq!(page["spans"][0]["id"], "fade");
    assert_eq!(page["spans"][0]["endFrame"], 96000);
    assert_eq!(page["nextOffset"], 1);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    let mut stale = request.clone();
    let grid = json!({"version":"companion-grid-v1","projectHash":built.project_hash,
        "sampleRate":48000,"startFrame":24000,"endFrame":96000});
    fs::write(&options, serde_json::to_vec(&grid).unwrap()).unwrap();
    let (ok, page) = run("companion-grid");
    assert!(ok, "{page}");
    assert_eq!(page["bars"][0]["startFrame"], 0);
    assert_eq!(page["bars"][0]["endFrame"], 96000);
    assert_eq!(page["bars"][0]["beats"][1]["frame"], 24000);
    assert_eq!(fs::read(&ir).unwrap(), original);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    stale["projectHash"] = json!("sha256:wrong-revision");
    fs::write(&options, serde_json::to_vec(&stale).unwrap()).unwrap();
    let (ok, failure) = run("companion-notes");
    assert!(!ok);
    assert_eq!(failure["error"]["code"], "STALE_COMPANION_QUERY");
    fs::write(&options, vec![b' '; 16385]).unwrap();
    let (ok, failure) = run("companion-notes");
    assert!(!ok);
    assert_eq!(failure["error"]["code"], "RESOURCE_LIMIT");
    fs::remove_dir_all(root).unwrap();
}
