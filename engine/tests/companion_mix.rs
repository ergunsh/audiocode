//! Actual framed native command and PCM boundary; ordinary SDK fixture inputs.
mod common;
use audio_engine::{BuildCommand, build};
use common::{fixture_path, temp_root};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Cursor, Read, Write},
    process::{Command, Stdio},
};

#[test]
fn native_playback_rejects_retired_modes_before_opening_a_project() {
    for (mode, profile, expected) in [
        (
            "fast",
            "limiter-envelope-audition-v1",
            "INVALID_PLAYBACK_MODE",
        ),
        ("exact", "exact-playback-v1", "INVALID_PLAYBACK_MODE"),
        (
            "interactive",
            "exact-playback-v1",
            "INVALID_PLAYBACK_PROFILE",
        ),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_audio-engine"))
            .args([
                "dev-session",
                "--ir",
                "/nonexistent/project.ir.json",
                "--target",
                "master",
                "--project-root",
                "/nonexistent",
                "--artifact-root",
                "/nonexistent/.audio",
                "--options",
                "/nonexistent/options.json",
                "--playback-mode",
                mode,
                "--playback-profile",
                profile,
            ])
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        let failure: Value = serde_json::from_slice(&output.stderr).unwrap();
        assert_eq!(failure["error"]["code"], expected);
    }
}

#[test]
fn companion_bus_mix_stdio_acknowledges_identity_and_changes_real_pcm() {
    let root = temp_root("companion-mix-stdio");
    let ir = fixture_path("companion-bus-mix.ir.json");
    let hash = build(BuildCommand {
        ir_path: ir.clone(),
    })
    .unwrap()
    .project_hash;
    let options = root.join("options.json");
    fs::write(&options,serde_json::to_vec(&json!({"range":"all","quality":"preview","intent":"preview","seed":0,"sampleRate":48000,"encoding":"wav-f32","tail":"auto"})).unwrap()).unwrap();
    let mut engine = Command::new(env!("CARGO_BIN_EXE_audio-engine"));
    engine
        .arg("dev-session")
        .arg("--ir")
        .arg(ir)
        .arg("--target")
        .arg("master")
        .arg("--project-root")
        .arg(&root)
        .arg("--artifact-root")
        .arg(root.join(".audio"))
        .arg("--options")
        .arg(options)
        .arg("--playback-mode")
        .arg("interactive")
        .arg("--playback-profile")
        .arg("interactive-audition-v3");
    engine.arg("--resource-budget-bytes");
    for (budget, expected) in [
        (0, "INVALID_COMMAND"),
        (1 << 20, "RESOURCE_LIMIT"),
        (1 << 31, "INVALID_COMMAND"),
    ] {
        let output = Command::new(engine.get_program())
            .args(engine.get_args())
            .arg(budget.to_string())
            .output()
            .unwrap();
        assert!(!output.status.success());
        let error = &serde_json::from_slice::<Value>(&output.stderr).unwrap()["error"];
        assert_eq!(error["code"], expected);
        if expected == "RESOURCE_LIMIT" {
            let details = &error["details"];
            assert_eq!(details["reason"], "session-state-limit");
            assert_eq!(details["limitBytes"], budget);
            assert!(details["requestedBytes"].as_u64().unwrap() > budget);
        }
    }
    let allowed = 32 * 1024 * 1024;
    let mut child = engine
        .arg(allowed.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let commands = [
        json!({"type":"apply-mix","requestId":"bad","projectHash":"stale","expectedGeneration":0,"generation":1,"adjustments":[]}),
        json!({"type":"apply-mix","requestId":"mute","projectHash":hash,"expectedGeneration":0,"generation":1,"adjustments":[{"kind":"bus","id":"mix-main","trimDb":0,"mute":true,"solo":true}]}),
        json!({"type":"advance","requestId":"silent","startFrame":0,"endFrame":2400}),
        json!({"type":"apply-mix","requestId":"reset","projectHash":hash,"expectedGeneration":1,"generation":2,"adjustments":[]}),
        json!({"type":"seek","requestId":"origin","targetFrame":0}),
        json!({"type":"advance","requestId":"restored","startFrame":0,"endFrame":2400}),
        json!({"type":"apply-mix","requestId":"sources","projectHash":hash,"expectedGeneration":2,"generation":3,"adjustments":[{"kind":"pattern","id":"mix-a","trimDb":0,"mute":true,"solo":false},{"kind":"pattern","id":"mix-b","trimDb":0,"mute":true,"solo":false}]}),
        json!({"type":"seek","requestId":"source-origin","targetFrame":0}),
        json!({"type":"advance","requestId":"source-silent","startFrame":0,"endFrame":2400}),
        json!({"type":"apply-mix","requestId":"solo-source","projectHash":hash,"expectedGeneration":3,"generation":4,"adjustments":[{"kind":"pattern","id":"mix-a","trimDb":0,"mute":false,"solo":true}]}),
        json!({"type":"seek","requestId":"solo-origin","targetFrame":0}),
        json!({"type":"advance","requestId":"solo-audio","startFrame":0,"endFrame":2400}),
        json!({"type":"close","requestId":"close"}),
    ];
    let mut stdin = child.stdin.take().unwrap();
    for mut command in commands {
        command["protocol"] = json!("native-dev-session-v21");
        let header = serde_json::to_vec(&command).unwrap();
        stdin
            .write_all(&(header.len() as u32).to_be_bytes())
            .unwrap();
        stdin.write_all(&header).unwrap();
        stdin.write_all(&0_u32.to_be_bytes()).unwrap();
    }
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let mut reader = Cursor::new(&output.stdout);
    let mut frames = Vec::new();
    while reader.position() < output.stdout.len() as u64 {
        let mut length = [0_u8; 4];
        reader.read_exact(&mut length).unwrap();
        let size = u32::from_be_bytes(length) as usize;
        assert!(size <= 65536);
        let mut header = vec![0; size];
        reader.read_exact(&mut header).unwrap();
        reader.read_exact(&mut length).unwrap();
        let size = u32::from_be_bytes(length) as usize;
        assert!(size <= 1024 * 1024);
        let mut payload = vec![0; size];
        reader.read_exact(&mut payload).unwrap();
        frames.push((serde_json::from_slice::<Value>(&header).unwrap(), payload));
    }
    assert_eq!(frames.len(), 14);
    assert_eq!(frames[0].0["protocol"], "native-dev-session-v21");
    let opened = &frames[0].0;
    assert_eq!(opened["resourceBudgetBytes"], allowed);
    let reserved: u64 = [
        "preparationBytesBound",
        "completeStateBytesBound",
        "pendingPcmBytesBound",
        "preparedPcmBytes",
        "preparedKernelBytes",
    ]
    .iter()
    .map(|key| opened[*key].as_u64().unwrap())
    .sum();
    assert_eq!(opened["reservedResourceBytes"], reserved);
    assert!(reserved <= allowed);
    assert_eq!(frames[0].0["playbackMode"], "interactive");
    assert_eq!(frames[0].0["playbackProfile"], "interactive-audition-v3");
    assert!(frames[0].0.get("preFaderDependencyHash").is_none());
    assert!(frames[3].0.get("routedBranchDependencies").is_none());
    assert!(frames[5].0.get("checkpointHash").is_none());
    assert_eq!(frames[1].0["error"]["code"], "STALE_MIX");
    assert_eq!(frames[2].0["type"], "mix-applied");
    assert_eq!(frames[2].0["applied"]["mixGeneration"], 1);
    assert_ne!(frames[0].0["takeId"], frames[2].0["applied"]["takeId"]);
    assert_eq!(frames[3].0["takeId"], frames[2].0["applied"]["takeId"]);
    let samples = |bytes: &[u8]| {
        bytes[44..]
            .chunks_exact(4)
            .map(|part| f32::from_le_bytes(part.try_into().unwrap()))
            .collect::<Vec<_>>()
    };
    assert!(samples(&frames[3].1).iter().all(|sample| *sample == 0.0));
    let restored = samples(&frames[6].1);
    assert!(restored.iter().all(|sample| sample.is_finite()));
    assert!(restored.iter().any(|sample| sample.abs() > 0.01));
    assert_eq!(frames[6].0["takeId"], frames[5].0["takeId"]);
    assert_eq!(frames[7].0["applied"]["mixGeneration"], 3);
    assert!(samples(&frames[9].1).iter().all(|sample| *sample == 0.0));
    assert_eq!(frames[9].0["takeId"], frames[8].0["takeId"]);
    assert_eq!(frames[10].0["applied"]["mixGeneration"], 4);
    let solo = samples(&frames[12].1);
    assert!(solo.iter().all(|sample| sample.is_finite()));
    assert!(solo.iter().any(|sample| sample.abs() > 0.01));
    assert_ne!(solo, restored);
    assert_eq!(frames[12].0["takeId"], frames[11].0["takeId"]);
    fs::remove_dir_all(root).unwrap();
}
