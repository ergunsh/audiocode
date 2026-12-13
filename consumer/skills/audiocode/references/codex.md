# Codex visible preview handoff

Resolve the browser capabilities exposed by the current host. The desired result
is a visible, selected companion project that the human can play and give feedback
on. A background verification browser is a separate activity, not the handoff.

For an in-app browser, start/reuse with automatic opening disabled, then open the
fresh returned URL in a VISIBLE tab. Explicitly select visible: true if that host
API exposes it. Do not assume a tool called open creates a visible window;
headless automation defaults do not qualify. Avoid consuming the one-use URL in
an automated check before opening the human tab.

If a visible in-app opener is unavailable, use ordinary npm run dev (without
--no-open) to open the system browser. With a compatible running instance this
reuses the server and opens a new human listener. When attaching via host tools,
use dev-attach for a fresh one-use URL rather than reusing an expired/consumed one.
If all visible opening paths are blocked, state that and supply a fresh manual
Open/Play link. Preserve the user's chosen browser when one is specified.

Leave the preview open and its server alive for human feedback. Human Play
unlocks browser audio. Observe the project and ready state when tools permit;
only perform additional browser tests when requested or diagnosing a problem.
Do not claim hearing from a screenshot, moving clock or scheduled native buffers.
Edits update the same preview; an export is a separate explicit user request.
Never stop a borrowed server or close the human listener as verification cleanup.
Bootstrap URLs are private local capabilities; never put them in public reports.
