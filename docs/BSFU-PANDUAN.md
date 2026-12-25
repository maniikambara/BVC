# Panduan BSFU: apa yang sudah ada dan apa yang belum

Panduan ini membandingkan kebutuhan BVC dengan kode BSFU
(commit `cc0491f`, str0m 0.26). Kode BSFU hanya dibaca, tidak ada yang diubah.
Nomor baris menunjuk ke commit itu.

Contoh kode Rust di sini adalah **rancangan dan belum dikompilasi**. Nama fungsi str0m
sudah dicocokkan dengan sumber str0m 0.26.0.

## Pembagian tugas

| Bagian | Tugas |
|---|---|
| BVC server (`server/`) | Akun, teman, DM, chat, berkas, ruangan, izin, polling, permainan, notifikasi, sesi login |
| Browser (`web/`) | Volume per orang, filter mikrofon, PTT, tata letak, blur, pintasan |
| BSFU | Hanya mengantar audio dan video antar peserta |

Jadi sebagian besar daftar fitur **tidak perlu** ditambahkan ke BSFU. Yang perlu hanya
hal yang menyangkut aliran media, kesehatan server, dan keamanannya.

## Yang sudah ada

| Fungsi | Letak |
|---|---|
| Buat sesi, kirim track, ambil track, negosiasi ulang, tutup track, lihat sesi | `src/api.rs:38-56` |
| Autentikasi app ID dan token, dengan perbandingan waktu tetap | `src/api.rs:129-153` |
| Opus, VP8, H.264, VP9, AV1 | `src/worker.rs:478-487` |
| Penerusan RTP tanpa membongkar paket, dibagi ke beberapa worker | `src/worker.rs:920-1041` |
| Permintaan keyframe (PLI), paling sering tiap 250 ms per track | `src/worker.rs:847-864` |
| Sesi mati dibersihkan otomatis | `src/worker.rs:333-350` |
| Jumlah sesi per worker (`/stats`) dan `/health` | `src/api.rs:40,454-466` |

Ini cukup untuk semua yang sekarang dipakai BVC: suara, kamera, berbagi layar beserta
suaranya, beberapa layar sekaligus, ganti layar tanpa putus, dan berhenti menonton.

## Ringkasan yang belum ada

Prioritas: **P1** perlu sebelum dipakai umum, **P2** menaikkan mutu, **P3** boleh nanti.

| No | Fitur | Prioritas | Dipakai untuk | Ukuran |
|---|---|---|---|---|
| 1 | API hanya di alamat lokal | P1 | Keamanan token | Kecil |
| 2 | Batas sesi, track, dan ukuran | P1 | Tahan penyalahgunaan | Kecil |
| 3 | Hapus sesi langsung | P1 | Keluarkan anggota, logout semua perangkat | Kecil |
| 4 | Nama track lama tidak dihapus | P1 | Perbaikan bug | Kecil |
| 5 | Statistik per sesi dan metrik | P1 | Diagnostik, pemantauan SFU | Sedang |
| 6 | Estimasi bandwidth | P2 | Kualitas otomatis, audio didahulukan | Sedang |
| 7 | Simulcast dan pilihan lapisan | P2 | Kualitas video per peserta | Besar |
| 8 | Jeda track tanpa negosiasi | P2 | Sembunyikan kamera, hemat data | Sedang |
| 9 | Bisukan di server | P2 | Moderator membisukan sungguhan | Kecil |
| 10 | Event ke BVC | P2 | Status cepat, pembicara aktif | Sedang |
| 11 | Jenis track | P2 | Izin berbagi layar yang tegas | Kecil |
| 12 | ICE-TCP atau TURN | P2 | Jaringan yang memblokir UDP | Sedang |
| 13 | Dockerfile dan IP otomatis | P2 | Pemasangan | Kecil |
| 14 | Mati dengan rapi | P3 | Pembaruan tanpa kejutan | Kecil |
| 15 | Rekaman | P3 | Rekam panggilan dengan izin | Besar |
| 16 | Beberapa server | P3 | Skala besar | Besar |

## Rincian

### 1. API hanya di alamat lokal (P1)

**Sekarang.** `SFU_HTTP_ADDR` bawaan `0.0.0.0:9000` (`src/config.rs:105`) dan API memakai
HTTP biasa. Token bisa terbaca di jaringan. Siapa pun yang punya token bisa mengambil track
dari sesi mana saja yang ID-nya ia ketahui.

**Yang perlu dibuat**
1. Ubah bawaan menjadi `127.0.0.1:9000`.
2. Tolak mulai bila token lebih pendek dari 32 karakter.
3. Catat peringatan bila alamatnya bukan loopback.

**Tanpa mengubah kode**, isi ini di `.env` BSFU sekarang juga:

```env
SFU_HTTP_ADDR=127.0.0.1:9000
```

Bila BVC ada di mesin lain, pasang HTTPS lewat reverse proxy atau jaringan privat.

**Uji.** `curl http://IP-PUBLIK:9000/health` dari mesin lain harus gagal tersambung.

### 2. Batas sesi, track, dan ukuran (P1)

**Sekarang.** Jumlah sesi, track, dan antrean pesan antar worker tidak dibatasi
(`mpsc::unbounded_channel`, `src/hub.rs:36`). BVC membatasi permintaan pengguna, tetapi BSFU
sendiri tidak punya pengaman.

**Yang perlu dibuat**
- `SFU_MAX_SESSIONS`: `new_session` menjawab 503 bila penuh. BVC lalu memakai Cloudflare bila
  diatur.
- `SFU_MAX_TRACKS_PER_SESSION`, misalnya 64, diperiksa di `tracks_new`.
- `DefaultBodyLimit::max(256 * 1024)` pada router.
- Panjang `trackName` paling banyak 128 karakter.

```rust
if st.hub.sessions.len() >= st.cfg.max_sessions {
    return Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "server_full", "server is full"));
}
```

**Uji.** Atur batas 2, buat 3 sesi. Yang ketiga harus 503 dan dua yang pertama tetap jalan.

### 3. Hapus sesi langsung (P1)

**Sekarang.** Tidak ada `DELETE`. Saat anggota dikeluarkan, BVC membaca daftar track lalu
menutup semuanya dengan `force` (`server/src/sfu.rs`, `end_session`). Medianya berhenti,
tetapi koneksi kosongnya tetap hidup sampai browser menutupnya.

**Yang perlu dibuat**

```
DELETE /v1/apps/{appId}/sessions/{sessionId}   ->  204
```

1. Tambah `ApiCmd::Delete { key, reply }` di `src/hub.rs`.
2. Di worker, panggil `self.remove_client(key)`. Fungsi itu sudah membersihkan semuanya.
3. Di `remove_client`, beri tahu juga para penonton track itu. Sekarang `Pull` mereka tetap
   berstatus `active` walau sumbernya hilang.

**Di BVC.** Coba `DELETE` dulu. Pakai cara lama bila jawabannya 404 atau 405, karena
Cloudflare tidak punya alamat ini.

**Uji.** Hapus sesi yang sedang dipakai. `GET` sesi itu harus 404 dan `/stats` berkurang satu.

### 4. Nama track lama tidak dihapus (P1, bug)

**Sekarang.** Di `offer` (`src/worker.rs:543-573`), mid yang diterbitkan ulang dengan nama baru
menambah nama baru ke `pub_by_name`, tetapi nama lamanya tetap menunjuk ke mid yang sama.
Akibatnya nama lama masih bisa ditarik dan berisi media yang baru.

**Perbaikan.** Simpan entri lama, lalu hapus namanya bila berbeda:

```rust
let old = c.published.remove(&mid);
if let Some(p) = &old {
    if p.name != name && c.pub_by_name.get(&p.name) == Some(&mid) {
        c.pub_by_name.remove(&p.name);
    }
}
let subs = old.map(|p| p.subs).unwrap_or_default();
```

**Uji.** Terbitkan mid `0` sebagai `a`, lalu lagi sebagai `b`. Menarik `a` harus menghasilkan
galat per track.

### 5. Statistik per sesi dan metrik (P1)

**Sekarang.** `/stats` hanya menghitung sesi. Panel admin BVC sudah menampilkannya. Ping, loss,
dan jitter di BVC diukur oleh browser masing-masing, jadi admin tidak melihat keadaan server.

**Yang perlu dibuat**
1. Aktifkan `.set_stats_interval(Some(Duration::from_secs(2)))` saat membuat `Rtc`.
2. Simpan `Event::PeerStats` terakhir di `Client`. Isinya antara lain `bytes_rx`, `bytes_tx`,
   `rtt`, `egress_loss_fraction`, dan `ingress_loss_fraction`.
3. Hitung paket yang dibuang. Sekarang hasil `try_send_to` diabaikan (`src/worker.rs:879`).
4. Tambah dua alamat, keduanya memerlukan token:

```
GET /v1/apps/{appId}/sessions/{sessionId}/stats
  { "rttMs": 24, "lossOut": 0.01, "lossIn": 0.0, "bytesIn": 1, "bytesOut": 2 }

GET /metrics      (format Prometheus)
  bsfu_sessions, bsfu_tracks, bsfu_bytes_total{dir}, bsfu_packets_dropped_total,
  bsfu_worker_loop_seconds
```

Jangan memasukkan alamat IP, token, SDP, atau ID sesi ke metrik.

**Uji.** Jalankan panggilan dua orang. Byte harus naik, dan `packets_dropped` tetap 0 di jaringan
lokal.

### 6. Estimasi bandwidth (P2)

**Sekarang.** `create` tidak memanggil `enable_bwe`. BSFU meneruskan semua paket walau koneksi
penonton tidak sanggup. BVC mengakalinya dari sisi pengirim: preset resolusi, "Save data", dan
penyesuaian browser. Satu penonton yang lambat tetap menerima aliran penuh.

**Yang perlu dibuat**
1. Tambah `.enable_bwe(Some(Bitrate::kbps(1500)))`.
2. Tangani `Event::EgressBitrateEstimate(BweKind::Twcc(..))` dan simpan nilainya di `Client`.
3. Panggil `rtc.bwe().set_bitrate(minimum, desired)` setiap kali track yang diambil berubah.
4. Bila estimasi turun di bawah kebutuhan, kurangi video lebih dulu: turunkan lapisan (nomor 7),
   lalu jeda video terkecil (nomor 8). **Jangan pernah menjeda audio.**

Saat BWE aktif, str0m mengirim audio tanpa antre (`unpaced`) secara bawaan. Jadi prioritas audio
didapat dari langkah ini juga.

**Uji.** Batasi satu penonton ke 1 Mbps. Suaranya harus tetap utuh, dan penonton lain tidak
terpengaruh.

### 7. Simulcast dan pilihan lapisan (P2)

**Sekarang.** Semua pencarian aliran memakai `rid = None` (`src/worker.rs:861,1031`), dan
`TrackReq` tidak punya bidang simulcast. Bila browser mengirim beberapa lapisan, semuanya akan
masuk ke satu mid dan tercampur. **Karena itu BVC sengaja tidak mengaktifkan simulcast.**

**Yang perlu dibuat**
1. Baca `rid` dari `StreamRx::rid()` di `forward`, dan simpan sebagai pasangan `(Mid, Rid)`.
2. Tambah lapisan pilihan di `Pull`, lalu teruskan hanya lapisan itu.
3. Ganti lapisan **hanya pada keyframe** lapisan tujuan. Minta PLI untuk rid itu, dan tetap
   teruskan lapisan lama sampai keyframe datang.
4. Susun ulang nomor urut (sudah ada lewat `seq_offset`) **dan timestamp** saat berpindah.
   Timestamp sekarang diteruskan apa adanya, sehingga gambar bisa melompat.
5. Ikuti bentuk API Cloudflare supaya BVC tidak perlu dua cara:

```
POST .../tracks/new
  { "tracks": [{ "location": "remote", "sessionId": "...", "trackName": "cam",
                 "simulcast": { "preferredRid": "m" } }] }

PUT .../tracks/update
  { "tracks": [{ "mid": "3", "simulcast": { "preferredRid": "l" } }] }
```

Cocokkan lagi nama bidangnya dengan dokumentasi Cloudflare Realtime saat mengerjakannya.

**Di BVC setelah itu.** Kirim tiga lapisan untuk kamera, minta lapisan kecil untuk kotak kecil
dan lapisan besar untuk yang disematkan. Tampilkan pilihan kualitas per peserta hanya bila SFU
ruangan mendukungnya (lihat "Pengecekan kemampuan").

**Uji.** Ganti lapisan 20 kali. Tidak boleh ada gambar beku lebih dari satu detik.

### 8. Jeda track tanpa negosiasi (P2)

**Sekarang.** BVC menutup dan mengambil ulang track saat berhenti menonton. Ini bekerja, tetapi
setiap perubahan butuh satu putaran SDP.

**Yang perlu dibuat.** Bidang `paused` pada `PUT .../tracks/update`. Di worker, tambah
`paused: bool` di `Pull`, lewati paket di `deliver`, dan minta keyframe saat dilanjutkan. Hitung
ulang `seq_offset` saat lanjut agar penerima tidak menganggap jeda sebagai paket hilang.

**Uji.** Jeda lalu lanjutkan. Bitrate turun ke hampir nol, dan gambar kembali di bawah satu detik.

### 9. Bisukan di server (P2)

**Sekarang.** Tidak ada. BVC **tidak** menampilkan tombol "bisukan untuk semua orang", karena
yang ada hanya bisu lokal. Moderator hanya bisa mengeluarkan orang dari ruangan.

**Yang perlu dibuat**

```
PUT /v1/apps/{appId}/sessions/{sessionId}/tracks/mute
  { "tracks": [{ "trackName": "mic", "muted": true }] }
```

Tambah `muted` di `Published` dan berhenti di awal `forward`. Nilainya harus bertahan saat track
yang sama diterbitkan ulang, supaya orang tidak bisa membuka bisunya sendiri.

**Di BVC.** Periksa peran di server, catat siapa yang membisukan, dan beri tahu orangnya.

### 10. Event ke BVC (P2)

**Sekarang.** BSFU tidak memberi kabar apa pun. BVC mengetahui orang keluar dari WebSocket-nya.

**Yang perlu dibuat.** Webhook ke alamat yang diatur di `.env`, ditandatangani:

```env
SFU_WEBHOOK_URL=http://127.0.0.1:8080/internal/sfu
SFU_WEBHOOK_SECRET=...
```

| Event | Kapan |
|---|---|
| `session.connected`, `session.closed` | Koneksi media tersambung atau berakhir |
| `track.published`, `track.closed` | Track muncul atau hilang |
| `speakers` | Pembicara aktif berubah, paling sering dua kali per detik |

Pembicara aktif bisa dihitung dari `audio_level` dan `voice_activity` yang sudah ada di setiap
paket (`src/worker.rs:963`), tanpa membuka isi suara. Beri tanda HMAC-SHA256 dan waktu, dan tolak
event yang lebih tua dari lima menit. Kirim dari tugas terpisah supaya worker media tidak menunggu.
Alamat penerimanya di BVC belum ada dan perlu dibuat bersamaan.

### 11. Jenis track (P2)

**Sekarang.** BSFU hanya tahu audio atau video. BVC sudah menolak nama track layar bila ruangan
hanya mengizinkan admin. Namun, orang dengan klien buatan sendiri masih bisa mengirim layarnya
sebagai track kamera.

**Yang perlu dibuat.** Batas per track dari BVC, misalnya `"maxBitrateKbps": 2500` untuk kamera.
Ini membatasi penyalahgunaan, tetapi **tidak bisa membuktikan** isi gambar itu kamera atau layar.

### 12. ICE-TCP atau TURN (P2)

**Sekarang.** Hanya UDP (`src/worker.rs:489`). Orang di jaringan kantor atau kampus yang memblokir
UDP tidak bisa tersambung tanpa TURN.

**Pilihan**
- **Paling mudah, tanpa mengubah BSFU:** isi `CF_TURN_KEY_ID` dan `CF_TURN_KEY_TOKEN` di BVC, atau
  pasang coturn dengan TLS di port 443.
- **Di dalam BSFU:** tambah pendengar TCP per worker, bingkai panjang 2 byte (RFC 4571), dan
  kandidat TCP pasif. str0m sudah mengenal `Protocol::Tcp`.

**Uji.** Blokir UDP di firewall satu mesin, lalu masuk ke ruangan.

### 13. Dockerfile dan IP otomatis (P2)

**Sekarang.** BSFU tidak punya Dockerfile, dan `SFU_PUBLIC_IP=auto` ditolak karena bukan alamat IP
(`src/config.rs:65-70`). `deploy/docker-compose.yml` di BVC memerlukan keduanya, juga
`SFU_MAX_SESSIONS` (nomor 2).

**Yang perlu dibuat.** Dockerfile dua tahap (build dengan Rust, lalu image kecil), nilai `auto` yang
mencari IP publik server saat mulai, dan batas sesi. Setelah itu isi `SFU_DIR` di `deploy/.env` dengan
folder BSFU.

**Uji.** `docker compose -f deploy/docker-compose.yml up -d --build` di server kosong, lalu masuk ke
ruangan dari dua jaringan berbeda.

### 14. Mati dengan rapi (P3)

Sekarang server hanya menunggu `Ctrl+C` (`src/main.rs`), sedangkan Docker dan systemd mengirim
SIGTERM. Tangani SIGTERM, tolak sesi baru dengan 503, tunggu sampai batas waktu, lalu tutup.
BVC sudah menyambung ulang sendiri.

### 15. Rekaman (P3)

Belum ada di BSFU maupun BVC. Bila dibuat: mulai hanya oleh admin ruangan, tampilkan tanda kepada
semua orang selama merekam, minta persetujuan sebelum media seseorang direkam, batasi lama simpan,
dan catat siapa yang mengunduh. Paling aman dijalankan sebagai proses terpisah yang mengambil track
seperti penonton biasa, sehingga beban tulisnya tidak mengganggu panggilan.

### 16. Beberapa server (P3)

Track hanya bisa diambil dari sesi di BSFU yang sama. BVC sudah menahan satu ruangan di satu SFU.
Untuk lebih dari satu BSFU, simpan pilihan server per ruangan di BVC. **Jangan memindahkan peserta
satu ruangan ke server berbeda** sebelum ada penerusan antar server.

## Pengecekan kemampuan

BSFU dan Cloudflare tidak identik. Tambahkan alamat ini di BSFU supaya BVC tidak menebak:

```
GET /v1/apps/{appId}/capabilities
  { "server": "bsfu", "version": "0.2.0",
    "features": ["delete-session", "session-stats", "simulcast", "pause", "server-mute"] }
```

BVC membaca ini sekali saat mulai dan sesudah SFU kembali hidup. Jawaban 404 berarti tidak ada
fitur tambahan. Tombol yang bergantung padanya hanya tampil bila SFU **ruangan itu** mendukung.

## Yang tidak perlu ditambahkan ke BSFU

| Fitur | Tempatnya |
|---|---|
| Teman, DM, chat, berkas, polling, permainan, notifikasi | BVC server dan web |
| Volume 0 sampai 200, kiri/kanan, ducking, suara posisi | Browser (Web Audio) |
| Peredam bising, gerbang suara, PTT, preset | Browser, sebelum dikirim |
| Blur latar, cermin, tata letak | Browser |
| Tray, pintasan global, selalu di atas | Aplikasi desktop |
| Izin ruangan dan peran | BVC server. BSFU tidak mengenal pengguna |

## Urutan yang disarankan

1. Atur `SFU_HTTP_ADDR=127.0.0.1:9000` hari ini.
2. Kerjakan nomor 4, 2, dan 3. Semuanya kecil dan berdiri sendiri.
3. Nomor 5, supaya perubahan berikutnya bisa diukur.
4. Nomor 13 dan alamat `capabilities`.
5. Nomor 6, lalu 8, lalu 7. Simulcast tanpa estimasi bandwidth tidak banyak gunanya.
6. Sisanya sesuai kebutuhan.

## Daftar periksa sebelum rilis BSFU

- [ ] `cargo test` dan `cargo clippy` bersih. Saat ini BSFU belum punya pengujian otomatis.
- [ ] Panggilan tiga orang dengan kamera dan berbagi layar berjalan 30 menit.
- [ ] Satu penonton lambat tidak mengganggu yang lain.
- [ ] Token salah ditolak di semua alamat baru.
- [ ] Log dan metrik tidak memuat token, SDP, atau alamat IP peserta.
- [ ] BVC tetap berjalan dengan Cloudflare saja, tanpa satu pun fitur tambahan ini.
