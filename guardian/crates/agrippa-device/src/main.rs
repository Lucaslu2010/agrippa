mod bridge;
mod client;
mod rtc;

#[tokio::main]
async fn main() {
    if let Err(error) = bridge::run().await {
        // Never print credentials, HTTP bodies, URLs with credentials, or peer payloads.
        eprintln!("agrippa-device: {error}");
        std::process::exit(1);
    }
}
