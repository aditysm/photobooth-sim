const express = require('express');
const http = require('http');
const os = require('os');
const { Server } = require('socket.io');
const sharp = require('sharp');
const axios = require('axios');
const chokidar = require('chokidar');
const GIFEncoder = require('gif-encoder-2');
const fs = require('fs');
const path = require('path');

// =========================================================================
// SAKELAR UTAMA MODE SISTEM
// false = Mode Development/Poles UI (Kamera Laptop via camera.html / WebRTC)
// true  = Mode Production/Acara (Canon EOS 3000D via digiCamControl)
// =========================================================================
const IS_PRODUCTION = false;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e7 });

const PORT = 3000;
const DCC_CMD_URL = "http://127.0.0.1:5513";
const GAS_WEB_APP_URL = 'https://script.google.com/macros/s/AKfycbzGbqVnAZreFC6Fz2dCg4UIJJv4a4fjuYI9J3VNTEwGFN-lmUOP5-ODl4SboUyvAS27Sw/exec';

const CAPTURE_DIR = path.join(__dirname, 'captures');
const DSLR_RAW_DIR = path.join(__dirname, 'dslr_raw');
const TEMPLATE_PATH = path.join(__dirname, 'frame_template.png');
const COUPONS_FILE = path.join(__dirname, 'coupons.json');
const HISTORY_FILE = path.join(__dirname, 'session-history.json');

if (!fs.existsSync(CAPTURE_DIR)) fs.mkdirSync(CAPTURE_DIR);
if (!fs.existsSync(DSLR_RAW_DIR)) fs.mkdirSync(DSLR_RAW_DIR);

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// =========================================================================
// PENYIMPANAN KUPON VALID & HISTORY / WAITING LIST (LAPTOP 1 <-> LAPTOP 2)
// =========================================================================
function readJsonFile(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    console.error(`Gagal membaca ${path.basename(filePath)}:`, err.message);
  }
  return fallback;
}

function writeJsonFile(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error(`Gagal menyimpan ${path.basename(filePath)}:`, err.message);
  }
}

let validCoupons = readJsonFile(COUPONS_FILE, [
  { kupon: 'PB-001', nama: 'Kelompok 1 - Dijkstra', used: false },
  { kupon: 'PB-002', nama: 'Kelompok 2 - Turing', used: false },
  { kupon: 'PB-003', nama: 'Kelompok 3 - Lovelace', used: false }
]);

let sessionHistory = readJsonFile(HISTORY_FILE, []);

function broadcastOperatorState() {
  writeJsonFile(COUPONS_FILE, validCoupons);
  writeJsonFile(HISTORY_FILE, sessionHistory);
  io.emit('OPERATOR_STATE_UPDATED', {
    coupons: validCoupons,
    history: sessionHistory
  });
}

let activeSession = {
  kupon: 'SESI',
  nama: 'Peserta',
  sessionDir: null,
  photos: []
};

let pendingPoseIndex = null;
let isCapturing = false;

function getLabeledNetworkList() {
  const interfaces = os.networkInterfaces();
  const list = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        let label = name;
        if (iface.address.startsWith('192.168.137.')) {
          label = 'HOTSPOT LAPTOP (Gunakan jika perangkat connect ke Hotspot Windows)';
        } else {
          label = `WI-FI / ROUTER (${name} - Gunakan jika 1 jaringan Wi-Fi)`;
        }
        list.push({ label, address: iface.address });
      }
    }
  }
  return list;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function createSessionFolder(kupon, nama) {
  const now = new Date();
  const timeStr = [
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0')
  ].join('');

  const safeKupon = String(kupon || 'SESI').trim().toUpperCase().replace(/[\\/:*?"<>|]/g, '_');
  const safeNama = String(nama || 'Peserta').trim().replace(/[\\/:*?"<>|]/g, '_');

  const folderName = `${safeKupon} - ${safeNama} (${timeStr})`;
  const fullPath = path.join(CAPTURE_DIR, folderName);

  if (!fs.existsSync(fullPath)) {
    fs.mkdirSync(fullPath, { recursive: true });
  }
  return fullPath;
}

// =========================================================================
// API MANAJEMEN KUPON, WAITING LIST & ARSIP GDRIVE (UNTUK LAPTOP 2 OPERATOR)
// =========================================================================
app.get('/api/operator-data', (req, res) => {
  res.json({
    coupons: validCoupons,
    history: sessionHistory
  });
});

app.post('/api/validate-coupon', (req, res) => {
  const code = String(req.body.kupon || '').trim().toUpperCase();
  if (!code) {
    return res.json({ valid: false, message: 'Ketik kode kupon terlebih dahulu.' });
  }

  if (code === 'ADMIN' || code === 'PANITIA') {
    return res.json({
      valid: true,
      kupon: code,
      nama: 'Panitia Makrab',
      used: false,
      message: 'Akses Panitia tersedia.'
    });
  }

  const found = validCoupons.find(c => c.kupon === code);
  if (!found) {
    return res.json({
      valid: false,
      message: `Kode "${code}" tidak ditemukan di coupons.json.`
    });
  }

  const doneSession = sessionHistory.find(h => h.kupon === code && h.status === 'DONE');
  const inProgressSession = sessionHistory.find(
    h => h.kupon === code && (h.status === 'WAITING' || h.status === 'ACTIVE')
  );

  // Status TERPAKAI hanya jika QR Code sudah selesai disimpan & ditampilkan
  if (found.used) {
    return res.json({
      valid: false,
      used: true,
      kupon: found.kupon,
      nama: found.nama || 'Peserta',
      folderUrl: doneSession ? doneSession.folderUrl : null,
      message: 'Kupon sudah terpakai (QR selesai).'
    });
  }

  // Status SEDANG DIPAKAI jika sudah berada di Waiting List atau sedang sesi foto
  if (inProgressSession) {
    return res.json({
      valid: false,
      inProgress: true,
      kupon: found.kupon,
      nama: found.nama || 'Peserta',
      message: 'Kupon sedang dipakai di antrean.'
    });
  }

  return res.json({
    valid: true,
    used: false,
    kupon: found.kupon,
    nama: found.nama || 'Peserta',
    message: 'Kupon valid & tersedia.'
  });
});

app.post('/api/coupons/import', (req, res) => {
  const { items, replaceAll } = req.body;
  if (!Array.isArray(items)) {
    return res.status(400).json({ status: 'error', message: 'Data kupon tidak valid.' });
  }

  if (replaceAll) {
    validCoupons = [];
  }

  items.forEach(raw => {
    const kupon = String(raw.kupon || '').trim().toUpperCase();
    const nama = String(raw.nama || '').trim();
    if (!kupon) return;

    const existing = validCoupons.find(c => c.kupon === kupon);
    if (existing) {
      if (nama) existing.nama = nama;
    } else {
      validCoupons.push({ kupon, nama: nama || 'Peserta', used: Boolean(raw.used) });
    }
  });

  broadcastOperatorState();
  res.json({ status: 'success', count: validCoupons.length });
});

app.post('/api/coupons/reset-usage', (req, res) => {
  const kupon = String(req.body.kupon || '').trim().toUpperCase();
  const target = validCoupons.find(c => c.kupon === kupon);
  if (target) {
    target.used = false;
    broadcastOperatorState();
  }
  res.json({ status: 'success' });
});

app.post('/api/waiting-list/add', (req, res) => {
  const kupon = String(req.body.kupon || '').trim().toUpperCase();
  if (!kupon) {
    return res.status(400).json({ status: 'error', message: 'Kode kupon wajib diisi.' });
  }

  let nama = 'Panitia Makrab';

  if (kupon !== 'ADMIN' && kupon !== 'PANITIA') {
    const couponRecord = validCoupons.find(c => c.kupon === kupon);
    if (!couponRecord) {
      return res.status(404).json({ status: 'error', message: `Kupon ${kupon} tidak terdaftar.` });
    }
    if (couponRecord.used) {
      return res.status(400).json({ status: 'error', message: `Kupon ${kupon} sudah terpakai.` });
    }
    nama = couponRecord.nama || 'Peserta';
  }

  const alreadyWaiting = sessionHistory.find(
    h => h.kupon === kupon && (h.status === 'WAITING' || h.status === 'ACTIVE')
  );
  if (alreadyWaiting) {
    return res.status(400).json({
      status: 'error',
      message: `Kupon ${kupon} sudah berstatus SEDANG DIPAKAI di antrean.`
    });
  }

  const newEntry = {
    id: 'SES-' + Date.now(),
    kupon,
    nama,
    status: 'WAITING',
    folderUrl: null,
    createdAt: new Date().toISOString(),
    completedAt: null
  };

  // Tambahkan ke belakang urutan waiting list (FIFO) agar tidak saling mendahului
  sessionHistory.push(newEntry);
  broadcastOperatorState();
  res.json({ status: 'success', entry: newEntry });
});

app.delete('/api/waiting-list/:id', (req, res) => {
  const target = sessionHistory.find(item => item.id === req.params.id);
  const wasActive = target && target.status === 'ACTIVE';

  sessionHistory = sessionHistory.filter(item => item.id !== req.params.id);
  broadcastOperatorState();

  if (wasActive) {
    io.emit('KIOSK_LOAD_WAITING_SESSION', { kupon: '', nama: '' });
  }

  res.json({ status: 'success' });
});

app.post('/api/waiting-list/dispatch/:id', (req, res) => {
  const target = sessionHistory.find(item => item.id === req.params.id);
  if (!target) {
    return res.status(404).json({ status: 'error', message: 'Data antrean tidak ditemukan.' });
  }

  // Jika ada sesi lain yang sebelumnya ACTIVE namun belum selesai, kembalikan ke WAITING
  sessionHistory.forEach(item => {
    if (item.status === 'ACTIVE' && item.id !== target.id) {
      item.status = 'WAITING';
    }
  });

  if (target.status !== 'DONE') {
    target.status = 'ACTIVE';
  }

  broadcastOperatorState();

  io.emit('KIOSK_LOAD_WAITING_SESSION', {
    kupon: target.kupon,
    nama: target.nama
  });

  res.json({ status: 'success', target });
});

// Dipanggil saat sesi di tablet selesai & siap lanjut ke antrean berikutnya tanpa mendahului
app.post('/api/waiting-list/next', (req, res) => {
  // Prioritaskan sesi yang masih berstatus ACTIVE (misal baru saja di-refresh/terhenti di tengah jalan)
  let nextItem = sessionHistory.find(item => item.status === 'ACTIVE');

  // Jika tidak ada yang ACTIVE, ambil antrean WAITING paling awal sesuai urutan masuk
  if (!nextItem) {
    nextItem = sessionHistory.find(item => item.status === 'WAITING');
  }

  if (nextItem) {
    nextItem.status = 'ACTIVE';
    broadcastOperatorState();
    io.emit('KIOSK_LOAD_WAITING_SESSION', {
      kupon: nextItem.kupon,
      nama: nextItem.nama
    });
    return res.json({ status: 'success', next: nextItem });
  }

  io.emit('KIOSK_LOAD_WAITING_SESSION', { kupon: '', nama: '' });
  return res.json({ status: 'empty', next: null });
});

app.post('/api/history/sync-gdrive', async (req, res) => {
  try {
    const response = await axios.get(`${GAS_WEB_APP_URL}?action=list`, { timeout: 15000 });
    const data = response.data;

    if (!data || data.status !== 'success' || !Array.isArray(data.folders)) {
      return res.status(500).json({ status: 'error', message: 'Gagal membaca daftar folder Google Drive.' });
    }

    let addedCount = 0;
    data.folders.forEach(folder => {
      const exists = sessionHistory.find(
        h => h.folderUrl === folder.folderUrl || (h.kupon === folder.kupon && h.status === 'DONE')
      );

      if (!exists) {
        sessionHistory.push({
          id: 'GDRV-' + folder.folderId,
          kupon: folder.kupon,
          nama: folder.nama,
          status: 'DONE',
          folderUrl: folder.folderUrl,
          createdAt: folder.createdAt,
          completedAt: folder.createdAt
        });
        addedCount++;
      } else if (!exists.folderUrl) {
        exists.folderUrl = folder.folderUrl;
        exists.status = 'DONE';
      }

      const couponObj = validCoupons.find(c => c.kupon === folder.kupon);
      if (couponObj) {
        couponObj.used = true;
      }
    });

    broadcastOperatorState();
    res.json({ status: 'success', synced: addedCount, totalFolders: data.folders.length });
  } catch (err) {
    console.error('Gagal sync Google Drive:', err.message);
    res.status(500).json({ status: 'error', message: 'Gagal terhubung ke Google Drive: ' + err.message });
  }
});

// =========================================================================
// ENDPOINT STATUS & VALIDASI PRODUKSI
// =========================================================================
app.get('/api/system-status', async (req, res) => {
  const serverIps = getLabeledNetworkList().map(n => n.address);
  const clientHost = (req.headers.host || '').split(':')[0];
  const isIpValid = clientHost === 'localhost' || clientHost === '127.0.0.1' || serverIps.includes(clientHost);

  if (!IS_PRODUCTION) {
    return res.json({
      isProduction: false,
      ready: true,
      serverIps,
      isIpValid,
      message: 'Mode Development (Kamera Laptop)'
    });
  }

  try {
    await axios.get(`${DCC_CMD_URL}/liveview.jpg`, {
      responseType: 'arraybuffer',
      timeout: 1500
    });

    return res.json({
      isProduction: true,
      ready: isIpValid,
      serverIps,
      isIpValid,
      message: isIpValid
        ? 'DSLR Canon Siap Digunakan'
        : `IP tidak cocok (${clientHost}). Gunakan salah satu IP laptop: ${serverIps.join(', ')}`
    });
  } catch (err) {
    return res.json({
      isProduction: true,
      ready: false,
      serverIps,
      isIpValid,
      message: 'digiCamControl Webserver (5513) atau Live View (Lv) belum aktif!'
    });
  }
});

// =========================================================================
// ENDPOINT LIVE VIEW DSLR (MODE PRODUCTION)
// =========================================================================
app.get('/dslr-frame', async (req, res) => {
  if (!IS_PRODUCTION || isCapturing) {
    return res.status(204).end();
  }

  try {
    const response = await axios.get(`${DCC_CMD_URL}/liveview.jpg`, {
      responseType: 'arraybuffer',
      timeout: 1500
    });
    res.set({
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    res.send(Buffer.from(response.data));
  } catch (err) {
    res.status(503).end();
  }
});

// =========================================================================
// PEMANTAU FOLDER DSLR_RAW (MODE PRODUCTION)
// =========================================================================
const watcher = chokidar.watch(DSLR_RAW_DIR, {
  ignoreInitial: true,
  awaitWriteFinish: {
    stabilityThreshold: 300,
    pollInterval: 100
  }
});

watcher.on('add', async (filePath) => {
  if (!IS_PRODUCTION) return;
  if (!/\.(jpg|jpeg)$/i.test(filePath)) return;
  if (pendingPoseIndex === null) return;

  const poseIndex = pendingPoseIndex;
  pendingPoseIndex = null;
  isCapturing = false;

  try {
    const rawBuffer = fs.readFileSync(filePath);

    if (!activeSession.sessionDir) {
      activeSession.sessionDir = createSessionFolder(activeSession.kupon, activeSession.nama);
    }

    const fileName = `Pose_${poseIndex + 1}.jpg`;
    fs.writeFileSync(path.join(activeSession.sessionDir, fileName), rawBuffer);
    activeSession.photos[poseIndex] = rawBuffer;

    const previewBuffer = await sharp(rawBuffer)
      .resize(1200, 900, { fit: 'inside' })
      .jpeg({ quality: 82 })
      .toBuffer();

    console.log(`[DSLR] Tersimpan: ${fileName} di ${path.basename(activeSession.sessionDir)}`);

    io.emit('PREVIEW_READY', {
      poseIndex,
      base64Image: 'data:image/jpeg;base64,' + previewBuffer.toString('base64')
    });
  } catch (err) {
    console.error('Gagal memproses file DSLR:', err.message);
  }
});

async function postToGAS(payloadObj) {
  const payloadString = JSON.stringify(payloadObj);

  const postRes = await axios.post(GAS_WEB_APP_URL, payloadString, {
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    maxRedirects: 0,
    validateStatus: (status) => status >= 200 && status < 400
  });

  if (postRes.status === 302 && postRes.headers.location) {
    const getRes = await axios.get(postRes.headers.location);
    return getRes.data;
  }

  return postRes.data;
}

// =========================================================================
// PENYUSUN PHOTO STRIP & GIF
// =========================================================================
async function buildPhotoStrip(photoBuffers) {
  const stripWidth = 1200;
  const stripHeight = 3000;
  const slotW = 1040;
  const slotH = 780;

  for (let i = 0; i < 3; i++) {
    if (!photoBuffers[i]) {
      throw new Error(`Foto pose ke-${i + 1} belum tersimpan di server. Silakan ulangi sesi dari awal.`);
    }
  }

  const resizedPoses = await Promise.all(
    [photoBuffers[0], photoBuffers[1], photoBuffers[2]].map(buf =>
      sharp(buf)
        .toColorspace('srgb')
        .resize(slotW, slotH, { fit: 'cover' })
        .toBuffer()
    )
  );

  const layers = [
    { input: resizedPoses[0], left: 80, top: 80 },
    { input: resizedPoses[1], left: 80, top: 940 },
    { input: resizedPoses[2], left: 80, top: 1800 }
  ];

  if (fs.existsSync(TEMPLATE_PATH)) {
    const templateBuffer = await sharp(TEMPLATE_PATH)
      .resize(stripWidth, stripHeight)
      .toBuffer();

    layers.push({ input: templateBuffer, left: 0, top: 0 });
  } else {
    const safeKupon = escapeXml(activeSession.kupon || 'SESI');
    const safeNama = escapeXml(activeSession.nama || 'PESERTA');

    const themedOverlaySvg = Buffer.from(`
      <svg width="${stripWidth}" height="${stripHeight}">
        <rect x="76" y="76" width="1048" height="788" fill="none" stroke="#ffe52e" stroke-width="5"/>
        <rect x="76" y="936" width="1048" height="788" fill="none" stroke="#ff1e8e" stroke-width="5"/>
        <rect x="76" y="1796" width="1048" height="788" fill="none" stroke="#00e5ff" stroke-width="5"/>

        <rect x="80" y="2650" width="346" height="8" fill="#ffe52e"/>
        <rect x="426" y="2650" width="348" height="8" fill="#ff1e8e"/>
        <rect x="774" y="2650" width="346" height="8" fill="#00e5ff"/>

        <text x="50%" y="2765" font-family="monospace, sans-serif" font-size="60" font-weight="bold" letter-spacing="6" fill="#ffe52e" text-anchor="middle">
          MAKRAB HMIF 2026
        </text>
        <text x="50%" y="2845" font-family="sans-serif" font-size="36" font-weight="bold" letter-spacing="4" fill="#00e5ff" text-anchor="middle">
          ${safeKupon} // ${safeNama}
        </text>
      </svg>
    `);

    layers.push({ input: themedOverlaySvg, left: 0, top: 0 });
  }

  return await sharp({
    create: {
      width: stripWidth,
      height: stripHeight,
      channels: 3,
      background: fs.existsSync(TEMPLATE_PATH)
        ? { r: 255, g: 255, b: 255 }
        : { r: 9, g: 6, b: 17 }
    }
  })
    .composite(layers)
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function buildBoomerangGif(photoBuffers) {
  const gifWidth = 720;
  const gifHeight = 540;

  const rgbaFrames = await Promise.all(
    [photoBuffers[0], photoBuffers[1], photoBuffers[2]].map(async (buf) => {
      const { data } = await sharp(buf)
        .rotate()
        .toColorspace('srgb')
        .resize(gifWidth, gifHeight, {
          fit: 'cover',
          kernel: sharp.kernel.lanczos3
        })
        .removeAlpha()
        .ensureAlpha(1)
        .raw()
        .toBuffer({ resolveWithObject: true });
      return new Uint8ClampedArray(data);
    })
  );

  // Gunakan NeuQuant dengan sampling rate 1 (kualitas warna paling halus, minim grain)
  const encoder = new GIFEncoder(gifWidth, gifHeight, 'neuquant', false);
  encoder.setDelay(450);
  encoder.setRepeat(0);
  encoder.setQuality(1);

  encoder.start();
  encoder.addFrame(rgbaFrames[0]);
  encoder.addFrame(rgbaFrames[1]);
  encoder.addFrame(rgbaFrames[2]);
  encoder.addFrame(rgbaFrames[1]);
  encoder.finish();

  return encoder.out.getData();
}

// =========================================================================
// SOCKET.IO REALTIME (KIOSK <-> LAPTOP 1 <-> LAPTOP 2)
// =========================================================================
io.on('connection', (socket) => {
  socket.on('KIOSK_READY_FOR_STREAM', () => socket.broadcast.emit('KIOSK_READY_FOR_STREAM'));
  socket.on('WEBRTC_OFFER', (offer) => socket.broadcast.emit('WEBRTC_OFFER', offer));
  socket.on('WEBRTC_ANSWER', (answer) => socket.broadcast.emit('WEBRTC_ANSWER', answer));
  socket.on('WEBRTC_ICE', (candidate) => socket.broadcast.emit('WEBRTC_ICE', candidate));

  socket.on('INIT_DUMMY_SESSION', ({ kupon, nama }) => {
    const cleanKupon = String(kupon || 'SESI').trim().toUpperCase();
    const cleanNama = String(nama || 'Peserta').trim();
    const sessionDir = createSessionFolder(cleanKupon, cleanNama);
    activeSession = { kupon: cleanKupon, nama: cleanNama, sessionDir, photos: [] };
    pendingPoseIndex = null;
    isCapturing = false;

    const inList = sessionHistory.find(h => h.kupon === cleanKupon && h.status !== 'DONE');
    if (inList) {
      inList.status = 'ACTIVE';
      inList.nama = cleanNama;
    } else {
      sessionHistory.push({
        id: 'SES-' + Date.now(),
        kupon: cleanKupon,
        nama: cleanNama,
        status: 'ACTIVE',
        folderUrl: null,
        createdAt: new Date().toISOString(),
        completedAt: null
      });
    }
    broadcastOperatorState();

    console.log(`Sesi baru dimulai [${IS_PRODUCTION ? 'DSLR PRO' : 'DEV WEBCAM'}] -> ${sessionDir}`);
  });

  socket.on('TRIGGER_SHUTTER', async (poseIndex) => {
    if (!IS_PRODUCTION) {
      io.emit('CAPTURE_NOW', poseIndex);
      return;
    }

    pendingPoseIndex = poseIndex;
    isCapturing = true;

    try {
      await axios.get(`${DCC_CMD_URL}/?CMD=Capture`, { timeout: 6000 });
      console.log(`[DSLR] Perintah jepret dikirim (Pose ${poseIndex + 1})`);
    } catch (err) {
      pendingPoseIndex = null;
      isCapturing = false;
      console.error('Gagal memicu DSLR:', err.message);
      io.emit('UPLOAD_ERROR', 'Kamera DSLR tidak merespons. Pastikan digiCamControl & Live View aktif.');
    }
  });

  socket.on('PHOTO_CAPTURED', ({ poseIndex, base64Image }) => {
    if (IS_PRODUCTION) return;

    const cleanBase64 = base64Image.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    if (!activeSession.sessionDir) {
      activeSession.sessionDir = createSessionFolder(activeSession.kupon, activeSession.nama);
    }

    const fileName = `Pose_${poseIndex + 1}.jpg`;
    fs.writeFileSync(path.join(activeSession.sessionDir, fileName), buffer);
    activeSession.photos[poseIndex] = buffer;

    console.log(`[WEBCAM] Tersimpan: ${fileName} di ${path.basename(activeSession.sessionDir)}`);
    io.emit('PREVIEW_READY', { poseIndex, base64Image });
  });

  socket.on('FINALIZE_AND_UPLOAD', async () => {
    try {
      isCapturing = false;
      io.emit('UPLOAD_STATUS', 'Foto sedang diproses...');

      const [stripBuffer, gifBuffer] = await Promise.all([
        buildPhotoStrip(activeSession.photos),
        buildBoomerangGif(activeSession.photos)
      ]);

      if (!activeSession.sessionDir) {
        activeSession.sessionDir = createSessionFolder(activeSession.kupon, activeSession.nama);
      }

      fs.writeFileSync(path.join(activeSession.sessionDir, '00_PhotoStrip_Final.jpg'), stripBuffer);
      fs.writeFileSync(path.join(activeSession.sessionDir, '01_Animation.gif'), gifBuffer);

      io.emit('UPLOAD_STATUS', 'Foto sedang diproses...');

      const validPhotos = [activeSession.photos[0], activeSession.photos[1], activeSession.photos[2]];
      const compressedPoses = await Promise.all(
        validPhotos.map((buf, idx) =>
          sharp(buf)
            .resize(960, 720, { fit: 'inside' })
            .jpeg({ quality: 78 })
            .toBuffer()
            .then(smallBuf => ({
              fileName: `Pose_${idx + 1}.jpg`,
              mimeType: 'image/jpeg',
              base64Data: smallBuf.toString('base64')
            }))
        )
      );

      const compressedStrip = await sharp(stripBuffer)
        .resize(800, 2000, { fit: 'inside' })
        .jpeg({ quality: 84 })
        .toBuffer();

      const filesPayload = [
        {
          fileName: '00_PhotoStrip_Final.jpg',
          mimeType: 'image/jpeg',
          base64Data: compressedStrip.toString('base64')
        },
        {
          fileName: '01_Animation.gif',
          mimeType: 'image/gif',
          base64Data: gifBuffer.toString('base64')
        },
        ...compressedPoses
      ];

      console.log('Mengunggah 5 file ke Google Apps Script...');

      const result = await postToGAS({
        action: 'upload',
        kupon: activeSession.kupon || 'SESI',
        nama: activeSession.nama || 'Peserta',
        files: filesPayload
      });

      if (result && result.status === 'success') {
        // BARU BERUBAH MENJADI "TERPAKAI" (used = true) SETELAH QR BERHASIL DIBUAT & DISIMPAN
        const couponObj = validCoupons.find(c => c.kupon === activeSession.kupon);
        if (couponObj) {
          couponObj.used = true;
        }

        const histObj = sessionHistory.find(
          h => h.kupon === activeSession.kupon && h.status !== 'DONE'
        );
        if (histObj) {
          histObj.status = 'DONE';
          histObj.folderUrl = result.folderUrl;
          histObj.completedAt = new Date().toISOString();
        } else {
          sessionHistory.unshift({
            id: 'SES-' + Date.now(),
            kupon: activeSession.kupon,
            nama: activeSession.nama,
            status: 'DONE',
            folderUrl: result.folderUrl,
            createdAt: new Date().toISOString(),
            completedAt: new Date().toISOString()
          });
        }

        broadcastOperatorState();

        console.log('Berhasil upload ke GDrive:', result.folderUrl);
        io.emit('SESSION_COMPLETED', {
          folderUrl: result.folderUrl,
          stripBase64: 'data:image/jpeg;base64,' + compressedStrip.toString('base64')
        });
      } else {
        console.error('Respon tidak terduga dari GAS:', typeof result === 'string' ? result.slice(0, 500) : result);
        io.emit('UPLOAD_ERROR', (result && result.message) || 'Gagal upload ke Drive (cek log terminal)');
      }
    } catch (err) {
      console.error('Error saat upload:', err.message);
      io.emit('UPLOAD_ERROR', err.message);
    }
  });
});

process.on('uncaughtException', (err) => {
  console.error('Gangguan koneksi (server tetap aktif):', err.message);
});

process.on('unhandledRejection', (err) => {
  console.error('Promise error (server tetap aktif):', err.message);
});

server.listen(PORT, '0.0.0.0', () => {
  const networks = getLabeledNetworkList();
  console.log(`\n=======================================================`);
  console.log(`MODE AKTIF : ${IS_PRODUCTION ? 'PRODUCTION (Canon EOS 3000D)' : 'DEVELOPMENT (Webcam Laptop)'}`);
  console.log(`-------------------------------------------------------`);
  console.log(`[DI LAPTOP SERVER INI]`);
  if (!IS_PRODUCTION) {
    console.log(`• Kamera Laptop   : http://localhost:${PORT}/camera.html`);
  }
  console.log(`• QR Launcher     : http://localhost:${PORT}/qr-generator.html`);

  networks.forEach(net => {
    console.log(`\n[PERANGKAT LAIN VIA ${net.label}]`);
    console.log(`• Tablet Kiosk    : http://${net.address}:${PORT}/kiosk.html`);
    console.log(`• Laptop 2 (Op)   : http://${net.address}:${PORT}/operator.html`);
  });
  console.log(`=======================================================\n`);
});