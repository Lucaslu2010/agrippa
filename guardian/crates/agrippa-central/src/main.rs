#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let config = agrippa_central::Config::from_env()?;
    let bind = config.bind;
    let app = agrippa_central::App::new(config)?;
    let listener = tokio::net::TcpListener::bind(bind).await?;
    // No request/body/access logging: credentials and bearer frames stay private.
    eprintln!("Agrippa central listening on {}", listener.local_addr()?);
    axum::serve(
        listener,
        agrippa_central::router(app).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}
