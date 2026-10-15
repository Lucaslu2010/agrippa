//! Speech out. Emotion is prosody — rate, pitch, volume — not a voice model.
//!
//! That keeps it light: on every target this drives the *system* synthesizer,
//! so there is no bundled model and no inference cost. The same three
//! parameters map onto `AVSpeechUtterance` (iOS/macOS) and `TextToSpeech`
//! (Android), so porting is a backend swap, not a redesign.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Neutral,
    /// Good news, task completed.
    Bright,
    /// Something needs the user's attention.
    Concerned,
    /// Reassuring, winding down.
    Calm,
    /// Escalation — wants an answer now.
    Urgent,
}

impl Tone {
    /// (words-per-minute, pitch, volume 0..1)
    ///
    /// Pitch is the `say` 0–100 scale; the mobile backends take 0.5–2.0
    /// multipliers, so they divide by 50.
    // Only the macOS speak path reads this today. Kept for every platform
    // because it is the shared mapping the iOS/Android backends bind to.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn prosody(self) -> (u32, u32, f32) {
        match self {
            Tone::Neutral => (180, 50, 1.0),
            Tone::Bright => (210, 62, 1.0),
            Tone::Concerned => (185, 44, 1.0),
            Tone::Calm => (160, 46, 0.9),
            Tone::Urgent => (235, 66, 1.0),
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s {
            "bright" => Tone::Bright,
            "concerned" => Tone::Concerned,
            "calm" => Tone::Calm,
            "urgent" => Tone::Urgent,
            _ => Tone::Neutral,
        }
    }
}

/// Speak, and don't let a broken audio stack take the hub down — a secretary
/// that can't talk should still work in text.
pub async fn say(text: &str, tone: Tone) {
    if text.trim().is_empty() {
        return;
    }
    if let Err(e) = speak(text, tone).await {
        eprintln!("[voice] {e}");
    }
}

#[cfg(target_os = "macos")]
async fn speak(text: &str, tone: Tone) -> anyhow::Result<()> {
    let (rate, pitch, volume) = tone.prosody();
    // Strip `[[` so message text can't inject its own prosody commands.
    let safe = text.replace("[[", "( ");
    let script = format!("[[pbas {pitch}; volm {volume:.2}]]{safe}");
    tokio::process::Command::new("say")
        .arg("-r")
        .arg(rate.to_string())
        .arg(script)
        .status()
        .await?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
async fn speak(text: &str, tone: Tone) -> anyhow::Result<()> {
    // ponytail: Linux side clients are headless by design and never speak.
    // Android/iOS bind AVSpeechUtterance / TextToSpeech at the FFI layer using
    // Tone::prosody(), which is why that mapping lives here.
    let _ = tone;
    println!("[voice] {text}");
    Ok(())
}

/// Listen for one spoken utterance via the platform recognizer.
///
/// Deliberately shells out to a tiny native helper rather than binding
/// Speech.framework: the recognizer is Objective-C only, and the same
/// `SFSpeechRecognizer` backs iOS, so the helper ports across with just a
/// different audio session. Android swaps in `SpeechRecognizer` behind the
/// identical stdout contract.
#[cfg(target_os = "macos")]
pub async fn listen() -> anyhow::Result<String> {
    use anyhow::{Context, bail};

    let bin = std::env::var("GUARDIAN_STT").unwrap_or_else(|_| "guardian-stt".into());
    let out = tokio::process::Command::new(&bin)
        .output()
        .await
        .with_context(|| format!("running `{bin}` (build native/macos/guardian-stt.swift)"))?;

    if !out.status.success() {
        bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[cfg(not(target_os = "macos"))]
pub async fn listen() -> anyhow::Result<String> {
    anyhow::bail!("speech input is not available on this platform")
}
