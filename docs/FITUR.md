# Daftar fitur BVC

Hasil cek silang permintaan terhadap kode. **Lama** berarti sudah ada sebelumnya, **Baru** berarti dibuat
sekarang, **Sebagian** berarti ada batasannya, **Belum** berarti tidak ada.

## Sudah ada

| Bagian | Lama | Baru |
|---|---|---|
| Profil | Avatar JPG/PNG/WebP, crop dan posisi, avatar huruf, nama tampilan | Warna profil, tentang saya, pratinjau kartu |
| Sosial | | Teman (kirim, terima, tolak, batal, hapus), blokir, status, sematkan, ruangan bersama, gabung ke ruangan teman, undangan, DM, tanda dibaca, lampiran, pencarian, kode teman |
| Audio | Volume per orang 0 sampai 200, bisu lokal, volume utama, deafen dan opsi ikut mute, pilih perangkat, PTT tahan dan toggle, gerbang suara, meter, uji mikrofon, boost, preset, peredam bising, echo, AGC, peringatan bicara saat mute | Kiri/kanan per orang, kecilkan layar saat ada yang bicara, hanya suara, suara sesuai posisi kotak, kabar saat perangkat hilang |
| Video | Pilih kamera, sembunyikan kamera lain | Cermin, ukuran kotak sendiri, kualitas kamera, sematkan orang, jumlah kolom, mode performa |
| Berbagi layar | Preset, suara layar dan volumenya, layar penuh, PiP | Ukuran, FPS, dan bitrate sendiri, ganti layar tanpa berhenti, beberapa layar, jumlah penonton, keterangan kualitas, chat di atas layar penuh, minta berbagi, hanya admin, latensi rendah, tips |
| Chat | Chat saat panggilan, tidak disimpan | Tersimpan, balas, edit, hapus, hapus oleh admin, sebut orang dan semua, sedang mengetik, belum dibaca, format, gambar (dikompres), GIF koleksi sendiri, berkas, tempel, seret, pratinjau tautan, notifikasi per chat, mode ringkas, jendela sendiri |
| Seru | | Polling, roda, hitung mundur, tic-tac-toe, pilihan suara dan berkas suara sendiri |
| Notifikasi | | Pusat notifikasi, volume, sembunyikan isi |
| Tampilan | Tema, warna aksen, ukuran teks, kurangi gerak dan efek | Midnight, Ocean, gambar latar, empat tata letak, pintasan sendiri dan deteksi bentrok, halaman awal |
| Kualitas | Tersambung ulang sendiri, pilihan SFU per ruangan | Tingkat koneksi per orang, ping, loss, jitter, laporan tanpa data pribadi, hemat data, kesehatan SFU untuk admin, peringatan perangkat lambat |
| Akun | Reset lewat email | Ganti kata sandi, daftar dan keluarkan perangkat, daftar blokir, permintaan hapus akun |
| Desktop | Pembaruan otomatis | Tray, tetap jalan saat ditutup, selalu di atas, pintasan global (mute, deafen, PTT, tampil/sembunyi), jendela chat, jendela kecil |
| Android | Tetap tersambung saat terkunci, mikrofon latar | Mute dan deafen dari notifikasi |

## Sebagian

| Fitur | Batasan |
|---|---|
| Blur latar | Hanya bila kamera dan browser menyediakannya |
| Berbagi layar hanya admin | Klien yang diubah masih bisa mengirim layar sebagai kamera |
| Warna profil | Pilihan warna, belum tema lengkap |
| Bitrate otomatis | Diatur browser pengirim. Belum ada penyesuaian per penonton |
| Jendela kecil | Perlu browser yang mendukung Document Picture-in-Picture |
| Notifikasi perangkat audio | Muncul saat perangkat yang dipakai hilang, belum saat perangkat baru dipasang |
| Bluetooth Android | Mengikuti pilihan suara sistem |

## Belum

| Fitur | Yang dibutuhkan |
|---|---|
| Kualitas video per peserta, simulcast | SFU, lihat [BSFU-PANDUAN.md](BSFU-PANDUAN.md) nomor 7 |
| Audio didahulukan saat jaringan sempit | SFU, nomor 6 |
| Rekam panggilan | SFU atau proses terpisah, nomor 15 |
| Peredam bising lanjutan (jenis RNNoise) | Modul WebAssembly tambahan |
| Suara jarak (proximity) | Integrasi game. Suara menurut posisi kotak sudah ada |
| Acara, turnamen, statistik komunitas | Tabel dan halaman baru di BVC |
| Deteksi game | Sengaja tidak dibuat: menyangkut privasi dan anti-cheat |
| Android: berbagi layar, PiP, tombol PTT | Kode native tambahan |
