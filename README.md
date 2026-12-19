# Petro Equipment

Aplikasi Manajemen Kalibrasi, Preventive Maintenance (PM), Kondisi Alat, & Pelacakan QR/Barcode Instrumen Laboratorium Petroleum.

## Fitur Utama
- Dashboard analitik status kalibrasi, costcode, jadwal bulanan, dan antrean vendor
- Bar masa berlaku kalibrasi dinamis (menyusut dan berubah warna mendekati kedaluwarsa)
- Foto alat, status kondisi alat, dan tags pengujian (searchable & filterable)
- Upload file Sertifikat Kalibrasi & file Preventive Maintenance (PM)
- Generator stiker QR Code & Barcode Code 39 serta pemindaian via HP (`/?code=...`)
- Import/Export CSV dan Laporan Resmi QAQC siap cetak
- Ubah status kondisi alat langsung dari daftar (Baik / Rusak / Progress Perbaikan) dengan catatan perubahan; riwayat status (dari → ke, catatan, waktu, user) tampil di detail alat (web & HP)
- Tombol **Sertifikat** (buka/download) dan **+ PM** (catat Preventive Maintenance; file opsional) langsung di tabel utama
- Tag analisis per alat untuk mencari alat berdasarkan jenis pengujian lab
- Pilihan masa berlaku: 6 Bulan, 1–5 Tahun, Lifetime, Belum Bisa Dikalibrasi (tanggal rencana dihitung otomatis)
- Kalender jadwal kalibrasi & download Excel (.xlsx) rencana kalibrasi per vendor
- **Mode HP** (`/m`): scan QR via kamera HP, ubah kondisi (dengan catatan), kelola tag, foto alat (ambil/ganti dari kamera, otomatis dikecilkan), tambah alat baru (tab *Tambah*), daftar alat yang perlu aksi. Kamera membutuhkan HTTPS.
- **Import / Update dari Excel** (.xlsx/.csv): mode *Update data* mencocokkan baris dengan alat yang ada (ID Sistem → Internal No. → Serial No.), menampilkan pratinjau perubahan, lalu hanya mengubah kolom yang berbeda. Sel kosong tidak menghapus data; foto, sertifikat, PM & riwayat tetap. Judul kolom dikenali otomatis. Export Excel di menu Data adalah template terbaik.
- Backup otomatis database ke `DATA_DIR/backups/` (20 terakhir) sebelum setiap import dan reset.
- **Login**: semua halaman & API butuh login (cookie sesi 30 hari). Akun pertama dibuat di halaman `/login` saat belum ada akun, atau lewat env `APP_USERNAME`/`APP_PASSWORD`. Kelola password & pengguna lewat ikon roda gigi di sidebar. Akun disimpan di `DATA_DIR/auth.json` (hash scrypt).

## Menjalankan Secara Lokal
```bash
npm start
npm test   # unit checks
```

## Deploy Produksi (Dokploy)
- Build menggunakan `Dockerfile` di root repository; container listen di port `3000`.
- Health check: `GET /health`.
- Pasang volume persisten Dokploy ke `/app/data` agar database kalibrasi dan upload foto/sertifikat/PM bertahan saat redeploy.
- Domain produksi: `petro-equipment.vectorsync.web.id` (target port `3000`, HTTPS Let's Encrypt).
- Domain lama `equipment.vector-intertek.web.id` tetap terpasang di service Dokploy (supaya HTTPS & routing-nya jalan), dan aplikasi menjawab request ke domain itu dengan redirect permanen **301** ke domain baru, path dan query ikut (lihat `lib/domainRedirect.mjs`). Jangan hapus domain lama dari Dokploy selama stiker QR/bookmark lama masih dipakai. Fitur Redirect Dokploy sengaja tidak dipakai karena Traefik menjawab 308, bukan 301.

## Variabel Environment
- `PORT` (default `3456`, di Docker `3000`)
- `HOST` (default `0.0.0.0`)
- `DATA_DIR` (default `./data`, di Docker `/app/data` untuk persistent volume)
- `APP_USERNAME` / `APP_PASSWORD` (opsional): membuat akun login pertama saat start bila belum ada akun
# deploy trigger
