//! Writing into live terminal sessions, without a GUI.
//!
//! The obvious approach — `ioctl(TIOCSTI)` to push characters into another
//! process's tty — no longer works. Both macOS and Linux disabled it, because
//! it let any process forge keystrokes into a terminal it didn't own. Verified
//! on macOS 26: the constant is still defined, and the call returns EPERM.
//!
//! So we use each terminal's own supported API instead:
//!
//! - **Terminal.app** — `do script ... in <tab>`, which runs a command in an
//!   *existing* tab. No multiplexer needed, no accessibility permissions.
//! - **tmux / screen** — `send-keys` / `stuff`, for sessions inside a
//!   multiplexer, and the only option on Linux.
//!
//! All are headless CLI calls; none require a GUI automation bridge.

use anyhow::{Context, Result, bail};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mux {
    Tmux,
    Screen,
    /// Terminal.app, addressed by window id.
    TerminalApp,
}

#[derive(Debug, Clone, Serialize)]
pub struct Session {
    pub mux: Mux,
    /// tmux session name, screen's `pid.name`, or `term:<window-id>`.
    pub name: String,
    /// What is running in it — lets a caller avoid a tab already busy in an agent.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub running: String,
}

/// Every live session we can write into.
pub async fn sessions() -> Vec<Session> {
    let mut out = Vec::new();

    if let Ok(o) = tokio::process::Command::new("tmux")
        .args(["list-sessions", "-F", "#{session_name}"])
        .output()
        .await
        && o.status.success()
    {
        out.extend(
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(|l| Session {
                    mux: Mux::Tmux,
                    name: l.trim().to_string(),
                    running: String::new(),
                }),
        );
    }

    // `screen -ls` exits non-zero when listing, so parse regardless of status.
    if let Ok(o) = tokio::process::Command::new("screen")
        .arg("-ls")
        .output()
        .await
    {
        out.extend(
            String::from_utf8_lossy(&o.stdout)
                .lines()
                // Session lines are indented and look like "12345.name (Detached)".
                .filter_map(|l| l.split_whitespace().next().filter(|t| t.contains('.')))
                .map(|t| Session {
                    mux: Mux::Screen,
                    name: t.to_string(),
                    running: String::new(),
                }),
        );
    }

    out.extend(terminal_app_tabs().await);
    out
}

/// Terminal.app tabs, one entry per window.
///
/// Only the selected tab of each window is addressable: `do script in tab N of
/// window id X` targets by index, but AppleScript cannot reliably enumerate
/// per-tab identity, so we address the window and let Terminal pick its front
/// tab. That matches how someone actually uses it — the tab they're looking at.
#[cfg(target_os = "macos")]
async fn terminal_app_tabs() -> Vec<Session> {
    const SCRIPT: &str = r#"
tell application "Terminal"
  set out to ""
  repeat with w in windows
    try
      set t to selected tab of w
      set out to out & (id of w as text) & tab & (processes of t as text) & linefeed
    end try
  end repeat
  return out
end tell"#;

    let Ok(o) = tokio::process::Command::new("osascript")
        .args(["-e", SCRIPT])
        .output()
        .await
    else {
        return Vec::new();
    };
    if !o.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&o.stdout)
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .map(|(id, procs)| Session {
            mux: Mux::TerminalApp,
            name: format!("term:{}", id.trim()),
            running: procs.trim().to_string(),
        })
        .collect()
}

#[cfg(not(target_os = "macos"))]
async fn terminal_app_tabs() -> Vec<Session> {
    Vec::new()
}

/// Type `text` into a session and press Enter.
///
/// The session must already exist — we never create one, because a caller
/// naming an unknown session is a mistake worth surfacing, not a reason to
/// spawn a shell somewhere unexpected.
pub async fn send(session: &str, text: &str) -> Result<()> {
    if text
        .chars()
        .any(|c| c == '\n' || c == '\r' || c.is_control())
    {
        bail!("send one line at a time without control characters");
    }
    let target = sessions()
        .await
        .into_iter()
        .find(|s| s.name == session)
        .with_context(|| format!("no live session named `{session}`"))?;

    let out = match target.mux {
        Mux::Tmux => {
            let first = tokio::process::Command::new("tmux")
                // Literal mode + `--`: text is data, never interpreted as key names or flags.
                .args(["send-keys", "-l", "-t", session, "--", text])
                .output()
                .await?;
            if !first.status.success() {
                bail!(
                    "{:?}: {}",
                    target.mux,
                    String::from_utf8_lossy(&first.stderr).trim()
                );
            }
            tokio::process::Command::new("tmux")
                .args(["send-keys", "-t", session, "Enter"])
                .output()
                .await?
        }
        Mux::Screen => {
            // `screen -X stuff` interprets `^X` as control-character escapes (e.g. `^M`, `^C`).
            if text.contains('^') {
                bail!("screen stuff refuses caret (`^`) control-escape characters");
            }
            tokio::process::Command::new("screen")
                // `-p 0` is required. Without an explicit window target, screen
                // exits 0 and silently discards the text.
                .args([
                    "-S",
                    session,
                    "-p",
                    "0",
                    "-X",
                    "stuff",
                    &format!("{text}\n"),
                ])
                .output()
                .await?
        }
        Mux::TerminalApp => {
            let id = session.trim_start_matches("term:");
            // Quotes and backslashes would otherwise break out of the AppleScript
            // string literal and run as script.
            let escaped = text.replace('\\', r"\\").replace('"', "\\\"");
            let script = format!(
                r#"tell application "Terminal" to do script "{escaped}" in selected tab of window id {id}"#
            );
            tokio::process::Command::new("osascript")
                .args(["-e", &script])
                .output()
                .await?
        }
    };

    if !out.status.success() {
        bail!(
            "{:?}: {}",
            target.mux,
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// End-to-end against a real multiplexer: inject a command and read back
    /// what the shell actually printed. Anything less doesn't prove injection.
    #[tokio::test]
    async fn injects_into_a_live_screen_session() {
        let name = "guardian_inject_test";
        let log = std::env::temp_dir().join("guardian_inject.log");
        let _ = std::fs::remove_file(&log);

        let spawned = tokio::process::Command::new("screen")
            .args(["-dmS", name, "bash", "--norc"])
            .status()
            .await;
        if !spawned.map(|s| s.success()).unwrap_or(false) {
            eprintln!("skip: screen unavailable");
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;

        // Some CI/container environments provide the `screen` binary but do
        // not allow it to keep a socket alive. That is an unavailable test
        // fixture, not a terminal injection failure.
        if !sessions().await.iter().any(|s| s.name.contains(name)) {
            eprintln!("skip: screen started but no live session was available");
            return;
        }

        let full = sessions()
            .await
            .into_iter()
            .find(|s| s.name.contains(name))
            .expect("session")
            .name;
        send(&full, &format!("echo INJECTED > {}", log.display()))
            .await
            .expect("send");
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;

        let got = std::fs::read_to_string(&log).unwrap_or_default();
        let _ = tokio::process::Command::new("screen")
            .args(["-S", &full, "-X", "quit"])
            .status()
            .await;
        let _ = std::fs::remove_file(&log);

        assert!(
            got.contains("INJECTED"),
            "shell should have run the injected command, got {got:?}"
        );
    }

    #[tokio::test]
    async fn refuses_unknown_session_and_multiline() {
        assert!(send("definitely-not-a-session", "ls").await.is_err());
        assert!(send("any", "a\nb").await.is_err());
    }

    /// Quotes must not escape the AppleScript string and execute as script.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn terminal_app_quotes_are_escaped() {
        let Some(tab) = sessions()
            .await
            .into_iter()
            .find(|s| s.mux == Mux::TerminalApp)
        else {
            eprintln!("skip: no Terminal.app window open");
            return;
        };
        let log = std::env::temp_dir().join("guardian_quote.log");
        let _ = std::fs::remove_file(&log);

        send(&tab.name, &format!(r#"echo "a\"b" > {}"#, log.display()))
            .await
            .expect("send");
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;

        let got = std::fs::read_to_string(&log).unwrap_or_default();
        let _ = std::fs::remove_file(&log);
        assert!(
            got.contains(r#"a"b"#),
            "quoted text should survive intact, got {got:?}"
        );
    }
}
