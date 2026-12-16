use crate::client::{Api, DEFAULT_SERVER};
use agrippa_protocol::{Credentials, companion::DesktopKey};
use anyhow::{Result, anyhow, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, IsTerminal, Write},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;
use zeroize::Zeroizing;

mod clock;

#[derive(Deserialize)]
struct Thread {
    id: String,
    title: String,
    chat: bool,
    busy: bool,
    revision: String,
}
#[derive(Deserialize)]
struct Line {
    id: String,
    role: String,
    text: String,
    state: String,
    #[serde(rename = "timestampMs")]
    timestamp_ms: Option<i64>,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Reply {
    error: Option<String>,
    threads: Vec<Thread>,
    more: bool,
    thread: Option<Thread>,
    messages: Vec<Line>,
    before: Option<String>,
}

struct Reader<'a> {
    device: &'a str,
    desktop: DesktopKey,
    api: &'a Api,
    token: &'a str,
    zh: bool,
}

fn localized(zh: bool, chinese: &'static str, english: &'static str) -> &'static str {
    if zh { chinese } else { english }
}
fn safe(text: &str) -> String {
    text.chars()
        .filter(|&c| {
            c == '\n'
                || c == '\t'
                || !(c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        })
        .collect()
}
fn show_prompt(label: &str) -> io::Result<()> {
    print!("{label}");
    io::stdout().flush()
}

fn hidden_input(label: &str) -> io::Result<String> {
    // Rust's terminal stdout supports Unicode on Windows, even when CONOUT$
    // interprets plain UTF-8 writes using a different console code page.
    show_prompt(label)?;
    rpassword::read_password()
}

fn input(label: &str) -> Result<String> {
    show_prompt(label)?;
    let mut value = String::new();
    ensure!(io::stdin().read_line(&mut value)? > 0, "Input closed");
    Ok(value.trim().to_owned())
}

impl Reader<'_> {
    async fn call(&self, mut message: Value) -> Result<Reply> {
        let id = Uuid::new_v4().to_string();
        message["issued"] = json!(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64);
        let (payload, reply_key) =
            self.desktop
                .seal(self.device, &id, &serde_json::to_vec(&message)?)?;
        let result = self
            .api
            .companion_text(
                self.token,
                json!({
                    "device_id":self.device,"request_id":id,"payload":payload
                }),
            )
            .await?;
        let reply: Reply = serde_json::from_slice(&reply_key.open(&result)?)
            .map_err(|_| anyhow!("Invalid reply"))?;
        if let Some(error) = &reply.error {
            let text = match error.as_str() {
                "clock" => localized(
                    self.zh,
                    "请检查两台设备的系统时间。",
                    "Check the time on both devices.",
                ),
                "changed" => localized(
                    self.zh,
                    "会话已更新。请先刷新。",
                    "This chat changed. Refresh before sending.",
                ),
                "busy" => localized(self.zh, "正在处理其他请求。", "This conversation is busy."),
                "invalid_text" => localized(
                    self.zh,
                    "消息过长，请分段发送。",
                    "Message too long. Send in parts.",
                ),
                _ => localized(
                    self.zh,
                    "会话暂时不可用。请检查电脑。",
                    "Unavailable. Check your computer.",
                ),
            };
            bail!("{text}");
        }
        Ok(reply)
    }

    async fn choose(&self) -> Result<()> {
        let mut offset = 0;
        loop {
            let page = self.call(json!({"action":"list","offset":offset})).await?;
            println!("\n{}", localized(self.zh, "对话", "Conversations"));
            println!("  0  {}", localized(self.zh, "新对话", "New chat"));
            for (i, thread) in page.threads.iter().enumerate() {
                let status = if thread.busy {
                    localized(self.zh, "处理中", "busy")
                } else if thread.chat {
                    localized(self.zh, "对话", "chat")
                } else {
                    localized(self.zh, "工作会话", "work")
                };
                println!(
                    "{:>3}  {}  · {status}",
                    i + 1,
                    safe(&thread.title).replace('\n', " ")
                );
            }
            if page.more {
                println!("  +  {}", localized(self.zh, "下一页", "Next page"));
            }
            if offset > 0 {
                println!("  -  {}", localized(self.zh, "上一页", "Previous page"));
            }
            let value = input(localized(
                self.zh,
                "编号 · 回车刷新 · q 退出 > ",
                "Number · Enter to refresh · q to quit > ",
            ))?;
            match value.as_str() {
                "q" | "/quit" => return Ok(()),
                "+" if page.more => {
                    offset += page.threads.len();
                    continue;
                }
                "-" => {
                    offset = offset.saturating_sub(20);
                    continue;
                }
                "0" => {
                    if !self.talk(None).await? {
                        return Ok(());
                    }
                }
                _ => {
                    if let Ok(n) = value.parse::<usize>()
                        && let Some(thread) = page.threads.into_iter().nth(n.wrapping_sub(1))
                        && !self.talk(Some(thread)).await?
                    {
                        return Ok(());
                    }
                }
            }
            offset = 0;
        }
    }

    async fn talk(&self, mut thread: Option<Thread>) -> Result<bool> {
        let mut before: Option<String> = None;
        let mut history: Vec<Line> = Vec::new();
        let mut load = thread.is_some();
        let mut older = false;
        let mut waiting = 0;
        println!(
            "{}",
            localized(
                self.zh,
                "/list 返回列表 · /older 读更早的消息 · /quit 退出 · 回车刷新",
                "/list conversations · /older previous messages · /quit exit · Enter refresh"
            )
        );
        loop {
            if load && let Some(current) = &thread {
                let mut request = json!({"action":"read","session":current.id});
                if older {
                    request["before"] = json!(before);
                    request["revision"] = json!(current.revision);
                }
                let mut page = self.call(request).await?;
                let next = page.thread.ok_or_else(|| anyhow!("Missing thread"))?;
                ensure!(current.id == next.id, "Conversation changed");
                if older {
                    ensure!(next.revision == current.revision, "Conversation changed");
                    join_older(&mut history, page.messages);
                } else {
                    history = std::mem::take(&mut page.messages);
                }
                before = page.before;
                thread = Some(next);
                load = false;
                older = false;
                if thread.as_ref().is_some_and(|t| t.busy) && waiting > 0 {
                    waiting -= 1;
                    tokio::time::sleep(Duration::from_millis(1800)).await;
                    load = true;
                    continue;
                }
                waiting = 0;
                if before.is_some() {
                    println!(
                        "{}",
                        localized(
                            self.zh,
                            "… 输入 /older 查看更早内容",
                            "… /older for earlier messages"
                        )
                    );
                }
                for line in &history {
                    let name = match line.role.as_str() {
                        "user" => localized(self.zh, "你", "You"),
                        "assistant" => "Agrippa",
                        _ => continue,
                    };
                    let time = line
                        .timestamp_ms
                        .and_then(clock::local_time)
                        .map(|time| format!(" · {}", safe(&time)))
                        .unwrap_or_default();
                    println!("\n{name}{time}\n{}", safe(&line.text));
                    if line.state == "interrupted" {
                        println!("{}", localized(self.zh, "[已中断]", "[interrupted]"));
                    }
                }
                if thread.as_ref().is_some_and(|t| !t.chat) {
                    println!(
                        "\n{}",
                        localized(
                            self.zh,
                            "发送会另开纯文本对话，带入最近最多 20 轮，长消息会节选。原会话不变。",
                            "Sending continues in a new text chat with up to 20 recent turns. Long messages may be excerpted. The original stays unchanged."
                        )
                    );
                }
            }
            let busy = thread.as_ref().is_some_and(|t| t.busy);
            let value = input(if busy {
                localized(
                    self.zh,
                    "处理中，回车刷新 > ",
                    "Working, Enter to refresh > ",
                )
            } else {
                "\n> "
            })?;
            match value.as_str() {
                "/quit" => return Ok(false),
                "/list" => return Ok(true),
                "/older" if before.is_some() => {
                    load = true;
                    older = true;
                    continue;
                }
                "/older" => {
                    println!("{}", localized(self.zh, "已是最早内容", "Start of history"));
                    continue;
                }
                "" => {
                    load = thread.is_some();
                    continue;
                }
                _ if busy => {
                    println!(
                        "{}",
                        localized(
                            self.zh,
                            "未发送，请刷新后再试。",
                            "Not sent. Refresh first."
                        )
                    );
                    continue;
                }
                _ if value.len() > 16384 => {
                    println!("{}", localized(self.zh, "消息过长。", "Message too long."));
                    continue;
                }
                _ => {}
            }
            let mut request =
                json!({"action":"send","text":value,"messageID":Uuid::new_v4().to_string()});
            if let Some(selected) = &thread {
                request["session"] = json!(selected.id);
                request["revision"] = json!(selected.revision);
                if !selected.chat {
                    request["action"] = json!("continue");
                }
            }
            let answer = loop {
                match self.call(request.clone()).await {
                    Ok(receipt) => break Some(receipt),
                    Err(error) => {
                        println!("{error}");
                        if input(localized(
                            self.zh,
                            "r 使用同一编号重试，回车返回列表 > ",
                            "r to retry with the same ID, Enter for list > ",
                        ))? != "r"
                        {
                            break None;
                        }
                    }
                }
            };
            let Some(answer) = answer else {
                return Ok(true);
            };
            let accepted = answer
                .thread
                .ok_or_else(|| anyhow!("Check the conversation list for confirmation"))?;
            ensure!(accepted.chat, "Unexpected receipt");
            thread = Some(accepted);
            waiting = 55;
            println!(
                "{}",
                localized(
                    self.zh,
                    "已送达，正在等待回复…",
                    "Delivered. Waiting for a reply…"
                )
            );
            load = true;
        }
    }
}

fn join_older(history: &mut Vec<Line>, mut older: Vec<Line>) {
    if let (Some(tail), Some(head)) = (older.last_mut(), history.first())
        && tail.id == head.id
        && tail.role == head.role
    {
        tail.text.push_str(&head.text);
        tail.timestamp_ms = tail.timestamp_ms.or(head.timestamp_ms);
        history.remove(0);
    }
    older.append(history);
    *history = older;
}

async fn connect(api: &Api, token: &str, zh: bool) -> Result<()> {
    let mut auto_open = true;
    loop {
        let devices = api
            .devices(token)
            .await?
            .into_iter()
            .filter(|d| d.online && d.chat_available)
            .filter_map(|d| {
                let desktop = DesktopKey::parse(d.chat_public_key.as_deref()?).ok()?;
                Some((d, desktop))
            })
            .collect::<Vec<_>>();
        let selected = if auto_open && devices.len() == 1 {
            0
        } else {
            if devices.is_empty() {
                println!(
                    "{}",
                    localized(
                        zh,
                        "暂无可用电脑。请在电脑上登录同一账号，并在「设置 → 连接」中检查共享。",
                        "No desktops available. Sign in on your computer with the same account and check sharing in Settings → Connection.",
                    )
                );
            }
            for (index, (d, _)) in devices.iter().enumerate() {
                println!("  {}  {}", index + 1, safe(&d.name).replace('\n', " "));
            }
            let choice = input(localized(
                zh,
                "设备编号 · 回车刷新 · q 退出 > ",
                "Device number · Enter refresh · q quit > ",
            ))?;
            if choice == "q" {
                return Ok(());
            }
            if choice.is_empty() {
                auto_open = true;
                continue;
            }
            let Some(index) = choice.parse::<usize>().ok().and_then(|v| v.checked_sub(1)) else {
                continue;
            };
            index
        };
        let Some((device, desktop)) = devices.into_iter().nth(selected) else {
            continue;
        };
        println!("\n{}", safe(&device.name).replace('\n', " "));
        let reader = Reader {
            device: &device.id,
            desktop,
            api,
            token,
            zh,
        };
        match reader.choose().await {
            Ok(()) => return Ok(()),
            Err(error) => {
                auto_open = false;
                println!("{error}");
                println!(
                    "{}",
                    localized(
                        zh,
                        "请检查电脑是否在线并允许共享。",
                        "Check that your computer is online and sharing.",
                    )
                );
            }
        }
    }
}

pub async fn run() -> Result<()> {
    let mut zh = std::env::var("LANG")
        .unwrap_or_default()
        .to_lowercase()
        .starts_with("zh");
    let mut server = DEFAULT_SERVER.to_string();
    let mut args = std::env::args().skip(2);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--zh" => zh = true,
            "--en" => zh = false,
            "--server" => {
                server = args
                    .next()
                    .ok_or_else(|| anyhow!("Specify the server origin"))?
            }
            "-h" | "--help" => {
                println!(
                    "Agrippa chat [--zh | --en] [--server HTTPS_ORIGIN]\nRead and chat with an online desktop. Sign in with the same account as your desktop. Your password is prompted privately."
                );
                return Ok(());
            }
            _ => bail!("See Agrippa chat --help"),
        }
    }
    ensure!(
        io::stdin().is_terminal() && io::stdout().is_terminal(),
        "Open Agrippa chat in an interactive terminal"
    );
    let api = Api::new(&server)?;
    println!(
        "Agrippa   ·   {}\n{} {}/#register",
        safe(&api.server),
        localized(zh, "注册账户", "Sign up"),
        safe(&api.server)
    );
    let username = input(localized(zh, "用户名 > ", "Username > "))?;
    if username.is_empty() {
        return Ok(());
    }
    let password = hidden_input(localized(
        zh,
        "账户密码（隐藏输入）> ",
        "Account password (hidden) > ",
    ))?;
    let session = api
        .authenticate(Credentials { username, password })
        .await
        .map_err(|_| {
            anyhow!(
                "{}",
                localized(
                    zh,
                    "登录失败，请检查用户名、密码和网络。",
                    "Sign-in failed. Check your account and network."
                )
            )
        })?;
    let token = Zeroizing::new(session.token);
    let result = connect(&api, &token, zh).await;
    if api.logout(&token).await.is_err() {
        eprintln!(
            "{}",
            localized(
                zh,
                "未能确认服务端退出。可在官网登录后退出其他会话。",
                "Sign-out unconfirmed. End other sessions on the website."
            )
        );
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_message_fragments_and_displays_plain_text() {
        let line = |id: &str, text: &str| Line {
            id: id.into(),
            role: "assistant".into(),
            text: text.into(),
            state: "complete".into(),
            timestamp_ms: None,
        };
        let mut messages = vec![line("one", "个片段"), line("two", "done")];
        messages[0].timestamp_ms = Some(1_800_000_000_000);
        join_older(
            &mut messages,
            vec![line("zero", "first"), line("one", "第一")],
        );
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[1].text, "第一个片段");
        assert_eq!(messages[1].timestamp_ms, Some(1_800_000_000_000));
        assert_eq!(messages[2].timestamp_ms, None);
        assert_eq!(safe("one\u{001B}two\u{202E}\nline"), "onetwo\nline");
    }
}
