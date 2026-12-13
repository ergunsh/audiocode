//! Thin process boundary: parse the command result, print exactly one JSON
//! value to stdout, and set the exit status. All behavior lives in the
//! `audio_engine` library.

fn main() {
    let session = match std::env::args().nth(1).as_deref() {
        Some("dev-session") => Some(audio_engine::dev_session::run_stdio()),
        Some("companion-metadata") => Some(audio_engine::cli::run_companion_metadata()),
        _ => None,
    };
    if let Some(result) = session {
        if let Err(error) = result {
            eprintln!(
                "{}",
                serde_json::json!({ "ok": false, "error": { "code": error.code, "message": error.message, "details": error.details } })
            );
            std::process::exit(1);
        }
        return;
    }
    match audio_engine::cli::run() {
        Ok(value) => println!(
            "{}",
            serde_json::to_string(&value).expect("serialize result")
        ),
        Err(error) => {
            println!(
                "{}",
                serde_json::json!({ "ok": false, "error": { "code": error.code, "message": error.message, "details": error.details } })
            );
            std::process::exit(1);
        }
    }
}
