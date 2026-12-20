# morrenonyx-api

Backend Express + FFmpeg untuk `morrenOnyx`. Endpoint ini menerima satu video, membaca metadata dengan `ffprobe`, lalu menjalankan pipeline otomatis **HQ Methode**.

## Jalankan lokal

Pastikan Node.js 22+, `ffmpeg`, dan `ffprobe` tersedia.

```bash
cp .env.example .env
npm install
npm start
curl http://localhost:8080/health
```

Health check yang berhasil mengembalikan JSON berikut:

```json
{ "status": "ok" }
```

Server selalu listen pada `process.env.PORT`, dengan fallback `8080` untuk lokal. Railway mengisi `PORT` secara otomatis; jangan mengunci aplikasi ke port lain.

## API

`GET /health` mengembalikan status readiness. `POST /transcode` menerima multipart field `video`, dengan batas ukuran `MAX_UPLOAD_MB` (default 500 MB). Tidak ada parameter metode: backend otomatis memilih jalur berdasarkan hasil `ffprobe`. Respons berisi `id`, mode aktual, serta spesifikasi `source` dan `output` termasuk codec, profil, pixel format, FPS, resolusi, dan bitrate. Hasil diambil melalui `GET /download/:id`.

File input dan output disimpan di filesystem sementara dan dijadwalkan untuk dihapus otomatis setelah 10 menit (`TEMP_TTL_MINUTES=10`). Hasil download memang tidak dimaksudkan sebagai penyimpanan permanen.

## Deploy Railway dari HP Android

Panduan ini memakai browser Chrome di Android dan login GitHub.

1. Buka [railway.com](https://railway.com) di Chrome Android, tap **Login**, lalu pilih **Login with GitHub**. Selesaikan otorisasi GitHub jika diminta.
2. Dari dashboard Railway, tap **New Project**.
3. Pilih **Deploy from GitHub repo**.
4. Pilih repository **morrenonyx-api** dari akun GitHub yang terhubung. Jika repository belum terlihat, gunakan pilihan untuk mengatur atau memperbarui akses GitHub App Railway, lalu pilih repository tersebut.
5. Railway akan membaca `Dockerfile` di root repository secara otomatis. Dockerfile memakai base image ringan `node:22-bookworm-slim` dan menginstall `ffmpeg`, yang juga menyediakan `ffprobe`, di dalam image. Tidak perlu menginstall FFmpeg secara manual di Railway.
6. Buka service yang dibuat, masuk ke **Variables**, lalu tambahkan:

   ```text
   MAX_UPLOAD_MB=500
   ALLOWED_ORIGIN=<domain Vercel frontend>
   ```

   Contoh `ALLOWED_ORIGIN` adalah `https://morrenonyx.vercel.app`. Isi hanya origin frontend, tanpa path tambahan. Variabel opsional yang sudah memiliki default adalah `MAX_CONCURRENT_JOBS=2` dan `TEMP_TTL_MINUTES=10`.
7. Buka **Settings > Networking > Generate Domain**. Salin domain Railway yang dibuat, misalnya `https://morrenonyx-api-production.up.railway.app`.
8. Tes endpoint health dari Chrome Android dengan membuka:

   ```text
   https://<domain-railway>/health
   ```

   Respons yang benar adalah:

   ```json
   { "status": "ok" }
   ```
9. Buka project frontend di Vercel, masuk ke **Settings > Environment Variables**, lalu isi `VITE_API_URL` dengan URL Railway lengkap tanpa slash di akhir, misalnya:

   ```text
   VITE_API_URL=https://morrenonyx-api-production.up.railway.app
   ```

10. Jalankan **Redeploy** frontend Vercel agar nilai `VITE_API_URL` masuk ke build baru. Setelah deploy selesai, coba upload video dari frontend.

Railway membaca `PORT` otomatis dari environment. `railway.toml` juga menetapkan health check ke `/health`. Filesystem container bersifat sementara, sesuai desain aplikasi.

## Environment variables

| Variable | Wajib | Default | Keterangan |
| --- | --- | --- | --- |
| `PORT` | Railway mengisi otomatis | `8080` lokal | Port listener Express. |
| `MAX_UPLOAD_MB` | Tidak | `500` | Batas ukuran upload dalam MB. |
| `ALLOWED_ORIGIN` | Ya untuk production | `http://localhost:5173` | Origin Vercel yang diizinkan CORS. |
| `MAX_CONCURRENT_JOBS` | Tidak | `2` | Maksimal job FFmpeg bersamaan; dibatasi 1–2. |
| `TEMP_TTL_MINUTES` | Tidak | `10` | Umur file sementara sebelum cleanup. |

## Troubleshooting

### CORS error di frontend

Pastikan `ALLOWED_ORIGIN` di Railway sama persis dengan origin Vercel yang membuka aplikasi, termasuk `https://` dan tanpa slash terakhir. Jika memakai custom domain, gunakan custom domain tersebut, bukan hanya domain `vercel.app`. Setelah mengubah variable, tunggu redeploy Railway lalu redeploy frontend Vercel karena `VITE_API_URL` dibaca saat build.

### Upload ditolak karena kebesaran

Periksa ukuran file dan nilai `MAX_UPLOAD_MB` di Railway. Nilai `500` berarti 500 MB. Setelah menaikkan variable, tunggu deployment selesai. Batas browser, proxy, atau paket hosting tetap dapat berlaku, jadi gunakan video di bawah batas tersebut.

### ffmpeg tidak ditemukan

Jangan menginstall FFmpeg di project frontend. Railway harus melakukan build dari Dockerfile repository `morrenonyx-api`. Periksa deployment logs dan pastikan log build memuat instalasi paket `ffmpeg`. Dockerfile resmi repository menggunakan `node:22-bookworm-slim`, `apt-get install --no-install-recommends ffmpeg`, dan menghapus cache apt. Jika service dibuat dari source selain repository ini, buat ulang service menggunakan **Deploy from GitHub repo** dan pilih `morrenonyx-api`.

### `/health` bukan `{ "status": "ok" }`

Pastikan deployment Railway sudah memakai commit terbaru dari branch `main`, lalu trigger redeploy. Endpoint yang benar tidak memerlukan authentication dan harus dapat dibuka langsung melalui domain Railway.

## Catatan pipeline HQ Methode

Output selalu MP4 faststart, metadata dihapus, hanya video stream pertama dan audio stream pertama yang dipakai. Video H.264/HEVC yang bersih dengan audio normal diproses dengan `-c:v copy` dan audio AAC. Source HDR atau 10-bit diproses sebagai HEVC Main10 `yuv420p10le` dengan informasi warna source dipertahankan. Source lain diproses sebagai H.264 High `yuv420p` BT.709 dengan CRF kualitas tinggi. Semua jalur mempertahankan resolusi dan FPS source, memakai GOP sekitar 2 detik, dan menghasilkan satu track audio AAC.
