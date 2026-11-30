# Petro Equipment

Aplikasi Manajemen Kalibrasi, Preventive Maintenance (PM), Kondisi Alat, & Pelacakan QR/Barcode Instrumen Laboratorium Petroleum.

## Fitur Utama
- Dashboard analitik status kalibrasi, costcode, jadwal bulanan, dan antrean vendor
- Bar masa berlaku kalibrasi dinamis (menyusut dan berubah warna mendekati kedaluwarsa)
- Foto alat, status kondisi alat, dan tags pengujian (searchable & filterable)
- Upload file Sertifikat Kalibrasi & file Preventive Maintenance (PM)
- Generator stiker QR Code & Barcode Code 39 serta pemindaian via HP (`/?code=...`)
- Import/Export CSV dan Laporan Resmi QAQC siap cetak

## Menjalankan Secara Lokal
```bash
npm start
```

## Variabel Environment
- `PORT` (default `3456`, di Docker `3000`)
- `HOST` (default `0.0.0.0`)
- `DATA_DIR` (default `./data`, di Docker `/app/data` untuk persistent volume)
# deploy trigger
