//! Terminal reader for the same opt-in text protocol used on iOS and the web.
use crate::client::{Api, DEFAULT_SERVER};
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use agrippa_protocol::Credentials;
use anyhow::{Result, anyhow, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use rand::{RngCore, rngs::OsRng};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, IsTerminal, Write},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;
use zeroize::Zeroizing;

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

struct Pair {
    device: String,
    aes: Aes256Gcm,
}
impl Pair {
    fn new(device: String, code: &str) -> Result<Self> {
        let compact = Zeroizing::new(
            code.chars()
                .filter(|c| !c.is_whitespace() && *c != '-')
                .collect::<String>(),
        );
        ensure!(
            compact.len() == 64 && compact.bytes().all(|c| c.is_ascii_hexdigit()),
            "Enter the 64-digit hexadecimal pairing code. If your computer shows a shorter code, update the desktop app and restart sharing. / 请输入 64 位十六进制配对码。如果电脑显示旧的短码，请更新桌面端并重新开启共享。"
        );
        let mut key = Zeroizing::new([0u8; 32]);
        for (i, byte) in key.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&compact[2 * i..2 * i + 2], 16)?;
        }
        Ok(Self {
            device,
            aes: Aes256Gcm::new((&*key).into()),
        })
    }
    fn aad(&self, id: &str, direction: &str) -> String {
        format!("agrippa-companion-v2\n{direction}\n{}\n{id}", self.device)
    }
    fn seal(&self, id: &str, data: &[u8], direction: &str) -> Result<String> {
        ensure!(
            data.len() <= 46000,
            "Shorten the message / 消息过长，请分段发送"
        );
        let mut nonce = [0; 12];
        OsRng.fill_bytes(&mut nonce);
        let binding = self.aad(id, direction);
        let payload = Payload {
            msg: data,
            aad: binding.as_bytes(),
        };
        let encrypted = self
            .aes
            .encrypt(Nonce::from_slice(&nonce), payload)
            .map_err(|_| anyhow!("Encryption failed"))?;
        Ok(B64.encode([nonce.as_slice(), &encrypted].concat()))
    }
    fn open(&self, id: &str, payload: &str) -> Result<Reply> {
        ensure!(payload.len() <= 61440, "Invalid reply");
        let sealed = B64.decode(payload).map_err(|_| anyhow!("Invalid reply"))?;
        ensure!(sealed.len() >= 28, "Incomplete reply");
        let data = self
            .aes
            .decrypt(
                Nonce::from_slice(&sealed[..12]),
                Payload {
                    msg: &sealed[12..],
                    aad: self.aad(id, "reply").as_bytes(),
                },
            )
            .map_err(|_| anyhow!("Check your pairing code / 请检查配对码"))?;
        serde_json::from_slice(&data).map_err(|_| anyhow!("Invalid reply"))
    }
}

struct Reader<'a> {
    pair: Pair,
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
        let payload = self
            .pair
            .seal(&id, &serde_json::to_vec(&message)?, "request")?;
        let result = self
            .api
            .paired_text(
                self.token,
                json!({
                    "device_id":self.pair.device,"request_id":id,"payload":payload
                }),
            )
            .await?;
        let reply = self.pair.open(&id, &result)?;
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
                    println!("\n{name}\n{}", safe(&line.text));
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
        history.remove(0);
    }
    older.append(history);
    *history = older;
}

async fn connect(api: &Api, token: &str, zh: bool) -> Result<()> {
    loop {
        let devices = api
            .devices(token)
            .await?
            .into_iter()
            .filter(|d| d.online && d.chat_available)
            .collect::<Vec<_>>();
        println!(
            "\n{}",
            localized(
                zh,
                "在电脑上打开 Agrippa → 设置 → 连接 → 配对设备，开启共享。",
                "On your computer, open Agrippa → Settings → Connection → Pair a device and enable sharing."
            )
        );
        for (index, d) in devices.iter().enumerate() {
            println!("  {}  {}", index + 1, safe(&d.name).replace('\n', " "));
        }
        if devices.is_empty() {
            println!(
                "{}",
                localized(zh, "暂无可用设备", "No devices sharing yet")
            );
        }
        let selected = input(localized(
            zh,
            "设备编号 · 回车刷新 · q 退出 > ",
            "Device number · Enter refresh · q quit > ",
        ))?;
        if selected == "q" {
            return Ok(());
        }
        let Some(device) = selected
            .parse::<usize>()
            .ok()
            .and_then(|v| v.checked_sub(1))
            .and_then(|i| devices.get(i))
        else {
            continue;
        };
        let code = Zeroizing::new(hidden_input(localized(
            zh,
            "配对码（隐藏输入）> ",
            "Pairing code (hidden) > ",
        ))?);
        let pair = match Pair::new(device.id.clone(), &code) {
            Ok(pair) => pair,
            Err(error) => {
                println!("{error}");
                continue;
            }
        };
        drop(code);
        let reader = Reader {
            pair,
            api,
            token,
            zh,
        };
        match reader.choose().await {
            Ok(()) => return Ok(()),
            Err(error) => {
                println!("{error}");
                println!(
                    "{}",
                    localized(
                        zh,
                        "请检查电脑的连接和配对码。",
                        "Check the connection and pairing code on your computer."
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
                    "Agrippa chat [--zh | --en] [--server HTTPS_ORIGIN]\nRead and chat with an online desktop. Sign up on the web. Password and pairing code are prompted privately."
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
    fn only_accept_replies_to_the_current_device_and_request() -> Result<()> {
        let code =
            "0001-0203-0405-0607-0809-0a0b-0C0d-0E0f-1011-1213-1415-1617-1819-1a1b-1c1d-1e1f";
        let peer = Pair::new("host".into(), code)?;
        let reader = Pair::new("host".into(), &code.replace('-', " ").to_ascii_uppercase())?;
        let vector_id = "a26cbf89-fc7d-44d6-9632-0aabd0849928";
        let aes256_v2_aad =
            "ECEyQ1RldoeYqbrLPS0T1KiDMkUs7_4agyFlVL8HIslpBnW2QT9Q-tb0uof-FlJ-MDnhO1V_";
        let aes256_v1_aad =
            "ECEyQ1RldoeYqbrLPS0T1KiDMkUs7_4agyFlVL8HIslpBnW2QT8D5ygEnIZ6fR8SMXjncImO";
        assert!(reader.open(vector_id, aes256_v2_aad)?.more);
        assert!(reader.open(vector_id, aes256_v1_aad).is_err());

        let id = Uuid::new_v4().to_string();
        let data = br#"{"threads":[],"more":true}"#;
        let request = peer.seal(&id, data, "request")?;
        let response = peer.seal(&id, data, "reply")?;
        assert!(reader.open(&id, &response)?.more);
        assert!(reader.open(&id, &request).is_err());
        assert!(reader.open("other", &response).is_err());
        assert!(
            Pair::new("other".into(), code)?
                .open(&id, &response)
                .is_err()
        );
        for invalid in ["abc", &"a".repeat(32), &"g".repeat(64), &"f".repeat(65)] {
            assert!(Pair::new("host".into(), invalid).is_err());
        }
        assert!(reader.open(&id, "short").is_err());
        Ok(())
    }

    #[test]
    fn handles_message_fragments_and_displays_plain_text() {
        let line = |id: &str, text: &str| Line {
            id: id.into(),
            role: "assistant".into(),
            text: text.into(),
            state: "complete".into(),
        };
        let mut messages = vec![line("one", "个片段"), line("two", "done")];
        join_older(
            &mut messages,
            vec![line("zero", "first"), line("one", "第一")],
        );
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[1].text, "第一个片段");
        assert_eq!(safe("one\u{001B}two\u{202E}\nline"), "onetwo\nline");
    }
}
