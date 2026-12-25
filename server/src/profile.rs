//! Display name, bio, status, colour and profile picture of the signed-in account.
//!
//! A picture is never stored as uploaded. It is decoded, turned upright, cut to a centred square,
//! scaled to 256x256 and written again as a PNG. That drops metadata (like GPS positions) and
//! anything hidden in the file, and means the browser only ever receives an image this server made.

use std::io::Cursor;
use std::time::Duration;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use image::{imageops::FilterType, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use crate::auth::{check_display_name, AuthError, AuthUser};
use crate::events::announce;
use crate::state::Shared;

/// Largest upload accepted. The web client sends a small cropped picture, far below this.
pub const MAX_UPLOAD: usize = 2 * 1024 * 1024;
/// Pictures outside this size are refused before decoding, so a small file can't expand to gigabytes.
const MIN_SIDE: u32 = 32;
const MAX_SIDE: u32 = 4096;
/// Width and height of the stored picture.
const OUTPUT_SIDE: u32 = 256;
/// Changes allowed per account within `WINDOW`. Decoding costs CPU.
const MAX_CHANGES: usize = 10;
const WINDOW: Duration = Duration::from_secs(600);
/// Pictures decoded at the same time, over all accounts.
static DECODING: Semaphore = Semaphore::const_new(2);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileChanges {
    display_name: Option<String>,
    bio: Option<String>,
    accent: Option<String>,
    status: Option<String>,
}

const ACCENTS: &[&str] = &["", "blue", "teal", "green", "orange", "pink", "red"];
const STATUSES: &[&str] = &["online", "idle", "busy", "dnd", "invisible"];
const MAX_BIO: usize = 190;

/// PATCH /api/me - change what others see. Fields that are left out stay as they are, and so do
/// the email and login.
pub async fn update(
    mut user: AuthUser,
    State(state): State<Shared>,
    Json(body): Json<ProfileChanges>,
) -> Result<Json<Value>, AuthError> {
    if !state.limits.allow("profile", user.id, 30, WINDOW) {
        return Err(AuthError::Slow(
            "You changed your profile too often. Try again in a few minutes",
        ));
    }
    let renamed = body.display_name.is_some();
    if let Some(name) = body.display_name {
        user.display_name = name.trim().to_string();
        check_display_name(&user.display_name)?;
    }
    if let Some(bio) = body.bio {
        user.bio = bio
            .trim()
            .chars()
            .filter(|c| *c == '\n' || !c.is_control())
            .collect();
        if user.bio.chars().count() > MAX_BIO {
            return Err(AuthError::BadInput("A bio can have at most 190 characters"));
        }
    }
    if let Some(accent) = body.accent {
        if !ACCENTS.contains(&accent.as_str()) {
            return Err(AuthError::BadInput("That colour doesn't exist"));
        }
        user.accent = accent;
    }
    if let Some(status) = body.status {
        if !STATUSES.contains(&status.as_str()) {
            return Err(AuthError::BadInput("That status doesn't exist"));
        }
        user.status = status;
    }
    sqlx::query("UPDATE users SET display_name = ?, bio = ?, accent = ?, status = ? WHERE id = ?")
        .bind(&user.display_name)
        .bind(&user.bio)
        .bind(&user.accent)
        .bind(&user.status)
        .bind(user.id)
        .execute(&state.auth.db)
        .await?;
    state.auth.forget_cached();
    if renamed {
        state.update_profile(user.id, Some(&user.display_name), None);
    }
    let before = state.hub.presence(user.id);
    state.hub.set_status(user.id, &user.status);
    announce(&state, user.id, before).await;
    Ok(Json(user.json()))
}

/// PUT /api/me/avatar - the body is the picture (JPG, PNG or WebP).
pub async fn set_avatar(
    user: AuthUser,
    State(state): State<Shared>,
    body: Bytes,
) -> Result<Json<Value>, AuthError> {
    if body.is_empty() {
        return Err(AuthError::BadInput("Choose a picture first"));
    }
    if !state.limits.allow("avatar", user.id, MAX_CHANGES, WINDOW) {
        return Err(AuthError::TooManyChanges);
    }
    let _slot = DECODING.acquire().await.map_err(|_| AuthError::Internal)?;
    let (png, version) = tokio::task::spawn_blocking(move || make_avatar(&body))
        .await
        .map_err(|_| AuthError::Internal)?
        .map_err(AuthError::BadInput)?;

    let mut tx = state.auth.db.begin().await?;
    sqlx::query(
        "INSERT INTO user_avatars (user_id, image) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE image = VALUES(image)",
    )
    .bind(user.id)
    .bind(&png)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE users SET avatar_version = ? WHERE id = ?")
        .bind(&version)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    state.auth.forget_cached();
    state.update_profile(user.id, None, Some(Some(version.clone())));
    Ok(Json(json!({ "avatar": version })))
}

/// DELETE /api/me/avatar - go back to the letter avatar.
pub async fn remove_avatar(
    user: AuthUser,
    State(state): State<Shared>,
) -> Result<Json<Value>, AuthError> {
    let mut tx = state.auth.db.begin().await?;
    sqlx::query("DELETE FROM user_avatars WHERE user_id = ?")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE users SET avatar_version = NULL WHERE id = ?")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state.auth.forget_cached();
    state.update_profile(user.id, None, Some(None));
    Ok(Json(json!({ "avatar": null })))
}

#[derive(Deserialize)]
pub struct AvatarQuery {
    /// The fingerprint the page knows. When it is the current one, the picture may be cached for good.
    v: Option<String>,
}

/// GET /api/users/{id}/avatar - for signed-in accounts only.
pub async fn avatar(
    _user: AuthUser,
    Path(id): Path<u64>,
    Query(q): Query<AvatarQuery>,
    headers: HeaderMap,
    State(state): State<Shared>,
) -> Result<Response, AuthError> {
    let row: Option<(String, Vec<u8>)> = sqlx::query_as(
        "SELECT u.avatar_version, a.image FROM users u JOIN user_avatars a ON a.user_id = u.id
         WHERE u.id = ? AND u.avatar_version IS NOT NULL AND u.is_disabled = 0",
    )
    .bind(id)
    .fetch_optional(&state.auth.db)
    .await?;
    let Some((version, image)) = row else {
        return Err(AuthError::NotFound);
    };

    let etag = format!("\"{version}\"");
    let cache = if q.v.as_deref() == Some(version.as_str()) {
        "private, max-age=31536000, immutable"
    } else {
        "private, no-cache"
    };
    let unchanged = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == etag);
    let common = [
        (header::ETAG, etag),
        (header::CACHE_CONTROL, cache.to_string()),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
    ];
    if unchanged {
        return Ok((StatusCode::NOT_MODIFIED, common).into_response());
    }
    Ok((
        StatusCode::OK,
        common,
        [(header::CONTENT_TYPE, "image/png")],
        image,
    )
        .into_response())
}

/// The stored picture (PNG bytes) and its fingerprint, or what to tell the person.
fn make_avatar(bytes: &[u8]) -> Result<(Vec<u8>, String), &'static str> {
    const UNREADABLE: &str = "That picture can't be read";
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| UNREADABLE)?;
    // The file's content decides, not its name or the type the browser claimed.
    if !matches!(
        reader.format(),
        Some(ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP)
    ) {
        return Err("Use a JPG, PNG or WebP picture");
    }
    let mut decoder = reader.into_decoder().map_err(|_| UNREADABLE)?;
    let (w, h) = decoder.dimensions();
    if w < MIN_SIDE || h < MIN_SIDE {
        return Err("The picture is too small. Use at least 32 by 32 pixels");
    }
    if w > MAX_SIDE || h > MAX_SIDE {
        return Err("The picture is too large. Use at most 4096 by 4096 pixels");
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(128 * 1024 * 1024);
    decoder.set_limits(limits).map_err(|_| UNREADABLE)?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder).map_err(|_| UNREADABLE)?;
    img.apply_orientation(orientation);

    let side = img.width().min(img.height());
    let (x, y) = ((img.width() - side) / 2, (img.height() - side) / 2);
    let square = img
        .crop_imm(x, y, side, side)
        .resize_exact(OUTPUT_SIDE, OUTPUT_SIDE, FilterType::Lanczos3)
        .to_rgba8();
    let mut png = Vec::new();
    square
        .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
        .map_err(|_| UNREADABLE)?;

    let digest = Sha256::digest(&png);
    let version: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    Ok((png, version))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{
        codecs::jpeg::JpegEncoder, codecs::webp::WebPEncoder, ExtendedColorType, Rgb, RgbImage,
    };

    fn picture(w: u32, h: u32) -> RgbImage {
        RgbImage::from_fn(w, h, |x, y| Rgb([(x % 256) as u8, (y % 256) as u8, 120]))
    }
    fn png(img: &RgbImage) -> Vec<u8> {
        let mut out = vec![];
        img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }
    fn dimensions(png: &[u8]) -> (u32, u32) {
        image::load_from_memory(png)
            .map(|i| (i.width(), i.height()))
            .unwrap()
    }

    #[test]
    fn png_jpeg_and_webp_become_one_square_png() {
        let img = picture(640, 480);
        let mut jpeg = vec![];
        JpegEncoder::new_with_quality(&mut jpeg, 85)
            .encode_image(&img)
            .unwrap();
        let mut webp = vec![];
        WebPEncoder::new_lossless(&mut webp)
            .encode(img.as_raw(), 640, 480, ExtendedColorType::Rgb8)
            .unwrap();
        for upload in [png(&img), jpeg, webp] {
            let (stored, version) = make_avatar(&upload).unwrap();
            assert_eq!(dimensions(&stored), (OUTPUT_SIDE, OUTPUT_SIDE));
            assert!(stored.starts_with(b"\x89PNG"));
            assert_eq!(version.len(), 16);
        }
    }

    #[test]
    fn same_picture_same_fingerprint_other_picture_other_fingerprint() {
        let a = make_avatar(&png(&picture(300, 300))).unwrap().1;
        let b = make_avatar(&png(&picture(300, 300))).unwrap().1;
        let mut other = picture(300, 300);
        image::imageops::invert(&mut other);
        let c = make_avatar(&png(&other)).unwrap().1;
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn refuses_other_content_even_when_it_looks_like_a_picture() {
        assert!(
            make_avatar(b"<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>")
                .is_err()
        );
        assert!(make_avatar(b"GIF89a\x01\x00\x01\x00").is_err());
        assert!(make_avatar(b"not a picture at all").is_err());
        let mut cut = png(&picture(200, 200));
        cut.truncate(cut.len() / 2);
        assert!(make_avatar(&cut).is_err());
    }

    #[test]
    fn refuses_pictures_that_are_too_small_or_too_large() {
        assert!(make_avatar(&png(&picture(31, 200))).is_err());
        assert!(make_avatar(&png(&picture(MAX_SIDE + 1, 40))).is_err());
        assert!(make_avatar(&png(&picture(MAX_SIDE, 40))).is_ok());
    }

    #[test]
    fn data_hidden_after_the_picture_is_not_kept() {
        let mut upload = png(&picture(100, 100));
        upload.extend_from_slice(b"<script>alert(1)</script>");
        let (stored, _) = make_avatar(&upload).unwrap();
        assert!(!stored.windows(8).any(|w| w == b"<script>"));
    }
}
