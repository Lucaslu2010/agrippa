use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

fn provider(base_url: String) -> Provider {
    Provider {
        id: "security-fixture".into(),
        base_url,
        allow_insecure_loopback: true,
        models: vec!["fixture-model".into()],
        api_key_env: None,
        api_key: Some("synthetic-bearer-marker".into()),
    }
}

#[tokio::test]
async fn invalid_endpoint_never_connects_with_inline_or_environment_key() {
    let trap = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = trap.local_addr().unwrap();
    let client = crate::endpoint::client(Duration::from_secs(2))
        .build()
        .unwrap();
    for from_env in [false, true] {
        for userinfo in [false, true] {
            let base = if userinfo {
                format!("http://127.0.0.1:80@{address}")
            } else {
                format!("http://{address}")
            };
            let mut p = provider(base);
            p.allow_insecure_loopback = userinfo; // Userinfo remains invalid even with HTTP opt-in.
            if from_env {
                p.api_key = None;
                p.api_key_env = Some("PATH".into());
            }
            assert!(Cascade::discover_models(&p).await.is_err());
            assert!(
                Cascade::try_one_http(&client, &p, "fixture", "s", "u")
                    .await
                    .is_err()
            );
        }
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(150), trap.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn discovery_inference_proxy_and_fallback_never_follow_redirects() {
    let trap = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let source = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", source.local_addr().unwrap());
    let destination = format!("http://{}/capture", trap.local_addr().unwrap());
    let serving = tokio::spawn(async move {
        for _ in 0..4 {
            let (mut socket, _) = source.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let mut buffer = [0; 1024];
                let size = socket.read(&mut buffer).await.unwrap();
                assert!(size > 0 && request.len() < 16_384);
                request.extend_from_slice(&buffer[..size]);
            }
            assert!(
                String::from_utf8_lossy(&request)
                    .to_ascii_lowercase()
                    .contains("authorization: bearer synthetic-bearer-marker")
            );
            let body = "synthetic-bearer-marker must not reach diagnostics";
            socket.write_all(format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: {destination}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        }
    });
    let p = provider(base.clone());
    let error = Cascade::discover_models(&p).await.unwrap_err().to_string();
    assert!(error.contains("307") && !error.contains("synthetic-bearer-marker"));
    let direct = Cascade::new(vec![p.clone()]);
    let error = Cascade::try_one_http(direct.http.as_ref().unwrap(), &p, "fixture", "s", "u")
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("307") && !error.contains("synthetic-bearer-marker"));
    let target = provider("http://127.0.0.1:9".into());
    let proxy = Cascade::new(vec![target.clone()]).with_proxy(Some(&base));
    let error = Cascade::try_one_http(proxy.http.as_ref().unwrap(), &target, "fixture", "s", "u")
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("307"), "{error}");
    let fallback = Cascade::new(vec![target.clone()])
        .with_fallback_proxy(Some(&base))
        .unwrap();
    let client = fallback
        .fallback_http
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .clone();
    let error = Cascade::try_one_http(&client, &target, "fixture", "s", "u")
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("307"), "{error}");
    tokio::time::timeout(Duration::from_secs(3), serving)
        .await
        .unwrap()
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(150), trap.accept())
            .await
            .is_err()
    );
}

#[test]
fn provider_debug_does_not_show_credential_or_endpoint_userinfo() {
    let p = provider("https://private-user:private-password@example.test".into());
    let output = format!("{p:?}");
    for marker in [
        "private-user",
        "private-password",
        "synthetic-bearer-marker",
    ] {
        assert!(!output.contains(marker));
    }
}

#[test]
fn invalid_strict_proxy_does_not_fall_back_to_direct() {
    let c = Cascade::new(vec![provider("https://example.test".into())])
        .with_proxy(Some("http://[invalid"));
    assert!(c.http.is_none());
}
