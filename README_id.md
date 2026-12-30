# Email Handler

Indonesia | [Inggris](README.md)

![email-handler](https://github.com/user-attachments/assets/538b2ab3-fc5d-4738-994a-c404059ceb2c)

Cloudflare Email Worker serverless yang mengurai email masuk, menyimpannya di D1, dan mengirimkan notifikasi ke Discord dan Telegram.

## Fitur Utama

- **Penguraian email**: Mengurai MIME mentah dengan `postal-mime`, mengekstrak teks dari HTML, dan mendeteksi kode OTP (numerik maupun alfanumerik, dengan tingkatan keyword kuat/lemah agar tidak salah deteksi).
- **Blocklist pengirim**: Menolak email dari alamat tertentu atau pola domain (mendukung wildcard `*`, dikonfigurasi via env vars).
- **Penyimpanan D1**: Menyimpan data email lengkap (pengirim, penerima, subjek, body teks, body HTML, MIME mentah) di Cloudflare D1.
- **Dedupe**: Kunci stabil (`Message-ID`, atau SHA-256 dari MIME mentah jika tidak ada) yang dibatasi per penerima dan dilindungi index `UNIQUE`, jadi retry dari Email Routing tidak pernah membuat baris kedua atau notifikasi OTP kedua.
- **Arsip R2**: MIME mentah atau HTML di atas 256 KB diunggah ke bucket `email-raw` dan D1 menyimpan penunjuk, bukan salinan yang terpotong.
- **Notifikasi Discord**: Mengirimkan ringkasan `.txt` dengan kode OTP ke Discord webhook.
- **Notifikasi Telegram**: Mengunggah ringkasan `.txt` yang sama sebagai dokumen, dengan metadata di caption HTML (satu panggilan API).
- **Web inbox**: Klien React satu halaman yang disajikan Worker yang sama, dengan pencarian, paginasi, dan tampilan HTML/teks. Satu password (`AUTH_TOKEN`) membukanya lewat cookie sesi HttpOnly; tidak ada akun pengguna.
- **Retensi opt-in**: Pembersihan harian opsional lewat `RETENTION_DAYS`; mati secara default, jadi tidak ada yang dihapus kecuali kamu mengaktifkannya.
- **Pengiriman tahan gangguan**: Notifikasi di-retry saat `429`/`5xx` (menghormati `Retry-After` yang dibatasi 8 detik) dengan timeout 10 detik per percobaan.
- **Pemrosesan terbatas**: Email di atas 10 MB langsung diteruskan ke fallback tanpa di-parse; field di atas 256 KB diarsipkan atau dipotong agar tidak melewati batas baris D1.

## Cara Kerja

Pada setiap email masuk:

1. Email di atas 10 MB langsung diteruskan ke `FALLBACK_EMAIL` tanpa di-parse.
2. Envelope sender dicek terhadap blocklist sebelum body dibaca; setelah parsing header `From:` juga dicek. Email yang diblokir di-reject dengan `setReject`.
3. Teks diekstrak dari body HTML (dengan decoding entity named/decimal/hex); kode OTP dideteksi.
4. Kunci dedupe dihitung dari penerima plus `Message-ID` (atau SHA-256 dari MIME mentah). Pengiriman duplikat berhenti di sini, sebelum ada unggahan R2.
5. MIME mentah di atas 256 KB, dan HTML yang terlalu besar, diunggah ke R2 dan diganti dengan penunjuk.
6. Email dimasukkan ke D1 dengan `ON CONFLICT DO NOTHING`; pengiriman duplikat berhenti di sini, tanpa notifikasi kedua.
7. Ringkasan `.txt` dibuat dan dikirim ke Discord/Telegram dengan kode OTP yang disorot.
8. Jika terjadi error, blocklist dicek ulang (fail-closed) dan email mentah diteruskan ke `FALLBACK_EMAIL` jika dikonfigurasi.

## Konfigurasi

### Variabel Lingkungan

| Variabel              | Deskripsi                                                 | Wajib |
| --------------------- | --------------------------------------------------------- | ----- |
| `DISCORD_WEBHOOK_URL` | URL Discord webhook untuk notifikasi email                | Tidak |
| `TELEGRAM_BOT_TOKEN`  | Token bot Telegram dari @BotFather                        | Tidak |
| `TELEGRAM_CHAT_ID`    | ID chat Telegram untuk notifikasi                         | Tidak |
| `FALLBACK_EMAIL`      | Alamat penerima cadangan jika pemrosesan gagal; opsional | Tidak |
| `BLOCKED_EMAILS`      | Alamat pengirim yang diblokir, dipisahkan koma            | Tidak |
| `BLOCK_PATTERNS`      | Pola domain yang diblokir, dipisahkan koma (wildcard `*`) | Tidak |
| `RETENTION_DAYS`      | Hapus email lebih tua dari N hari (opt-in)                | Tidak |
| `AUTH_TOKEN`          | Password web inbox (juga diterima sebagai bearer token)   | Tidak* |
| `RAW_BUCKET`          | Binding R2 (`email-raw`) untuk mengarsipkan field besar  | Tidak |

> Discord dan Telegram keduanya opsional. Jika tidak ada yang dikonfigurasi, email tetap disimpan di D1 tanpa notifikasi.
> `AUTH_TOKEN` opsional untuk penangkapan email, tetapi web inbox/API bersifat fail-closed (503) sampai diisi.

Contoh `.env`:

```env
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/<id>/<token>
TELEGRAM_BOT_TOKEN=123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11
TELEGRAM_CHAT_ID=123456789
FALLBACK_EMAIL=you@example.com
BLOCKED_EMAILS=spam@example.com,scam@test.com
BLOCK_PATTERNS=spam.com,*.spam.com
```

## Instalasi

### Prasyarat

- [Node.js](https://nodejs.org/) (v22.12+)
- [pnpm](https://pnpm.io/)
- Akun [Cloudflare](https://dash.cloudflare.com/sign-up)
- Domain yang sudah ditambahkan ke Cloudflare (untuk email routing)

### 1. Clone dan install

```bash
git clone https://github.com/haiueom/email-handler.git
cd email-handler
pnpm install
```

### 2. Buat database D1

```bash
pnpm exec cf d1 create --name email-db
```

Salin database ID dari output dan ganti di `cloudflare.config.ts`:

```ts
DB: bindings.d1({ name: "email-db", id: "<database-id-anda>" }),
```

### 3. Inisialisasi skema database

`schema.sql` bersifat idempotent (`CREATE TABLE IF NOT EXISTS` plus index) dan **tidak pernah menghapus data**, jadi aman dijalankan ulang setelah upgrade.

Upgrade database yang dibuat sebelum kolom dedupe `message_id` ada? Jalankan migrasi sekali jalan dulu:

```bash
pnpm exec cf d1 migrations apply <database-id-anda> --local --dir ./migrations
pnpm exec cf d1 migrations apply <database-id-anda> --dir ./migrations
```

Database baru tidak perlu ini — `schema.sql` sudah membuat kolomnya.

Untuk development lokal (`--local` menulis ke `.cloudflare/state`):

```bash
pnpm exec cf d1 migrations apply <database-id-anda> --local --dir . --pattern "schema.sql"
```

Untuk production:

```bash
pnpm exec cf d1 migrations apply <database-id-anda> --dir . --pattern "schema.sql"
```

> Untuk menghapus seluruh data, gunakan `reset.sql` — isinya `DROP TABLE emails` dan menghapus semua pesan tersimpan. Jangan pernah mengarahkan `reset.sql` ke production secara tidak sengaja.

### 4. Konfigurasi variabel lingkungan

Buat file `.dev.vars` untuk development lokal:

```env
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/<id>/<token>
FALLBACK_EMAIL=you@example.com
```

Untuk production, set secret via CLI `cf`:

```bash
pnpm exec cf workers secrets update DISCORD_WEBHOOK_URL --text <value>
pnpm exec cf workers secrets update FALLBACK_EMAIL --text <value>

# Opsional:
pnpm exec cf workers secrets update TELEGRAM_BOT_TOKEN --text <value>
pnpm exec cf workers secrets update TELEGRAM_CHAT_ID --text <value>
pnpm exec cf workers secrets update BLOCKED_EMAILS --text <value>
pnpm exec cf workers secrets update BLOCK_PATTERNS --text <value>

# Hanya kalau retensi diaktifkan (juga perlu cron trigger):
pnpm exec cf workers secrets update RETENTION_DAYS --text 90
```

### 5. Buat bucket R2

`cloudflare.config.ts` mendeklarasikan binding `RAW_BUCKET` yang aktif, jadi bucket harus ada sebelum Worker bisa jalan:

```bash
pnpm exec cf r2 buckets create --name email-raw
```

### 6. Development lokal

```bash
pnpm dev
```

### 7. Deploy

Push ke `main` memicu integrasi Cloudflare Workers Builds, yang build dan deploy otomatis. Kalau mau deploy dari mesin sendiri:

```bash
pnpm deploy
```

### 8. Konfigurasi email routing

1. Buka [Cloudflare Dashboard](https://dash.cloudflare.com/) → domain Anda → **Email** → **Email Routing**.
2. Aktifkan Email Routing untuk domain Anda.
3. Di bagian **Routing rules**, buat rule yang mengarahkan alamat yang diinginkan (misalnya `catch-all` atau alamat tertentu) ke Worker `email-handler`.

## Skema Database

Didefinisikan di `schema.sql` (idempotent). `reset.sql` adalah versi destruktifnya.

```sql
CREATE TABLE IF NOT EXISTS emails (
    id INTEGER PRIMARY KEY,
    recipient TEXT,
    sender TEXT,
    subject TEXT,
    body_text TEXT,
    body_html TEXT,
    raw_email TEXT,
    message_id TEXT,
    received_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_emails_received_at ON emails (received_at);
CREATE INDEX IF NOT EXISTS idx_emails_sender ON emails (sender);

CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_message_id ON emails (message_id);
```

### Dedupe

`computeDedupeKey(messageId, rawBuffer, recipient)` di `src/dedupe.ts` menghasilkan nilai yang disimpan di `message_id`:

- `mid:<recipient>:<message-id huruf kecil>` jika pesan punya header `Message-ID` (diutamakan, tetap sama meski byte berbeda)
- `sha256:<recipient>:<hex>` dari MIME mentah jika tidak ada

Cakupan penerima penting: satu email massal yang dikirim ke dua inbox yang di-route membawa `Message-ID` yang sama, dan salinan kedua itu email terpisah, bukan retry.

`handleEmail()` memanggil `emailExists()` lebih dulu supaya retry berhenti sebelum MIME mentah diunggah ke R2. `saveEmail()` tetap memakai `INSERT ... ON CONFLICT(message_id) DO NOTHING` dan mengembalikan `{ status: 'duplicate' }` ketika `meta.changes === 0`, yang menangani balapan antara pengecekan dan insert. Index `UNIQUE` membolehkan banyak `NULL`, sehingga baris lama tetap valid.

Database yang dibuat sebelum kolom ini ada perlu migrasi sekali jalan `migrations/001-add-message-id.sql` sebelum menjalankan `schema.sql`.

### Batas ukuran pesan

| Batas                          | Perilaku                                                            |
| ------------------------------ | ------------------------------------------------------------------- |
| 10 MB (`rawSize`)              | Tidak diurai; langsung diteruskan ke `FALLBACK_EMAIL`.              |
| 256 KB per field               | `raw_email` / `body_html` masuk R2 dengan penunjuk; `body_text` dipotong. |
| 512 K karakter HTML (ekstrak)  | Hanya bagian awal yang diubah ke teks; membatasi regex tag.         |
| 200 K karakter (ringkasan)     | Lampiran `.txt` dipotong dengan penanda eksplisit.                  |
| 1024 karakter                  | Caption Telegram: field teks diperkecil sampai muat, markup tidak pernah dipotong. |

Batas inline menjaga baris tetap di bawah batas 1 MB D1; penanda memastikan field tidak pernah menjadi salinan terpotong diam-diam.

### Arsip pesan besar (R2)

`RAW_BUCKET` adalah binding sungguhan yang dideklarasikan di `cloudflare.config.ts` sebagai `bindings.r2({ name: 'email-raw' })`, sehingga `pnpm cf-typegen` menghasilkan `RAW_BUCKET: R2Bucket` di `worker-configuration.d.ts`:

```ts
RAW_BUCKET: bindings.r2({ name: "email-raw" }),
```

Buat bucket-nya sekali per akun:

```bash
pnpm exec cf r2 buckets create --name email-raw
```

`storeRaw()` mengunggah MIME mentah yang besar atau bukan UTF-8 ke `raw/<sha256>.eml` dan D1 menyimpan penunjuk (`[raw MIME archived in R2: …]`). `storeField()` melakukan hal yang sama untuk `body_html` yang terlalu besar (`html/<sha256>.html`). MIME biner tidak pernah di-decode inline. Kalau unggahan gagal, error dicatat dan penanda tetap dipakai sehingga baris tetap tersimpan. Tanpa binding (misalnya dev lokal sebelum bucket dibuat), yang disimpan adalah penanda eksplisit.

`body_text` yang terlalu besar dipotong dengan penanda eksplisit alih-alih diarsipkan: kolom itu yang bisa dicari. Batas 256 KB per field menjaga seluruh baris di bawah batas 1 MB D1, jadi newsletter besar tidak lagi menggagalkan INSERT.

### Retry notifikasi

Panggilan Discord dan Telegram mencoba ulang hingga 3 kali pada `408`/`425`/`429`/`5xx`, menghormati `Retry-After` yang dibatasi 8 detik, dan membatalkan tiap percobaan setelah 10 detik (`src/http.ts`). Kegagalan dicatat ke log dan tidak pernah menggagalkan handler email.

### Retensi data (opt-in)

Penghapusan **mati secara default**. `cloudflare.config.ts` dikirim dengan blok `triggers` dalam keadaan dikomentari, jadi Cloudflare tidak pernah memanggil `scheduled()` dan email disimpan selamanya.

Kemampuannya tetap ada di kode untuk siapa pun yang membutuhkannya:

- `parseRetentionDays(raw)` di `src/db.ts` mengembalikan `null` untuk nilai kosong, bukan bilangan bulat, nol, atau negatif, sehingga salah ketik mematikan pembersihan alih-alih menghapus semuanya.
- `deleteOldEmails(db, days)` menjalankan `DELETE FROM emails WHERE received_at < datetime('now', ?)`. Batas waktu dihitung SQLite, jadi memakai jam database dan format teks `YYYY-MM-DD HH:MM:SS` yang sama dengan `received_at`.
- `scheduled()` di `src/index.ts` membaca `RETENTION_DAYS`, berhenti kalau `null`, dan menjalankan pembersihan di dalam `ctx.waitUntil()`; kegagalan dicatat ke log dan tidak menggagalkan invocation.
- Baris yang kedaluwarsa dipilih dulu (`listArchivedRawKeys()`), lalu dihapus, lalu blob R2 yang ditunjuk ikut dihapus, dalam batch 1000 key.

Untuk mengaktifkan: buka komentar blok `triggers` di `cloudflare.config.ts`, deploy, lalu `pnpm exec cf workers secrets update RETENTION_DAYS --text 90`. Tanpa cron trigger handler tidak pernah dipanggil, jadi secret saja tidak mengubah apa pun.

Untuk menghapus tabel secara sengaja, jalankan `reset.sql` — itu jalur destruktif lainnya, dan sifatnya manual.

## Web inbox

/ menyajikan SPA React, /api/* ditangani Worker. Password `AUTH_TOKEN` ditukar lewat `POST /api/login` menjadi cookie `mailbox_session` (HttpOnly, Secure, SameSite=Strict, 30 hari); browser tidak menyimpan token di storage yang bisa dibaca skrip. Skrip tetap bisa memakai `Authorization: Bearer <AUTH_TOKEN>`. API mengembalikan 503 saat `AUTH_TOKEN` belum diisi, dan rahasia dibandingkan sebagai digest SHA-256.

| Endpoint | Method | Deskripsi |
| --- | --- | --- |
| `/api/login` | `POST` | `{ "password": "..." }` menyetel cookie sesi HttpOnly |
| `/api/logout` | `POST` | Menghapus cookie sesi |
| `/api/emails` | `GET` | Daftar terbaru dulu. Query: `limit` (1-100), `offset`, `q` |
| `/api/emails/:id` | `GET` | Pesan lengkap; HTML yang diarsipkan diambil dari R2 |

Cookie tidak disimpan di server, jadi `POST /api/logout` hanya menghapus salinan di browser; rotasi `AUTH_TOKEN` membatalkan semua sesi. Untuk akses multi-pengguna atau SSO, pasang Worker di belakang Cloudflare Access.

## CI

GitHub Actions menjalankan typecheck, Prettier, test, dan bundle dry-run pada push/PR ke `main`/`master` (lihat `.github/workflows/ci.yml`). Job-nya berjalan di Node 22 karena `@cloudflare/vite-plugin` 2.x butuh Node >= 22 dan `vitest` 5 juga butuh >= 22.12.

Push ke `main` juga memicu integrasi Cloudflare Workers Builds, yang build dan deploy Worker secara otomatis — tidak perlu `pnpm deploy` manual.

## Scripts

```bash
pnpm dev          # Dev lokal (Vite + Worker via plugin Cloudflare)
pnpm deploy       # Verifikasi, build, lalu deploy ke Cloudflare
pnpm cf-typegen   # Generate tipe binding Cloudflare
pnpm typecheck    # Menjalankan pemeriksaan tipe TypeScript
pnpm test         # Menjalankan unit test (Vitest)
pnpm format:check # Pemeriksaan Prettier untuk src/, tests/, cloudflare.config.ts
pnpm bundle:check # Build, lalu cf deploy --dry-run (validitas bundle)
pnpm verify       # typecheck + format:check + test + bundle:check
pnpm precommit    # Menjalankan pemeriksaan TypeScript + Prettier
```
