#!/usr/bin/env node
/* ══════════════════════════════════════════════════════════════
   Platform Workshop Terintegrasi — server
   ──────────────────────────────────────────────────────────────
   Satu berkas, TANPA dependensi (hanya modul bawaan Node.js).
   Menjalankan dua hal sekaligus:
     • menyajikan halaman aplikasi dari folder public/
     • menyediakan API di /api  (bentuknya sama seperti versi lama,
       jadi halaman tidak perlu diubah)

   Jalankan:   node server.js
   Pengaturan lewat variabel lingkungan (semuanya opsional):
     PORT=8080            port pendengar
     ADMIN_PASSWORD=...   sandi panitia (default: sayaadminnya)
     DATA_FILE=data.json  lokasi berkas data
   ══════════════════════════════════════════════════════════════ */

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
/* Baca .env di folder ini bila ada (tanpa pustaka tambahan). Variabel sistem tetap menang. */
(function muatEnv() {
  try {
    const isi = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    isi.split(/\r?\n/).forEach(baris => {
      const m = baris.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || baris.trim().startsWith('#')) return;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    });
  } catch (e) {}
})();
const crypto = require('crypto');
let WA = null; try { WA = require('./wa-gateway'); } catch (e) { WA = null; }
const https = require('https');

const PORT = Number(process.env.PORT || 8080);
const ADMIN = process.env.ADMIN_PASSWORD || 'sayaadminnya';
const SUPER_USER = process.env.ADMIN_USER || 'superadmin';
const DATA_FILE = path.resolve(process.env.DATA_FILE || path.join(__dirname, 'data.json'));
/* Xendit — opsional. Tanpa kunci ini, workshop berbiaya memakai persetujuan panitia. */
const XENDIT_SECRET = process.env.XENDIT_SECRET || '';
const XENDIT_TOKEN = process.env.XENDIT_CALLBACK_TOKEN || '';
/* Opsional: bila webhook QR Codes di akun Xendit sudah dipakai aplikasi lain, isi alamat lamanya di sini.
   Callback yang bukan milik Ruang diteruskan ke sana, jadi kedua aplikasi tetap menerima pembayaran. */
const XENDIT_FORWARD = process.env.XENDIT_FORWARD_URL || '';
/* Midtrans — opsional. MIDTRANS_PRODUCTION=1 untuk transaksi sungguhan; tanpa itu memakai sandbox. */
const MIDTRANS_KEY = process.env.MIDTRANS_SERVER_KEY || '';
const MIDTRANS_PROD = /^(1|true|ya|yes)$/i.test(process.env.MIDTRANS_PRODUCTION || '');
/* Zoom — opsional. Aplikasi Server-to-Server OAuth di marketplace.zoom.us. */
const ZOOM_ACCOUNT = process.env.ZOOM_ACCOUNT_ID || '';
const ZOOM_CLIENT = process.env.ZOOM_CLIENT_ID || '';
const ZOOM_SECRET = process.env.ZOOM_CLIENT_SECRET || '';
const ZOOM_USER = process.env.ZOOM_USER || 'me';
const ZOOM_AKTIF = !!(ZOOM_ACCOUNT && ZOOM_CLIENT && ZOOM_SECRET);
/* Opsional: Secret Token dari Event Subscription aplikasi Zoom, agar rekaman cloud masuk otomatis. */
const ZOOM_WEBHOOK = process.env.ZOOM_WEBHOOK_SECRET || '';
const PUBLIC_DIR = path.join(__dirname, 'public');
/* Email tiket — SMTP biasa (Gmail sandi aplikasi, email hosting Rumahweb, Brevo, dll.). */
const SMTP = {
  host: process.env.SMTP_HOST || '', port: Number(process.env.SMTP_PORT || 465),
  user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '',
  from: process.env.SMTP_FROM || process.env.SMTP_USER || '', name: process.env.SMTP_NAME || 'Ruang islami.co'
};
const MAIL_AKTIF = !!(SMTP.host && SMTP.user && SMTP.pass);

/* Klien SMTP mini: 465 = TLS langsung, 587/25 = STARTTLS. Tanpa dependensi. */
/* Nama yang dipakai saat menyapa server email. Harus nama domain nyata yang ada di DNS,
   kalau tidak, banyak server menolak dengan "Helo command rejected: Host not found". */
const SMTP_HELO = String(process.env.SMTP_HELO || (process.env.PUBLIC_URL || '').replace(/^https?:\/\//, '').replace(/[\/:].*$/, '') || 'ruang.islami.co').trim();
function kirimEmail({ to, subject, html, text, attachments }) {
  const tls = require('tls');
  const net = require('net');
  return new Promise((resolve, reject) => {
    let sock, buf = '', tunggu = null, selesai = false;
    const gagal = e => { if (selesai) return; selesai = true; try { sock && sock.destroy(); } catch (x) {} reject(e instanceof Error ? e : new Error(String(e))); };
    const timer = setTimeout(() => gagal(new Error('SMTP tidak menjawab (batas waktu).')), 30000);
    const pasang = s => {
      sock = s;
      sock.setEncoding('utf8');
      sock.on('data', d => {
        buf += d;
        let m;
        while ((m = buf.match(/^(\d{3})([ -])(.*)\r?\n/m)) && tunggu) {
          const idx = buf.indexOf(m[0]);
          const baris = m[0];
          buf = buf.slice(idx + baris.length);
          tunggu.lines.push(baris.trim());
          if (m[2] === ' ') { const t = tunggu; tunggu = null; t.done(Number(m[1]), t.lines.join('\n')); }
        }
      });
      sock.on('error', gagal);
    };
    const balas = () => new Promise(res => { tunggu = { lines: [], done: (c, t) => res({ c, t }) }; if (buf) sock.emit('data', ''); });
    const kirim = async (cmd, harap) => {
      const p = balas();
      sock.write(cmd + '\r\n');
      const r = await p;
      if (harap && harap.indexOf(r.c) < 0) throw new Error('SMTP menolak "' + cmd.split(' ')[0] + '": ' + r.t);
      return r;
    };
    const b64 = s => Buffer.from(s, 'utf8').toString('base64');
    const lipat = s => s.replace(/(.{76})/g, '$1\r\n');
    const batas1 = 'mix_' + crypto.randomBytes(8).toString('hex');
    const batas2 = 'rel_' + crypto.randomBytes(8).toString('hex');
    const kepala = s => '=?UTF-8?B?' + b64(s) + '?=';
    const bagian = [];
    bagian.push('--' + batas2, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', lipat(b64(html)));
    (attachments || []).filter(a => a.cid).forEach(a => bagian.push('--' + batas2, 'Content-Type: ' + a.type + '; name="' + a.name + '"',
      'Content-Transfer-Encoding: base64', 'Content-ID: <' + a.cid + '>', 'Content-Disposition: inline; filename="' + a.name + '"', '', lipat(a.data)));
    bagian.push('--' + batas2 + '--');
    const isi = [
      'From: ' + kepala(SMTP.name) + ' <' + SMTP.from + '>', 'To: <' + to + '>', 'Subject: ' + kepala(subject),
      'Date: ' + new Date().toUTCString(), 'Message-ID: <' + crypto.randomBytes(12).toString('hex') + '@' + (SMTP.from.split('@')[1] || 'ruang') + '>',
      'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="' + batas1 + '"', '',
      '--' + batas1, 'Content-Type: multipart/related; boundary="' + batas2 + '"', '', bagian.join('\r\n')
    ];
    (attachments || []).forEach(a => isi.push('--' + batas1, 'Content-Type: ' + a.type + '; name="' + a.name + '"',
      'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="' + a.name + '"', '', lipat(a.data)));
    isi.push('--' + batas1 + '--', '');
    const pesan = isi.join('\r\n').replace(/\r\n\./g, '\r\n..');

    const jalan = async () => {
      try {
        await balas().then(r => { if (r.c !== 220) throw new Error('SMTP: ' + r.t); });
        let r = await kirim('EHLO ' + SMTP_HELO, [250]);
        if (SMTP.port !== 465 && /STARTTLS/i.test(r.t)) {
          await kirim('STARTTLS', [220]);
          const lama = sock; lama.removeAllListeners('data');
          await new Promise((ok, no) => { const t = tls.connect({ socket: lama, servername: SMTP.host }, ok); t.on('error', no); pasang(t); });
          await kirim('EHLO ' + SMTP_HELO, [250]);
        }
        await kirim('AUTH LOGIN', [334]);
        await kirim(b64(SMTP.user), [334]);
        await kirim(b64(SMTP.pass), [235]);
        await kirim('MAIL FROM:<' + SMTP.from + '>', [250]);
        await kirim('RCPT TO:<' + to + '>', [250, 251]);
        await kirim('DATA', [354]);
        await kirim(pesan + '\r\n.', [250]);
        try { sock.write('QUIT\r\n'); sock.end(); } catch (e) {}
        clearTimeout(timer); selesai = true; resolve(true);
      } catch (e) { clearTimeout(timer); gagal(e); }
    };
    if (SMTP.port === 465) pasang(tls.connect({ host: SMTP.host, port: 465, servername: SMTP.host }, jalan));
    else { const s = net.connect({ host: SMTP.host, port: SMTP.port }, jalan); pasang(s); }
  });
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
const UPLOAD_DIR = path.join(PUBLIC_DIR, 'unggahan');

/* ── Data: dipegang di memori, ditulis ke berkas secara atomik ── */
const EMPTY = { sessions: [], activeSessionId: null, participants: [], groups: [], admins: [], responses: {} };
/* Satu platform memuat banyak workshop. Tiap workshop punya datanya sendiri. */
const WS_BARU = () => ({
  id: '', jenis: 'workshop', title: 'Workshop baru', subtitle: '', partnerName: '', partnerLogo: '', host: 'Islamidotco', zoomHost: '',
  place: '', dateLabel: '', published: false, registration: 'panitia', price: 0, quota: 0, note: '',
  /* Untuk etalase publik */
  format: 'online', kategori: '', ringkasan: '', deskripsi: '', capaian: [],
  sertifikat: true, batasDaftar: '', unggulan: false, slug: '', flyer: '',
  certTemplate: '', certNameY: 46, certMetaY: 62, certOpen: false, certPage2: false,
  certFields: ['workshop', 'tanggal'], certQr: true, certQrPos: 'kanan-bawah', certPenerbit: ''
});
let store = null;
/* Peran:
   penuh      = super admin lembaga induk, seluruh platform
   wsadmin    = admin workshop, hanya workshop tempat akunnya dibuat
   narasumber = sesi yang ditugaskan saja
   pemantau   = lihat hasil saja
   ('fasilitator' adalah nama lama wsadmin; tetap diterima agar akun lama jalan) */
const BOLEH_SUSUN = { penuh: true };
const BOLEH_JALAN = { penuh: true, wsadmin: true, fasilitator: true, narasumber: true };
/* Admin workshop boleh menyusun isi workshopnya sendiri, tidak boleh menyentuh platform. */
const BOLEH_SUSUN_WS = { penuh: true, wsadmin: true, fasilitator: true };
let db = null;
let version = 1;
store = load();
/* Sekali jalan: pendaftar berbayar lama yang belum lunas dipindah ke antrean (kodenya dicabut). */
(function pindahBelumBayar() {
  let n = 0;
  (store.meta || []).forEach(m => {
    const d = store.data[m.id]; if (!d || !(m.price > 0 || m.donasi)) return;
    d.pendaftar = Array.isArray(d.pendaftar) ? d.pendaftar : [];
    d.participants = (d.participants || []).filter(x => {
      if (x.status !== 'menunggu' || x.paidAt || x.paidBy || x.viaBundle) return true;
      d.pendaftar.push(Object.assign({}, x, { code: '', kodeLama: x.code, antre: true, status: 'belum-bayar' }));
      n++; return false;
    });
  });
  if (n) { console.log('[migrasi] ' + n + ' pendaftar belum bayar dipindah ke antrean'); try { fs.writeFileSync(DATA_FILE, JSON.stringify(store), 'utf8'); } catch (e) {} }
})();
setInterval(() => {
  const batas = Date.now() - 3 * 864e5; let ubah = false;
  Object.values(store.data || {}).forEach(d => {
    const n = (d.pendaftar || []).length;
    d.pendaftar = (d.pendaftar || []).filter(x => Date.parse(x.registeredAt || 0) > batas);
    if (d.pendaftar.length !== n) ubah = true;
  });
  if (ubah) touch();
}, 6 * 3600e3);
/* ── Buka sesi otomatis sesuai jadwal (mode "Dibuka admin") ──
   Sesi aktif 5 menit sebelum jam mulai; 15 menit setelah jam selesai sesi itu ditutup dan ditandai Selesai.
   Hanya sekali per jadwal (kunci = tanggal+jam): bila panitia menutup/membuka manual, jadwal tidak memaksanya lagi.
   Panitia bisa mematikannya per event (db.autoBuka = false). */
const AUTO_SEBELUM = 5 * 60e3, AUTO_SESUDAH = 15 * 60e3;
/* Batas pendaftaran: batasTgl (YYYY-MM-DD) atau teks lama "25 November 2026"; tutup setelah 23.59 WIB. */
function batasLewat(m) {
  let d = String((m && m.batasTgl) || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const BLN = { jan: 1, feb: 2, mar: 3, apr: 4, mei: 5, may: 5, jun: 6, jul: 7, agu: 8, agt: 8, aug: 8, sep: 9, okt: 10, oct: 10, nov: 11, des: 12, dec: 12 };
    const k = String((m && m.batasDaftar) || '').toLowerCase().match(/(\d{1,2})\s+([a-z]+)\s+(\d{4})/);
    const b = k && BLN[k[2].slice(0, 3)];
    d = b ? k[3] + '-' + String(b).padStart(2, '0') + '-' + String(k[1]).padStart(2, '0') : '';
  }
  return !!d && Date.now() > Date.parse(d + 'T23:59:59+07:00');
}
function rapiKode(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function waktuSesi(s, jam) {
  const tgl = String(s.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const j = String(jam || '').match(/^(\d{1,2})[:.](\d{2})/);
  if (!tgl || !j) return null;
  const off = { WIB: 7, WITA: 8, WIT: 9 }[String(s.tz || 'WIB').toUpperCase()] || 7;
  return Date.UTC(+tgl[1], +tgl[2] - 1, +tgl[3], +j[1] - off, +j[2]);
}
function jadwalOtomatis() {
  const kini = Date.now(); let ubah = false;
  Object.keys(store.data || {}).forEach(wid => {
    const d = store.data[wid];
    if (!d || d.allOpen || d.autoBuka === false) return;
    const ids = (Array.isArray(d.activeIds) && d.activeIds.length ? d.activeIds : d.activeSessionId ? [d.activeSessionId] : [])
      .filter(id => (d.sessions || []).some(x => x.id === id));
    let ubahIni = false;
    (d.sessions || []).forEach(s => {
      const mulai = waktuSesi(s, s.start); if (mulai == null) return;
      let akhir = waktuSesi(s, s.end); if (akhir == null || akhir <= mulai) akhir = mulai + 2 * 3600e3;
      const kunci = s.date + ' ' + s.start + '-' + (s.end || '');
      if (s.autoBuka !== kunci && !s.selesai && kini >= mulai - AUTO_SEBELUM && kini < akhir) {
        s.autoBuka = kunci; s.autoTutup = '';
        if (ids.indexOf(s.id) < 0) ids.push(s.id);
        if (ids.indexOf(d.activeSessionId) < 0 || !d.activeSessionId) d.activeSessionId = s.id;
        ubahIni = true; console.log('[jadwal] ' + wid + ' sesi dibuka otomatis: ' + (s.title || s.id));
      }
      if (s.autoBuka === kunci && s.autoTutup !== kunci && kini >= akhir + AUTO_SESUDAH) {
        s.autoTutup = kunci;
        const i = ids.indexOf(s.id);
        if (i >= 0) { ids.splice(i, 1); s.selesai = true; console.log('[jadwal] ' + wid + ' sesi ditutup otomatis: ' + (s.title || s.id)); }
        if (ids.indexOf(d.activeSessionId) < 0) d.activeSessionId = ids[0] || d.activeSessionId;
        ubahIni = true;
      }
    });
    if (ubahIni) { d.activeIds = ids; ubah = true; }
  });
  if (ubah) touch();
}
setInterval(() => { try { jadwalOtomatis(); } catch (e) { console.error('[jadwal]', e.message); } }, 30e3);
setTimeout(() => { try { jadwalOtomatis(); } catch (e) {} }, 5e3);
setTimeout(() => {
  try {
    const dir = process.env.WA_AUTH_DIR || path.join(path.dirname(DATA_FILE), 'wa-auth');
    if (WA && WA.tersedia() && fs.existsSync(path.join(dir, 'creds.json'))) WA.mulai(dir);
  } catch (e) {}
}, 1500);
db = store.data[wsIdSah(null)] || JSON.parse(JSON.stringify(EMPTY));
let writeTimer = null;

function load() {
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') console.error('[workshop] data.json tidak terbaca, memulai kosong:', e.message); }

  /* Berkas versi lama (satu workshop) dinaikkan sendiri ke bentuk banyak workshop. */
  if (parsed && Array.isArray(parsed.sessions)) {
    const id = 'ws1';
    const meta = Object.assign(WS_BARU(), {
      id, title: 'Workshop Wahid Foundation', partnerName: 'Wahid Foundation',
      partnerLogo: 'assets/wahid-foundation.png', published: true
    });
    return { version: 2, meta: [meta], data: { [id]: normalize(parsed) } };
  }
  if (parsed && parsed.version === 2 && parsed.meta) {
    parsed.lembaga = Array.isArray(parsed.lembaga) ? parsed.lembaga : [];
    parsed.hero = typeof parsed.hero === 'string' ? parsed.hero : '';
    parsed.fee = Number(parsed.fee) || 0;
    parsed.meta = (parsed.meta || []).map(m => Object.assign(WS_BARU(), m));
    parsed.data = parsed.data || {};
    parsed.meta.forEach(m => { parsed.data[m.id] = normalize(parsed.data[m.id] || JSON.parse(JSON.stringify(EMPTY))); });
    return parsed;
  }
  const id = 'ws1';
  return {
    version: 2,
    meta: [Object.assign(WS_BARU(), { id, title: 'Workshop pertama', published: true })],
    data: { [id]: JSON.parse(JSON.stringify(EMPTY)) }
  };
}
function wsIdSah(id) {
  if (id && store.data[id]) return id;
  const terbit = store.meta.filter(m => m.published)[0];
  return (terbit && terbit.id) || (store.meta[0] && store.meta[0].id) || null;
}
/* Semua aksi lama bekerja pada workshop yang sedang dipilih. */
function pakai(id) {
  const wid = wsIdSah(id);
  db = wid ? store.data[wid] : JSON.parse(JSON.stringify(EMPTY));
  return wid;
}
function normalize(d) {
  d.sessions = d.sessions || [];
  d.pendaftar = Array.isArray(d.pendaftar) ? d.pendaftar : [];
  d.guests = d.guests && typeof d.guests === 'object' ? d.guests : {};
  d.participants = d.participants || [];
  d.groups = Array.isArray(d.groups) ? d.groups : [];
  d.admins = Array.isArray(d.admins) ? d.admins : [];
  d.payments = d.payments || {};
  d.hereg = d.hereg || {};
  d.heregCfg = d.heregCfg || { mode: 'panitia', token: '' };
  d.responses = d.responses || {};
  d.sessions.forEach(s => {
    if (!d.responses[s.id]) d.responses[s.id] = { checkins: {}, quiz: {}, words: [], feedback: {}, forms: {} };
    const r = d.responses[s.id];
    r.checkins = r.checkins || {}; r.quiz = r.quiz || {};
    r.words = r.words || []; r.feedback = r.feedback || {}; r.forms = r.forms || {};
  });
  if (!d.activeSessionId && d.sessions[0]) d.activeSessionId = d.sessions[0].id;
  return d;
}
/* Tulis tertunda 400 ms lalu diganti-nama — aman bila server mati mendadak. */
function persist() {
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) { console.error('[workshop] gagal menulis data:', e.message); }
  }, 400);
}
/* Cadangan otomatis sebelum perubahan besar dari dasbor. Menyimpan 200 terakhir di data/riwayat. */
let _snapT = 0;
function snapshotDulu(alasan) {
  try {
    const kini = Date.now(); if (kini - _snapT < 60e3) return; _snapT = kini;
    const dir = path.join(path.dirname(DATA_FILE), 'riwayat');
    fs.mkdirSync(dir, { recursive: true });
    const nama = new Date().toISOString().replace(/[:.]/g, '-') + '-' + alasan + '.json';
    fs.writeFileSync(path.join(dir, nama), JSON.stringify(store));
    const semua = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
    semua.slice(0, Math.max(0, semua.length - 200)).forEach(f => { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} });
  } catch (e) { console.error('[riwayat] gagal:', e.message); }
}
function touch() { version++; persist(); broadcast(); }
/* ── Voucher diskon: disimpan per event di luar data publik, agar kodenya tidak bocor ── */
function voucherDaftar(wid) {
  if (!store.vouchers || typeof store.vouchers !== 'object') store.vouchers = {};
  if (!Array.isArray(store.vouchers[wid])) store.vouchers[wid] = [];
  return store.vouchers[wid];
}
/* Diskon langsung (tanpa kode), mis. harga early bird sampai tanggal tertentu. */
function hargaDasar(m) {
  const harga = Math.round(Number(m && m.price) || 0);
  const d = m && m.diskon;
  if (!harga || !d || !d.on) return harga;
  if (d.until && Date.parse(d.until + 'T23:59:59+07:00') < Date.now()) return harga;
  const nilai = Math.max(0, Number(d.value) || 0);
  const pot = Math.min(harga, Math.round(d.type === 'nominal' ? nilai : harga * Math.min(100, nilai) / 100));
  return harga - pot;
}
function hitungVoucher(wid, kode, harga) {
  const k = String(kode || '').trim().toUpperCase();
  if (!k) return { ok: true, potongan: 0, harga };
  const v = voucherDaftar(wid).find(x => String(x.code).toUpperCase() === k);
  if (!v || v.active === false) return { ok: false, error: 'Kode voucher tidak berlaku.' };
  if (v.expires && Date.parse(v.expires + 'T23:59:59+07:00') < Date.now()) return { ok: false, error: 'Voucher sudah kedaluwarsa.' };
  if (v.quota > 0 && (v.used || 0) >= v.quota) return { ok: false, error: 'Kuota voucher sudah habis.' };
  const nilai = Math.max(0, Number(v.value) || 0);
  const potongan = Math.min(harga, Math.round(v.type === 'persen' ? harga * Math.min(100, nilai) / 100 : nilai));
  return { ok: true, potongan, harga: harga - potongan, code: v.code, label: v.type === 'persen' ? Math.min(100, nilai) + '%' : 'Rp ' + nilai.toLocaleString('id-ID') };
}
function metaPublik() {
  return store.meta.map(m => {
    const d = store.data[m.id] || EMPTY;
    return Object.assign({}, m, {
      sessionCount: (d.sessions || []).length,
      participantCount: (d.participants || []).filter(x => x.status !== 'menunggu').length,
      countOnline: (d.participants || []).filter(x => x.status !== 'menunggu' && x.jalur === 'online').length,
      narsumFoto: d.narsumFoto && Object.keys(d.narsumFoto).length ? d.narsumFoto : undefined,
      pesertaLunas: (d.participants || []).filter(x => x.status !== 'menunggu' && (x.paidAt || x.paidBy)).length,
      pesertaAntre: (d.pendaftar || []).length + (d.participants || []).filter(x => x.status === 'menunggu').length,
      programs: (Array.isArray(d.programs) ? d.programs : []).map(p => ({ title: p.title || '', jenis: p.jenis || '' })),
      /* Tanda thumbnail pratinjau (WhatsApp/medsos) yang sudah dibuat untuk flyer saat ini. */
      ogSig: ((store.ogImg || {})[m.id] || {}).sig || ''
    });
  });
}
function slot(sessionId) {
  if (!db.responses[sessionId]) db.responses[sessionId] = { checkins: {}, quiz: {}, words: [], feedback: {}, forms: {} };
  return db.responses[sessionId];
}
/* Embed: cari materi di semua sesi, kembalikan sesi & materinya. */
const EMBED_JENIS = { quiz: 1, wordcloud: 1, form: 1, feedback: 1 };
function cariMateri(blockId) {
  for (const s of (db.sessions || [])) {
    const b = (s.blocks || []).find(x => x.id === blockId);
    if (b) return { s, b };
  }
  return null;
}
function embedPublik(wid, blockId) {
  const hit = cariMateri(blockId);
  if (!hit || !EMBED_JENIS[hit.b.type]) return { ok: false, error: 'Materi tidak ditemukan.' };
  const b = hit.b;
  if (!b.embed) return { ok: false, error: 'Materi ini belum diizinkan untuk disematkan.' };
  const m = (store.meta || []).find(x => x.id === wid) || {};
  const out = {
    ws: wid, sessionId: hit.s.id, blockId: b.id, type: b.type, title: b.title || '', desc: b.desc || '',
    prompt: b.prompt || '', event: m.title || '', session: hit.s.title || '', showResult: b.embedResult !== false
  };
  if (b.type === 'quiz') {
    out.questions = (b.questions || []).map(q => ({ text: q.text || '', options: q.options || [] }));
    out.maxTries = b.allowRetake ? Math.max(1, b.retakeMax || 2) : 1;
  }
  if (b.type === 'form') out.fields = (b.fields || []).map(x => ({ id: x.id, label: x.label, type: x.type, required: !!x.required, options: x.options || [] }));
  if (b.type === 'wordcloud' || b.type === 'feedback') {
    const R = (db.responses || {})[hit.s.id] || {};
    if (b.type === 'wordcloud') {
      const c = {};
      (R.words || []).filter(w => w.blockId === b.id).forEach(w => { const k = String(w.word).toLowerCase(); c[k] = (c[k] || 0) + 1; });
      out.words = Object.keys(c).map(k => ({ word: k, count: c[k] })).sort((x, y) => y.count - x.count).slice(0, 80);
      out.people = new Set((R.words || []).filter(w => w.blockId === b.id).map(w => w.by)).size;
    } else {
      const fb = (R.feedback || {})[b.id] || {}, c = {};
      Object.values(fb).forEach(x => { c[x.emoji] = (c[x.emoji] || 0) + 1; });
      out.emoji = c;
    }
  }
  return { ok: true, data: out };
}
function blockOf(sessionId, blockId) {
  const s = db.sessions.find(x => x.id === sessionId);
  return s ? (s.blocks || []).find(b => b.id === blockId) : null;
}

/* ── Zoom: token akun & panggilan API ── */
function httpsJson(opsi, badan) {
  return new Promise((selesai, gagal) => {
    const isi = badan ? Buffer.from(JSON.stringify(badan), 'utf8') : null;
    if (isi) { opsi.headers = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': isi.length }, opsi.headers || {}); }
    const req = https.request(opsi, res => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        let j = {};
        try { j = buf ? JSON.parse(buf) : {}; } catch (e) { return gagal(new Error('Jawaban tidak terbaca.')); }
        if (res.statusCode >= 400) return gagal(new Error(j.message || j.reason || ('Ditolak (' + res.statusCode + ')')));
        selesai(j);
      });
    });
    req.on('error', gagal);
    req.setTimeout(20000, () => { req.destroy(new Error('Tidak ada jawaban.')); });
    req.end(isi || undefined);
  });
}
let zoomTok = { nilai: '', habis: 0 };
async function zoomToken() {
  if (zoomTok.nilai && zoomTok.habis > Date.now() + 60000) return zoomTok.nilai;
  const j = await httpsJson({
    hostname: 'zoom.us', method: 'POST',
    path: '/oauth/token?grant_type=account_credentials&account_id=' + encodeURIComponent(ZOOM_ACCOUNT),
    headers: { Authorization: 'Basic ' + Buffer.from(ZOOM_CLIENT + ':' + ZOOM_SECRET).toString('base64') }
  });
  zoomTok = { nilai: j.access_token, habis: Date.now() + (j.expires_in || 3600) * 1000 };
  return zoomTok.nilai;
}
async function zoomApi(metode, jalur, badan) {
  const t = await zoomToken();
  return httpsJson({ hostname: 'api.zoom.us', method: metode, path: '/v2' + jalur, headers: { Authorization: 'Bearer ' + t } }, badan);
}

/* ── Pilihan penyedia pembayaran ── */
function penyedia() {
  const pilih = store && store.payProvider;
  if (pilih === 'midtrans' && MIDTRANS_KEY) return 'midtrans';
  if (pilih === 'xendit' && XENDIT_SECRET) return 'xendit';
  if (pilih === 'manual') return 'manual';
  return MIDTRANS_KEY ? 'midtrans' : XENDIT_SECRET ? 'xendit' : 'manual';
}

/* ── Midtrans Snap ── */
function midtrans(metode, host, jalur, badan) {
  return new Promise((selesai, gagal) => {
    const isi = badan ? Buffer.from(JSON.stringify(badan), 'utf8') : null;
    const req = https.request({
      hostname: host, path: jalur, method: metode,
      headers: Object.assign({
        Accept: 'application/json',
        Authorization: 'Basic ' + Buffer.from(MIDTRANS_KEY + ':').toString('base64')
      }, isi ? { 'Content-Type': 'application/json', 'Content-Length': isi.length } : {})
    }, res => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(buf || '{}');
          if (res.statusCode >= 400) return gagal(new Error((j.error_messages || []).join('; ') || j.status_message || ('Midtrans menolak permintaan (' + res.statusCode + ')')));
          selesai(j);
        } catch (e) { gagal(new Error('Jawaban Midtrans tidak terbaca.')); }
      });
    });
    req.on('error', gagal);
    req.setTimeout(20000, () => { req.destroy(new Error('Midtrans tidak menjawab.')); });
    req.end(isi || undefined);
  });
}
const snapHost = () => MIDTRANS_PROD ? 'app.midtrans.com' : 'app.sandbox.midtrans.com';
const apiHost = () => MIDTRANS_PROD ? 'api.midtrans.com' : 'api.sandbox.midtrans.com';
function statusMidtrans(t) {
  const s = String(t.transaction_status || '');
  if (s === 'settlement' || (s === 'capture' && String(t.fraud_status || 'accept') === 'accept')) return 'lunas';
  if (s === 'pending') return 'menunggu';
  if (/deny|cancel|expire|failure/.test(s)) return 'gagal';
  return 'menunggu';
}
/* Peserta rangkaian dicerminkan ke tiap event isinya (id & kode sama). */
function sebarStatus(ps) {
  if (!ps || !Array.isArray(ps.bundleItems)) return;
  ps.bundleItems.forEach(wid => {
    const d = store.data[wid]; if (!d) return;
    const x = (d.participants || []).find(y => y.id === ps.id);
    if (x) { x.status = ps.status; if (ps.paidAt) x.paidAt = ps.paidAt; }
  });
}
/* ── Avatar Instagram ── */
const AVATAR_DIR = path.join(path.dirname(DATA_FILE), 'avatars');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const igSedang = {};
function ambilUrl(u, headers, lompat) {
  return new Promise((ok, no) => {
    const req = https.get(u, { headers: Object.assign({ 'User-Agent': UA, Accept: '*/*' }, headers || {}), timeout: 9000 }, r => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && (lompat || 0) < 4) {
        r.resume(); return ok(ambilUrl(new URL(r.headers.location, u).href, headers, (lompat || 0) + 1));
      }
      const buf = [];
      r.on('data', c => buf.push(c));
      r.on('end', () => ok({ status: r.statusCode, type: String(r.headers['content-type'] || ''), body: Buffer.concat(buf) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', no);
  });
}
async function cariFotoIg(h) {
  /* 1. Profil publik Instagram */
  try {
    const r = await ambilUrl('https://www.instagram.com/api/v1/users/web_profile_info/?username=' + encodeURIComponent(h), { 'x-ig-app-id': '936619743392459', Accept: 'application/json' });
    if (r.status === 200) {
      const j = JSON.parse(r.body.toString('utf8'));
      const u = j && j.data && j.data.user && (j.data.user.profile_pic_url_hd || j.data.user.profile_pic_url);
      if (u) { const img = await ambilUrl(u); if (img.status === 200 && /^image\//.test(img.type)) return img; }
    }
  } catch (e) {}
  /* 2. Cadangan: unavatar.io */
  try {
    const img = await ambilUrl('https://unavatar.io/instagram/' + encodeURIComponent(h) + '?fallback=false');
    if (img.status === 200 && /^image\//.test(img.type)) return img;
  } catch (e) {}
  return null;
}
function layaniAvatarIg(h, res) {
  const file = path.join(AVATAR_DIR, h + '.img');
  const gagal = path.join(AVATAR_DIR, h + '.gagal');
  const kirim = (buf, type) => { res.writeHead(200, { 'Content-Type': type || 'image/jpeg', 'Cache-Control': 'public, max-age=86400' }); res.end(buf); };
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs < 7 * 864e5) return kirim(fs.readFileSync(file), 'image/jpeg');
  } catch (e) {}
  try { if (Date.now() - fs.statSync(gagal).mtimeMs < 6 * 36e5) { res.writeHead(404); return res.end(); } } catch (e) {}
  if (!igSedang[h]) igSedang[h] = cariFotoIg(h).finally(() => { setTimeout(() => { delete igSedang[h]; }, 1000); });
  igSedang[h].then(img => {
    try { fs.mkdirSync(AVATAR_DIR, { recursive: true }); } catch (e) {}
    if (!img) {
      try { fs.writeFileSync(gagal, ''); } catch (e) {}
      console.log('[avatar] foto @' + h + ' tidak bisa diambil (akun privat, tidak ada, atau diblokir Instagram)');
      try { const lama = fs.readFileSync(file); return kirim(lama, 'image/jpeg'); } catch (e) {}
      res.writeHead(404); return res.end();
    }
    try { fs.writeFileSync(file, img.body); } catch (e) {}
    kirim(img.body, img.type);
  }).catch(() => { res.writeHead(404); res.end(); });
}

function sahkanPendaftar(d, pid) {
  d.pendaftar = d.pendaftar || [];
  const i = d.pendaftar.findIndex(x => x.id === pid);
  if (i < 0) return null;
  const rec = d.pendaftar.splice(i, 1)[0];
  const isiR = Array.isArray(rec.bundleItems) ? rec.bundleItems.filter(id => store.data[id]) : [];
  const dipakai = k => [d].concat(isiR.map(id => store.data[id])).some(x => (x.participants || []).some(y => String(y.code).toUpperCase() === k));
  let kode;
  do { kode = (isiR.length ? 'RG-' : 'WS-') + Math.random().toString(36).toUpperCase().slice(2, 6); } while (dipakai(kode));
  const ps = Object.assign({}, rec, { code: kode, status: 'aktif', paidAt: rec.paidAt || new Date().toISOString() });
  delete ps.antre;
  d.participants = d.participants || [];
  d.participants.push(ps);
  isiR.forEach(id => {
    const dd = store.data[id]; dd.participants = dd.participants || [];
    if (!dd.participants.some(x => x.id === ps.id)) dd.participants.push({
      id: ps.id, name: ps.name, code: ps.code, org: ps.org, phone: ps.phone, email: ps.email, extra: ps.extra, jalur: ps.jalur,
      group: '', status: 'aktif', registeredAt: ps.registeredAt, paidAt: ps.paidAt, viaBundle: rec.bundleOf || ''
    });
  });
  return ps;
}
function cariPeserta(d, pid) {
  return (d.participants || []).find(x => x.id === pid) || (d.pendaftar || []).find(x => x.id === pid) || null;
}
function tandaiLunas(d, bayar, sumber) {
  const sudah = bayar.status === 'lunas';
  bayar.status = 'lunas';
  bayar.paidAt = bayar.paidAt || new Date().toISOString();
  let ps = (d.participants || []).filter(x => x.id === bayar.participantId)[0];
  if (!ps) ps = sahkanPendaftar(d, bayar.participantId);
  else { ps.status = 'aktif'; ps.paidAt = ps.paidAt || bayar.paidAt; sebarStatus(ps); }
  if (sudah) return;
  console.log('[bayar] lunas via ' + (sumber || '?') + ' · ' + (bayar.ref || bayar.xenditId || '') + ' · ' + (ps ? ps.name + ' <' + (ps.email || 'tanpa email') + '>' : 'peserta tidak ditemukan'));
  /* Halaman peserta biasanya mengirim tiket bergambar sendiri. Bila dalam 90 detik
     belum terkirim (halaman ditutup, dsb.), server mengirim versi cadangan. */
  if (ps) setTimeout(() => emailTiketCadangan(d, ps), 90 * 1000);
}
function emailTiketCadangan(d, ps) {
  if (ps.ticketSentAt) return;
  const email = String(ps.email || '').trim();
  if (!MAIL_AKTIF) return console.log('[email] tiket ' + ps.code + ' tidak dikirim: SMTP belum diatur');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return console.log('[email] tiket ' + ps.code + ' tidak dikirim: email peserta kosong/tidak sah');
  let wid = null;
  Object.keys(store.data).forEach(k => { if (store.data[k] === d) wid = k; });
  const meta = store.meta.filter(x => x.id === wid)[0] || {};
  const asal = process.env.PUBLIC_URL ? String(process.env.PUBLIC_URL).replace(/\/+$/, '') : 'https://ruang.islami.co';
  const qr = 'https://api.qrserver.com/v1/create-qr-code/?size=360x360&margin=10&data=' + encodeURIComponent(ps.code);
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;color:#3B3238;max-width:560px;margin:0 auto;padding:8px">' +
    '<p style="font-size:15px">Assalamu\'alaikum <b>' + esc(ps.name) + '</b>,</p>' +
    '<p style="font-size:15px;line-height:1.6">Pembayaran Anda untuk <b>' + esc(meta.title || 'event') + '</b>' +
    (meta.dateLabel ? ' (' + esc(meta.dateLabel) + (meta.place ? ', ' + esc(meta.place) : '') + ')' : '') + ' sudah kami terima. Berikut tiket Anda:</p>' +
    '<div style="border:1px solid #EAD9C6;border-radius:12px;padding:22px;text-align:center;margin:18px 0">' +
    '<img src="' + qr + '" alt="QR tiket" width="200" height="200" style="display:block;margin:0 auto 14px" />' +
    '<div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#8C8078">Kode peserta</div>' +
    '<div style="font-size:28px;font-weight:700;letter-spacing:4px;margin-top:4px">' + esc(ps.code) + '</div></div>' +
    '<p style="font-size:14px;line-height:1.6;color:#6B6168">Tunjukkan QR ini saat heregistrasi. Kode yang sama dipakai untuk masuk ke ruang peserta di ' +
    '<a href="' + asal + '/" style="color:#B31F24">' + asal.replace(/^https?:\/\//, '') + '</a>. Tiket bergambar bisa diunduh setelah masuk.</p>' +
    '<p style="font-size:12px;color:#8C8078;margin-top:26px">Email ini dikirim otomatis oleh Ruang islami.co.</p></div>';
  kirimEmail({ to: email, subject: 'Tiket ' + (meta.title || 'event') + ' — ' + ps.code, html }).then(() => {
    ps.ticketSentAt = new Date().toISOString(); ps.ticketSentBy = 'Server (cadangan)';
    console.log('[email] tiket ' + ps.code + ' terkirim ke ' + email);
    touch();
  }, e => console.error('[email] tiket ' + ps.code + ' GAGAL ke ' + email + ': ' + e.message));
}

/* ── Xendit: QRIS dinamis ── */
function xendit(jalur, badan, metode) {
  return new Promise((selesai, gagal) => {
    const isi = badan ? Buffer.from(JSON.stringify(badan), 'utf8') : Buffer.alloc(0);
    const req = https.request({
      hostname: 'api.xendit.co', path: jalur, method: metode || 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': isi.length,
        'api-version': '2022-07-31',
        Authorization: 'Basic ' + Buffer.from(XENDIT_SECRET + ':').toString('base64')
      }
    }, res => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(buf || '{}');
          if (res.statusCode >= 400) return gagal(new Error(j.message || ('Xendit menolak permintaan (' + res.statusCode + ')')));
          selesai(j);
        } catch (e) { gagal(new Error('Jawaban Xendit tidak terbaca.')); }
      });
    });
    req.on('error', gagal);
    req.setTimeout(20000, () => { req.destroy(new Error('Xendit tidak menjawab.')); });
    req.end(isi);
  });
}
/* Catatan pembayaran disimpan di data workshop agar ikut tercadangkan. */
function bayarSlot(d) { if (!d.payments) d.payments = {}; return d.payments; }
function cariByRef(ref) {
  for (const wid of Object.keys(store.data)) {
    const d = store.data[wid];
    const bayar = (d.payments || {})[ref];
    if (bayar) return { wid, d, bayar };
  }
  return null;
}

/* ── Realtime: server-sent events ── */
const clients = new Set();
function broadcast() {
  const line = 'data: ' + JSON.stringify({ version }) + '\n\n';
  for (const res of clients) { try { res.write(line); } catch (e) { clients.delete(res); } }
}

/* ── Utilitas HTTP ── */
function json(res, obj, code) {
  const body = JSON.stringify(obj);
  res.writeHead(code || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on('data', c => {
      size += c.length;
      if (size > (limit || 12 * 1024 * 1024)) { reject(new Error('Kiriman terlalu besar.')); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.pdf': 'application/pdf', '.md': 'text/markdown; charset=utf-8',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};
/* ── Pustaka gambar: berkas di disk, bukan base64 di data.json ──
   Nama berkas = sidik isi (sha1), jadi gambar yang sama tidak pernah tersimpan dua kali. */
const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || path.join(path.dirname(DATA_FILE), 'media'));
try { fs.mkdirSync(MEDIA_DIR, { recursive: true }); } catch (e) {}
const MEDIA_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
function simpanMedia(dataUrl, nama, siapa, wid) {
  const m = String(dataUrl || '').match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return { ok: false, error: 'Berkas bukan gambar.' };
  const ext = MEDIA_EXT[m[1].toLowerCase()];
  if (!ext) return { ok: false, error: 'Format gambar tidak didukung (pakai PNG, JPG, WEBP, atau GIF).' };
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 8 * 1024 * 1024) return { ok: false, error: 'Gambar maksimal 8 MB.' };
  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20);
  const file = hash + ext;
  store.media = Array.isArray(store.media) ? store.media : [];
  const ada = store.media.find(x => x.file === file);
  if (ada) return { ok: true, data: Object.assign({ dupe: true }, ada) };
  fs.writeFileSync(path.join(MEDIA_DIR, file), buf);
  const item = {
    file, url: '/media/' + file, name: String(nama || file).slice(0, 120), size: buf.length,
    at: new Date().toISOString(), by: (siapa && siapa.name) || '', ws: wid || ''
  };
  store.media.unshift(item);
  touch();
  return { ok: true, data: item };
}
function serveMedia(req, res, name) {
  if (!/^[a-f0-9]{20}\.(png|jpg|webp|gif)$/.test(name)) { res.writeHead(404); return res.end(); }
  const file = path.join(MEDIA_DIR, name);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Tidak ditemukan'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      /* nama = sidik isi, jadi aman disimpan lama di peramban & Cloudflare */
      'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Length': st.size
    });
    fs.createReadStream(file).pipe(res);
  });
}
function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Terlarang'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Tidak ditemukan'); }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
    });
    fs.createReadStream(file).pipe(res);
  });
}

function simpanRekaman(obj) {
  const id = String((obj && obj.id) || '').replace(/\D/g, '');
  if (!id || !obj.share_url) return 0;
  let n = 0;
  Object.keys(store.data).forEach(w => {
    ((store.data[w] && store.data[w].sessions) || []).forEach(s => (s.blocks || []).forEach(b => {
      if (b.type === 'zoom' && String(b.zoomId || '').replace(/\D/g, '') === id) {
        b.recUrl = obj.share_url;
        b.recPass = obj.password || obj.recording_play_passcode || '';
        b.recAt = new Date().toISOString();
        b.recDur = Number(obj.duration) || 0;
        n++;
      }
    }));
  });
  if (n) touch();
  return n;
}

/* Host Zoom per event: email akun Zoom berlisensi di akun yang sama. Kosong = akun utama. */
function hostZoomWs(wid) {
  const m = (store.meta || []).filter(x => x.id === wid)[0];
  const e = String((m && m.zoomHost) || '').trim().toLowerCase();
  return e || String(ZOOM_USER || 'me').toLowerCase();
}
/* Rapat lain di host yang sama yang waktunya beririsan dengan [mulai, selesai). */
function rapatBentrok(host, mulai, selesai, kecualiBlok) {
  const hasil = [];
  (store.meta || []).forEach(m => {
    const d = store.data[m.id];
    ((d && d.sessions) || []).forEach(s => (s.blocks || []).forEach(b => {
      if (b.type !== 'zoom' || !b.zoomId || b.id === kecualiBlok || !b.zoomStartAt) return;
      if (String(b.zoomHost || ZOOM_USER || 'me').toLowerCase() !== host) return;
      const a = new Date(b.zoomStartAt).getTime();
      const z = a + (Number(b.zoomDur) || 60) * 60000;
      if (a < selesai && mulai < z) hasil.push({
        event: m.title || 'Event', sesi: s.title || 'Sesi', materi: b.title || 'Ruang Zoom',
        mulai: b.zoomStartAt, durasi: Number(b.zoomDur) || 60
      });
    }));
  });
  return hasil;
}

/* ── Pratinjau tautan (WhatsApp, Telegram, Facebook, X) ──
   Perayap tidak menjalankan JavaScript dan tidak mengirim bagian #… dari alamat,
   jadi kartu pratinjau disisipkan server ke index.html. Tautan event dibagikan
   sebagai /workshop/<slug> (tanpa #) agar server tahu event mana yang diminta. */
function slugify(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'workshop';
}
function slugWs(m) { return (m && String(m.slug || '').trim()) || slugify(m && m.title); }
function asalUrl(req) {
  if (process.env.PUBLIC_URL) return String(process.env.PUBLIC_URL).replace(/\/+$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  const lokal = /^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(host);
  const proto = req.headers['x-forwarded-proto'] || (lokal ? 'http' : 'https');
  return proto + '://' + host;
}
function wsUnggulan() {
  const terbit = (store.meta || []).filter(m => m.published);
  return terbit.filter(m => m.unggulan)[0] || terbit[0] || null;
}
/* Sumber gambar pratinjau: flyer event → ilustrasi beranda → logo platform. */
/* Tanda kartu pratinjau — harus sama persis dengan tandaOg() di halaman. */
function tandaOg(m) {
  const f = String((m && m.flyer) || '');
  const isi = ['k3', f.length, f.slice(0, 40), f.slice(-40), m.title, m.dateLabel, m.place, m.format, m.jenis, m.price, m.donasi ? 1 : 0, m.partnerName].map(x => String(x == null ? '' : x)).join('|');
  let h = 5381; for (let i = 0; i < isi.length; i++) h = ((h * 33) ^ isi.charCodeAt(i)) >>> 0;
  return 'k3-' + h.toString(36) + '-' + isi.length;
}
function tandaGambar(src) { src = String(src || ''); return src ? src.length + ':' + src.slice(0, 40) + ':' + src.slice(-40) : ''; }
/* Thumbnail ringan (1200×630 JPEG) yang dibuat dasbor admin dari flyer — dipakai bila masih cocok dengan flyer saat ini. */
function thumbOg(kunci) {
  const m = (store.meta || []).filter(x => x.id === kunci)[0];
  const t = (store.ogImg || {})[kunci];
  return m && t && t.data && t.sig === tandaOg(m) ? t.data : '';
}
function gambarOg(kunci) {
  /* Beranda: kartu khusus yang meniru bagian teratas beranda, bukan flyer event. */
  if (kunci === 'home') return store.ogHome || 'assets/og-beranda.jpg';
  const tipis = thumbOg(kunci);
  if (tipis) return tipis;
  const m = (store.meta || []).filter(x => x.id === kunci)[0];
  return (m && m.flyer) || (m && m.partnerLogo) || store.hero || 'assets/ruang-logo.png';
}
function kirimGambarOg(req, res, kunci) {
  const src = String(gambarOg(kunci) || '');
  const data = src.match(/^data:([^;,]+)(;base64)?,(.*)$/);
  if (data) {
    const buf = data[2] ? Buffer.from(data[3], 'base64') : Buffer.from(decodeURIComponent(data[3]));
    res.writeHead(200, { 'Content-Type': data[1], 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=600' });
    return res.end(buf);
  }
  if (/^https?:\/\//i.test(src)) { res.writeHead(302, { Location: src }); return res.end(); }
  const md = src.match(/^\/?media\/([^/?#]+)/);
  if (md) return serveMedia(req, res, md[1]);
  const file = path.join(PUBLIC_DIR, path.normalize('/' + src.replace(/^\/+/, '')).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(404); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'image/png', 'Cache-Control': 'public, max-age=600' });
    res.end(buf);
  });
}
let indexCache = { mtime: 0, html: '' };
function bacaIndex() {
  const file = path.join(PUBLIC_DIR, 'index.html');
  const st = fs.statSync(file);
  if (st.mtimeMs !== indexCache.mtime) indexCache = { mtime: st.mtimeMs, html: fs.readFileSync(file, 'utf8') };
  return indexCache.html;
}
const OG_DESK = 'Workshop, seminar, webinar, dan diskusi dari berbagai lembaga — daftar, ikuti sesi, dan unduh sertifikat di satu tempat.';
function kirimIndexOg(req, res, slug) {
  const asal = asalUrl(req);
  const m = slug ? (store.meta || []).filter(x => x.published && slugWs(x) === slug)[0] : null;
  const judul = m ? m.title + ' — Ruang Islami.co' : 'Ruang Islami.co';
  const desk = m
    ? (String(m.ringkasan || m.subtitle || '').trim() || [m.dateLabel, m.place, m.partnerName].filter(Boolean).join(' · ') || OG_DESK)
    : OG_DESK;
  const tipis = m ? thumbOg(m.id) : '';
  const gambar = asal + '/og/' + (m ? 'ws/' + encodeURIComponent(m.id) : 'home') + '.img?v=' + (m ? (tipis ? tandaOg(m) : 'f' + tandaGambar(m.flyer).length) + '-' + version : version);
  const ukuran = !m ? [1200, 630, 'image/jpeg'] : tipis ? [1200, 630, 'image/jpeg'] : null;
  const alamat = asal + (m ? '/' + slug : '/');
  const meta = [
    '<base href="/">',
    '<meta name="description" content="' + esc(desk) + '">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="Ruang Islami.co">',
    '<meta property="og:title" content="' + esc(judul) + '">',
    '<meta property="og:description" content="' + esc(String(desk || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) + '">',
    '<meta property="og:image" content="' + esc(gambar) + '">',
    gambar.indexOf('https://') === 0 ? '<meta property="og:image:secure_url" content="' + esc(gambar) + '">' : '',
    ukuran ? '<meta property="og:image:width" content="' + ukuran[0] + '">\n<meta property="og:image:height" content="' + ukuran[1] + '">\n<meta property="og:image:type" content="' + ukuran[2] + '">' : '',
    '<meta property="og:image:alt" content="' + esc(judul) + '">',
    '<meta property="og:url" content="' + esc(alamat) + '">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="' + esc(judul) + '">',
    '<meta name="twitter:description" content="' + esc(desk) + '">',
    '<meta name="twitter:image" content="' + esc(gambar) + '">',
    /* Alamat /workshop/<slug> diubah ke rute halaman sebelum aplikasi membacanya. */
    m ? '<script>if(!location.hash)history.replaceState(null,"","/' + slug + '#/workshop/' + slug + '");</script>' : ''
  ].filter(Boolean).join('\n');
  let html;
  try { html = bacaIndex(); } catch (e) { res.writeHead(500); return res.end('index.html tidak ditemukan'); }
  html = html.replace(/<title>[^<]*<\/title>/, '<title>' + esc(judul) + '</title>');
  html = html.replace(/<head([^>]*)>/i, '<head$1>\n' + meta);
  /* Data awal disisipkan langsung ke halaman, agar beranda & profil tampil tanpa menunggu /api. */
  try {
    const boot = {
      meta: metaPublik(), hero: store.hero || '', fee: Number(store.fee) || 0,
      footer: Array.isArray(store.footer) ? store.footer : null, version
    };
    const js = JSON.stringify(boot).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    /* Diletakkan di akhir <head>: data ini bisa berukuran megabita (flyer), sedangkan perayap WhatsApp/Facebook
       hanya membaca bagian awal halaman — tag pratinjau harus berada di depan. */
    html = html.replace(/<\/head>/i, () => '<script>window.__RUANG_BOOT=' + js + ';</scr' + 'ipt>\n</head>');
  } catch (e) { console.error('[boot] gagal menyisipkan data awal:', e.message); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(html);
}

/* ── Akun admin otomatis untuk ajuan yang disetujui ── */
function sandiAcak() {
  const huruf = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; const b = crypto.randomBytes(10);
  for (let i = 0; i < 10; i++) s += huruf[b[i] % huruf.length];
  return s;
}
function asalUrlP(p) { return process.env.PUBLIC_URL ? String(process.env.PUBLIC_URL).replace(/\/+$/, '') : (p.__origin || ''); }
function semuaAdmin() { const o = []; Object.keys(store.data).forEach(w => (store.data[w].admins || []).forEach(x => o.push({ w, x }))); return o; }
function siapkanAkunAjuan(a, asal) {
  const d = store.data[a.wsId];
  d.admins = Array.isArray(d.admins) ? d.admins : [];
  const email = String(a.email || '').trim().toLowerCase();
  /* Pengaju yang sudah punya akun (ajuan dari dasbornya, atau email sama): pakai akun itu. */
  const lama = semuaAdmin().filter(({ x }) =>
    (a.dariAdmin && a.dariAdmin.user && String(x.user || '').toLowerCase() === String(a.dariAdmin.user).toLowerCase()) ||
    (email && String(x.email || '').toLowerCase() === email))[0];
  if (lama) {
    if (!d.admins.some(x => x.user === lama.x.user)) {
      d.admins.push({ id: 'a' + Date.now().toString(36), name: lama.x.name || a.pic, user: lama.x.user, pass: lama.x.pass, email: lama.x.email || email, role: 'wsadmin', sessionIds: [], mustChange: !!lama.x.mustChange });
    }
    kirimInfoAkun(a, { user: lama.x.user, pass: null }, asal);
    return { user: lama.x.user, pass: null, lama: true, emailed: MAIL_AKTIF && !!email };
  }
  if (d.admins.some(x => x.fromAjuan === a.id)) {
    const x = d.admins.filter(y => y.fromAjuan === a.id)[0];
    return { user: x.user, pass: null, lama: true, emailed: false };
  }
  let dasar = (email.split('@')[0] || String(a.pic || 'admin')).toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 14) || 'admin';
  let user = dasar, i = 1;
  const terpakai = u => u === String(SUPER_USER).toLowerCase() || semuaAdmin().some(({ x }) => String(x.user || '').toLowerCase() === u);
  while (terpakai(user)) user = dasar + (++i);
  const pass = sandiAcak();
  d.admins.push({ id: 'a' + Date.now().toString(36), name: a.pic || a.lembaga, user, pass, email, role: 'wsadmin', sessionIds: [], mustChange: true, fromAjuan: a.id, createdAt: new Date().toISOString() });
  kirimInfoAkun(a, { user, pass }, asal);
  return { user, pass, lama: false, emailed: MAIL_AKTIF && !!email };
}
function kirimInfoAkun(a, akun, asal) {
  const ke = String(a.email || '').trim();
  if (!MAIL_AKTIF || !ke) return;
  const m = store.meta.filter(x => x.id === a.wsId)[0] || {};
  const alamat = (asal || 'https://ruang.islami.co') + '/#/admin';
  const esc = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const baris = akun.pass
    ? '<p>Masuk dengan akun sementara berikut. Saat pertama masuk Anda akan diminta mengganti nama pengguna dan sandi.</p>' +
      '<table style="border-collapse:collapse;font-size:15px"><tr><td style="padding:6px 14px 6px 0;color:#7A6F66">Nama pengguna</td><td style="padding:6px 0;font-weight:700">' + esc(akun.user) + '</td></tr>' +
      '<tr><td style="padding:6px 14px 6px 0;color:#7A6F66">Sandi sementara</td><td style="padding:6px 0;font-weight:700;font-family:monospace;font-size:16px">' + esc(akun.pass) + '</td></tr></table>'
    : '<p>Event ini sudah ditambahkan ke akun admin Anda (<b>' + esc(akun.user) + '</b>). Masuk dengan sandi yang biasa Anda pakai.</p>';
  kirimEmail({
    to: ke,
    subject: 'Ajuan disetujui — ' + (m.title || a.judul || a.lembaga),
    html: '<div style="font-family:Arial,sans-serif;color:#1B1714;line-height:1.6;max-width:560px">' +
      '<p>Assalamu’alaikum ' + esc(a.pic || '') + ',</p>' +
      '<p>Ajuan <b>' + esc(m.title || a.judul || '') + '</b> dari ' + esc(a.lembaga || '') + ' telah disetujui. Event-nya sudah dibuat sebagai draf; lengkapi detailnya lalu ajukan terbit.</p>' +
      baris +
      '<p style="margin-top:22px"><a href="' + esc(alamat) + '" style="background:#B31F24;color:#FFF;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:700">Masuk ke dasbor admin</a></p>' +
      '<p style="color:#7A6F66;font-size:13px">Jangan bagikan sandi ini kepada siapa pun.</p></div>'
  }).catch(e => console.error('[ruang] email akun gagal:', e.message));
}

/* ── API ── */
function peranDari(pass, user, wsMinta) {
  if (!pass) return null;
  if (pass === ADMIN) return { role: 'penuh', name: 'Super admin', id: null, sessionIds: null, superadmin: true, user: SUPER_USER };
  const cocok = x => x.pass && x.pass === pass && (!user || !x.user || String(x.user).toLowerCase() === String(user).toLowerCase());
  /* Akun panitia dicari di semua event agar bisa masuk dari mana saja. */
  const semua = Object.keys(store.data).filter(w => (store.data[w].admins || []).some(cocok));
  if (!semua.length) return null;
  const wid = wsMinta && semua.indexOf(wsMinta) >= 0 ? wsMinta : semua[0];
  const a = store.data[wid].admins.find(cocok);
  return { role: a.role || 'pemantau', name: a.name || 'Admin', id: a.id, user: a.user || '', email: a.email || '', sessionIds: a.sessionIds || [], wsId: wid, wsIds: semua, superadmin: false, mustChange: !!a.mustChange };
}
/* Salinan untuk dikirim ke halaman: sandi admin tidak pernah ikut keluar. */
/* Percakapan hotline untuk pengirimnya: tanpa catatan internal panitia. */
function hotlineUntukPengirim(th) {
  return { id: th.id, token: th.token, wsId: th.wsId, status: th.status, createdAt: th.createdAt, updatedAt: th.updatedAt, unreadUser: th.unreadUser || 0,
    msgs: (th.msgs || []).map(m => ({ by: m.by, name: m.by === 'admin' ? (m.name || 'Panitia') : '', text: m.text, at: m.at })) };
}
function dbPublik() {
  const out = Object.assign({}, db);
  out.admins = (db.admins || []).map(a => ({ id: a.id, name: a.name, user: a.user || '', role: a.role, sessionIds: a.sessionIds || [], hasPass: !!a.pass }));
  return out;
}

function handleAction(p) {
  const wid = pakai(p.ws);
  let siapa = peranDari(p.password, p.user, wid);
  /* Akun panitia terikat pada workshop tempat ia dibuat; super admin bebas. */
  const salahWs = !!siapa && !siapa.superadmin && siapa.wsId && siapa.wsId !== wid;
  const namaWs = id => { const m = store.meta.filter(x => x.id === id)[0]; return m ? m.title : id; };
  if (salahWs && /^(putDb|putLive|putWorkshops|reset|markPaid|setAdminPass|zoomCreate|zoomStart|zoomPasscode|zoomRecording)$/.test(String(p.action || ''))) {
    return { ok: false, error: 'Akun ini hanya untuk event “' + namaWs(siapa.wsId) + '”.' };
  }
  /* Di event yang bukan miliknya, akun panitia diperlakukan seperti pengunjung biasa. */
  if (salahWs && p.action !== 'adminLogin') siapa = null;
  const admin = !!siapa && BOLEH_SUSUN[siapa.role];

  switch (p.action) {
    case 'findCode': {
      /* Kode dicocokkan tanpa peduli spasi/tanda hubung/huruf besar-kecil. */
      /* Masuk dari beranda: kode dicari di semua event yang terbit. */
      const code = String(p.code || '').trim().toUpperCase();
      if (!code) return { ok: false, error: 'Masukkan kode peserta Anda.' };
      const temu = [];
      store.meta.forEach(m => {
        const d = store.data[m.id];
        ((d && d.participants) || []).forEach(x => { if (rapiKode(x.code) === rapiKode(code)) temu.push({ ws: m.id, p: x }); });
      });
      if (!temu.length) return { ok: false, error: 'Kode peserta tidak dikenali. Periksa kembali atau tanyakan ke panitia.' };
      if (temu.length > 1) {
        const sama = temu.every(t => t.p.id === temu[0].p.id);
        if (!sama) return { ok: false, error: 'Kode ini terdaftar di lebih dari satu event. Masuk lewat halaman event-nya.' };
        const aktif = temu.filter(t => t.p.status !== 'menunggu' && (store.meta.find(m => m.id === t.ws) || {}).jenis !== 'rangkaian');
        if (!aktif.length) return { ok: false, error: 'Pendaftaran Anda belum disetujui panitia.' };
        if (aktif.length === 1) return { ok: true, data: { ws: aktif[0].ws, id: aktif[0].p.id } };
        return { ok: true, data: { pilih: aktif.map(t => ({ ws: t.ws, id: t.p.id, title: (store.meta.find(m => m.id === t.ws) || {}).title || t.ws })) } };
      }
      if (temu[0].p.status === 'menunggu') return { ok: false, error: 'Pendaftaran Anda belum disetujui panitia.' };
      return { ok: true, data: { ws: temu[0].ws, id: temu[0].p.id } };
    }

    /* Peserta mengunduh sertifikatnya sendiri → dicatat agar panitia tahu siapa yang sudah mengunduh. */
    case 'certUnduh': {
      const hit = (db.participants || []).filter(x => rapiKode(x.code) === rapiKode(p.code));
      if (hit.length !== 1) return { ok: false, error: 'Kode peserta tidak dikenali.' };
      const kini = new Date().toISOString();
      hit[0].certUnduhAt = hit[0].certUnduhAt || kini;
      hit[0].certUnduhTerakhir = kini;
      hit[0].certUnduhN = (hit[0].certUnduhN || 0) + 1;
      touch();
      return { ok: true };
    }
    case 'login': {
      const code = String(p.code || '').trim().toUpperCase();
      const hit = db.participants.filter(x => rapiKode(x.code) === rapiKode(code));
      if (!hit.length) return { ok: false, error: 'Kode peserta tidak dikenali.' };
      if (hit.length > 1) return { ok: false, error: 'Kode ini terdaftar lebih dari sekali.' };
      if (hit[0].status === 'menunggu') return { ok: false, error: 'Pendaftaran Anda belum disetujui panitia.' };
      return { ok: true, data: { id: hit[0].id, name: hit[0].name, group: hit[0].group } };
    }

    /* ── Hotline: keluhan/pertanyaan dari pengunjung (beranda) atau peserta (dasbor), dibalas panitia. ── */
    case 'hotlineKirim': {
      store.hotline = Array.isArray(store.hotline) ? store.hotline : [];
      const teks = String(p.text || '').trim().slice(0, 2000);
      if (!teks) return { ok: false, error: 'Tulis pesan Anda dulu.' };
      const kini = new Date().toISOString();
      let dari = null, wsH = '';
      if (p.pid) {
        const code = String(p.code || '').trim().toUpperCase();
        const ps = (db.participants || []).find(x => x.id === p.pid && String(x.code || '').toUpperCase() === code);
        if (!ps || !code) return { ok: false, error: 'Peserta tidak dikenali. Silakan masuk ulang.' };
        dari = { name: ps.name || '', email: ps.email || '', phone: ps.phone || '', pid: ps.id, code: ps.code };
        wsH = wid;
      }
      let th = null;
      if (p.threadId) {
        th = store.hotline.find(x => x.id === p.threadId);
        if (!th) return { ok: false, error: 'Percakapan tidak ditemukan.' };
        const milik = dari ? th.from.pid === dari.pid : (!!p.token && th.token === p.token);
        if (!milik) return { ok: false, error: 'Percakapan ini bukan milik Anda.' };
      } else if (dari) {
        th = store.hotline.find(x => x.from && x.from.pid === dari.pid && x.wsId === wsH && x.status !== 'selesai') || null;
      }
      if (!th) {
        if (!dari) {
          const name = String(p.name || '').trim().slice(0, 120);
          const email = String(p.email || '').trim().toLowerCase().slice(0, 160);
          const phone = String(p.phone || '').trim().slice(0, 30);
          const hp = phone.replace(/[^0-9]/g, '');
          if (!name) return { ok: false, error: 'Nama wajib diisi.' };
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'Email wajib diisi dengan benar.' };
          if (hp.length < 9 || hp.length > 15) return { ok: false, error: 'Nomor WhatsApp wajib diisi dengan benar.' };
          dari = { name, email, phone };
          wsH = store.meta.some(m => m.id === p.hotWs) ? p.hotWs : '';
        }
        th = { id: 'h' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), token: crypto.randomBytes(16).toString('hex'),
          wsId: wsH, from: dari, asal: p.pid ? 'dasbor' : 'beranda', createdAt: kini, status: 'baru', msgs: [], unreadAdmin: 0, unreadUser: 0 };
        store.hotline.push(th);
        if (store.hotline.length > 3000) store.hotline = store.hotline.filter(x => x.status !== 'selesai').slice(-3000);
      }
      th.msgs.push({ by: 'user', text: teks, at: kini });
      th.status = 'baru'; th.updatedAt = kini; th.unreadAdmin = (th.unreadAdmin || 0) + 1;
      persist();
      console.log('[hotline] pesan baru dari ' + (th.from.name || '?') + (th.wsId ? ' · ' + namaWs(th.wsId) : ' · beranda'));
      return { ok: true, data: hotlineUntukPengirim(th) };
    }
    case 'hotlineSaya': {
      const semua = Array.isArray(store.hotline) ? store.hotline : [];
      let milik = [];
      if (p.pid) {
        const code = String(p.code || '').trim().toUpperCase();
        const ps = (db.participants || []).find(x => x.id === p.pid && String(x.code || '').toUpperCase() === code);
        if (!ps || !code) return { ok: false, error: 'Peserta tidak dikenali.' };
        milik = semua.filter(x => x.from && x.from.pid === ps.id);
      } else {
        const kunci = (Array.isArray(p.threads) ? p.threads : []).slice(0, 30);
        milik = semua.filter(x => kunci.some(k => k && k.id === x.id && k.token === x.token));
      }
      let berubah = false;
      if (p.tandaiBaca) milik.forEach(x => { if (x.unreadUser) { x.unreadUser = 0; berubah = true; } });
      if (berubah) persist();
      return { ok: true, data: milik.slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).map(hotlineUntukPengirim) };
    }
    case 'hotlineList': {
      if (!siapa) return { ok: false, error: 'Khusus panitia.' };
      const boleh = th => siapa.superadmin || (th.wsId && (siapa.wsIds || [siapa.wsId]).indexOf(th.wsId) >= 0);
      const daftar = (Array.isArray(store.hotline) ? store.hotline : []).filter(boleh)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 400)
        .map(th => ({ id: th.id, wsId: th.wsId, wsTitle: th.wsId ? namaWs(th.wsId) : '', from: { name: th.from.name, email: th.from.email, phone: th.from.phone, code: th.from.code || '' },
          asal: th.asal, status: th.status, createdAt: th.createdAt, updatedAt: th.updatedAt, unreadAdmin: th.unreadAdmin || 0, msgs: th.msgs }));
      return { ok: true, data: daftar };
    }
    case 'hotlineBalas':
    case 'hotlineStatus': {
      if (!siapa) return { ok: false, error: 'Khusus panitia.' };
      const th = (Array.isArray(store.hotline) ? store.hotline : []).find(x => x.id === p.threadId);
      const boleh = th && (siapa.superadmin || (th.wsId && (siapa.wsIds || [siapa.wsId]).indexOf(th.wsId) >= 0));
      if (!boleh) return { ok: false, error: 'Percakapan tidak ditemukan.' };
      const kini = new Date().toISOString();
      if (p.action === 'hotlineStatus') {
        if (p.status === 'dibaca') th.unreadAdmin = 0;
        else if (['baru', 'dibalas', 'selesai'].indexOf(p.status) >= 0) { th.status = p.status; th.unreadAdmin = 0; th.updatedAt = kini; }
        persist();
        return { ok: true };
      }
      const teks = String(p.text || '').trim().slice(0, 2000);
      if (!teks) return { ok: false, error: 'Tulis balasan dulu.' };
      th.msgs.push({ by: 'admin', name: siapa.superadmin ? 'Tim Ruang islami.co' : (siapa.name || 'Panitia'), text: teks, at: kini });
      th.status = 'dibalas'; th.updatedAt = kini; th.unreadAdmin = 0; th.unreadUser = (th.unreadUser || 0) + 1;
      persist();
      if (MAIL_AKTIF && th.from && th.from.email) {
        const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        const html = '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#1B1714;max-width:560px">'
          + '<p>Halo ' + esc(th.from.name || '') + ',</p><p>Panitia ' + (th.wsId ? '<b>' + esc(namaWs(th.wsId)) + '</b> ' : 'Ruang islami.co ') + 'membalas pesan Anda:</p>'
          + '<blockquote style="margin:0;padding:12px 16px;background:#FFF7EE;border-left:4px solid #A5121C;white-space:pre-wrap">' + esc(teks) + '</blockquote>'
          + '<p style="color:#7A6F66;font-size:13px">Balas lewat tombol Hotline di ' + (th.asal === 'dasbor' ? 'dasbor peserta' : 'halaman depan') + ' Ruang islami.co. Email ini dikirim otomatis.</p></div>';
        kirimEmail({ to: th.from.email, subject: 'Balasan hotline Ruang islami.co', html }).then(() => console.log('[hotline] balasan dikirim ke ' + th.from.email), e => console.error('[hotline] email gagal: ' + e.message));
      }
      return { ok: true };
    }

    /* Peserta mengubah profilnya sendiri (nama, WhatsApp, email). Dikenali dari id + kode peserta. */
    case 'updateProfil': {
      const code = String(p.code || '').trim().toUpperCase();
      const ps = (db.participants || []).find(x => x.id === p.id && String(x.code || '').toUpperCase() === code);
      if (!ps || !code) return { ok: false, error: 'Peserta tidak dikenali. Silakan masuk ulang.' };
      const name = String(p.name || '').trim().slice(0, 120);
      const phone = String(p.phone || '').trim().slice(0, 30);
      const email = String(p.email || '').trim().toLowerCase().slice(0, 160);
      const hp = phone.replace(/[^0-9]/g, '');
      if (!name) return { ok: false, error: 'Nama lengkap wajib diisi.' };
      if (hp.length < 9 || hp.length > 15) return { ok: false, error: 'Nomor WhatsApp wajib diisi dengan benar.' };
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'Email wajib diisi dengan benar.' };
      const dipakai = db.participants.some(x => x.id !== ps.id && String(x.email || '').toLowerCase() === email);
      if (dipakai) return { ok: false, error: 'Email ini sudah dipakai peserta lain di event ini.' };
      ps.name = name; ps.phone = phone; ps.email = email; ps.profilAt = new Date().toISOString();
      touch();
      console.log('[profil] ' + ps.code + ' memperbarui profil');
      return { ok: true, data: { name: ps.name, phone: ps.phone, email: ps.email, profilAt: ps.profilAt } };
    }

    /* Mode bertahap: peserta menandai sesi selesai agar sesi berikutnya terbuka. */
    case 'sesiSelesai': {
      const ses = (db.sessions || []).find(x => x.id === p.sessionId);
      if (!ses) return { ok: false, error: 'Sesi tidak ditemukan.' };
      const ps = (db.participants || []).find(x => x.id === p.id);
      if (!ps || ps.status === 'menunggu') return { ok: false, error: 'Peserta tidak dikenali.' };
      const R0 = slot(ses.id);
      R0.selesai = R0.selesai || {};
      if (p.batal) delete R0.selesai[ps.id]; else R0.selesai[ps.id] = new Date().toISOString();
      touch();
      return { ok: true };
    }

    case 'checkin': {
      const b = blockOf(p.sessionId, p.blockId);
      if (!b) return { ok: false, error: 'Materi check in tidak ditemukan.' };
      if (!b.open && !db.allOpen) return { ok: false, error: 'Check in belum dibuka fasilitator.' };
      const want = String(b.token || '').toUpperCase();
      const got = String(p.token || '').toUpperCase().trim();
      const cocok = got === want || got === 'WS-CHECKIN:' + String(p.sessionId).toUpperCase() + ':' + want;
      if (!cocok) return { ok: false, error: 'Kode barcode tidak sesuai sesi ini.' };
      slot(p.sessionId).checkins[p.id] = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
      touch();
      return { ok: true };
    }

    /* Pengumuman untuk peserta: langsung tersimpan. */
    case 'setPengumuman': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Hanya panitia yang boleh menerbitkan pengumuman.' };
      /* Gambar pengumuman: tautan luar, gambar pustaka media (/media/…), atau unggahan langsung
         (data:image/…) yang disimpan dulu sebagai berkas media agar data peserta tetap ringan. */
      const gambarAnn = a => {
        const g = String(a.img || '').trim();
        if (/^https?:\/\//i.test(g)) return g.slice(0, 800);
        if (/^\/media\/[a-f0-9]{20}\.(png|jpg|webp|gif)$/.test(g)) return g;
        if (/^data:image\//i.test(g)) { const out = simpanMedia(g, 'Pengumuman', siapa, wid); return out.ok ? out.data.url : ''; }
        return '';
      };
      db.pengumuman = (Array.isArray(p.list) ? p.list : []).slice(0, 30).map(a => ({
        id: String(a.id || ''), text: String(a.text || '').slice(0, 2000),
        url: /^https?:\/\//i.test(String(a.url || '')) ? String(a.url).slice(0, 600) : '',
        urlLabel: String(a.urlLabel || '').slice(0, 60),
        img: gambarAnn(a),
        at: Number(a.at) || Date.now(), by: String(a.by || 'Panitia').slice(0, 60)
      }));
      touch();
      return { ok: true };
    }

    /* Saklar pembagian kelompok: langsung tersimpan. */
    case 'setGroups': {
      if (!siapa || !BOLEH_SUSUN[siapa.role]) return { ok: false, error: 'Hanya admin yang boleh mengatur kelompok.' };
      db.useGroups = !!p.on;
      if (db.useGroups && (!Array.isArray(db.groups) || !db.groups.length)) db.groups = ['Kelompok A', 'Kelompok B', 'Kelompok C', 'Kelompok D'];
      touch();
      return { ok: true, data: { useGroups: db.useGroups, groups: db.groups } };
    }

    /* Proyektor: sembunyikan nama di jawaban formulir — langsung tersimpan. */
    case 'setProjAnon': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Hanya panitia yang boleh mengubah tampilan proyektor.' };
      const hit = cariMateri(p.blockId);
      if (!hit || hit.b.type !== 'form') return { ok: false, error: 'Formulir tidak ditemukan di server. Simpan perubahan dulu.' };
      hit.b.projAnon = !!p.anon;
      touch();
      return { ok: true, data: { anon: hit.b.projAnon } };
    }

    /* Uraikan tautan pendek (canva.link dsb.) ke alamat aslinya agar bisa ditayangkan. */
    case 'resolveLink': {
      const awal = String(p.url || '').trim();
      if (!/^https:\/\/(canva\.link|bit\.ly|s\.id|tinyurl\.com|t\.ly|rebrand\.ly|cutt\.ly)\//i.test(awal)) return { ok: false, error: 'Tautan tidak didukung.' };
      return new Promise(selesai => {
        const ikuti = (u, sisa) => {
          let r;
          try {
            r = https.get(u, { method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0 (RuangLinkResolver)' }, timeout: 6000 }, res => {
              res.resume();
              const lok = res.headers.location;
              if (res.statusCode >= 300 && res.statusCode < 400 && lok && sisa > 0) {
                const berikut = new URL(lok, u).toString();
                if (!/^https:\/\//i.test(berikut)) return selesai({ ok: true, data: { url: u } });
                return ikuti(berikut, sisa - 1);
              }
              selesai({ ok: true, data: { url: u } });
            });
          } catch (e) { return selesai({ ok: false, error: 'Tautan tidak bisa dibuka.' }); }
          r.on('timeout', () => { r.destroy(); selesai({ ok: false, error: 'Tautan tidak menjawab.' }); });
          r.on('error', () => selesai({ ok: false, error: 'Tautan tidak bisa dibuka.' }));
        };
        ikuti(awal, 5);
      });
    }

    /* ── WhatsApp otomatis (nomor pengirim panitia) ── */
    case 'waStatus': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Hanya panitia.' };
      if (!WA) return { ok: true, data: { available: false, status: 'belum-dipasang' } };
      return { ok: true, data: WA.ringkas() };
    }
    case 'waConnect': {
      if (!siapa || !(siapa.superadmin || BOLEH_SUSUN_WS[siapa.role])) return { ok: false, error: 'Hanya admin event yang boleh menyambungkan nomor.' };
      if (!WA || !WA.tersedia()) return { ok: false, error: 'Modul WhatsApp belum dipasang di server. Jalankan: npm install @whiskeysockets/baileys@6.7.24 pino' };
      WA.mulai(process.env.WA_AUTH_DIR || path.join(path.dirname(DATA_FILE), 'wa-auth'));
      return { ok: true, data: WA.ringkas() };
    }
    case 'waReset': {
      if (!siapa || !(siapa.superadmin || BOLEH_SUSUN_WS[siapa.role])) return { ok: false, error: 'Hanya admin event yang boleh menyambungkan nomor.' };
      if (!WA || !WA.tersedia()) return { ok: false, error: 'Modul WhatsApp belum dipasang di server. Jalankan: npm install @whiskeysockets/baileys@6.7.24 pino' };
      const dirWa = process.env.WA_AUTH_DIR || path.join(path.dirname(DATA_FILE), 'wa-auth');
      return Promise.resolve(WA.ulang ? WA.ulang(dirWa) : WA.keluar().then(() => WA.mulai(dirWa))).then(() => ({ ok: true, data: WA.ringkas() }));
    }
    case 'waLogout': {
      if (!siapa || !(siapa.superadmin || BOLEH_SUSUN_WS[siapa.role])) return { ok: false, error: 'Tidak diizinkan.' };
      if (!WA) return { ok: true, data: {} };
      return WA.keluar().then(() => ({ ok: true, data: WA.ringkas() }));
    }
    case 'waStop': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Hanya panitia.' };
      if (WA) WA.hentikan();
      return { ok: true };
    }
    case 'waSend': {
      if (!siapa || !(siapa.superadmin || BOLEH_SUSUN_WS[siapa.role])) return { ok: false, error: 'Hanya admin event yang boleh mengirim.' };
      if (!WA) return { ok: false, error: 'Modul WhatsApp belum dipasang di server.' };
      const ids = Array.isArray(p.ids) ? p.ids : [];
      const mw = (store.meta || []).find(x => x.id === wid) || {};
      const asal = String(p.origin || '').replace(/\/+$/, '') || 'https://ruang.islami.co';
      const tautan = asal + '/' + slugWs(mw);
      const teks = String(p.text || '').slice(0, 2000);
      if (!teks.trim()) return { ok: false, error: 'Pesan masih kosong.' };
      const items = (db.participants || []).filter(x => ids.indexOf(x.id) >= 0).map(x => ({
        id: x.id, name: x.name, phone: x.phone,
        text: teks.replace(/\{nama\}/g, x.name || '').replace(/\{kode\}/g, x.code || '').replace(/\{event\}/g, mw.title || 'acara ini').replace(/\{tautan\}/g, tautan)
      }));
      const dbRef = db;
      return WA.kirimSemua(items, { jedaMin: p.jedaMin, jedaMax: p.jedaMax, perJam: p.perJam, ws: wid }, (pid, ok) => {
        if (!ok) return;
        const ps = (dbRef.participants || []).find(x => x.id === pid);
        if (ps) { ps.waSentAt = new Date().toISOString(); touch(); }
      });
    }

    /* Saklar embed langsung tersimpan, tanpa menunggu "Simpan perubahan". */
    case 'setEmbed': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Hanya panitia yang boleh mengatur embed.' };
      const hit = cariMateri(p.blockId);
      if (!hit || !EMBED_JENIS[hit.b.type]) return { ok: false, error: 'Materi tidak ditemukan di server. Simpan perubahan dulu, lalu coba lagi.' };
      if (typeof p.embed === 'boolean') hit.b.embed = p.embed;
      if (typeof p.embedResult === 'boolean') hit.b.embedResult = p.embedResult;
      touch();
      return { ok: true, data: { embed: !!hit.b.embed, embedResult: hit.b.embedResult !== false } };
    }

    /* Kiriman dari halaman embed (WordPress dsb.): pengunjung cukup mengisi nama. */
    case 'embedSubmit': {
      const hit = cariMateri(p.blockId);
      if (!hit || !EMBED_JENIS[hit.b.type] || !hit.b.embed) return { ok: false, error: 'Materi ini tidak menerima kiriman dari luar.' };
      const nama = String(p.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      if (nama.length < 2) return { ok: false, error: 'Isi nama Anda dulu.' };
      let gid = String(p.guestId || '').replace(/[^a-z0-9-]/gi, '').slice(0, 40);
      if (!/^g-/.test(gid)) gid = 'g-' + crypto.randomBytes(6).toString('hex');
      db.guests[gid] = { name: nama, at: new Date().toISOString(), via: 'embed' };
      const b = hit.b, sid = hit.s.id, R = slot(sid);
      if (b.type === 'wordcloud') {
        const mine = R.words.filter(w => w.blockId === b.id && w.by === gid);
        if (mine.length >= 3) return { ok: false, error: 'Kuota tiga kata sudah terpakai.' };
        const w = String(p.word || '').trim().toLowerCase().slice(0, 40);
        if (!w) return { ok: false, error: 'Tulis satu kata dulu.' };
        R.words.push({ blockId: b.id, word: w, by: gid, guest: true });
        touch();
        return { ok: true, data: { guestId: gid, left: 2 - mine.length } };
      }
      if (b.type === 'quiz') {
        const qs = b.questions || [], answers = (p.answers || []).slice(0, qs.length);
        const benar = qs.filter((q, i) => answers[i] === q.answer).length;
        const score = qs.length ? Math.round(benar / qs.length * 100) : 0;
        if (!R.quiz[b.id]) R.quiz[b.id] = {};
        const prev = R.quiz[b.id][gid];
        const maxTries = b.allowRetake ? Math.max(1, b.retakeMax || 2) : 1;
        const tries = ((prev && prev.tries) || 0) + 1;
        if (tries > maxTries) return { ok: false, error: 'Kesempatan mengerjakan kuis sudah terpakai (' + maxTries + '×).' };
        R.quiz[b.id][gid] = { answers, score, tries, guest: true };
        touch();
        return { ok: true, data: { guestId: gid, score, benar, total: qs.length, tries, maxTries, key: b.embedResult !== false ? qs.map(q => q.answer) : null } };
      }
      if (b.type === 'form') {
        const vals = p.values || {};
        const miss = (b.fields || []).filter(x => x.required && !String(vals[x.id] == null ? '' : vals[x.id]).trim())[0];
        if (miss) return { ok: false, error: '“' + miss.label + '” wajib diisi.' };
        if (!R.forms[b.id]) R.forms[b.id] = {};
        R.forms[b.id][gid] = vals;
        touch();
        return { ok: true, data: { guestId: gid } };
      }
      if (b.type === 'feedback') {
        if (!R.feedback[b.id]) R.feedback[b.id] = {};
        R.feedback[b.id][gid] = { emoji: String(p.emoji || ''), note: String(p.note || '').slice(0, 600) };
        touch();
        return { ok: true, data: { guestId: gid } };
      }
      return { ok: false, error: 'Jenis materi tidak didukung.' };
    }

    case 'quiz': {
      const b = blockOf(p.sessionId, p.blockId);
      if (!b) return { ok: false, error: 'Kuis tidak ditemukan.' };
      const qs = b.questions || [];
      const answers = p.answers || [];
      const benar = qs.filter((q, i) => answers[i] === q.answer).length;
      const score = qs.length ? Math.round(benar / qs.length * 100) : 0;
      const R = slot(p.sessionId);
      if (!R.quiz[p.blockId]) R.quiz[p.blockId] = {};
      const prev = R.quiz[p.blockId][p.id];
      const maxTries = b.allowRetake ? Math.max(1, b.retakeMax || 2) : 1;
      const tries = ((prev && prev.tries) || 0) + 1;
      if (tries > maxTries) return { ok: false, error: 'Kesempatan mengerjakan kuis sudah terpakai (' + maxTries + '×).' };
      R.quiz[p.blockId][p.id] = { answers, score, tries };
      touch();
      return { ok: true, data: { score } };
    }

    /* Mode permainan (gaya Kahoot): jawaban dikirim per soal, poin dihitung dari kecepatan. */
    case 'gameAnswer': {
      const s = (db.sessions || []).find(x => x.id === p.sessionId);
      const b = blockOf(p.sessionId, p.blockId);
      if (!s || !b || !b.game) return { ok: false, error: 'Permainan tidak ditemukan.' };
      const run = s.run;
      if (!run || run.blockId !== b.id) return { ok: false, error: 'Permainan belum dimulai.' };
      const secs = Math.max(5, run.seconds || 20);
      const elapsed = (Date.now() - run.start) / 1000;
      const idx = Math.floor(elapsed / secs);
      const qi = Number(p.qi);
      if (qi !== idx) return { ok: false, error: 'Waktu soal ini sudah habis.' };
      const qs = b.questions || [];
      const q = qs[qi];
      if (!q) return { ok: false, error: 'Soal tidak ditemukan.' };
      const R = slot(p.sessionId);
      R.game = R.game || {};
      R.game[b.id] = R.game[b.id] || {};
      const st = R.game[b.id][p.id] || { answers: [], points: [], total: 0 };
      if (st.answers[qi] != null) return { ok: true, data: st };
      const pilih = Number(p.choice);
      const sisa = Math.max(0, secs - (elapsed % secs));
      st.answers[qi] = pilih;
      st.points[qi] = pilih === q.answer ? Math.round(500 + 500 * sisa / secs) : 0;
      st.total = st.points.reduce((t, x) => t + (x || 0), 0);
      R.game[b.id][p.id] = st;
      /* Rekap kuis biasa ikut terisi agar hasil & sertifikat tetap jalan. */
      const ans = qs.map((x, i) => st.answers[i] == null ? null : st.answers[i]);
      const benar = qs.filter((x, i) => ans[i] === x.answer).length;
      R.quiz[b.id] = R.quiz[b.id] || {};
      R.quiz[b.id][p.id] = { answers: ans, score: qs.length ? Math.round(benar / qs.length * 100) : 0, tries: 1, points: st.total };
      touch();
      return { ok: true, data: st };
    }

    case 'word': {
      const R = slot(p.sessionId);
      const mine = R.words.filter(w => w.blockId === p.blockId && w.by === p.id);
      if (mine.length >= 3) return { ok: false, error: 'Kuota tiga kata sudah terpakai.' };
      const w = String(p.word || '').trim().toLowerCase();
      if (!w) return { ok: false, error: 'Kata kosong.' };
      R.words.push({ blockId: p.blockId, word: w, by: p.id });
      touch();
      return { ok: true };
    }

    /* Heregistrasi event tatap muka: panitia memindai tiket QR peserta di pintu masuk. */
    case 'hereg': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Hanya panitia yang boleh melakukan heregistrasi.' };
      const raw = String(p.code || '').trim().toUpperCase();
      const kode = raw.indexOf('WS-TIKET:') === 0 ? raw.split(':').slice(2).join(':') : raw;
      const hit = db.participants.filter(x => String(x.code || '').toUpperCase() === kode)[0];
      if (!hit) return { ok: false, error: 'Kode ' + (kode || '—') + ' tidak terdaftar di event ini.' };
      if (p.undo) { delete db.hereg[hit.id]; touch(); return { ok: true, data: { id: hit.id, undone: true } }; }
      if (hit.status === 'menunggu') return { ok: false, error: hit.name + ' belum disetujui / belum membayar.' };
      if (db.hereg[hit.id]) return { ok: true, data: { id: hit.id, already: true, at: db.hereg[hit.id].at } };
      db.hereg[hit.id] = {
        at: new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }),
        date: new Date().toISOString(), by: siapa.name || 'Panitia'
      };
      touch();
      return { ok: true, data: { id: hit.id, at: db.hereg[hit.id].at } };
    }

    case 'heregCfg': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Hanya panitia yang boleh mengatur heregistrasi.' };
      const mode = ['panitia', 'peserta', 'keduanya'].indexOf(p.mode) >= 0 ? p.mode : 'panitia';
      db.heregCfg = { mode, token: String(p.token || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) };
      touch();
      return { ok: true, data: db.heregCfg };
    }

    /* Peserta memindai QR heregistrasi di meja registrasi. */
    case 'heregSelf': {
      const cfg = db.heregCfg || {};
      if (cfg.mode !== 'peserta' && cfg.mode !== 'keduanya') return { ok: false, error: 'Heregistrasi mandiri belum dibuka panitia.' };
      const hit = db.participants.filter(x => x.id === p.id)[0];
      if (!hit) return { ok: false, error: 'Peserta tidak ditemukan.' };
      if (hit.status === 'menunggu') return { ok: false, error: 'Pendaftaran Anda belum disetujui panitia.' };
      const raw = String(p.token || '').trim().toUpperCase();
      const tok = raw.indexOf('WS-HEREG:') === 0 ? raw.split(':').pop() : raw;
      if (!cfg.token || tok !== cfg.token) return { ok: false, error: 'Kode heregistrasi tidak cocok.' };
      if (!db.hereg[hit.id]) {
        db.hereg[hit.id] = {
          at: new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }),
          date: new Date().toISOString(), by: 'Mandiri'
        };
        touch();
      }
      return { ok: true, data: { at: db.hereg[hit.id].at } };
    }

    case 'feedback': {
      const R = slot(p.sessionId);
      if (!R.feedback[p.blockId]) R.feedback[p.blockId] = {};
      R.feedback[p.blockId][p.id] = { emoji: p.emoji || '', note: p.note || '' };
      touch();
      return { ok: true };
    }

    case 'form': {
      const R = slot(p.sessionId);
      if (!R.forms[p.blockId]) R.forms[p.blockId] = {};
      R.forms[p.blockId][p.id] = p.values || {};
      touch();
      return { ok: true };
    }

    case 'upload': {
      try {
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        const safe = String(p.fileName || 'berkas').replace(/[^\w.\-]/g, '_');
        const name = Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '-' + safe;
        fs.writeFileSync(path.join(UPLOAD_DIR, name), Buffer.from(p.dataBase64 || '', 'base64'));
        const url = 'unggahan/' + name;
        const R = slot(p.sessionId);
        if (!R.forms[p.blockId]) R.forms[p.blockId] = {};
        if (!R.forms[p.blockId][p.id]) R.forms[p.blockId][p.id] = {};
        R.forms[p.blockId][p.id][p.fieldId] = url;
        R.forms[p.blockId][p.id][p.fieldId + '_nama'] = p.fileName || '';
        touch();
        return { ok: true, data: { url } };
      } catch (e) { return { ok: false, error: 'Unggahan gagal: ' + e.message }; }
    }

    /* Admin menyimpan seluruh susunan; jawaban peserta tidak ditimpa. */
    case 'ajukanLembaga': {
      const nama = String(p.lembaga || '').trim();
      const pic = String(p.pic || '').trim();
      if (!nama || !pic) return { ok: false, error: 'Nama lembaga dan penanggung jawab wajib diisi.' };
      store.lembaga = Array.isArray(store.lembaga) ? store.lembaga : [];
      store.lembaga.push({
        id: 'lb' + Date.now().toString(36), lembaga: nama, pic,
        email: String(p.email || '').trim(), phone: String(p.phone || '').trim(),
        kota: String(p.kota || '').trim(), situs: String(p.situs || '').trim(),
        rencana: String(p.rencana || '').trim(),
        /* Rincian rencana workshop — bahan mengisi profil saat disetujui */
        judul: String(p.judul || '').trim(), jenis: String(p.jenis || 'workshop'), format: String(p.format || 'online'),
        kategori: String(p.kategori || '').trim(), waktu: String(p.waktu || '').trim(),
        lokasi: String(p.lokasi || '').trim(), sesi: Number(p.sesi) || 0,
        kuota: Number(p.kuota) || 0, biaya: Number(p.biaya) || 0,
        narasumber: String(p.narasumber || '').trim(),
        ringkasan: String(p.ringkasan || '').trim(),
        capaian: Array.isArray(p.capaian) ? p.capaian : [],
        dariAdmin: siapa && !siapa.superadmin ? { user: siapa.user, id: siapa.id, wsId: siapa.wsId } : null,
        status: 'baru', createdAt: new Date().toISOString()
      });
      touch();
      return { ok: true };
    }

    case 'gantiAkunAwal': {
      if (!siapa || siapa.superadmin) return { ok: false, error: 'Masuk sebagai admin event terlebih dahulu.' };
      const userBaru = String(p.newUser || '').trim().toLowerCase();
      const passBaru = String(p.newPass || '');
      if (!/^[a-z0-9._-]{4,30}$/.test(userBaru)) return { ok: false, error: 'Nama pengguna 4–30 karakter: huruf kecil, angka, titik, strip, atau garis bawah.' };
      if (passBaru.length < 8) return { ok: false, error: 'Sandi baru minimal 8 karakter.' };
      if (passBaru === String(p.password || '')) return { ok: false, error: 'Sandi baru harus berbeda dari sandi sementara.' };
      if (userBaru === String(SUPER_USER).toLowerCase()) return { ok: false, error: 'Nama pengguna itu sudah dipakai.' };
      const lamaUser = String(siapa.user || '').toLowerCase();
      /* Nama pengguna harus unik di seluruh platform, kecuali milik akun ini sendiri. */
      const bentrok = Object.keys(store.data).some(w => (store.data[w].admins || []).some(x => String(x.user || '').toLowerCase() === userBaru && String(x.user || '').toLowerCase() !== lamaUser));
      if (bentrok) return { ok: false, error: 'Nama pengguna itu sudah dipakai. Pilih yang lain.' };
      let n = 0;
      Object.keys(store.data).forEach(w => (store.data[w].admins || []).forEach(x => {
        if (x.pass === String(p.password || '') && String(x.user || '').toLowerCase() === lamaUser) {
          x.user = userBaru; x.pass = passBaru; x.mustChange = false; x.changedAt = new Date().toISOString(); n++;
        }
      }));
      if (!n) return { ok: false, error: 'Akun tidak ditemukan.' };
      touch();
      return { ok: true, data: { user: userBaru } };
    }

    case 'statusLembaga': {
      if (!siapa || !siapa.superadmin) return { ok: false, error: 'Hanya super admin.' };
      const a = (store.lembaga || []).filter(x => x.id === p.id)[0];
      if (!a) return { ok: false, error: 'Ajuan tidak ditemukan.' };
      a.status = String(p.status || 'baru');
      a.updatedAt = new Date().toISOString();
      /* Disetujui: buat event draf berisi rincian ajuan. Tidak dobel bila ditekan lagi. */
      let wsBaru = null;
      if (a.status === 'disetujui' && !(a.wsId && store.data[a.wsId])) {
        const id = 'ws' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
        const jml = Math.max(0, Math.min(20, Number(a.sesi) || 0));
        const data = JSON.parse(JSON.stringify(EMPTY));
        for (let i = 0; i < jml; i++) data.sessions.push({ id: 's' + Date.now().toString(36) + i, title: 'Sesi ' + (i + 1), desc: '', speaker: '', time: '', venue: '', mode: '', active: null, blocks: [] });
        store.meta.push(Object.assign(WS_BARU(), {
          id, title: a.judul || ('Event ' + a.lembaga), jenis: a.jenis || 'workshop', format: a.format || 'online',
          partnerName: a.lembaga || '', kategori: a.kategori || '', dateLabel: a.waktu || '', place: a.lokasi || '',
          quota: Number(a.kuota) || 0, price: Number(a.biaya) || 0,
          registration: Number(a.biaya) > 0 ? 'mandiri-setuju' : 'mandiri',
          ringkasan: a.ringkasan || a.rencana || '', deskripsi: a.rencana || '',
          capaian: Array.isArray(a.capaian) ? a.capaian : [],
          narasumber: a.narasumber || '', published: false, fromAjuan: a.id
        }));
        store.data[id] = data;
        a.wsId = id;
        wsBaru = id;
      }
      let akun = null;
      if (a.status === 'disetujui' && a.wsId && store.data[a.wsId]) akun = siapkanAkunAjuan(a, asalUrlP(p));
      touch();
      return { ok: true, data: { wsId: a.wsId || null, baru: !!wsBaru, akun } };
    }

    /* Kode klaim host (Host Key) akun Zoom utama — hanya untuk admin, tidak pernah ke peserta. */
    case 'putHostKey': {
      if (!siapa || !siapa.superadmin) return { ok: false, error: 'Hanya super admin.' };
      const k = String(p.key || '').trim();
      if (k && !/^\d{6,10}$/.test(k)) return { ok: false, error: 'Kode klaim host berupa 6–10 angka.' };
      store.zoomHostKey = k;
      touch();
      return { ok: true, data: { set: !!k } };
    }
    case 'getHostKey': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Hanya admin event.' };
      return { ok: true, data: { key: store.zoomHostKey || '' } };
    }

    case 'putFooter': {
      if (!siapa || !siapa.superadmin) return { ok: false, error: 'Hanya super admin yang boleh mengubah tautan footer.' };
      store.footer = (Array.isArray(p.links) ? p.links : []).slice(0, 12).map(x => ({
        label: String((x && x.label) || '').trim().slice(0, 40), url: String((x && x.url) || '').trim().slice(0, 400)
      })).filter(x => x.label);
      touch();
      return { ok: true, data: { footer: store.footer } };
    }

    case 'putFee': {
      if (!siapa || !siapa.superadmin) return { ok: false, error: 'Hanya super admin yang boleh mengubah biaya layanan.' };
      store.fee = Math.max(0, Math.min(100, Number(p.fee) || 0));
      touch();
      return { ok: true, data: { fee: store.fee } };
    }

    /* Pendapatan satu workshop, sudah dipotong biaya layanan platform. */
    case 'revenue': {
      if (!siapa) return { ok: false, error: 'Kata sandi admin salah.' };
      if (siapa.role === 'pemantau') return { ok: false, error: 'Peran pemantau tidak boleh melihat pendapatan.' };
      const m = store.meta.filter(x => x.id === wid)[0];
      const bayar = Object.values(bayarSlot(db) || {});
      const lunas = bayar.filter(x => x.status === 'lunas');
      const bruto = lunas.reduce((t, x) => t + (Number(x.amount) || 0), 0);
      const fee = Number(store.fee) || 0;
      const potong = Math.round(bruto * fee / 100);
      return {
        ok: true,
        data: {
          wsTitle: m ? m.title : '', price: m ? Number(m.price) || 0 : 0,
          lunas: lunas.length, menunggu: bayar.length - lunas.length,
          bruto, feePercent: fee, potongan: potong, neto: bruto - potong
        }
      };
    }

    /* Membuat rapat Zoom dan langsung mengisi materi "Tautan Zoom". */
    case 'zoomCreate': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Peran ini tidak boleh membuat rapat Zoom.' };
      if (!ZOOM_AKTIF) return { ok: false, error: 'Zoom belum dipasang di server (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET).' };
      let s = (db.sessions || []).find(x => x.id === p.sessionId);
      let b = blockOf(p.sessionId, p.blockId);
      /* Materi baru yang belum tersimpan: tambahkan dari salinan yang dikirim halaman. */
      if (!b && p.block && p.block.type === 'zoom' && p.block.id === p.blockId) {
        if (!s) { s = { id: p.sessionId, title: String(p.sessionTitle || 'Sesi'), blocks: [] }; db.sessions.push(s); }
        s.blocks = s.blocks || [];
        b = Object.assign({}, p.block, { open: false });
        s.blocks.push(b);
      }
      if (!s || !b || b.type !== 'zoom') return { ok: false, error: 'Materi Zoom tidak ditemukan di server. Tekan Simpan perubahan dulu, lalu coba lagi.' };
      const m = store.meta.filter(x => x.id === wid)[0] || {};
      const topik = String(p.topic || '').trim() || [m.title, s.title].filter(Boolean).join(' — ') || 'Sesi workshop';
      const mulai = p.startTime ? new Date(p.startTime) : null;
      const badan = {
        topic: topik.slice(0, 200), type: mulai && !isNaN(mulai) ? 2 : 1, timezone: 'Asia/Jakarta',
        duration: Math.max(15, Math.min(1440, Number(p.duration) || 120)),
        agenda: String(s.desc || '').slice(0, 1900),
        settings: { waiting_room: true, join_before_host: false, mute_upon_entry: true, participant_video: false, host_video: true, auto_recording: p.record ? 'cloud' : 'none' }
      };
      /* Mode rekam: none | cloud | local (di komputer host). */
      const modeRek = ['none', 'cloud', 'local'].indexOf(p.recordMode) >= 0 ? p.recordMode : (p.record ? 'cloud' : 'none');
      badan.settings.auto_recording = modeRek;
      badan.settings.local_recording = true;
      /* Klaim host: admin masuk dengan akunnya sendiri lalu mengklaim host dengan kode.
         Perlu bisa masuk sebelum host & tanpa ruang tunggu, agar tombol Claim Host tersedia. */
      if (p.hostMode === 'klaim') {
        badan.settings.join_before_host = true;
        badan.settings.jbh_time = 0;
        badan.settings.waiting_room = false;
      }
      if (mulai && !isNaN(mulai)) badan.start_time = mulai.toISOString().replace(/\.\d{3}Z$/, 'Z');
      /* Satu host Zoom hanya bisa memimpin satu rapat dalam satu waktu. */
      /* Host per sesi (opsional) mengalahkan host event, lalu akun utama. */
      const hostSesi = String(p.host || '').trim().toLowerCase();
      if (hostSesi && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hostSesi)) return { ok: false, error: 'Email host Zoom tidak valid.' };
      const host = hostSesi || hostZoomWs(wid);
      const tMulai = mulai && !isNaN(mulai) ? mulai.getTime() : Date.now();
      const tSelesai = tMulai + badan.duration * 60000;
      const bentrok = rapatBentrok(host, tMulai, tSelesai, b.id);
      if (bentrok.length && !p.force) {
        return { ok: false, clash: bentrok, host, error: 'Jadwal bentrok dengan ' + bentrok.length + ' rapat lain di host Zoom yang sama (' + host + ').' };
      }
      const sandiMau = String(p.passcode || '').trim();
      if (sandiMau) {
        if (!/^[A-Za-z0-9@_*-]{1,10}$/.test(sandiMau)) return { ok: false, error: 'Passcode maksimal 10 karakter: huruf, angka, atau @ - _ *.' };
        badan.password = sandiMau;
      }
      return zoomApi('POST', '/users/' + encodeURIComponent(host) + '/meetings', badan).then(z => {
        const idTampil = String(z.id || '').replace(/(\d{3})(\d{3,4})(\d{4})$/, '$1 $2 $3');
        b.url = z.join_url || ''; b.meetingId = idTampil; b.passcode = z.password || '';
        b.zoomId = String(z.id || ''); b.zoomCreatedAt = new Date().toISOString();
        b.zoomHost = host; b.zoomHostMode = p.hostMode === 'klaim' ? 'klaim' : 'utama'; b.zoomRecMode = modeRek;
        b.zoomClaimer = p.hostMode === 'klaim' ? String(p.claimer || '').trim().toLowerCase().slice(0, 120) : ''; b.zoomStartAt = new Date(tMulai).toISOString(); b.zoomDur = badan.duration;
        touch();
        return { ok: true, data: { url: b.url, meetingId: b.meetingId, passcode: b.passcode, zoomId: b.zoomId, startUrl: z.start_url || '' } };
      }).catch(e => ({ ok: false, error: /1001|does not exist|not found/i.test(e.message)
        ? 'Akun host Zoom “' + host + '” tidak ditemukan di akun Zoom ini. Periksa email Host Zoom di pengaturan event.'
        : 'Zoom menolak: ' + e.message }));
    }

    /* Ganti passcode rapat yang sudah dibuat. Tautan gabung ikut berubah karena memuat passcode tersandi. */
    case 'zoomPasscode': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Peran ini tidak boleh mengubah rapat.' };
      if (!ZOOM_AKTIF) return { ok: false, error: 'Zoom belum dipasang di server.' };
      const b = blockOf(p.sessionId, p.blockId);
      if (!b || b.type !== 'zoom') return { ok: false, error: 'Materi Zoom tidak ditemukan.' };
      const id = String(b.zoomId || '').replace(/\D/g, '');
      if (!id) return { ok: false, error: 'Rapat belum dibuat lewat platform. Isi passcode secara manual saja.' };
      const sandi = String(p.passcode || '').trim();
      if (!/^[A-Za-z0-9@_*-]{1,10}$/.test(sandi)) return { ok: false, error: 'Passcode maksimal 10 karakter: huruf, angka, atau @ - _ *.' };
      return zoomApi('PATCH', '/meetings/' + id, { password: sandi })
        .then(() => zoomApi('GET', '/meetings/' + id))
        .then(z => {
          b.passcode = z.password || sandi; b.url = z.join_url || b.url;
          touch();
          return { ok: true, data: { passcode: b.passcode, url: b.url } };
        })
        .catch(e => ({ ok: false, error: 'Zoom menolak: ' + e.message + ' — akun Zoom Anda mungkin mewajibkan passcode lebih rumit (Settings → Security).' }));
    }

    /* Ambil rekaman cloud secara manual (bila webhook belum dipasang atau terlewat). */
    case 'zoomRecording': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Peran ini tidak boleh mengambil rekaman.' };
      if (!ZOOM_AKTIF) return { ok: false, error: 'Zoom belum dipasang di server.' };
      const b = blockOf(p.sessionId, p.blockId);
      if (!b || b.type !== 'zoom') return { ok: false, error: 'Materi Zoom tidak ditemukan.' };
      const id = String(b.zoomId || '').replace(/\D/g, '');
      if (!id) return { ok: false, error: 'Rapat belum dibuat lewat platform. Tempel tautan rekamannya secara manual.' };
      return zoomApi('GET', '/meetings/' + id + '/recordings')
        .then(z => {
          if (!z || !z.share_url) return { ok: false, error: 'Rekaman belum tersedia. Zoom memproses rekaman kira-kira selama durasi rapat.' };
          simpanRekaman(Object.assign({}, z, { id }));
          return { ok: true, data: { recUrl: b.recUrl, recPass: b.recPass, recAt: b.recAt } };
        })
        .catch(e => ({ ok: false, error: /404|3301/.test(e.message) ? 'Rekaman belum tersedia di cloud Zoom.' : 'Zoom menolak: ' + e.message }));
    }

    /* Tautan host Zoom kedaluwarsa ±2 jam, jadi selalu diambil baru. */
    case 'zoomStart': {
      if (!siapa || !BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Peran ini tidak boleh memulai rapat.' };
      if (!ZOOM_AKTIF) return { ok: false, error: 'Zoom belum dipasang di server.' };
      const id = String(p.zoomId || '').replace(/\D/g, '');
      if (!id) return { ok: false, error: 'Rapat belum dibuat lewat platform.' };
      return zoomApi('GET', '/meetings/' + id).then(z => ({ ok: true, data: { startUrl: z.start_url || '' } }))
        .catch(e => ({ ok: false, error: 'Zoom menolak: ' + e.message }));
    }

    case 'putPayProvider': {
      if (!siapa || !siapa.superadmin) return { ok: false, error: 'Hanya super admin.' };
      const v = String(p.provider || '');
      if (['midtrans', 'xendit', 'manual'].indexOf(v) < 0) return { ok: false, error: 'Penyedia tidak dikenal.' };
      if (v === 'midtrans' && !MIDTRANS_KEY) return { ok: false, error: 'MIDTRANS_SERVER_KEY belum dipasang di server.' };
      if (v === 'xendit' && !XENDIT_SECRET) return { ok: false, error: 'XENDIT_SECRET belum dipasang di server.' };
      store.payProvider = v;
      touch();
      return { ok: true, data: { provider: penyedia() } };
    }

    case 'putHero': {
      if (!siapa || !siapa.superadmin) return { ok: false, error: 'Hanya super admin.' };
      store.hero = String(p.hero || '');
      touch();
      return { ok: true };
    }

    case 'listWorkshops':
      return { ok: true, data: { meta: metaPublik() } };

    /* Thumbnail pratinjau tautan, dibuat di peramban admin dari flyer event. */
    case 'setOgImg': {
      if (!siapa) return { ok: false, error: 'Silakan masuk sebagai admin.' };
      const m = store.meta.find(x => x.id === p.id);
      if (!m) return { ok: false, error: 'Event tidak ditemukan.' };
      const milik = siapa.superadmin ? null : ((siapa.wsIds && siapa.wsIds.length) ? siapa.wsIds : [siapa.wsId]);
      if (milik && milik.indexOf(m.id) < 0) return { ok: false, error: 'Bukan event Anda.' };
      const data = String(p.data || '');
      if (!/^data:image\/jpeg;base64,/.test(data) || data.length > 700000) return { ok: false, error: 'Thumbnail tidak sah.' };
      if (String(p.sig || '') !== tandaOg(m)) return { ok: false, error: 'Data event sudah berubah.' };
      store.ogImg = store.ogImg || {};
      store.ogImg[m.id] = { sig: p.sig, data, at: new Date().toISOString() };
      persist();
      console.log('[og] thumbnail pratinjau diperbarui: ' + (m.title || m.id) + ' (' + Math.round(data.length * 0.75 / 1024) + ' KB)');
      return { ok: true };
    }

    /* Simpan sebagian: hanya kolom yang berubah, per event. */
    case 'patchWorkshops': {
      if (!siapa) return { ok: false, error: 'Silakan masuk sebagai admin.' };
      const wsadmin = !siapa.superadmin && (BOLEH_SUSUN_WS[siapa.role] || BOLEH_SUSUN[siapa.role]);
      if (!siapa.superadmin && !wsadmin) return { ok: false, error: 'Tidak diizinkan mengubah data event.' };
      const kunci = ['id', 'price', 'published', 'unggulan', 'slug', 'platformFee', 'platformFeeStatus', 'platformFeeNote'];
      const hitung = ['sessionCount', 'participantCount', 'countOnline', 'pesertaLunas', 'narsumFoto'];
      const milik = siapa.superadmin ? null : ((siapa.wsIds && siapa.wsIds.length) ? siapa.wsIds : [siapa.wsId]);
      for (const t of (Array.isArray(p.patches) ? p.patches : [])) {
        const m = store.meta.find(x => x.id === t.id);
        if (!m) continue;
        if (milik && milik.indexOf(t.id) < 0) return { ok: false, error: 'Akun ini hanya boleh menyunting event miliknya.' };
        Object.keys(t.fields || {}).forEach(k => {
          if (hitung.indexOf(k) >= 0 || k === 'id') return;
          if (!siapa.superadmin && kunci.indexOf(k) >= 0) return;
          m[k] = t.fields[k];
        });
      }
      touch();
      return { ok: true, data: { meta: metaPublik() } };
    }

    case 'putWorkshops': {
      const wsadmin = !!siapa && !siapa.superadmin && (BOLEH_SUSUN_WS[siapa.role] || BOLEH_SUSUN[siapa.role]);
      if (!siapa || (!siapa.superadmin && !wsadmin)) return { ok: false, error: 'Hanya super admin atau admin event yang boleh mengubah data event.' };
      /* Admin workshop hanya boleh menyunting profil workshopnya sendiri — tidak menambah/menghapus. */
      if (wsadmin) {
        const punya = (Array.isArray(p.meta) ? p.meta : []).filter(x => x.id === siapa.wsId)[0];
        if (!punya) return { ok: false, error: 'Akun ini hanya boleh menyunting workshopnya sendiri.' };
        const asli = store.meta.filter(x => x.id === siapa.wsId)[0];
        if (!asli) return { ok: false, error: 'Event tidak ditemukan.' };
        /* Harga, kuota, penerbitan, dan biaya layanan tetap kewenangan super admin. */
        const kunci = ['id', 'price', 'published', 'unggulan', 'slug', 'platformFee', 'platformFeeStatus', 'platformFeeNote'];
        Object.keys(punya).forEach(k => {
          if (kunci.indexOf(k) >= 0 || k === 'sessionCount' || k === 'participantCount') return;
          asli[k] = punya[k];
        });
        touch();
        return { ok: true, data: { meta: metaPublik() } };
      }
      const masuk = Array.isArray(p.meta) ? p.meta : [];
      const idSah = {};
      store.meta = masuk.map(m => {
        const id = String(m.id || '').trim() || ('ws' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));
        idSah[id] = true;
        if (!store.data[id]) store.data[id] = JSON.parse(JSON.stringify(EMPTY));
        return Object.assign(WS_BARU(), m, { id });
      });
      /* Workshop yang dihapus dari daftar, datanya ikut dibuang. */
      Object.keys(store.data).forEach(id => { if (!idSah[id]) delete store.data[id]; });
      if (!store.meta.length) {
        const id = 'ws1';
        store.meta = [Object.assign(WS_BARU(), { id, title: 'Workshop pertama', published: true })];
        store.data[id] = JSON.parse(JSON.stringify(EMPTY));
      }
      touch();
      return { ok: true, data: { meta: metaPublik() } };
    }

    /* Admin event mengajukan perubahan yang menjadi kewenangan super admin. */
    case 'requestChange': {
      if (!siapa || siapa.superadmin) return { ok: false, error: 'Hanya admin event yang mengajukan perubahan.' };
      const m = store.meta.filter(x => x.id === wid)[0];
      if (!m) return { ok: false, error: 'Event tidak ditemukan.' };
      const jenis = String(p.kind || '');
      if (['biaya', 'terbit', 'tarik', 'hapus'].indexOf(jenis) < 0) return { ok: false, error: 'Jenis ajuan tidak dikenal.' };
      store.changeReq = Array.isArray(store.changeReq) ? store.changeReq : [];
      if (store.changeReq.some(r => r.wsId === wid && r.kind === jenis && r.status === 'menunggu')) return { ok: false, error: 'Ajuan serupa masih menunggu tinjauan super admin.' };
      const nilai = jenis === 'biaya' ? Math.max(0, parseInt(p.value, 10) || 0) : null;
      store.changeReq.push({
        id: 'cr' + Date.now().toString(36), wsId: wid, wsTitle: m.title || wid, kind: jenis, value: nilai,
        before: jenis === 'biaya' ? (m.price || 0) : null, note: String(p.note || '').slice(0, 600),
        by: siapa.name || siapa.user || 'Admin event', byUser: siapa.user || '', status: 'menunggu', createdAt: new Date().toISOString()
      });
      console.log('[ajuan] ' + jenis + ' · ' + (m.title || wid) + ' · oleh ' + (siapa.user || '-'));
      touch();
      return { ok: true, data: { changeReq: store.changeReq.filter(r => r.wsId === wid).slice().reverse() } };
    }

    case 'reviewChange': {
      if (!siapa || !siapa.superadmin) return { ok: false, error: 'Hanya super admin yang meninjau ajuan.' };
      const r = (store.changeReq || []).filter(x => x.id === p.id)[0];
      if (!r) return { ok: false, error: 'Ajuan tidak ditemukan.' };
      if (r.status !== 'menunggu') return { ok: false, error: 'Ajuan ini sudah ditinjau.' };
      const setuju = !!p.approve;
      const m = store.meta.filter(x => x.id === r.wsId)[0];
      if (setuju) {
        if (!m) return { ok: false, error: 'Event sudah tidak ada.' };
        if (r.kind === 'biaya') m.price = r.value || 0;
        if (r.kind === 'terbit') m.published = true;
        if (r.kind === 'tarik') m.published = false;
        if (r.kind === 'hapus') { store.meta = store.meta.filter(x => x.id !== r.wsId); delete store.data[r.wsId]; }
      }
      r.status = setuju ? 'disetujui' : 'ditolak';
      r.reply = String(p.reply || '').slice(0, 600);
      r.reviewedAt = new Date().toISOString();
      touch();
      return { ok: true, data: { changeReq: store.changeReq.slice().reverse() } };
    }

    /* Kirim tiket (PNG yang disusun di peramban) ke email peserta. */
    case 'sendTicket': {
      if (!MAIL_AKTIF) return { ok: false, error: 'Email belum diatur di server (SMTP_HOST, SMTP_USER, SMTP_PASS).' };
      const ps = db.participants.filter(x => x.id === p.id)[0];
      if (!ps) return { ok: false, error: 'Peserta tidak ditemukan.' };
      const email = String(ps.email || '').trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: ps.name + ' belum punya alamat email yang sah.' };
      if (ps.status === 'menunggu') return { ok: false, error: ps.name + ' belum disetujui / belum membayar.' };
      /* Tanpa sandi panitia: hanya sekali, dan hanya untuk pendaftar baru (≤ 3 jam). */
      if (!siapa) {
        const baru = ps.registeredAt && (Date.now() - Date.parse(ps.registeredAt) < 3 * 3600 * 1000);
        if (!baru || ps.ticketSentAt) return { ok: false, error: 'Tiket hanya bisa dikirim ulang oleh panitia.' };
      }
      const m = (String(p.png || '').match(/^data:image\/png;base64,(.+)$/) || [])[1];
      if (!m || m.length > 4 * 1024 * 1024) return { ok: false, error: 'Gambar tiket tidak sah.' };
      const meta = store.meta.filter(x => x.id === wid)[0] || {};
      const asal = String(p.origin || '').replace(/[^\w:/.\-]/g, '');
      const tautan = asal ? asal + '/' : '';
      const html = '<div style="font-family:Arial,Helvetica,sans-serif;color:#3B3238;max-width:640px;margin:0 auto;padding:8px">' +
        '<p style="font-size:15px">Assalamu\'alaikum <b>' + esc(ps.name) + '</b>,</p>' +
        '<p style="font-size:15px;line-height:1.6">Terima kasih telah mendaftar <b>' + esc(meta.title || 'event') + '</b>' +
        (meta.dateLabel ? ' (' + esc(meta.dateLabel) + (meta.place ? ', ' + esc(meta.place) : '') + ')' : '') + '. Berikut tiket Anda:</p>' +
        '<img src="cid:tiket" alt="Tiket" style="width:100%;max-width:640px;border-radius:10px;display:block;border:1px solid #EAD9C6" />' +
        '<p style="font-size:15px;line-height:1.6;margin-top:18px">Kode peserta: <b style="font-size:20px;letter-spacing:2px">' + esc(ps.code) + '</b></p>' +
        '<p style="font-size:14px;line-height:1.6;color:#6B6168">Tunjukkan QR pada tiket saat heregistrasi di lokasi. Kode yang sama dipakai untuk masuk ke ruang peserta' +
        (tautan ? ' di <a href="' + esc(tautan) + '" style="color:#B31F24">' + esc(tautan) + '</a>' : '') + '.</p>' +
        '<p style="font-size:12px;color:#8C8078;margin-top:26px">Email ini dikirim otomatis oleh Ruang islami.co.</p></div>';
      return kirimEmail({
        to: email, subject: 'Tiket ' + (meta.title || 'event') + ' — ' + ps.code, html,
        attachments: [{ name: 'tiket-' + ps.code + '.png', type: 'image/png', data: m, cid: 'tiket' }]
      }).then(() => {
        ps.ticketSentAt = new Date().toISOString();
        ps.ticketSentBy = siapa ? (siapa.name || 'Panitia') : 'Otomatis';
        console.log('[email] tiket ' + ps.code + ' terkirim ke ' + email + ' (dari halaman)');
        touch();
        return { ok: true, data: { sentAt: ps.ticketSentAt } };
      }, e => { console.error('[email] tiket ' + ps.code + ' GAGAL ke ' + email + ': ' + e.message); return { ok: false, error: 'Email gagal terkirim: ' + e.message }; });
    }

    case 'getVouchers': {
      if (!siapa || !(siapa.superadmin || BOLEH_SUSUN_WS[siapa.role])) return { ok: false, error: 'Hanya admin event yang boleh melihat voucher.' };
      return { ok: true, data: { vouchers: voucherDaftar(wid) } };
    }
    case 'putVouchers': {
      if (!siapa || !(siapa.superadmin || BOLEH_SUSUN_WS[siapa.role])) return { ok: false, error: 'Hanya admin event yang boleh mengatur voucher.' };
      const lama = voucherDaftar(wid), dipakai = {};
      const baru = (Array.isArray(p.vouchers) ? p.vouchers : []).slice(0, 50).map(v => {
        const code = String(v.code || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
        const old = lama.find(x => x.code === code);
        return {
          code, type: v.type === 'persen' ? 'persen' : 'nominal',
          value: Math.max(0, Math.round(Number(v.value) || 0)), quota: Math.max(0, Math.round(Number(v.quota) || 0)),
          expires: /^\d{4}-\d{2}-\d{2}$/.test(String(v.expires || '')) ? v.expires : '',
          active: v.active !== false, used: old ? (old.used || 0) : 0
        };
      }).filter(v => {
        if (!v.code || dipakai[v.code]) return false;
        dipakai[v.code] = true; return true;
      });
      store.vouchers[wid] = baru;
      touch();
      return { ok: true, data: { vouchers: baru } };
    }
    case 'checkVoucher': {
      const m = store.meta.filter(x => x.id === wid)[0];
      if (!m || m.donasi || !(m.price > 0)) return { ok: false, error: 'Voucher hanya berlaku untuk event berbayar.' };
      const h = hitungVoucher(wid, p.code, hargaDasar(m));
      if (!h.ok) return h;
      return { ok: true, data: { code: h.code, label: h.label, potongan: h.potongan, harga: h.harga } };
    }

    case 'register': {
      const m = store.meta.filter(x => x.id === wid)[0];
      if (!m) return { ok: false, error: 'Event tidak ditemukan.' };
      const qList = (Array.isArray(m.regQuestions) ? m.regQuestions : []).filter(q => String(q.label || '').trim());
      const extra = {};
      qList.forEach(q => { const v = String(((p.extra || {})[q.id]) || '').trim().slice(0, 300); if (v) extra[q.id] = v; });
      const kosongWajib = qList.find(q => !extra[q.id]);
      if (kosongWajib) return { ok: false, error: '“' + kosongWajib.label + '” wajib diisi.' };
      if (m.ditutup) return { ok: false, error: 'Event ini sudah selesai dilaksanakan; pendaftaran ditutup.' };
      if (batasLewat(m)) return { ok: false, error: 'Batas pendaftaran sudah lewat; pendaftaran ditutup.' };
      if (m.registration === 'panitia') return { ok: false, error: 'Pendaftaran event ini dilakukan oleh panitia.' };
      const nama = String(p.name || '').trim();
      if (!nama) return { ok: false, error: 'Nama lengkap wajib diisi.' };
      /* Semua data pendaftaran wajib: dipakai untuk sertifikat, tiket, dan kabar sesi/jadwal. */
      if (!String(p.org || '').trim()) return { ok: false, error: 'Instansi / lembaga wajib diisi.' };
      { const hp = String(p.phone || '').replace(/[^0-9]/g, '');
        if (hp.length < 9 || hp.length > 15) return { ok: false, error: 'Nomor HP (WhatsApp) wajib diisi dengan benar.' }; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(p.email || '').trim())) return { ok: false, error: 'Email wajib diisi dengan benar.' };
      {
        const sah = (db.participants || []).filter(x => x.status !== 'menunggu');
        const hybrid = m.format === 'hybrid', qOn = hybrid ? (m.quotaOnline || 0) : 0, qOff = hybrid ? (m.quotaOffline || 0) : 0;
        if (hybrid && (qOn || qOff)) {
          const j = p.jalur === 'online' ? 'online' : p.jalur === 'offline' ? 'offline' : '';
          if (!j) return { ok: false, error: 'Pilih ikut secara luring atau daring.' };
          const isiOn = sah.filter(x => x.jalur === 'online').length, isiOff = sah.length - isiOn;
          if (j === 'online' && qOn && isiOn >= qOn) return { ok: false, error: 'Kuota daring sudah penuh.' };
          if (j === 'offline' && qOff && isiOff >= qOff) return { ok: false, error: 'Kuota luring sudah penuh.' };
        } else if (m.quota && sah.length >= m.quota) return { ok: false, error: 'Kuota peserta sudah penuh.' };
      }
      const email = String(p.email || '').trim().toLowerCase();
      if (email) {
        const sama = db.participants.filter(x => String(x.email || '').toLowerCase() === email)[0];
        if (sama) return { ok: true, data: { id: sama.id, code: sama.code, status: sama.status || 'aktif', lama: true } };
        /* Sudah pernah mengisi tapi belum membayar: pakai antrean yang sama, kode belum terbit. */
        const antre = (db.pendaftar || []).filter(x => String(x.email || '').toLowerCase() === email)[0];
        if (antre) return { ok: true, data: { id: antre.id, code: '', status: 'belum-bayar', lama: true, harga: antre.harga || 0 } };
      }
      const isiR = m.jenis === 'rangkaian' ? (m.items || []).filter(id => store.data[id] && id !== wid) : [];
      const dipakai = k => [db].concat(isiR.map(id => store.data[id])).some(d => (d.participants || []).some(x => String(x.code).toUpperCase() === k));
      let kode;
      do { kode = (isiR.length ? 'RG-' : 'WS-') + Math.random().toString(36).toUpperCase().slice(2, 6); }
      while (dipakai(kode));
      const DONASI_MIN = 2000;
      const nominal = m.donasi ? Math.max(0, Math.round(Number(p.donasi) || 0)) : 0;
      if (m.donasi) {
        if (nominal > 0 && nominal < DONASI_MIN) return { ok: false, error: 'Nominal donasi minimal Rp ' + DONASI_MIN.toLocaleString('id-ID') + '.' };
        if (!nominal && !m.donasiOpsional) return { ok: false, error: 'Event ini meminta donasi, berapa pun nominalnya.' };
      }
      let hargaAkhir = m.donasi ? 0 : hargaDasar(m), vch = null;
      if (!m.donasi && hargaAkhir > 0 && String(p.voucher || '').trim()) {
        const h = hitungVoucher(wid, p.voucher, hargaAkhir);
        if (!h.ok) return h;
        hargaAkhir = h.harga; vch = h;
      }
      const bayar = m.donasi ? nominal > 0 : hargaAkhir > 0;
      const perlu = (m.registration === 'mandiri-setuju' && !m.donasi) || bayar;
      const pid = 'p' + Date.now().toString(36);
      if (bayar) {
        /* Belum sah: tidak diberi kode, tidak masuk daftar peserta sampai lunas. */
        db.pendaftar = db.pendaftar || [];
        db.pendaftar.push({
          id: pid, name: nama, code: '', antre: true,
          group: db.useGroups === false ? '' : ((db.groups || [])[0] || ''), org: p.org || '', phone: p.phone || '', email: email, extra: Object.keys(extra).length ? extra : undefined, jalur: m.format === 'hybrid' && (p.jalur === 'online' || p.jalur === 'offline') ? p.jalur : undefined,
          status: 'belum-bayar', registeredAt: new Date().toISOString(),
          donasi: m.donasi ? nominal : undefined,
          harga: !m.donasi && m.price > 0 ? hargaAkhir : undefined,
          voucher: vch ? vch.code : undefined, potongan: vch ? vch.potongan : undefined,
          bundleItems: isiR.length ? isiR : undefined, bundleOf: isiR.length ? wid : undefined
        });
        touch();
        return { ok: true, data: { id: pid, code: '', status: 'belum-bayar', harga: hargaAkhir, potongan: vch ? vch.potongan : 0 } };
      }
      db.participants.push({
        id: pid, name: nama, code: kode,
        group: db.useGroups === false ? '' : ((db.groups || [])[0] || ''), org: p.org || '', phone: p.phone || '', email: email, extra: Object.keys(extra).length ? extra : undefined, jalur: m.format === 'hybrid' && (p.jalur === 'online' || p.jalur === 'offline') ? p.jalur : undefined,
        status: perlu ? 'menunggu' : 'aktif', registeredAt: new Date().toISOString(),
        donasi: m.donasi ? nominal : undefined,
        harga: !m.donasi && m.price > 0 ? hargaAkhir : undefined,
        voucher: vch ? vch.code : undefined, potongan: vch ? vch.potongan : undefined,
        bundleItems: isiR.length ? isiR : undefined
      });
      if (vch) { const v = voucherDaftar(wid).find(x => x.code === vch.code); if (v) v.used = (v.used || 0) + 1; }
      if (isiR.length) {
        const asli = db.participants[db.participants.length - 1];
        isiR.forEach(id => {
          const d = store.data[id];
          d.participants = d.participants || [];
          d.participants.push({
            id: asli.id, name: asli.name, code: asli.code, org: asli.org, phone: asli.phone, email: asli.email,
            group: d.useGroups === false ? '' : '', status: asli.status, registeredAt: asli.registeredAt, viaBundle: wid
          });
        });
      }
      touch();
      return { ok: true, data: { id: pid, code: kode, status: perlu ? 'menunggu' : 'aktif', harga: hargaAkhir, potongan: vch ? vch.potongan : 0 } };
    }

    case 'payQris': {
      const m = store.meta.filter(x => x.id === wid)[0];
      if (!m) return { ok: false, error: 'Event tidak ditemukan.' };
      if (!(m.price > 0) && !m.donasi) return { ok: false, error: 'Event ini tidak berbiaya.' };
      const pesertaD = cariPeserta(db, p.id);
      /* Donasi: nominal dari peserta (atau yang tercatat saat mendaftar), minimal Rp 2.000. */
      const tagihan = m.donasi
        ? Math.round(Number(p.amount) || Number(pesertaD && pesertaD.donasi) || 0)
        : (pesertaD && pesertaD.harga != null ? Math.round(pesertaD.harga) : hargaDasar(m));
      if (!m.donasi && tagihan <= 0) {
        let ps = pesertaD;
        if (ps && ps.antre) ps = sahkanPendaftar(db, ps.id); else if (ps) { ps.status = 'aktif'; sebarStatus(ps); }
        touch();
        return { ok: true, data: { paid: true, code: ps ? ps.code : '' } };
      }
      if (m.donasi && tagihan < 2000) return { ok: false, error: 'Nominal donasi minimal Rp 2.000.' };
      if (m.donasi && pesertaD) pesertaD.donasi = tagihan;
      const via = penyedia();
      if (via === 'manual') return { ok: false, error: 'Pembayaran daring belum diaktifkan. Hubungi panitia untuk pembayaran manual.' };
      const peserta = cariPeserta(db, p.id);
      if (!peserta) return { ok: false, error: 'Pendaftaran tidak ditemukan. Silakan isi formulir lagi.' };
      if (peserta.status === 'aktif') return { ok: true, data: { paid: true, code: peserta.code } };
      const ref = 'ws-' + wid + '-' + peserta.id;
      if (via === 'midtrans') {
        const lama = Object.values(db.payments || {}).filter(x => x.provider === 'midtrans' && x.participantId === peserta.id && x.status === 'menunggu' && x.expiresAt > Date.now())[0];
        if (lama && lama.redirectUrl && lama.amount === tagihan) return { ok: true, data: { provider: 'midtrans', redirectUrl: lama.redirectUrl, ref: lama.ref, amount: lama.amount } };
        /* Midtrans tidak menerima order_id yang sama dua kali, jadi tiap percobaan diberi akhiran. */
        const orderId = (ref + '-' + Date.now().toString(36)).slice(0, 50);
        const harga = tagihan;
        return midtrans('POST', snapHost(), '/snap/v1/transactions', {
          transaction_details: { order_id: orderId, gross_amount: harga },
          item_details: [{ id: String(wid).slice(0, 50), price: harga, quantity: 1, name: String((m.donasi ? 'Donasi · ' : '') + (m.title || 'Pendaftaran')).slice(0, 50) }],
          customer_details: { first_name: String(peserta.name || 'Peserta').slice(0, 60), email: peserta.email || undefined, phone: peserta.phone || undefined },
          expiry: { unit: 'minutes', duration: 60 }
        }).then(j => {
          bayarSlot(db)[orderId] = {
            ref: orderId, provider: 'midtrans', participantId: peserta.id, amount: harga, donasi: !!m.donasi,
            token: j.token || '', redirectUrl: j.redirect_url || '', status: 'menunggu',
            expiresAt: Date.now() + 3600000, createdAt: new Date().toISOString()
          };
          touch();
          return { ok: true, data: { provider: 'midtrans', redirectUrl: j.redirect_url || '', ref: orderId, amount: harga } };
        }).catch(e => ({ ok: false, error: 'Gagal membuat tagihan Midtrans: ' + e.message }));
      }
      const adaLama = (db.payments || {})[ref];
      if (adaLama && adaLama.qr && adaLama.status === 'menunggu' && adaLama.expiresAt > Date.now() && adaLama.amount === tagihan) {
        return { ok: true, data: { provider: 'xendit', qr: adaLama.qr, ref, amount: adaLama.amount, expiresAt: adaLama.expiresAt } };
      }
      const refQ = adaLama && adaLama.amount !== tagihan ? (ref + '-' + Date.now().toString(36)).slice(0, 60) : ref;
      return xendit('/qr_codes', {
        reference_id: refQ, type: 'DYNAMIC', currency: 'IDR',
        amount: tagihan, expires_at: new Date(Date.now() + 3600000).toISOString()
      }).then(j => {
        bayarSlot(db)[refQ] = {
          ref: refQ, participantId: peserta.id, amount: tagihan, donasi: !!m.donasi, qr: j.qr_string || '',
          provider: 'xendit', xenditId: j.id || '', status: 'menunggu', expiresAt: Date.now() + 3600000,
          createdAt: new Date().toISOString()
        };
        touch();
        return { ok: true, data: { provider: 'xendit', qr: j.qr_string || '', ref: refQ, amount: tagihan, expiresAt: Date.now() + 3600000 } };
      }).catch(e => ({ ok: false, error: 'Gagal membuat QRIS: ' + e.message }));
    }

    case 'payStatus': {
      const bayar = (db.payments || {})[String(p.ref || '')];
      if (!bayar) return { ok: false, error: 'Tagihan tidak ditemukan.' };
      const sahNow = () => (db.participants || []).find(x => x.id === bayar.participantId);
      const jawab = () => { const ps = sahNow(); return { ok: true, data: { status: bayar.status, pesertaStatus: ps ? ps.status : 'belum-bayar', code: ps && ps.status === 'aktif' ? ps.code : '' } }; };
      const peserta = sahNow();
      if (bayar.provider === 'midtrans' && bayar.status === 'menunggu' && MIDTRANS_KEY) {
        const dPakai = db;
        return midtrans('GET', apiHost(), '/v2/' + encodeURIComponent(bayar.ref) + '/status').then(t => {
          const st = statusMidtrans(t);
          if (st === 'lunas') tandaiLunas(dPakai, bayar);
          else bayar.status = st;
          touch();
          return jawab();
        }).catch(() => jawab());
      }
      /* Xendit: jangan hanya menunggu callback — tanyakan langsung pembayaran QR ini. */
      if (bayar.provider === 'xendit' && bayar.status === 'menunggu' && XENDIT_SECRET && bayar.xenditId) {
        const dPakai = db;
        return xendit('/qr_codes/' + encodeURIComponent(bayar.xenditId) + '/payments', null, 'GET').then(j => {
          const daftar = Array.isArray(j.data) ? j.data : [];
          if (daftar.some(x => /SUCCEEDED|COMPLETED/i.test(String(x.status || '')))) { tandaiLunas(dPakai, bayar, 'cek status'); touch(); }
          return jawab();
        }).catch(() => jawab());
      }
      return jawab();
    }

    /* Panitia menandai pembayaran manual sebagai lunas. */
    case 'markPaid': {
      if (!siapa || !BOLEH_SUSUN[siapa.role]) return { ok: false, error: 'Hanya admin penuh.' };
      let peserta = db.participants.filter(x => x.id === p.id)[0];
      if (!peserta && (db.pendaftar || []).some(x => x.id === p.id)) peserta = sahkanPendaftar(db, p.id);
      if (!peserta) return { ok: false, error: 'Peserta tidak ditemukan.' };
      peserta.status = 'aktif';
      peserta.paidAt = peserta.paidAt || new Date().toISOString();
      sebarStatus(peserta);
      peserta.paidBy = siapa.name || 'panitia';
      touch();
      return { ok: true };
    }

    case 'adminLogin': {
      if (String(p.pass || '') === ADMIN && String(p.user || '').toLowerCase() !== SUPER_USER.toLowerCase())
        return { ok: false, error: 'Nama pengguna super admin salah.' };
      const s = peranDari(p.pass, p.user);
      if (!s) return { ok: false, error: 'Nama pengguna atau kata sandi tidak dikenali.' };
      return { ok: true, data: Object.assign({}, s, { wsTitle: s.wsId ? namaWs(s.wsId) : '', wsIds: s.wsIds || [] }) };
    }

    case 'mediaUpload': {
      if (!siapa) return { ok: false, error: 'Masuk sebagai panitia dulu.' };
      return simpanMedia(p.data, p.name, siapa, wid);
    }
    case 'mediaList': {
      if (!siapa) return { ok: false, error: 'Masuk sebagai panitia dulu.' };
      const semua = Array.isArray(store.media) ? store.media : [];
      /* Super admin melihat semua; admin lain: miliknya + event yang ia kelola. */
      const boleh = siapa.superadmin ? semua : semua.filter(x => !x.ws || x.ws === wid || (siapa.wsIds || []).indexOf(x.ws) >= 0);
      return { ok: true, data: boleh.slice(0, 300) };
    }
    case 'mediaDelete': {
      if (!siapa || !(siapa.superadmin || BOLEH_SUSUN[siapa.role])) return { ok: false, error: 'Tidak diizinkan.' };
      const list = Array.isArray(store.media) ? store.media : [];
      const i = list.findIndex(x => x.file === p.file);
      if (i < 0) return { ok: false, error: 'Gambar tidak ditemukan.' };
      if (!siapa.superadmin && list[i].ws && list[i].ws !== wid) return { ok: false, error: 'Gambar milik event lain.' };
      const url = list[i].url;
      const dipakai = JSON.stringify(store.meta || []).indexOf(url) >= 0 || String(store.hero || '').indexOf(url) >= 0;
      if (dipakai && !p.force) return { ok: false, error: 'Gambar masih dipakai di event atau beranda.', dipakai: true };
      list.splice(i, 1);
      try { fs.unlinkSync(path.join(MEDIA_DIR, p.file)); } catch (e) {}
      touch();
      return { ok: true };
    }

    /* Ringkasan seluruh platform — hanya super admin. */
    case 'platform': {
      if (!siapa || !siapa.superadmin) return { ok: false, error: 'Hanya super admin.' };
      const bayar = [];
      Object.keys(store.data).forEach(wid => {
        const d = store.data[wid];
        const m = store.meta.filter(x => x.id === wid)[0] || {};
        Object.keys(d.payments || {}).forEach(ref => {
          const b = d.payments[ref];
          const ps = (d.participants || []).filter(x => x.id === b.participantId)[0];
          bayar.push({
            ref, wsId: wid, wsTitle: m.title || wid, amount: b.amount || 0, donasi: !!b.donasi, status: b.status || 'menunggu',
            name: ps ? ps.name : '—', code: ps ? ps.code : '', createdAt: b.createdAt || '', paidAt: b.paidAt || ''
          });
        });
      });
      const admins = [];
      Object.keys(store.data).forEach(wid => {
        const m = store.meta.filter(x => x.id === wid)[0] || {};
        (store.data[wid].admins || []).forEach(a => admins.push({ id: a.id, name: a.name, user: a.user || '', role: a.role, wsId: wid, wsTitle: m.title || wid }));
      });
      return {
        ok: true,
        data: {
          meta: metaPublik(), payments: bayar, admins, lembaga: (store.lembaga || []).slice().reverse(), changeReq: (store.changeReq || []).slice().reverse(), hero: store.hero || '',
          xendit: { aktif: !!XENDIT_SECRET, callback: !!XENDIT_TOKEN },
          midtrans: { aktif: !!MIDTRANS_KEY, produksi: MIDTRANS_PROD },
          payProvider: penyedia(), zoom: ZOOM_AKTIF, fee: Number(store.fee) || 0,
          superUser: SUPER_USER
        }
      };
    }

    case 'setAdminPass': {
      if (!siapa || !(siapa.superadmin || BOLEH_SUSUN[siapa.role])) return { ok: false, error: 'Hanya admin penuh atau super admin yang boleh mengganti sandi akun.' };
      const baru = String(p.pass || '').trim();
      if (baru.length < 6) return { ok: false, error: 'Kata sandi minimal 6 karakter.' };
      if (baru === ADMIN) return { ok: false, error: 'Kata sandi itu dipakai super admin. Pilih yang lain.' };
      const target = (db.admins || []).find(x => x.id === p.adminId);
      if (!target) return { ok: false, error: 'Akun tidak ditemukan di event ini. Muat ulang halaman lalu coba lagi.' };
      for (const wid of Object.keys(store.data)) {
        if ((store.data[wid].admins || []).some(x => x.id !== target.id && x.pass === baru)) return { ok: false, error: 'Kata sandi itu sudah dipakai akun lain.' };
      }
      target.pass = baru;
      touch();
      return { ok: true };
    }

    case 'putDb': {
      if (!siapa) return { ok: false, error: 'Kata sandi admin salah.' };
      if (!BOLEH_SUSUN_WS[siapa.role]) return { ok: false, error: 'Peran “' + siapa.role + '” tidak boleh mengubah susunan sesi atau peserta.' };
      const incoming = p.db || {};
      /* Sandi admin lain tidak boleh terhapus hanya karena tidak ikut terkirim. */
      if (Array.isArray(incoming.admins)) {
        /* Hanya super admin / admin penuh yang boleh membuat, mengubah, atau menghapus akun Admin penuh. */
        const bisaPenuh = !!siapa.superadmin || siapa.role === 'penuh';
        const adminLama = db.admins || [];
        const hasil = incoming.admins.filter(a => a && a.id).map(a => {
          const lama = adminLama.find(x => x.id === a.id);
          if (!bisaPenuh && lama && lama.role === 'penuh') return lama;
          let role = a.role || 'pemantau';
          if (!bisaPenuh && role === 'penuh') role = 'wsadmin';
          return Object.assign({}, lama || {}, { id: a.id, name: a.name || '', user: a.user || '', role, sessionIds: a.sessionIds || [], pass: a.pass || (lama ? lama.pass : '') });
        });
        if (!bisaPenuh) adminLama.filter(x => x.role === 'penuh' && !hasil.some(y => y.id === x.id)).forEach(x => hasil.push(x));
        db.admins = hasil;
      }
      /* Susunan sesi: tolak bila admin lain sudah menyimpan versi baru sejak layar ini dimuat. */
      {
        const baru = incoming.sessions || [];
        const berubah = JSON.stringify(baru) !== JSON.stringify(db.sessions || []);
        if (berubah && db.sessionsAt && p.baseSessionsAt !== undefined && p.baseSessionsAt !== db.sessionsAt && db.sessionsBy !== (siapa.name || siapa.user || '')) {
          const jam = new Date(db.sessionsAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
          return { ok: false, conflict: true, error: (db.sessionsBy || 'Admin lain') + ' baru saja menyimpan susunan sesi (pukul ' + jam + '). Salin perubahan Anda, muat ulang halaman, lalu simpan lagi — agar pekerjaannya tidak tertimpa.' };
        }
        if (berubah) { snapshotDulu('sesi'); db.sessionsAt = new Date().toISOString(); db.sessionsBy = siapa.name || siapa.user || ''; }
        /* Penanda jadwal otomatis milik server — jangan hilang karena layar admin belum menerimanya. */
        baru.forEach(s => { const l = (db.sessions || []).find(x => x.id === s.id); if (l) { if (l.autoBuka && !s.autoBuka) s.autoBuka = l.autoBuka; if (l.autoTutup && !s.autoTutup) s.autoTutup = l.autoTutup; } });
        db.sessions = baru;
      }
      /* Jangan pernah menimpa peserta yang tidak dikenal layar admin (mis. baru mendaftar/membayar
         setelah dasbor dibuka). Hanya id di removedIds yang benar-benar dihapus. */
      {
        snapshotDulu('putDb');
        const masuk = (incoming.participants || []).map(x => { if (x && x.jalur && x.jalur !== 'online' && x.jalur !== 'offline') delete x.jalur; return x; }).filter(x => x && x.id);
        const hapus = new Set(Array.isArray(p.removedIds) ? p.removedIds : []);
        const idMasuk = new Set(masuk.map(x => x.id));
        const lama = db.participants || [];
        const dipertahankan = lama.filter(x => !idMasuk.has(x.id) && !hapus.has(x.id));
        if (dipertahankan.length) console.log('[putDb] ' + dipertahankan.length + ' peserta tidak ada di layar admin — dipertahankan: ' + dipertahankan.map(x => x.name).join(', '));
        /* Status lunas & tiket dari server menang atas salinan layar yang mungkin usang. */
        const petaLama = new Map(lama.map(x => [x.id, x]));
        masuk.forEach(x => {
          const o = petaLama.get(x.id); if (!o) return;
          ['paidAt', 'ticketSentAt', 'ticketSentBy', 'waSentAt', 'registeredAt', 'certUnduhAt', 'certUnduhTerakhir'].forEach(k => { if (o[k] && !x[k]) x[k] = o[k]; });
          if ((o.certUnduhN || 0) > (x.certUnduhN || 0)) { x.certUnduhN = o.certUnduhN; x.certUnduhTerakhir = o.certUnduhTerakhir; }
          if (o.status === 'aktif' && x.status === 'menunggu') x.status = 'aktif';
          /* Profil yang baru diubah peserta sendiri tidak tertimpa salinan admin yang lebih lama. */
          if (o.profilAt && o.profilAt !== x.profilAt) ['name', 'phone', 'email', 'profilAt'].forEach(k => { x[k] = o[k]; });
        });
        db.participants = masuk.filter(x => !hapus.has(x.id)).concat(dipertahankan);
      }
      db.groups = Array.isArray(incoming.groups) ? incoming.groups : (db.groups || []);
      if (typeof incoming.useGroups === 'boolean') db.useGroups = incoming.useGroups;
      if (Array.isArray(incoming.programs)) db.programs = incoming.programs;
      if (incoming.narsumFoto && typeof incoming.narsumFoto === 'object') {
        /* Hanya link (bukan berkas) agar data tetap ringan. */
        db.narsumFoto = {};
        Object.keys(incoming.narsumFoto).slice(0, 200).forEach(k => {
          const u = String(incoming.narsumFoto[k] || '');
          /* Link luar (https://) atau gambar dari galeri unggahan (/media/…). */
          if (/^https?:\/\//i.test(u) || /^\/media\/[\w.-]+$/.test(u)) db.narsumFoto[String(k).slice(0, 80)] = u.slice(0, 800);
        });
      }
      if (Array.isArray(incoming.pengumuman)) db.pengumuman = incoming.pengumuman;
      db.activeSessionId = incoming.activeSessionId || (db.sessions[0] ? db.sessions[0].id : null);
      /* Saklar "Semua sesi terbuka" ikut tersimpan saat admin penuh menyimpan susunan. */
      if (typeof incoming.allOpen === 'boolean') db.allOpen = incoming.allOpen;
      if (typeof incoming.bertahap === 'boolean') db.bertahap = incoming.bertahap;
      if (typeof incoming.autoBuka === 'boolean') db.autoBuka = incoming.autoBuka;
      { const sahIds = (arr) => (Array.isArray(arr) ? arr : []).map(String).filter(id => (db.sessions || []).some(x => x.id === id)); if (Array.isArray(incoming.activeIds)) db.activeIds = sahIds(incoming.activeIds); }
      const keep = db.responses || {};
      db.responses = {};
      db.sessions.forEach(s => {
        db.responses[s.id] = keep[s.id] || { checkins: {}, quiz: {}, words: [], feedback: {}, forms: {} };
      });
      normalize(db);
      touch();
      return { ok: true };
    }

    /* Kendali langsung: hanya status buka/aktif/hitungan. */
    case 'putLive': {
      if (!siapa) return { ok: false, error: 'Kata sandi admin salah.' };
      if (!BOLEH_JALAN[siapa.role]) return { ok: false, error: 'Peran pemantau tidak boleh menjalankan sesi.' };
      const map = {};
      (p.open || []).forEach(o => { map[o.id] = !!o.open; });
      if (typeof p.activeSessionId !== 'undefined') db.activeSessionId = p.activeSessionId || null;
      if (typeof p.allOpen === 'boolean') db.allOpen = p.allOpen;
      if (typeof p.bertahap === 'boolean') db.bertahap = p.bertahap;
      if (typeof p.autoBuka === 'boolean') db.autoBuka = p.autoBuka;
      if (Array.isArray(p.selesaiIds)) db.sessions.forEach(s => { s.selesai = p.selesaiIds.indexOf(s.id) >= 0; });
      { const sahIds = (arr) => (Array.isArray(arr) ? arr : []).map(String).filter(id => (db.sessions || []).some(x => x.id === id)); if (Array.isArray(p.activeIds)) db.activeIds = sahIds(p.activeIds); }
      db.sessions.forEach(s => {
        (s.blocks || []).forEach(b => { if (Object.prototype.hasOwnProperty.call(map, b.id)) b.open = map[b.id]; });
        if (s.id === p.sessionId) {
          s.active = p.active || null; s.run = p.run || null;
          if (typeof p.multiOpen !== 'undefined') s.multiOpen = !!p.multiOpen;
        }
        (s.blocks || []).forEach(b => {
          const cd = (p.countdowns || []).find(c => c.id === b.id);
          if (cd) b.endAt = cd.endAt || null;
          const ib = (p.icebreaks || []).find(c => c.id === b.id);
          if (ib) { b.pick = ib.pick || null; b.picked = ib.picked || []; b.card = ib.card || ''; b.groups = ib.groups || null; b.groupCount = ib.groupCount || 4; b.musicMode = ib.musicMode || 'auto'; }
        });
      });
      touch();
      return { ok: true };
    }

    case 'checkAdmin':
      return siapa ? { ok: true, data: siapa } : { ok: false, error: 'Kata sandi salah.' };

    case 'reset': {
      if (!admin) return { ok: false, error: 'Kata sandi admin salah.' };
      db.sessions.forEach(s => { db.responses[s.id] = { checkins: {}, quiz: {}, words: [], feedback: {}, forms: {} }; });
      touch();
      return { ok: true };
    }

    default:
      return { ok: false, error: 'Aksi tidak dikenal: ' + p.action };
  }
}

/* ── Server ── */
const server = http.createServer(async (req, res) => {
  const url = req.url || '/';

  if (req.method === 'OPTIONS') return json(res, { ok: true });

  /* Realtime: halaman berlangganan perubahan */
  if (url.startsWith('/api/events')) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    res.write('retry: 3000\n\n');
    res.write('data: ' + JSON.stringify({ version }) + '\n\n');
    clients.add(res);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 25000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }

  /* Midtrans memberi tahu perubahan transaksi ke sini. */
  if (url.startsWith('/api/midtrans-callback')) {
    if (req.method !== 'POST') return json(res, { ok: false, error: 'Metode tidak didukung.' }, 405);
    try {
      const body = await readBody(req, 256 * 1024);
      const t = JSON.parse(body || '{}');
      const harus = require('crypto').createHash('sha512')
        .update(String(t.order_id || '') + String(t.status_code || '') + String(t.gross_amount || '') + MIDTRANS_KEY).digest('hex');
      if (!MIDTRANS_KEY || t.signature_key !== harus) return json(res, { ok: false, error: 'Tanda tangan tidak cocok.' }, 401);
      const hit = cariByRef(String(t.order_id || ''));
      if (!hit) return json(res, { ok: true, data: { ignored: true } });
      const st = statusMidtrans(t);
      if (st === 'lunas') tandaiLunas(hit.d, hit.bayar); else hit.bayar.status = st;
      touch();
      return json(res, { ok: true });
    } catch (e) { return json(res, { ok: false, error: e.message }, 400); }
  }

  /* Zoom memberi tahu rekaman cloud selesai diproses. */
  if (url.startsWith('/api/zoom-webhook')) {
    if (req.method !== 'POST') return json(res, { ok: false, error: 'Metode tidak didukung.' }, 405);
    try {
      const body = await readBody(req, 1024 * 1024);
      const ev = JSON.parse(body || '{}');
      const cr = require('crypto');
      if (!ZOOM_WEBHOOK) return json(res, { ok: false, error: 'ZOOM_WEBHOOK_SECRET belum dipasang.' }, 400);
      if (ev.event === 'endpoint.url_validation') {
        const plain = String((ev.payload && ev.payload.plainToken) || '');
        return json(res, { plainToken: plain, encryptedToken: cr.createHmac('sha256', ZOOM_WEBHOOK).update(plain).digest('hex') });
      }
      const ts = String(req.headers['x-zm-request-timestamp'] || '');
      const harus = 'v0=' + cr.createHmac('sha256', ZOOM_WEBHOOK).update('v0:' + ts + ':' + body).digest('hex');
      if (req.headers['x-zm-signature'] !== harus) return json(res, { ok: false, error: 'Tanda tangan Zoom tidak cocok.' }, 401);
      if (ev.event === 'recording.completed') {
        const n = simpanRekaman(ev.payload && ev.payload.object);
        console.log('[zoom] rekaman masuk untuk rapat ' + ((ev.payload && ev.payload.object && ev.payload.object.id) || '?') + ' → ' + n + ' materi');
      }
      return json(res, { ok: true });
    } catch (e) { return json(res, { ok: false, error: String(e.message || e) }, 400); }
  }

  /* Xendit memberi tahu pembayaran masuk ke sini. */
  if (url.startsWith('/api/xendit-callback')) {
    if (req.method !== 'POST') return json(res, { ok: false, error: 'Metode tidak didukung.' }, 405);
    try {
      const body = await readBody(req, 256 * 1024);
      if (XENDIT_TOKEN && req.headers['x-callback-token'] !== XENDIT_TOKEN) return json(res, { ok: false, error: 'Token callback tidak cocok.' }, 401);
      const ev = JSON.parse(body || '{}');
      const data = ev.data || ev;
      const ref = String(data.reference_id || data.external_id || '');
      const lunas = /SUCCEEDED|PAID|SETTLED|COMPLETED/i.test(String(data.status || ev.status || ''));
      const hit = cariByRef(ref);
      console.log('[xendit] callback · ref=' + (ref || '-') + ' · status=' + String(data.status || ev.status || '-') + ' · ' + (hit ? 'milik Ruang' : 'bukan milik Ruang'));
      if (!hit) {
        if (!XENDIT_FORWARD || /^ws-/.test(ref)) return json(res, { ok: true, data: { ignored: true } });
        /* Bukan transaksi Ruang: teruskan apa adanya ke aplikasi lain. */
        try {
          const u = new URL(XENDIT_FORWARD);
          const lib = u.protocol === 'http:' ? require('http') : require('https');
          const hdr = { 'Content-Type': req.headers['content-type'] || 'application/json', 'Content-Length': Buffer.byteLength(body) };
          ['x-callback-token', 'webhook-id', 'x-xendit-signature'].forEach(k => { if (req.headers[k]) hdr[k] = req.headers[k]; });
          const status = await new Promise(ok => {
            const r = lib.request({ hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method: 'POST', headers: hdr, timeout: 8000 }, rr => { rr.resume(); ok(rr.statusCode); });
            r.on('error', e => { console.error('[xendit] gagal meneruskan ke ' + XENDIT_FORWARD + ':', e.message); ok(0); });
            r.on('timeout', () => { r.destroy(); ok(0); });
            r.end(body);
          });
          return json(res, { ok: true, data: { forwarded: true, status } });
        } catch (e) {
          console.error('[xendit] XENDIT_FORWARD_URL tidak sah:', e.message);
          return json(res, { ok: true, data: { ignored: true } });
        }
      }
      if (lunas) tandaiLunas(hit.d, hit.bayar, 'callback');
      else hit.bayar.status = String(data.status || 'menunggu').toLowerCase();
      touch();
      return json(res, { ok: true });
    } catch (e) { return json(res, { ok: false, error: e.message }, 400); }
  }

  /* Foto profil Instagram fasilitator: diambil sekali, disimpan, lalu dilayani dari domain sendiri. */
  const igM = url.match(/^\/api\/ig-avatar\/([A-Za-z0-9._]{1,30})(?:\?.*)?$/);
  if (igM && req.method === 'GET') return layaniAvatarIg(igM[1].toLowerCase(), res);

  /* Kartu promosi event untuk situs lain. */
  if (url.startsWith('/api/embed-event') && req.method === 'GET') {
    const q = new URLSearchParams(url.split('?')[1] || '');
    const m = (store.meta || []).find(x => x.id === q.get('ws'));
    if (!m || !m.published || !m.embedPromo) return json(res, { ok: false, error: 'Event ini belum dibuka untuk dipromosikan.' });
    const ambil = ['id', 'slug', 'title', 'jenis', 'format', 'partnerName', 'partnerLogo', 'flyer', 'dateLabel', 'place', 'quota', 'price', 'donasi', 'registration', 'ringkasan'];
    const out = {}; ambil.forEach(k => { if (m[k] != null) out[k] = m[k]; });
    return json(res, { ok: true, data: out });
  }

  /* Data publik untuk halaman embed. */
  if (url.startsWith('/api/embed') && req.method === 'GET') {
    const q = new URLSearchParams(url.split('?')[1] || '');
    const wid = pakai(q.get('ws') || '');
    if (!wid || wid !== q.get('ws')) return json(res, { ok: false, error: 'Event tidak ditemukan.' });
    return json(res, Object.assign(embedPublik(wid, q.get('b') || ''), { version }));
  }

  if (url.startsWith('/api')) {
    if (req.method === 'GET') {
      const q = url.split('?')[1] || '';
      const wsParam = (q.split('&').filter(x => x.indexOf('ws=') === 0)[0] || '').slice(3);
      const wid = pakai(decodeURIComponent(wsParam || ''));
      if (url.indexOf('action=health') >= 0) return json(res, { ok: true, data: { version, workshops: store.meta.length } });
      if (url.indexOf('action=list') >= 0) return json(res, { ok: true, data: { meta: metaPublik() }, version });
      return json(res, { ok: true, data: dbPublik(), meta: metaPublik(), changeReq: (store.changeReq || []).filter(r => r.wsId === wid).slice(-20).reverse(), hero: store.hero || '', fee: Number(store.fee) || 0, footer: Array.isArray(store.footer) ? store.footer : null, hostKeySet: !!store.zoomHostKey, zoom: ZOOM_AKTIF, mail: MAIL_AKTIF, ws: wid, version });
    }
    if (req.method === 'POST') {
      try {
        const body = await readBody(req);
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch (e) { return json(res, { ok: false, error: 'Kiriman bukan JSON yang sah.' }); }
        return json(res, await handleAction(payload));
      } catch (e) { return json(res, { ok: false, error: e.message }); }
    }
    return json(res, { ok: false, error: 'Metode tidak didukung.' }, 405);
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const jalur = decodeURIComponent(url.split('?')[0]);
    const md = jalur.match(/^\/media\/([^/]+)$/);
    if (md) return serveMedia(req, res, md[1]);
    const og = jalur.match(/^\/og\/(home|ws\/([^/.]+))\.img$/);
    if (og) return kirimGambarOg(req, res, og[1] === 'home' ? 'home' : og[2]);
    if (jalur === '/' || jalur === '/index.html') return kirimIndexOg(req, res, '');
    /* Halaman embed: boleh dibingkai oleh situs lain (EMBED_ALLOW untuk membatasi). */
    if (/^\/embed\/[^/]+\/[^/]+\/?$/.test(jalur) || /^\/embed-event\/[^/]+\/?$/.test(jalur) || jalur === '/embed.js') {
      const file = path.join(PUBLIC_DIR, jalur === '/embed.js' ? 'embed.js' : jalur.indexOf('/embed-event/') === 0 ? 'embed-event.html' : 'embed.html');
      return fs.readFile(file, (err, buf) => {
        if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Tidak ditemukan'); }
        const izin = String(process.env.EMBED_ALLOW || '*').trim() || '*';
        res.writeHead(200, {
          'Content-Type': jalur === '/embed.js' ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Content-Security-Policy': "frame-ancestors 'self' " + izin,
          'Access-Control-Allow-Origin': '*'
        });
        res.end(buf);
      });
    }
    /* Alamat event pendek: /<slug>. Alamat lama /workshop/<slug> dialihkan permanen. */
    const lama = jalur.match(/^\/workshop\/([a-z0-9-]+)\/?$/);
    if (lama) { res.writeHead(301, { Location: '/' + lama[1] }); return res.end(); }
    const pendek = jalur.match(/^\/([a-z0-9][a-z0-9-]*)\/?$/);
    if (pendek && (store.meta || []).some(x => x.published && slugWs(x) === pendek[1])) return kirimIndexOg(req, res, pendek[1]);
  }
  serveStatic(req, res, url);
});

server.listen(PORT, () => {
  console.log('┌───────────────────────────────────────────────');
  console.log('│ Platform Workshop Terintegrasi');
  console.log('│ Berjalan di   : http://localhost:' + PORT);
  console.log('│ WhatsApp      : ' + (WA && WA.tersedia() ? 'modul terpasang — sambungkan dari dasbor' : 'nonaktif (npm install @whiskeysockets/baileys@6.7.24 pino)'));
  console.log('│ Data          : ' + DATA_FILE + '  (' + store.meta.length + ' workshop)');
  console.log('│ Midtrans      : ' + (MIDTRANS_KEY ? 'aktif (' + (MIDTRANS_PROD ? 'produksi' : 'sandbox') + ')' : 'nonaktif'));
  console.log('│ Pembayaran    : ' + penyedia());
  console.log('│ Zoom          : ' + (ZOOM_AKTIF ? 'aktif (host: ' + ZOOM_USER + ')' + (ZOOM_WEBHOOK ? ' · rekaman otomatis' : '') : 'nonaktif'));
  console.log('│ Xendit        : ' + (XENDIT_SECRET ? 'aktif' + (XENDIT_TOKEN ? ' (callback terlindungi)' : ' (TANPA token callback!)') + (XENDIT_FORWARD ? ' · teruskan ke ' + XENDIT_FORWARD : '') : 'nonaktif — pembayaran manual'));
  console.log('│ Email tiket   : ' + (MAIL_AKTIF ? 'aktif (' + SMTP.host + ':' + SMTP.port + ')' : 'nonaktif — isi SMTP_HOST/USER/PASS'));
  console.log('│ Super admin   : ' + SUPER_USER);
  console.log('│ Sandi admin   : ' + ADMIN + (process.env.ADMIN_PASSWORD ? '  (dari ADMIN_PASSWORD)' : '  (bawaan server.js)'));
  console.log('└───────────────────────────────────────────────');
});

/* Simpan data sebelum berhenti */
['SIGINT', 'SIGTERM'].forEach(sig => process.on(sig, () => {
  clearTimeout(writeTimer);
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(store), 'utf8'); } catch (e) {}
  process.exit(0);
}));
