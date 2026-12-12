use agrippa_protocol::AuthResponse;

pub async fn browser_auth(response: reqwest::Response) -> AuthResponse {
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let cookie = response.headers()["set-cookie"].to_str().unwrap();
    for attribute in ["Secure", "HttpOnly", "SameSite=Strict", "Path=/"] {
        assert!(cookie.contains(attribute));
    }
    let token = cookie
        .split(';')
        .next()
        .unwrap()
        .strip_prefix("__Host-agrippa_session=")
        .unwrap()
        .to_owned();
    let mut value = response.json::<serde_json::Value>().await.unwrap();
    assert!(value.get("token").is_none());
    value["token"] = serde_json::Value::String(token);
    serde_json::from_value(value).unwrap()
}
