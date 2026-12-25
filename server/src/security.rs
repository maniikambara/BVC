//! Runs around every request: refuses changes that other websites ask for, and adds the
//! headers that limit what a page may do.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};

pub struct Policy {
    /// The host in PUBLIC_URL, for proxies that change the Host header.
    pub public_host: Option<String>,
    pub trust_proxy: bool,
}

/// Only our own files run as code. Pictures may also come from memory (previews, crops).
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; \
    img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; \
    form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const PERMISSIONS: &str = "camera=(self), microphone=(self), display-capture=(self), \
    fullscreen=(self), geolocation=(), payment=(), usb=(), serial=(), hid=(), midi=()";

pub async fn guard(State(policy): State<Arc<Policy>>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let websocket = headers.contains_key(header::UPGRADE);
    let reads = matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
    if (websocket || !reads) && !same_site(headers, &policy) {
        return (
            StatusCode::FORBIDDEN,
            "This request came from another website",
        )
            .into_response();
    }
    let api = req.uri().path().starts_with("/api/");
    let https = headers
        .get("x-forwarded-proto")
        .is_some_and(|v| v == "https");

    let mut res = next.run(req).await;
    let out = res.headers_mut();
    let mut set = |name: HeaderName, value: &'static str| {
        out.entry(name).or_insert(HeaderValue::from_static(value));
    };
    set(header::CONTENT_SECURITY_POLICY, CSP);
    set(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    set(header::X_FRAME_OPTIONS, "DENY");
    // Room links and reset pages stay private when someone follows a link out.
    set(header::REFERRER_POLICY, "no-referrer");
    set(HeaderName::from_static("permissions-policy"), PERMISSIONS);
    set(
        HeaderName::from_static("cross-origin-opener-policy"),
        "same-origin",
    );
    set(
        HeaderName::from_static("cross-origin-resource-policy"),
        "same-origin",
    );
    // Files are checked for a newer version each time, so an update never mixes old and new ones.
    set(
        header::CACHE_CONTROL,
        if api { "no-store" } else { "no-cache" },
    );
    if https {
        set(header::STRICT_TRANSPORT_SECURITY, "max-age=31536000");
    }
    res
}

/// Browsers send Origin with every change and every WebSocket. Programs that don't send it
/// don't carry a browser's cookies either.
fn same_site(headers: &HeaderMap, policy: &Policy) -> bool {
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let Some(origin) = headers.get(header::ORIGIN) else {
        return true;
    };
    let Some(host) = origin
        .to_str()
        .ok()
        .and_then(|o| o.split_once("://"))
        .map(|(_, h)| h)
    else {
        return false;
    };
    let is = |other: Option<&str>| other.is_some_and(|o| o.eq_ignore_ascii_case(host));
    is(get("host"))
        || is(policy.public_host.as_deref())
        || (policy.trust_proxy && is(get("x-forwarded-host")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(pairs: &[(&'static str, &str)], trust_proxy: bool) -> bool {
        let headers = pairs
            .iter()
            .map(|(k, v)| (HeaderName::from_static(k), v.parse().unwrap()))
            .collect();
        let policy = Policy {
            public_host: Some("call.example.com".into()),
            trust_proxy,
        };
        same_site(&headers, &policy)
    }

    #[test]
    fn only_our_own_pages_may_change_things() {
        assert!(check(&[("host", "localhost:8080")], false));
        assert!(check(
            &[
                ("host", "localhost:8080"),
                ("origin", "http://localhost:8080")
            ],
            false
        ));
        assert!(check(
            &[
                ("host", "127.0.0.1:8080"),
                ("origin", "https://call.example.com")
            ],
            false
        ));
        for bad in [
            "https://evil.example",
            "https://call.example.com.evil.example",
            "null",
            "https://x.call.example.com",
        ] {
            assert!(
                !check(&[("host", "localhost:8080"), ("origin", bad)], false),
                "{bad}"
            );
        }
        let forwarded = [
            ("host", "bvc"),
            ("x-forwarded-host", "my.example"),
            ("origin", "https://my.example"),
        ];
        assert!(check(&forwarded, true));
        assert!(!check(&forwarded, false));
    }
}
