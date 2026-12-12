mod bridge;
mod chat;
mod client;
mod rtc;

#[tokio::main]
async fn main() {
    let result = match std::env::args().nth(1).as_deref() {
        Some("chat") | None => chat::run().await,
        Some("--version" | "-V") => {
            println!("Agrippa {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => bridge::run().await,
    };
    if let Err(error) = result {
        // Never print credentials, HTTP bodies, URLs with credentials, or peer payloads.
        eprintln!("Agrippa: {error}");
        std::process::exit(1);
    }
}
