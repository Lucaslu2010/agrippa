//! The 秘书 loop.
//!
//! Every decision — is this done, does it need the user, or can I drive an
//! agent myself — is the model's call. This file routes and enforces; it never
//! judges. The one hard rule the code keeps is that the model may only act on
//! agents and projects that actually exist.

use crate::cascade::Cascade;
use crate::voice::{self, Tone};
use anyhow::Result;
use serde::Deserialize;
use serde_json::{Value, json};

const SYSTEM: &str = r#"You are a secretary coordinating coding agents across the user's devices.

You decide, on your own:
- whether a task is finished,
- whether something must be escalated to the user,
- or whether you can drive an agent to resolve it yourself.

Prefer solving it yourself. Escalate only when the user's intent is genuinely
ambiguous, when the action is destructive or irreversible, or when you are
blocked without their input.

Two ways to delegate:
- `project` — run a fresh agent in that project directory. Use this by default.
- `terminal` — type into a terminal session the user already has open. Use this
  only when the work belongs to a session already in progress.

Reply with ONLY a JSON object:
{"action":"delegate","agent":"<id>","project":"<name>","prompt":"<instruction>","tool":"claude|codex","say":"<short spoken line>","tone":"neutral|bright|concerned|calm|urgent"}
{"action":"delegate","agent":"<id>","terminal":"<session>","prompt":"<one line to type>","say":"...","tone":"..."}
{"action":"report","say":"<what to tell the user>","tone":"..."}
{"action":"ask","say":"<the question>","tone":"..."}
{"action":"done","say":"<closing line>","tone":"..."}

Keep `say` to one sentence — it is spoken aloud."#;

#[derive(Debug, Deserialize)]
pub struct Decision {
    pub action: String,
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub terminal: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub tool: String,
    #[serde(default)]
    pub say: String,
    #[serde(default)]
    pub tone: String,
}

/// Pull the decision out of the reply, tolerating prose or fences around it.
pub fn parse(reply: &str) -> Result<Decision> {
    let start = reply
        .find('{')
        .ok_or_else(|| anyhow::anyhow!("no JSON in reply: {reply}"))?;
    let end = reply
        .rfind('}')
        .ok_or_else(|| anyhow::anyhow!("unterminated JSON: {reply}"))?;
    if start > end {
        anyhow::bail!("malformed JSON braces in reply: {reply}");
    }
    Ok(serde_json::from_str(&reply[start..=end])?)
}

impl Decision {
    pub fn tone(&self) -> Tone {
        Tone::from_str(&self.tone)
    }
}

/// One turn of judgment. `context` is the running record of what has happened.
pub async fn decide(brain: &Cascade, context: &str) -> Result<Decision> {
    parse(&brain.chat(SYSTEM, context).await?)
}

/// Speak the decision and return the delegation to run, if any.
pub async fn act(d: &Decision, known_agents: &[String]) -> Option<(String, Value)> {
    voice::say(&d.say, d.tone()).await;

    if d.action != "delegate" {
        return None;
    }
    // The model picks from what exists; a hallucinated agent id is not a target.
    if !known_agents.contains(&d.agent) {
        eprintln!("[hub] unknown agent `{}` (have: {known_agents:?})", d.agent);
        return None;
    }
    if !d.terminal.is_empty() {
        return Some((
            d.agent.clone(),
            json!({"terminal": d.terminal, "prompt": d.prompt}),
        ));
    }
    if d.project.is_empty() {
        eprintln!("[hub] delegate needs a project or terminal");
        return None;
    }
    let tool = if d.tool.is_empty() { "claude" } else { &d.tool };
    Some((
        d.agent.clone(),
        json!({"project": d.project, "prompt": d.prompt, "tool": tool}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_around_prose_and_fences() {
        let d = parse("Sure!\n```json\n{\"action\":\"done\",\"say\":\"All set.\"}\n```").unwrap();
        assert_eq!(d.action, "done");
        assert_eq!(d.say, "All set.");
    }

    #[test]
    fn rejects_reversed_braces_without_panicking() {
        assert!(parse("} reversed {").is_err());
    }

    #[tokio::test]
    async fn delegation_requires_a_real_agent() {
        let mut d: Decision = serde_json::from_str(
            r#"{"action":"delegate","agent":"ghost","project":"p","prompt":"go"}"#,
        )
        .unwrap();
        assert!(
            act(&d, &["mac".into()]).await.is_none(),
            "hallucinated agent must not run"
        );

        d.agent = "mac".into();
        let (agent, task) = act(&d, &["mac".into()]).await.expect("real agent runs");
        assert_eq!(agent, "mac");
        // Tool must default rather than reaching the agent empty.
        assert_eq!(task["tool"], "claude");
    }

    #[tokio::test]
    async fn routes_terminal_mode_without_a_project() {
        let d: Decision = serde_json::from_str(
            r#"{"action":"delegate","agent":"mac","terminal":"123.work","prompt":"make test"}"#,
        )
        .unwrap();
        let (_, task) = act(&d, &["mac".into()])
            .await
            .expect("terminal delegate runs");
        assert_eq!(task["terminal"], "123.work");
        assert!(
            task.get("project").is_none(),
            "terminal mode must not send a project"
        );
    }

    #[tokio::test]
    async fn rejects_delegate_with_no_target() {
        let d: Decision =
            serde_json::from_str(r#"{"action":"delegate","agent":"mac","prompt":"go"}"#).unwrap();
        assert!(
            act(&d, &["mac".into()]).await.is_none(),
            "needs project or terminal"
        );
    }
}
