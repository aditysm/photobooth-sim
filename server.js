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

if (!fs.existsSync(CAPTURE_DIR)) fs.mkdirSync(CAPTURE_DIR);
if (!fs.existsSync(DSLR_RAW_DIR)) fs.mkdirSync(DSLR_RAW_DIR);

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

let activeSession = {
  kupon: 'SESI',
  nama: 'Peserta',
  sessionDir: null,
  photos: []
};

let pendingPoseIndex = null;
let isCapturing = false;

// Deteksi otomatis seluruh IPv4 aktif di laptop (Hotspot / Wi-Fi)
function getLocalIPv4List() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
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
// ENDPOINT STATUS & VALIDASI PRODUKSI (DIPANGGIL OTOMATIS OLEH KIOSK.HTML)
// =========================================================================
app.get('/api/system-status', async (req, res) => {
  const serverIps = getLocalIPv4List();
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

  // Jika IS_PRODUCTION = true, cek digiCamControl & Live View Canon 3000D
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
      sharp(buf).resize(slotW, slotH, { fit: 'cover' }).toBuffer()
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
    const safeNama = escapeXml(activeSession.nama || 'Peserta');

    const fallbackFooterSvg = Buffer.from(`
      <svg width="${stripWidth}" height="${stripHeight}">
        <rect width="100%" height="100%" fill="none"/>
        <text x="50%" y="2770" font-family="sans-serif" font-size="54" font-weight="bold" fill="#0f172a" text-anchor="middle">
          PHOTOBOOTH EVENT 2026
        </text>
        <text x="50%" y="2850" font-family="sans-serif" font-size="36" fill="#64748b" text-anchor="middle">
          ${safeKupon} • ${safeNama}
        </text>
      </svg>
    `);

    layers.push({ input: fallbackFooterSvg, left: 0, top: 0 });
  }

  return await sharp({
    create: {
      width: stripWidth,
      height: stripHeight,
      channels: 3,
      background: { r: 255, g: 255, b: 255 }
    }
  })
    .composite(layers)
    .jpeg({ quality: 88 })
    .toBuffer();
}

async function buildBoomerangGif(photoBuffers) {
  const gifWidth = 640;
  const gifHeight = 480;

  const rgbaFrames = await Promise.all(
    [photoBuffers[0], photoBuffers[1], photoBuffers[2]].map(buf =>
      sharp(buf)
        .resize(gifWidth, gifHeight, { fit: 'cover' })
        .ensureAlpha()
        .raw()
        .toBuffer()
    )
  );

  const encoder = new GIFEncoder(gifWidth, gifHeight, 'neuquant', true);
  encoder.setDelay(450);
  encoder.setRepeat(0);
  encoder.setQuality(12);

  encoder.start();
  encoder.addFrame(rgbaFrames[0]);
  encoder.addFrame(rgbaFrames[1]);
  encoder.addFrame(rgbaFrames[2]);
  encoder.addFrame(rgbaFrames[1]);
  encoder.finish();

  return encoder.out.getData();
}

io.on('connection', (socket) => {
  // Signaling WebRTC (Digunakan saat IS_PRODUCTION = false)
  socket.on('KIOSK_READY_FOR_STREAM', () => socket.broadcast.emit('KIOSK_READY_FOR_STREAM'));
  socket.on('WEBRTC_OFFER', (offer) => socket.broadcast.emit('WEBRTC_OFFER', offer));
  socket.on('WEBRTC_ANSWER', (answer) => socket.broadcast.emit('WEBRTC_ANSWER', answer));
  socket.on('WEBRTC_ICE', (candidate) => socket.broadcast.emit('WEBRTC_ICE', candidate));

  // Inisiasi Sesi
  socket.on('INIT_DUMMY_SESSION', ({ kupon, nama }) => {
    const sessionDir = createSessionFolder(kupon, nama);
    activeSession = { kupon, nama, sessionDir, photos: [] };
    pendingPoseIndex = null;
    isCapturing = false;
    console.log(`Sesi baru dimulai [${IS_PRODUCTION ? 'DSLR PRO' : 'DEV WEBCAM'}] -> ${sessionDir}`);
  });

  // Pemicu Jepret (Otomatis bercabang sesuai IS_PRODUCTION)
  socket.on('TRIGGER_SHUTTER', async (poseIndex) => {
    if (!IS_PRODUCTION) {
      // Mode Development: Perintahkan camera.html menangkap gambar webcam
      io.emit('CAPTURE_NOW', poseIndex);
      return;
    }

    // Mode Production: Perintahkan Canon EOS 3000D menjepret via digiCamControl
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

  // Penerima Foto dari camera.html (Digunakan saat IS_PRODUCTION = false)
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

  // Penyusunan Strip, GIF & Upload ke Google Drive
  socket.on('FINALIZE_AND_UPLOAD', async () => {
    try {
      isCapturing = false;
      io.emit('UPLOAD_STATUS', 'Menyusun frame foto & GIF di server lokal...');

      const [stripBuffer, gifBuffer] = await Promise.all([
        buildPhotoStrip(activeSession.photos),
        buildBoomerangGif(activeSession.photos)
      ]);

      if (!activeSession.sessionDir) {
        activeSession.sessionDir = createSessionFolder(activeSession.kupon, activeSession.nama);
      }

      fs.writeFileSync(path.join(activeSession.sessionDir, '00_PhotoStrip_Final.jpg'), stripBuffer);
      fs.writeFileSync(path.join(activeSession.sessionDir, '01_Animation.gif'), gifBuffer);

      io.emit('UPLOAD_STATUS', 'Mengompres & mengunggah ke Google Drive...');

      const validPhotos = [activeSession.photos[0], activeSession.photos[1], activeSession.photos[2]];
      const compressedPoses = await Promise.all(
        validPhotos.map((buf, idx) =>
          sharp(buf)
            .resize(960, 720, { fit: 'inside' })
            .jpeg({ quality: 75 })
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
        .jpeg({ quality: 82 })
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
  const ips = getLocalIPv4List();
  console.log(`\n=======================================================`);
  console.log(`MODE AKTIF : ${IS_PRODUCTION ? 'PRODUCTION (Canon EOS 3000D)' : 'DEVELOPMENT (Webcam Laptop)'}`);
  console.log(`Server     : http://localhost:${PORT}`);
  if (!IS_PRODUCTION) {
    console.log(`1. Buka Kamera Laptop : http://localhost:${PORT}/camera.html`);
  }
  ips.forEach(ip => {
    console.log(`-> Buka Kiosk Tablet  : http://${ip}:${PORT}/kiosk.html`);
  });
  console.log(`=======================================================\n`);
});