//! Thin process boundary: parse the command result, print exactly one JSON
//! value to stdout, and set the exit status. All behavior lives in the
//! `audio_engine` library.

fn main() {
    if std::env::args().nth(1).as_deref() == Some("dev-session") {
        if let Err(error) = audio_engine::dev_session::run_stdio() {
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
