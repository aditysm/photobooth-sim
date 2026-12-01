const fs = require('fs');

// Konfigurasi Kanvas (180x220px agar ruang jatuh melayang terlihat lega seperti di referensi)
const WIDTH = 180;
const HEIGHT = 220;
const UNIT = 22;     // Lebar 1 kolom Lego
const BRICK_H = 20;  // Tinggi 1 baris Lego
const GAP = 1.5;
const START_X = (WIDTH - (6 * UNIT)) / 2; // Grid 6 kolom terpusat (24px)
const BASE_Y = 182;  // Posisi baris paling bawah
const FPS = 60;
const DURATION_FRAMES = 220;

// Palet Warna Chromatic Blocks + Latar Absolute Black
const PALETTE = {
    black: '#000000',
    white: '#FFFFFF',
    azure: '#328BFF', // Biru (bawah kiri)
    red: '#FF3038', // Merah (bawah tengah)
    yellow: '#FFE52E', // Kuning (bawah kanan)
    tangerine: '#FF682B'  // Oranye (jatuh melayang dari atas)
};

function hexToLottieColor(hex) {
    const clean = hex.replace('#', '');
    return [
        parseInt(clean.substring(0, 2), 16) / 255,
        parseInt(clean.substring(2, 4), 16) / 255,
        parseInt(clean.substring(4, 6), 16) / 255,
        1
    ];
}

// Layer Latar Belakang: Absolute Black + Ambient Top Glow
function createBackdropLayer(index) {
    return {
        ddd: 0,
        ind: index,
        ty: 4,
        nm: 'Absolute Black & Ambient Glow',
        sr: 1,
        ks: {
            o: { a: 0, k: 100 },
            r: { a: 0, k: 0 },
            p: { a: 0, k: [0, 0, 0] },
            a: { a: 0, k: [0, 0, 0] },
            s: { a: 0, k: [100, 100, 100] }
        },
        ao: 0,
        shapes: [
            // Background Hitam Pekat
            {
                ty: 'gr',
                it: [
                    { ty: 'rc', d: 1, s: { a: 0, k: [WIDTH, HEIGHT] }, p: { a: 0, k: [WIDTH / 2, HEIGHT / 2] }, r: { a: 0, k: 16 } },
                    { ty: 'fl', c: { a: 0, k: hexToLottieColor(PALETTE.black) }, o: { a: 0, k: 100 } },
                    { ty: 'tr', p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 } }
                ],
                nm: 'Black Canvas'
            },
            // Ambient Top Glow (Gradasi Radial Halus di Bagian Atas)
            {
                ty: 'gr',
                it: [
                    { ty: 'el', d: 1, s: { a: 0, k: [150, 75] }, p: { a: 0, k: [WIDTH / 2, 22] } },
                    {
                        ty: 'gf',
                        o: { a: 0, k: 24 },
                        r: 1,
                        bm: 0,
                        g: {
                            p: 2,
                            k: {
                                a: 0,
                                k: [
                                    0, 1, 0.9, 0.18,
                                    1, 0, 0, 0
                                ]
                            }
                        },
                        s: { a: 0, k: [WIDTH / 2, 22] },
                        e: { a: 0, k: [WIDTH / 2 + 75, 22] },
                        t: 2
                    },
                    { ty: 'tr', p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 } }
                ],
                nm: 'Top Ambient Glow'
            }
        ],
        ip: 0,
        op: DURATION_FRAMES,
        st: 0,
        bm: 0
    };
}

// Membuat 1 Keping Lego Akrilik Transparan (cols = lebar dalam stud, rows = tinggi dalam tingkat)
function createLegoPiece(options) {
    const {
        index, name, colorHex,
        colStart, rowFromBottom, cols, rows,
        dropStart, dropEnd, rotateFrom,
        flashFrame, clearFrame
    } = options;

    const w = (cols * UNIT) - GAP;
    const h = (rows * BRICK_H) - GAP;
    const targetX = START_X + (colStart * UNIT) + ((cols * UNIT) / 2);
    const targetY = BASE_Y - (rowFromBottom * BRICK_H) - ((rows * BRICK_H) / 2);
    const startY = -h - 20;

    const rgb = hexToLottieColor(colorHex);
    const whiteRgb = hexToLottieColor(PALETTE.white);

    const items = [];

    // 1. Lego Studs (Tonjolan di atas balok untuk setiap kolom)
    const studW = UNIT * 0.56;
    const studH = 4.5;
    for (let c = 0; c < cols; c++) {
        const studX = -((cols * UNIT) / 2) + (c * UNIT) + (UNIT / 2);
        const studY = -(h / 2) - (studH / 2) + 0.5;

        // Badan Stud
        items.push({
            ty: 'rc',
            d: 1,
            s: { a: 0, k: [studW, studH] },
            p: { a: 0, k: [studX, studY] },
            r: { a: 0, k: 1.5 }
        });
    }

    // Fill & Stroke untuk Studs
    items.push(
        {
            ty: 'fl',
            c: {
                a: 1,
                k: [
                    { t: flashFrame, s: rgb, e: whiteRgb, i: { x: [0.3], y: [1] }, o: { x: [0.5], y: [0] } },
                    { t: flashFrame + 8, s: whiteRgb }
                ]
            },
            o: { a: 0, k: 55 }
        },
        {
            ty: 'st',
            c: { a: 0, k: whiteRgb },
            o: { a: 0, k: 55 },
            w: { a: 0, k: 1 },
            lc: 2,
            lj: 2
        }
    );

    // 2. Badan Utama Lego (Translucent Acrylic Core + Outer Neon Rim)
    items.push(
        {
            ty: 'rc',
            d: 1,
            s: { a: 0, k: [w, h] },
            p: { a: 0, k: [0, 0] },
            r: { a: 0, k: 3.5 }
        },
        {
            ty: 'fl',
            c: {
                a: 1,
                k: [
                    { t: flashFrame, s: rgb, e: whiteRgb, i: { x: [0.3], y: [1] }, o: { x: [0.5], y: [0] } },
                    { t: flashFrame + 8, s: whiteRgb }
                ]
            },
            o: {
                a: 1,
                k: [
                    { t: flashFrame, s: [48], e: [90], i: { x: [0.3], y: [1] }, o: { x: [0.5], y: [0] } },
                    { t: flashFrame + 8, s: [90] }
                ]
            }
        },
        {
            ty: 'st',
            c: {
                a: 1,
                k: [
                    { t: flashFrame, s: rgb, e: whiteRgb, i: { x: [0.3], y: [1] }, o: { x: [0.5], y: [0] } },
                    { t: flashFrame + 8, s: whiteRgb }
                ]
            },
            o: { a: 0, k: 95 },
            w: { a: 0, k: 1.6 },
            lc: 2,
            lj: 2
        }
    );

    // 3. Inner Glass Bevel (Bingkai kaca bagian dalam agar terlihat berdimensi 3D)
    items.push(
        {
            ty: 'rc',
            d: 1,
            s: { a: 0, k: [w - 5, h - 5] },
            p: { a: 0, k: [0, 0] },
            r: { a: 0, k: 2 }
        },
        {
            ty: 'st',
            c: { a: 0, k: whiteRgb },
            o: { a: 0, k: 38 },
            w: { a: 0, k: 1 },
            lc: 2,
            lj: 2
        }
    );

    // 4. Specular Gloss Highlight (Kilau pantulan kaca di tepi atas & kiri)
    items.push(
        {
            ty: 'rc',
            d: 1,
            s: { a: 0, k: [w - 8, 2.5] },
            p: { a: 0, k: [0, -(h / 2) + 4] },
            r: { a: 0, k: 1 }
        },
        {
            ty: 'fl',
            c: { a: 0, k: whiteRgb },
            o: { a: 0, k: 65 }
        }
    );

    // Transform Grup
    items.push({
        ty: 'tr',
        p: { a: 0, k: [0, 0] },
        a: { a: 0, k: [0, 0] },
        s: { a: 0, k: [100, 100] },
        r: { a: 0, k: 0 },
        o: { a: 0, k: 100 }
    });

    return {
        ddd: 0,
        ind: index,
        ty: 4,
        nm: name,
        sr: 1,
        ks: {
            o: {
                a: 1,
                k: [
                    { t: 0, s: [0], e: [100], i: { x: [0.2], y: [1] }, o: { x: [0.4], y: [0] } },
                    { t: dropStart + 8, s: [100], e: [100], i: { x: [0.2], y: [1] }, o: { x: [0.4], y: [0] } },
                    { t: clearFrame, s: [100], e: [0], i: { x: [0.4], y: [1] }, o: { x: [0.6], y: [0] } },
                    { t: clearFrame + 16, s: [0] }
                ]
            },
            // Rotasi miring saat melayang di udara lalu snap lurus (0 derajat) saat mendarat
            r: rotateFrom !== 0 ? {
                a: 1,
                k: [
                    { t: dropStart, s: [rotateFrom], e: [0], i: { x: [0.25], y: [1] }, o: { x: [0.5], y: [0] } },
                    { t: dropEnd - 4, s: [0] }
                ]
            } : { a: 0, k: 0 },
            // Gerakan jatuh ke bawah
            p: {
                a: 1,
                k: [
                    { t: dropStart, s: [targetX, startY, 0], e: [targetX, targetY, 0], i: { x: [0.2], y: [1] }, o: { x: [0.4], y: [0] } },
                    { t: dropEnd, s: [targetX, targetY, 0] }
                ]
            },
            a: { a: 0, k: [0, 0, 0] },
            // Efek squash mikro saat mendarat + pulse saat Prismatic Flash
            s: {
                a: 1,
                k: [
                    { t: dropEnd - 2, s: [100, 100, 100], e: [105, 93, 100], i: { x: [0.3], y: [1] }, o: { x: [0.5], y: [0] } },
                    { t: dropEnd + 3, s: [105, 93, 100], e: [100, 100, 100], i: { x: [0.3], y: [1] }, o: { x: [0.5], y: [0] } },
                    { t: dropEnd + 8, s: [100, 100, 100], e: [100, 100, 100], i: { x: [0.3], y: [1] }, o: { x: [0.5], y: [0] } },
                    { t: flashFrame, s: [100, 100, 100], e: [106, 106, 100], i: { x: [0.3], y: [1] }, o: { x: [0.5], y: [0] } },
                    { t: flashFrame + 8, s: [106, 106, 100], e: [70, 70, 100], i: { x: [0.4], y: [1] }, o: { x: [0.6], y: [0] } },
                    { t: clearFrame + 16, s: [70, 70, 100] }
                ]
            }
        },
        ao: 0,
        shapes: [{ ty: 'gr', it: items, nm: 'Lego Brick Group' }],
        ip: 0,
        op: DURATION_FRAMES,
        st: 0,
        bm: 0
    };
}

const FLASH_FRAME = 165;
const CLEAR_FRAME = 178;

const layers = [
    // 1. Lego Biru (Azure 2x2) di dasar kiri
    createLegoPiece({
        index: 1, name: 'Lego Azure 2x2', colorHex: PALETTE.azure,
        colStart: 0, rowFromBottom: 0, cols: 2, rows: 2,
        dropStart: 0, dropEnd: 26, rotateFrom: -8,
        flashFrame: FLASH_FRAME, clearFrame: CLEAR_FRAME
    }),

    // 2. Lego Merah (Scarlet Red 2x2) di dasar tengah
    createLegoPiece({
        index: 2, name: 'Lego Red 2x2', colorHex: PALETTE.red,
        colStart: 2, rowFromBottom: 0, cols: 2, rows: 2,
        dropStart: 24, dropEnd: 50, rotateFrom: 6,
        flashFrame: FLASH_FRAME, clearFrame: CLEAR_FRAME
    }),

    // 3. Lego Kuning (Canary Yellow 2x1) di dasar kanan
    createLegoPiece({
        index: 3, name: 'Lego Yellow 2x1', colorHex: PALETTE.yellow,
        colStart: 4, rowFromBottom: 0, cols: 2, rows: 1,
        dropStart: 48, dropEnd: 74, rotateFrom: -6,
        flashFrame: FLASH_FRAME, clearFrame: CLEAR_FRAME
    }),

    // 4. Lego Oranye (Vibrant Tangerine 2x2) jatuh berotasi dari atas & snap di atas blok merah
    createLegoPiece({
        index: 4, name: 'Lego Tangerine 2x2 (Hero Drop)', colorHex: PALETTE.tangerine,
        colStart: 2, rowFromBottom: 2, cols: 2, rows: 2,
        dropStart: 80, dropEnd: 122, rotateFrom: -24,
        flashFrame: FLASH_FRAME, clearFrame: CLEAR_FRAME
    }),

    // 5. Latar Belakang Hitam & Ambient Glow
    createBackdropLayer(5)
];

const lottieData = {
    v: '5.7.4',
    fr: FPS,
    ip: 0,
    op: DURATION_FRAMES,
    w: WIDTH,
    h: HEIGHT,
    nm: 'Chromatic Blocks - Translucent Lego Loader',
    ddd: 0,
    assets: [],
    layers: layers
};

fs.writeFileSync('tetris-loading.json', JSON.stringify(lottieData, null, 2));
console.log('Berhasil generate Translucent Lego tetris-loading.json!');