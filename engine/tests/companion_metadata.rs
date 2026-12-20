//! Exercise the real internal CLI boundary against ordinary SDK fixtures.
mod common;
use audio_engine::{BuildCommand, build};
use common::{fixture_path, temp_root};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

fn read_pages(root: &Path, ir: &Path, lines: &str) -> Vec<Value> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_audio-engine"))
        .current_dir(root)
        .arg("companion-metadata")
        .arg("--ir")
        .arg(ir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(lines.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>()
}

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
    let expected_notes = page;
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
    let expected_timeline = page;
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
    let expected_grid = page;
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
    // The persistent reader must have the same strict query semantics and
    // output as the three one-shot commands, without preparing the audio.
    let burst = |lines: &str| read_pages(&root, &ir, lines);
    let pages = burst(&format!(
        "{request}\n{timeline}\n{grid}\n{stale}\n{{\"version\":\"companion-waveform-v1\"}}\n{{\n{request}\n"
    ));
    assert_eq!(pages.len(), 7);
    assert_eq!(pages[0], expected_notes);
    assert_eq!(pages[1], expected_timeline);
    assert_eq!(pages[2], expected_grid);
    assert_eq!(pages[3]["error"]["code"], "STALE_COMPANION_QUERY");
    assert_eq!(pages[4]["error"]["code"], "INVALID_COMPANION_QUERY");
    assert_eq!(pages[5]["ok"], false);
    assert_eq!(pages[6], expected_notes);
    for incomplete in [" ".repeat(16385), request.to_string()] {
        let pages = burst(&incomplete);
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0]["error"]["code"], "RESOURCE_LIMIT");
    }
    assert_eq!(fs::read(&ir).unwrap(), original);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn companion_reads_dense_arrangement_even_when_json_outweighs_the_snapshot() {
    // Each event has three nested objects. 16k triggers exceed the default
    // 64 MiB JSON reservation even though the typed events easily fit.
    let mut score: Value =
        serde_json::from_slice(&fs::read(fixture_path("arrangement-sections.ir.json")).unwrap())
            .unwrap();
    let events = score["patterns"]["arrangement-drums"]["events"]
        .as_array_mut()
        .unwrap();
    let mut event = events[0].clone();
    events.clear();
    for index in 0..16384 {
        event["id"] = json!(format!("hit-{index}"));
        event["occurrenceIndex"] = json!(index);
        event["onset"]["numerator"] = json!(index.to_string());
        events.push(event.clone());
    }
    let section = &mut score["sections"]["verse"];
    section["lengthBeats"]["numerator"] = json!("16384");
    for key in ["cycleBeats", "durationBeats"] {
        section["sources"][0][key]["numerator"] = json!("16384");
    }
    score["standalone"]["arrangement"]["durationBeats"]["numerator"] = json!("32768");
    let root = temp_root("companion-dense");
    let ir = root.join("score.json");
    fs::write(&ir, serde_json::to_vec(&score).unwrap()).unwrap();
    drop(score);
    let hash = build(BuildCommand {
        ir_path: ir.clone(),
    })
    .unwrap()
    .project_hash;
    let timeline = json!({"version":"companion-timeline-v1","projectHash":hash,
        "sampleRate":48000,"startFrame":0,"endFrame":96000,"offset":0,"limit":512});
    let notes = json!({"version":"companion-notes-v1","projectHash":hash,"sourceId":"arrangement-drums",
        "sampleRate":48000,"startFrame":0,"endFrame":96000,"offset":0,"limit":2});
    let grid = json!({"version":"companion-grid-v1","projectHash":hash,
        "sampleRate":48000,"startFrame":0,"endFrame":96000});
    let pages = read_pages(&root, &ir, &format!("{timeline}\n{grid}\n{notes}\n"));
    assert_eq!(pages.len(), 3, "{pages:?}");
    assert_eq!(pages[0]["spans"][0]["id"], "verse");
    assert_eq!(pages[1]["bars"][0]["startFrame"], 0);
    assert_eq!(pages[2]["notes"][0]["onsetFrame"], 0);
    assert_eq!(pages[2]["nextOffset"], 2);
    fs::remove_dir_all(root).unwrap();
}
