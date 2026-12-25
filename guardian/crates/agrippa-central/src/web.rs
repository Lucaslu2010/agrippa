use axum::{
    body::Body,
    http::{HeaderValue, Request, header},
    middleware::Next,
    response::{Html, IntoResponse, Response},
};

pub async fn headers(request: Request<Body>, next: Next) -> Response {
    let mut response = next.run(request).await;
    let h = response.headers_mut();
    h.insert(header::CONTENT_SECURITY_POLICY,HeaderValue::from_static("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    response
}
pub async fn index() -> Html<&'static str> {
    Html(include_str!("../web/index.html"))
}
pub async fn javascript() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("../web/app.js"),
    )
}
pub async fn stylesheet() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        include_str!("../web/style.css"),
    )
}
pub async fn companion() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("../web/companion.js"),
    )
}
pub async fn chat() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("../web/chat.js"),
    )
}
pub async fn math() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("../../../native/desktop/GuardianUI/math.js"),
    )
}
pub async fn katex() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("../../../native/desktop/GuardianUI/vendor/katex.min.js"),
    )
}
pub async fn katex_license() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        include_str!("../../../native/desktop/GuardianUI/vendor/LICENSE.katex"),
    )
}
pub async fn mark() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "image/png")],
        &include_bytes!("../web/mark.png")[..],
    )
}
pub async fn client_metadata() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/json")],
        include_str!("../web/client-metadata.json"),
    )
}
pub async fn portrait() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "image/png")],
        &include_bytes!("../web/portrait.png")[..],
    )
}
