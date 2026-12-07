use super::*;
use std::{net::Ipv4Addr, time::Duration};

#[test]
fn proxy_trust_requires_opt_in_and_a_loopback_socket() {
    let mut headers = HeaderMap::new();
    headers.insert("x-real-ip", "203.0.113.9".parse().unwrap());
    headers.insert("x-forwarded-for", "198.51.100.77".parse().unwrap());
    headers.insert("cf-connecting-ip", "198.51.100.88".parse().unwrap());
    for peer in ["127.0.0.1:42", "[::1]:42", "[::ffff:127.0.0.1]:42"] {
        let peer: SocketAddr = peer.parse().unwrap();
        assert_eq!(
            client_ip(false, peer, &headers).unwrap(),
            canonical_ip(peer.ip())
        );
        assert_eq!(
            client_ip(true, peer, &headers).unwrap(),
            "203.0.113.9".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            client_ip(true, peer, &HeaderMap::new()).unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
        assert!(client_ip(false, peer, &HeaderMap::new()).is_ok());
    }
    for peer in ["192.0.2.12:42", "[2001:db8::12]:42"] {
        let peer: SocketAddr = peer.parse().unwrap();
        for trusted in [true, false] {
            assert_eq!(client_ip(trusted, peer, &headers).unwrap(), peer.ip());
            assert_eq!(
                client_ip(trusted, peer, &HeaderMap::new()).unwrap(),
                peer.ip()
            );
        }
    }
    headers.insert("x-real-ip", "not-an-ip".parse().unwrap());
    assert!(client_ip(true, "192.0.2.12:42".parse().unwrap(), &headers).is_ok());
}

#[test]
fn trusted_proxy_requires_exactly_one_bare_ip() {
    let peer = "127.0.0.1:1234".parse().unwrap();
    for invalid in [
        "",
        "203.0.113.1, 203.0.113.2",
        "203.0.113.1:80",
        "[2001:db8::1]",
        "[2001:db8::1]:80",
        "example.com",
        "2001:db8::1%lo0",
        " 203.0.113.1",
        "203.0.113.1 ",
    ] {
        let mut h = HeaderMap::new();
        h.insert("x-real-ip", invalid.parse().unwrap());
        assert_eq!(
            client_ip(true, peer, &h).unwrap_err().0,
            StatusCode::BAD_REQUEST,
            "{invalid:?}"
        );
    }
    let mut h = HeaderMap::new();
    h.append("x-real-ip", "203.0.113.1".parse().unwrap());
    h.append("x-real-ip", "203.0.113.1".parse().unwrap());
    assert!(client_ip(true, peer, &h).is_err());
    h.insert("x-real-ip", HeaderValue::from_bytes(&[0xff]).unwrap());
    assert!(client_ip(true, peer, &h).is_err());
    for (input, expected) in [
        ("203.0.113.1", "203.0.113.1"),
        ("::ffff:203.0.113.1", "203.0.113.1"),
        ("2001:0db8:0:0::1", "2001:db8::1"),
    ] {
        h.insert("x-real-ip", input.parse().unwrap());
        assert_eq!(
            client_ip(true, peer, &h).unwrap(),
            expected.parse::<IpAddr>().unwrap()
        );
    }
}

#[test]
fn rate_budgets_are_bounded_expire_and_canonicalize() {
    let start = Instant::now();
    let a = "203.0.113.1".parse().unwrap();
    let b = "203.0.113.2".parse().unwrap();
    let mut rate = RateLimiter::default();
    for _ in 0..12 {
        rate.check_at(a, start).unwrap();
    }
    assert_eq!(
        rate.check_at(a, start).unwrap_err().0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert!(
        rate.check_at("::ffff:203.0.113.1".parse().unwrap(), start)
            .is_err()
    );
    rate.check_at(b, start).unwrap();
    assert!(
        rate.check_at(a, start + Duration::from_millis(59_999))
            .is_err()
    );
    rate.check_at(a, start + Duration::from_secs(60)).unwrap();
    assert_eq!(rate.entries.len(), 1);
    // Populate directly to avoid O(n²) setup while testing the real admission bound.
    rate.entries = (1..=10_000)
        .map(|n| (IpAddr::V4(Ipv4Addr::from(n)), (start, 0)))
        .collect();
    assert!(rate.check_at(a, start).is_err());
    rate.check_at(IpAddr::V4(Ipv4Addr::from(1)), start).unwrap();
    assert_eq!(rate.entries.len(), 10_000);
    rate.check_at(a, start + Duration::from_secs(60)).unwrap();
    assert_eq!(rate.entries.len(), 1);
}

#[tokio::test]
async fn password_admission_keeps_guards_until_cancelled_blocking_work_finishes() {
    let work = Arc::new(PasswordWork::new());
    let a = "203.0.113.1".parse().unwrap();
    let b = "203.0.113.2".parse().unwrap();
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, finish) = std::sync::mpsc::channel();
    let worker = work.clone();
    let task = tokio::spawn(async move {
        worker
            .run(a, move || {
                started.send(()).unwrap();
                finish.recv().unwrap();
                Ok(())
            })
            .await
    });
    ready.await.unwrap();
    assert_eq!(work.global.available_permits(), 1);
    assert_eq!(
        work.run(a, || Ok(())).await.unwrap_err().0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert!(work.run(b, || Ok(())).await.is_ok());
    assert_eq!(work.global.available_permits(), 1);
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert!(work.run(a, || Ok(())).await.is_err());
    assert!(
        work.run("::ffff:203.0.113.1".parse().unwrap(), || Ok(()))
            .await
            .is_err()
    );
    assert!(work.run(b, || Ok(())).await.is_ok());
    release.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while work.global.available_permits() != 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(work.active.lock().unwrap().is_empty());
    assert!(work.run(a, || Ok(())).await.is_ok());
}

#[tokio::test]
async fn password_admission_releases_on_error_panic_and_global_rejection() {
    let work = Arc::new(PasswordWork::new());
    let ip = "2001:db8::1".parse().unwrap();
    assert_eq!(
        work.run(ip, || Err::<(), _>(ApiError::unauthorized()))
            .await
            .unwrap_err()
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        work.run(ip, || -> ApiResult<()> { panic!("synthetic worker panic") })
            .await
            .unwrap_err()
            .0,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(work.global.available_permits(), 2);
    assert!(work.active.lock().unwrap().is_empty());
    let both = work.global.clone().acquire_many_owned(2).await.unwrap();
    assert_eq!(
        work.run(ip, || Ok(())).await.unwrap_err().0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert!(work.active.lock().unwrap().is_empty());
    drop(both);
    assert!(work.run(ip, || Ok(())).await.is_ok());
}
