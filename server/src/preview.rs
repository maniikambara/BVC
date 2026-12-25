//! Title and description of a link in the chat. The server fetches the page, so the website never
//! sees who is reading the chat.
//!
//! Fetching an address that someone typed is risky: it could point into the server's own network.
//! Only https on the usual port is fetched, only from public addresses (checked on the address
//! that is really connected to), without following redirects, and only the start of the page.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::{Query, State},
    Json,
};
use futures_util::StreamExt;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{AuthError, AuthUser};
use crate::state::Shared;

const MAX_READ: usize = 256 * 1024;

struct PublicOnly;

impl Resolve for PublicOnly {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?;
            let public: Vec<SocketAddr> = found.filter(|a| is_public(a.ip())).collect();
            if public.is_empty() {
                return Err("not a public address".into());
            }
            Ok(Box::new(public.into_iter()) as Addrs)
        })
    }
}

fn is_public(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => public_v4(v4),
        IpAddr::V6(v6) => public_v6(v6),
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || a == 0
        || a >= 240
        || (a == 100 && (64..128).contains(&b)) // shared by providers
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b == 18 || b == 19)))
}

/// Only normal internet addresses (2000::/3), and none that wrap an IPv4 address.
fn public_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    (s[0] & 0xe000) == 0x2000
        && s[0] != 0x2002
        && !(s[0] == 0x2001 && (s[1] < 0x200 || s[1] == 0xdb8))
}

pub fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .dns_resolver(Arc::new(PublicOnly))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .https_only(true)
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(6))
        .user_agent("BVC link preview")
        .build()
        .expect("preview client")
}

/// The address, if it is one we are willing to fetch.
fn allowed(url: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(url).ok()?;
    // A name is checked when it is looked up. An address written in the link is never looked up.
    let host = url.host_str()?;
    let is_name = host.contains('.') && !host.starts_with('[') && host.parse::<IpAddr>().is_err();
    (url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && is_name)
        .then_some(url)
}

#[derive(Deserialize)]
pub struct Link {
    url: String,
}

/// GET /api/preview?url= - `{ title, description, site }`, or `{}` when there is nothing to show.
pub async fn preview(
    user: AuthUser,
    State(state): State<Shared>,
    Query(q): Query<Link>,
) -> Result<Json<Value>, AuthError> {
    let nothing = || Ok(Json(json!({})));
    let Some(client) = &state.previews else {
        return nothing();
    };
    if q.url.len() > 2000
        || !state
            .limits
            .allow("preview", user.id, 30, Duration::from_secs(60))
    {
        return nothing();
    }
    let Some(url) = allowed(&q.url) else {
        return nothing();
    };
    let site = url
        .host_str()
        .unwrap_or_default()
        .trim_start_matches("www.")
        .to_string();
    let Some(page) = fetch(client, url).await else {
        return nothing();
    };
    let title = meta(&page, "og:title").or_else(|| tag_text(&page, "title"));
    let Some(title) = title else { return nothing() };
    let description = meta(&page, "og:description").or_else(|| meta(&page, "description"));
    Ok(Json(
        json!({ "title": title, "description": description, "site": site }),
    ))
}

async fn fetch(client: &reqwest::Client, url: reqwest::Url) -> Option<String> {
    let res = client
        .get(url)
        .header("accept", "text/html")
        .send()
        .await
        .ok()?;
    let html = res
        .headers()
        .get("content-type")?
        .to_str()
        .ok()?
        .starts_with("text/html");
    if !res.status().is_success() || !html {
        return None;
    }
    let mut page = Vec::new();
    let mut body = res.bytes_stream();
    while let Some(Ok(chunk)) = body.next().await {
        page.extend_from_slice(&chunk);
        if page.len() >= MAX_READ {
            page.truncate(MAX_READ);
            break;
        }
    }
    Some(String::from_utf8_lossy(&page).into_owned())
}

/// The `content` of `<meta property="{name}">` or `<meta name="{name}">`.
fn meta(page: &str, name: &str) -> Option<String> {
    let lower = page.to_ascii_lowercase(); // same byte positions as `page`
    let mut at = 0;
    while let Some(start) = lower[at..].find("<meta").map(|i| at + i) {
        let end = start + lower[start..].find('>')?;
        let tag = &page[start..end];
        let is = |attr| attribute(tag, attr).is_some_and(|v| v.eq_ignore_ascii_case(name));
        if is("property") || is("name") {
            if let Some(text) = attribute(tag, "content").and_then(tidy) {
                return Some(text);
            }
        }
        at = end;
    }
    None
}

fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let lower = tag.to_ascii_lowercase();
    let start = lower.find(&format!(" {name}="))? + name.len() + 2;
    let quote = tag[start..]
        .chars()
        .next()
        .filter(|c| matches!(c, '"' | '\''))?;
    let rest = &tag[start + 1..];
    rest.find(quote).map(|end| &rest[..end])
}

fn tag_text(page: &str, tag: &str) -> Option<String> {
    let lower = page.to_ascii_lowercase();
    let start = lower.find(&format!("<{tag}"))?;
    let open = start + lower[start..].find('>')? + 1;
    let end = open + lower[open..].find(&format!("</{tag}"))?;
    tidy(&page[open..end])
}

/// Plain text on one line, at most 200 characters. The page shows it as text, never as HTML.
fn tidy(text: &str) -> Option<String> {
    let mut text = text.to_string();
    for (code, ch) in [
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&quot;", "\""),
        ("&#39;", "'"),
        ("&#x27;", "'"),
        ("&nbsp;", " "),
        ("&amp;", "&"),
    ] {
        text = text.replace(code, ch);
    }
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = line
        .chars()
        .filter(|c| !crate::auth::is_invisible(*c))
        .take(200)
        .collect();
    (!short.is_empty()).then_some(short)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_reaches_into_private_networks() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fe80::1",
            "fd00::1",
            "::ffff:127.0.0.1",
            "2002:7f00:1::",
            "64:ff9b::7f00:1",
            "2001::1",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn only_plain_https_links() {
        for bad in [
            "http://example.com",
            "https://127.0.0.1/",
            "https://[::1]/",
            "https://localhost/",
            "https://2130706433/",
            "https://example.com:8443/",
            "https://user:pw@example.com/",
            "file:///etc/passwd",
            "nonsense",
        ] {
            assert!(allowed(bad).is_none(), "{bad}");
        }
        assert!(allowed("https://example.com/a?b=c").is_some());
    }

    #[tokio::test]
    async fn names_that_point_home_are_refused() {
        let name: Name = "localhost".parse().unwrap();
        assert!(PublicOnly.resolve(name).await.is_err());
    }

    #[test]
    fn reads_titles_and_descriptions() {
        let page = "<html><HEAD><Title>\n Plain &amp; simple </title>\
            <meta property='og:description' content='It&#39;s &lt;b&gt;here'></head>";
        assert_eq!(tag_text(page, "title").as_deref(), Some("Plain & simple"));
        assert_eq!(
            meta(page, "og:description").as_deref(),
            Some("It's <b>here")
        );
        assert_eq!(meta(page, "og:title"), None);
        assert_eq!(meta("<meta name=\"x", "x"), None);
    }
}
