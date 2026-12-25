//! Checks uploads for the chat. The content decides what a file is, never its name or the type the
//! browser claims. Pictures are written again by this server, which shrinks them and drops
//! metadata like GPS positions. Everything else is only ever offered as a download.

use std::io::Cursor;

use image::{
    codecs::{gif::GifDecoder, jpeg::JpegEncoder},
    imageops::FilterType,
    AnimationDecoder, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits,
};

pub const MAX_UPLOAD: usize = 8 * 1024 * 1024;
/// Checked before decoding, so a small file can't expand to gigabytes.
const MAX_PIXELS: u64 = 40_000_000;
/// Pictures are made to fit in a square of this size.
const FIT: u32 = 1920;
const MAX_GIF_SIDE: u32 = 1024;
const MAX_GIF_FRAMES: usize = 300;

/// Documents, archives, media and plain text. Nothing that runs when it is opened.
const EXTENSIONS: &[&str] = &[
    "pdf", "txt", "md", "log", "csv", "json", "toml", "yaml", "yml", "ini", "cfg", "patch", "diff",
    "zip", "7z", "rar", "docx", "xlsx", "pptx", "odt", "ods", "odp", "mp3", "ogg", "wav", "flac",
    "mp4", "webm", "mkv",
];

pub struct Checked {
    pub data: Vec<u8>,
    /// "jpeg", "png", "gif" or "file".
    pub kind: &'static str,
    pub width: u32,
    pub height: u32,
}

const UNREADABLE: &str = "That picture can't be read";

pub fn check(data: Vec<u8>, name: &str) -> Result<Checked, &'static str> {
    if data.is_empty() {
        return Err("That file is empty");
    }
    match image::guess_format(&data) {
        Ok(ImageFormat::Gif) => gif(data),
        Ok(ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP) => picture(&data),
        _ => other(data, name),
    }
}

fn picture(data: &[u8]) -> Result<Checked, &'static str> {
    let reader = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .map_err(|_| UNREADABLE)?;
    let mut decoder = reader.into_decoder().map_err(|_| UNREADABLE)?;
    let (w, h) = decoder.dimensions();
    if u64::from(w) * u64::from(h) > MAX_PIXELS {
        return Err("That picture is too large. Use at most 40 megapixels");
    }
    let mut limits = Limits::default();
    limits.max_alloc = Some(256 * 1024 * 1024);
    decoder.set_limits(limits).map_err(|_| UNREADABLE)?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder).map_err(|_| UNREADABLE)?;
    img.apply_orientation(orientation);
    if img.width() > FIT || img.height() > FIT {
        img = img.resize(FIT, FIT, FilterType::Triangle);
    }

    let (width, height) = (img.width(), img.height());
    let see_through = img.color().has_alpha() && img.to_rgba8().pixels().any(|p| p[3] < 255);
    let mut out = Vec::new();
    let kind = if see_through {
        img.to_rgba8()
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .map_err(|_| UNREADABLE)?;
        "png"
    } else {
        JpegEncoder::new_with_quality(&mut out, 82)
            .encode_image(&img.to_rgb8())
            .map_err(|_| UNREADABLE)?;
        "jpeg"
    };
    Ok(Checked {
        data: out,
        kind,
        width,
        height,
    })
}

/// An animation is kept as it is, once every frame has proved readable.
fn gif(data: Vec<u8>) -> Result<Checked, &'static str> {
    const BAD: &str = "That GIF can't be read";
    let decoder = GifDecoder::new(Cursor::new(&data)).map_err(|_| BAD)?;
    let (width, height) = decoder.dimensions();
    if width > MAX_GIF_SIDE || height > MAX_GIF_SIDE {
        return Err("That GIF is too large. Use at most 1024 by 1024 pixels");
    }
    let mut frames = 0;
    for frame in decoder.into_frames() {
        frame.map_err(|_| BAD)?;
        frames += 1;
        if frames > MAX_GIF_FRAMES {
            return Err("That GIF is too long. Use at most 300 frames");
        }
    }
    if frames == 0 {
        return Err(BAD);
    }
    Ok(Checked {
        data,
        kind: "gif",
        width,
        height,
    })
}

fn other(data: Vec<u8>, name: &str) -> Result<Checked, &'static str> {
    const NOT_ALLOWED: &str = "That kind of file can't be sent. Put it in a zip file";
    let extension = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !EXTENSIONS.contains(&extension.as_str()) {
        return Err(NOT_ALLOWED);
    }
    // Windows, Linux and macOS programs, and scripts, whatever they are called.
    let programs: [&[u8]; 6] = [
        b"MZ",
        b"\x7fELF",
        b"#!",
        b"\xcf\xfa\xed\xfe",
        b"\xca\xfe\xba\xbe",
        b"\xfe\xed\xfa",
    ];
    if programs.iter().any(|p| data.starts_with(p)) {
        return Err(NOT_ALLOWED);
    }
    let expected: &[u8] = match extension.as_str() {
        "pdf" => b"%PDF",
        "zip" | "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp" => b"PK",
        "7z" => b"7z\xbc\xaf",
        "rar" => b"Rar!",
        _ => b"",
    };
    if !data.starts_with(expected) {
        return Err("The content of that file doesn't match its name");
    }
    Ok(Checked {
        data,
        kind: "file",
        width: 0,
        height: 0,
    })
}

/// A name that is safe to show and to save: no folders, no control or direction-changing characters.
pub fn clean_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let kept: Vec<char> = last
        .chars()
        .filter(|c| !c.is_control() && !crate::auth::is_invisible(*c) && !"<>:\"|?*".contains(*c))
        .collect();
    // Keep the end, which has the extension.
    let cut: String = kept[kept.len().saturating_sub(120)..].iter().collect();
    let cut = cut.trim().trim_start_matches('.').to_string();
    if cut.is_empty() {
        "file".into()
    } else {
        cut
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{codecs::gif::GifEncoder, Frame, Rgba, RgbaImage};

    fn png(w: u32, h: u32, alpha: u8) -> Vec<u8> {
        let mut out = vec![];
        RgbaImage::from_pixel(w, h, Rgba([10, 200, 30, alpha]))
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn pictures_are_shrunk_and_rewritten() {
        let mut upload = png(3000, 1000, 255);
        upload.extend_from_slice(b"<script>alert(1)</script>");
        let c = check(upload, "x.png").ok().unwrap();
        assert_eq!((c.kind, c.width, c.height), ("jpeg", 1920, 640));
        assert!(!c.data.windows(8).any(|w| w == b"<script>"));
        assert_eq!(check(png(50, 50, 100), "x.jpg").ok().unwrap().kind, "png"); // see-through
    }

    #[test]
    fn gifs_are_checked_frame_by_frame() {
        let mut data = vec![];
        let frames =
            (0..3).map(|i| Frame::new(RgbaImage::from_pixel(20, 20, Rgba([i * 80, 0, 0, 255]))));
        GifEncoder::new(&mut data).encode_frames(frames).unwrap();
        assert_eq!(check(data.clone(), "x.gif").ok().unwrap().kind, "gif");
        data.truncate(30);
        assert!(check(data, "x.gif").is_err());
    }

    #[test]
    fn programs_and_web_pages_are_refused() {
        assert!(check(b"MZ\x90".to_vec(), "game.exe").is_err());
        assert!(check(b"MZ\x90".to_vec(), "notes.txt").is_err());
        assert!(check(b"<svg onload=alert(1)>".to_vec(), "x.svg").is_err());
        assert!(check(b"<html>".to_vec(), "x.html").is_err());
        assert!(check(b"hello".to_vec(), "x.pdf").is_err());
        assert!(check(b"hello".to_vec(), "noextension").is_err());
        assert!(check(vec![], "x.txt").is_err());
        assert_eq!(
            check(b"patch notes".to_vec(), "Notes.TXT")
                .ok()
                .unwrap()
                .kind,
            "file"
        );
    }

    #[test]
    fn names_are_made_safe() {
        assert_eq!(clean_name("../../etc/pass\nwd"), "passwd");
        assert_eq!(clean_name("C:\\x\\a\"b.txt"), "ab.txt");
        assert_eq!(clean_name("evil\u{202e}fdp.zip"), "evilfdp.zip");
        assert_eq!(clean_name("..."), "file");
        assert!(clean_name(&format!("{}.zip", "a".repeat(300))).ends_with(".zip"));
    }
}
