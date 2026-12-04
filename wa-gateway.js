/* Pengirim WhatsApp otomatis (tidak resmi, lewat WhatsApp Web / Baileys).
   Opsional: bila paket belum dipasang, server tetap jalan dan fitur ini nonaktif.
   Pasang sekali di server:  npm install @whiskeysockets/baileys@6.7.24 pino
   (Jangan versi 7: versi itu modul ESM dan tidak bisa dimuat server ini.)
   Sesi login disimpan di folder WA_AUTH_DIR (bawaan: data/wa-auth). */
const path = require('path');
const fs = require('fs');

let B = null;
try { B = require('@whiskeysockets/baileys'); } catch (e) { B = null; }

const state = {
  available: !!B, status: B ? 'mati' : 'belum-dipasang', qr: '', me: '', error: '',
  job: null, log: []
};
let sock = null, authDir = '', starting = false;

const tidur = ms => new Promise(r => setTimeout(r, ms));
const catat = t => { state.log.unshift({ at: new Date().toISOString(), t }); state.log = state.log.slice(0, 60); };
function nomor(h) {
  let d = String(h || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1); else if (d.startsWith('8')) d = '62' + d;
  return d.length >= 10 && d.length <= 15 ? d : '';
}

/* Catatan perbaikan: Baileys lama terus menutup koneksi (mis. kode 405) bila versi WhatsApp Web
   bawaannya sudah usang, sehingga QR tak pernah muncul dan status macet di "Menyambung…".
   Sekarang: versi WhatsApp Web terbaru diambil dulu, setiap penutupan dicatat beserta kodenya,
   dan setelah beberapa kali gagal tanpa QR proses berhenti dengan pesan galat (bukan berputar terus). */
const KODE = { 401: 'nomor keluar dari perangkat tertaut', 403: 'ditolak WhatsApp', 405: 'versi WhatsApp Web usang / sesi rusak', 408: 'waktu habis / jaringan putus', 411: 'sesi tidak cocok', 428: 'koneksi ditutup', 440: 'sesi dipakai di tempat lain', 500: 'sesi rusak', 503: 'layanan WhatsApp tidak tersedia', 515: 'perlu memulai ulang' };
let gagal = 0, pengawas = null, versiWa = null;

function hapusSesi() { try { if (authDir) fs.rmSync(authDir, { recursive: true, force: true }); } catch (e) {} }
function tutupSock() { try { if (sock) { sock.ev.removeAllListeners('connection.update'); sock.end(undefined); } } catch (e) {} sock = null; }

async function ambilVersi() {
  if (versiWa) return versiWa;
  const batas = new Promise(r => setTimeout(() => r(null), 8000));
  const coba = async f => { try { const v = await Promise.race([f(), batas]); return v && Array.isArray(v.version) ? v.version : null; } catch (e) { return null; } };
  versiWa = (B.fetchLatestWaWebVersion && await coba(() => B.fetchLatestWaWebVersion({}))) ||
            (B.fetchLatestBaileysVersion && await coba(() => B.fetchLatestBaileysVersion())) || null;
  if (versiWa) catat('Versi WhatsApp Web: ' + versiWa.join('.'));
  return versiWa;
}

async function mulai(dir) {
  if (!B || starting || (sock && state.status === 'tersambung')) return;
  starting = true; authDir = dir || authDir;
  try {
    fs.mkdirSync(authDir, { recursive: true });
    tutupSock();
    const { state: auth, saveCreds } = await B.useMultiFileAuthState(authDir);
    let pino = null; try { pino = require('pino')({ level: 'silent' }); } catch (e) {}
    const make = B.default || B.makeWASocket;
    const version = await ambilVersi();
    const opsi = { auth, printQRInTerminal: false, logger: pino || undefined, browser: (B.Browsers && B.Browsers.ubuntu) ? B.Browsers.ubuntu('Chrome') : ['Ruang islami.co', 'Chrome', '1.0'], syncFullHistory: false, markOnlineOnConnect: false, connectTimeoutMs: 30000 };
    if (version) opsi.version = version;
    const s = sock = make(opsi);
    state.status = 'menyambung'; state.error = '';
    const terdaftar = !!(auth.creds && auth.creds.registered);
    clearTimeout(pengawas);
    /* Pengawas: bila 45 detik tanpa QR dan tanpa tersambung, anggap gagal. */
    pengawas = setTimeout(() => {
      if (sock === s && state.status === 'menyambung') { catat('Tidak ada QR dalam 45 detik.'); tutupSock(); gagalSekali(null, terdaftar); }
    }, 45000);
    s.ev.on('creds.update', saveCreds);
    s.ev.on('connection.update', u => {
      if (sock !== s) return;
      if (u.qr) { state.qr = u.qr; state.status = 'pindai-qr'; state.error = ''; gagal = 0; clearTimeout(pengawas); }
      if (u.connection === 'open') {
        clearTimeout(pengawas); gagal = 0;
        state.status = 'tersambung'; state.qr = ''; state.error = '';
        state.me = String((s.user && s.user.id) || '').split(':')[0].split('@')[0];
        catat('Tersambung sebagai +' + state.me);
      }
      if (u.connection === 'close') {
        clearTimeout(pengawas);
        const err = u.lastDisconnect && u.lastDisconnect.error;
        const code = err && err.output && err.output.statusCode;
        sock = null; state.qr = '';
        catat('Koneksi ditutup' + (code ? ' (kode ' + code + (KODE[code] ? ': ' + KODE[code] : '') + ')' : '') + (err && err.message ? ' — ' + err.message : ''));
        if (code === 401) {
          state.status = 'mati'; state.me = ''; hapusSesi(); gagal = 0;
          catat('Nomor keluar dari perangkat tertaut. Pindai QR lagi untuk menyambung.');
          return;
        }
        if (code === 515) { state.status = 'menyambung'; setTimeout(() => mulai(authDir), 1000); return; } /* normal setelah QR dipindai */
        gagalSekali(code, terdaftar);
      }
    });
  } catch (e) {
    state.status = 'galat'; state.error = e.message; catat('Gagal memulai: ' + e.message);
  } finally { starting = false; }
}

function gagalSekali(code, terdaftar) {
  gagal++;
  /* Sesi setengah jadi (belum pernah tersambung) yang rusak: hapus supaya QR baru bisa muncul. */
  if (!terdaftar && (code === 405 || code === 403 || code === 500 || code === 411)) { hapusSesi(); versiWa = null; }
  if (gagal >= 4) {
    state.status = 'galat'; state.me = '';
    state.error = 'Tidak bisa tersambung ke WhatsApp' + (code ? ' (kode ' + code + (KODE[code] ? ': ' + KODE[code] : '') + ')' : '') +
      '. Tekan "Ulangi dari awal". Bila tetap gagal, perbarui modul di server: npm install @whiskeysockets/baileys@6.7.24 pino, lalu restart layanan.';
    catat('Berhenti mencoba setelah ' + gagal + ' kali gagal.');
    gagal = 0;
    return;
  }
  state.status = 'menyambung';
  setTimeout(() => mulai(authDir), 3000 * gagal);
}

/* Mulai dari nol: buang sesi lama lalu minta QR baru. */
async function ulang(dir) {
  clearTimeout(pengawas); tutupSock(); authDir = dir || authDir; hapusSesi();
  gagal = 0; versiWa = null; starting = false;
  state.status = 'mati'; state.me = ''; state.qr = ''; state.error = '';
  catat('Sesi lama dihapus, menyambung ulang dari awal…');
  return mulai(authDir);
}

async function keluar() {
  if (state.job) state.job.stop = true;
  clearTimeout(pengawas);
  try { if (sock && state.status === 'tersambung') await sock.logout(); } catch (e) {}
  tutupSock(); state.status = 'mati'; state.me = ''; state.qr = ''; state.error = ''; gagal = 0;
  try { fs.rmSync(authDir, { recursive: true, force: true }); } catch (e) {}
  catat('Nomor pengirim diputus.');
}

/* items: [{ id, name, phone, text }] — dikirim berurutan dengan jeda acak & batas per jam. */
function kirimSemua(items, opsi, onSent) {
  if (state.status !== 'tersambung' || !sock) return { ok: false, error: 'Nomor pengirim belum tersambung. Pindai QR dulu.' };
  if (state.job && !state.job.done) return { ok: false, error: 'Masih ada kiriman yang berjalan.' };
  const jedaMin = Math.max(15, Number(opsi.jedaMin) || 30), jedaMax = Math.max(jedaMin + 5, Number(opsi.jedaMax) || 90);
  const perJam = Math.max(5, Math.min(120, Number(opsi.perJam) || 40));
  const antre = items.map(x => Object.assign({}, x, { phone: nomor(x.phone) })).filter(x => x.phone && x.text);
  const job = state.job = { total: antre.length, sent: 0, failed: 0, done: false, stop: false, next: null, ws: opsi.ws || '', startedAt: Date.now(), last: '', tunggu: '', perJam };
  catat('Mulai mengirim ' + antre.length + ' pesan · jeda ' + jedaMin + '–' + jedaMax + ' dtk · maks ' + perJam + '/jam');
  (async () => {
    const jejak = [];
    let gagalBeruntun = 0;
    for (let i = 0; i < antre.length; i++) {
      const it = antre[i];
      if (job.stop) { catat('Dihentikan panitia.'); break; }
      /* Batas per jam: tunggu sampai kiriman tertua keluar dari jendela 60 menit, lalu lanjut sendiri. */
      let dicatatBatas = false;
      while (!job.stop) {
        const dalam = jejak.filter(t => t > Date.now() - 3600e3);
        if (dalam.length < perJam) break;
        job.tunggu = 'batas'; job.next = Math.min.apply(null, dalam) + 3600e3 + 2000;
        if (!dicatatBatas) { catat('Batas ' + perJam + ' pesan/jam tercapai. Lanjut otomatis sekitar ' + new Date(job.next).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }) + ' WIB.'); dicatatBatas = true; }
        await tidur(Math.min(30e3, Math.max(1000, job.next - Date.now())));
      }
      /* Koneksi putus di tengah jalan: tunggu tersambung lagi (maks. 30 menit), jangan dihitung gagal. */
      let tungguSejak = 0;
      while (!job.stop && (state.status !== 'tersambung' || !sock)) {
        if (!tungguSejak) { tungguSejak = Date.now(); catat('Koneksi WhatsApp terputus — kiriman dijeda sampai nomor tersambung lagi.'); }
        if (Date.now() - tungguSejak > 30 * 60e3) { catat('Kiriman dihentikan: 30 menit tanpa koneksi. Sambungkan nomor lalu kirim lagi untuk sisanya.'); job.stop = true; break; }
        job.tunggu = 'koneksi'; job.next = null;
        await tidur(5000);
      }
      job.tunggu = '';
      if (job.stop) break;
      try {
        const jid = it.phone + '@s.whatsapp.net';
        const cek = await sock.onWhatsApp(jid).catch(() => null);
        if (Array.isArray(cek) && cek.length && cek[0].exists === false) throw new Error('nomor tidak terdaftar di WhatsApp');
        await sock.sendPresenceUpdate('composing', jid).catch(() => {});
        await tidur(1500 + Math.random() * 2500);
        await sock.sendMessage(jid, { text: it.text });
        job.sent++; gagalBeruntun = 0; jejak.push(Date.now()); job.last = it.name || it.phone;
        if (onSent) try { onSent(it.id, true); } catch (e) {}
      } catch (e) {
        /* Gagal karena koneksi putus: ulangi nomor yang sama setelah tersambung lagi. */
        await tidur(3000);
        if ((state.status !== 'tersambung' || !sock || /clos|connect|socket|timed? ?out|stream/i.test(String(e.message))) && (it._ulang = (it._ulang || 0) + 1) <= 3) { i--; continue; }
        job.failed++; gagalBeruntun++;
        catat('Gagal ke ' + (it.name || it.phone) + ': ' + e.message);
        if (onSent) try { onSent(it.id, false, e.message); } catch (er) {}
        if (gagalBeruntun >= 5) { catat('Berhenti otomatis: 5 kegagalan beruntun. Periksa nomor pengirim.'); break; }
      }
      const jeda = (jedaMin + Math.random() * (jedaMax - jedaMin)) * 1000;
      job.next = Date.now() + jeda;
      await tidur(jeda);
    }
    job.done = true; job.next = null;
    catat('Selesai: ' + job.sent + ' terkirim, ' + job.failed + ' gagal.');
  })();
  return { ok: true, data: { total: antre.length } };
}

function ringkas() {
  const j = state.job;
  return {
    available: state.available, status: state.status, qr: state.qr, me: state.me, error: state.error,
    job: j ? { total: j.total, sent: j.sent, failed: j.failed, done: j.done, next: j.next, last: j.last, ws: j.ws, tunggu: j.tunggu || '', perJam: j.perJam, stopped: !!j.stop } : null,
    log: state.log.slice(0, 15)
  };
}

module.exports = { mulai, keluar, ulang, kirimSemua, ringkas, hentikan: () => { if (state.job) state.job.stop = true; }, tersedia: () => state.available };
