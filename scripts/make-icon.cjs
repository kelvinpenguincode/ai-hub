'use strict'

/**
 * Generates build/icon.png (1024x1024), the source image electron-builder
 * converts into .ico / .icns / Linux PNGs at package time.
 *
 * Written by hand rather than pulled from a dependency so the icon is
 * reproducible from source and the repo needs no image toolchain. Drawn by
 * 3x supersampling for antialiasing, then encoded as a PNG via zlib.
 *
 * Design: a hub — one accent node in the centre, three provider-coloured
 * nodes around it, linked by spokes.
 *
 * Run: node scripts/make-icon.cjs
 */

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const SIZE = 1024
const SS = 3 // supersample factor

const BG_TOP = [26, 29, 35] // #1a1d23
const BG_BOTTOM = [16, 18, 22]
const SPOKE = [58, 65, 80]
const CENTER = [122, 162, 247] // accent blue
const SATELLITES = [
  { angle: -90, color: [123, 216, 143] }, // green
  { angle: 30, color: [230, 180, 85] }, // amber
  { angle: 150, color: [240, 113, 120] }, // red
]

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)

/** Signed-distance helpers, all in supersampled pixel space. */
function sdRoundedRect(x, y, cx, cy, halfW, halfH, r) {
  const dx = Math.abs(x - cx) - (halfW - r)
  const dy = Math.abs(y - cy) - (halfH - r)
  const ax = Math.max(dx, 0)
  const ay = Math.max(dy, 0)
  return Math.min(Math.max(dx, dy), 0) + Math.hypot(ax, ay) - r
}

function sdSegment(x, y, x1, y1, x2, y2, halfWidth) {
  const vx = x2 - x1
  const vy = y2 - y1
  const wx = x - x1
  const wy = y - y1
  const len2 = vx * vx + vy * vy
  const t = len2 === 0 ? 0 : clamp01((wx * vx + wy * vy) / len2)
  return Math.hypot(wx - vx * t, wy - vy * t) - halfWidth
}

function over(dst, src, alpha) {
  for (let i = 0; i < 3; i++) dst[i] = src[i] * alpha + dst[i] * (1 - alpha)
}

function render() {
  const S = SIZE * SS
  const cx = S / 2
  const cy = S / 2
  const plateHalf = S * 0.5
  const plateRadius = S * 0.21
  const centerR = S * 0.088
  const satR = S * 0.064
  const orbit = S * 0.29
  const spokeHalf = S * 0.016

  const nodes = SATELLITES.map(({ angle, color }) => {
    const rad = (angle * Math.PI) / 180
    return { x: cx + Math.cos(rad) * orbit, y: cy + Math.sin(rad) * orbit, color }
  })

  // Accumulate at full supersampled resolution, then box-downsample.
  const acc = new Float64Array(SIZE * SIZE * 4)

  for (let sy = 0; sy < S; sy++) {
    for (let sx = 0; sx < S; sx++) {
      const px = sx + 0.5
      const py = sy + 0.5

      // Plate (rounded square) with a subtle vertical gradient.
      const dPlate = sdRoundedRect(px, py, cx, cy, plateHalf, plateHalf, plateRadius)
      let alpha = clamp01(0.5 - dPlate)
      if (alpha <= 0) continue

      const g = py / S
      const rgb = [
        BG_TOP[0] * (1 - g) + BG_BOTTOM[0] * g,
        BG_TOP[1] * (1 - g) + BG_BOTTOM[1] * g,
        BG_TOP[2] * (1 - g) + BG_BOTTOM[2] * g,
      ]

      // Spokes, then satellites, then the centre node on top.
      for (const n of nodes) {
        const a = clamp01(0.5 - sdSegment(px, py, cx, cy, n.x, n.y, spokeHalf))
        if (a > 0) over(rgb, SPOKE, a)
      }
      for (const n of nodes) {
        const a = clamp01(0.5 - (Math.hypot(px - n.x, py - n.y) - satR))
        if (a > 0) over(rgb, n.color, a)
      }
      const ac = clamp01(0.5 - (Math.hypot(px - cx, py - cy) - centerR))
      if (ac > 0) over(rgb, CENTER, ac)

      const o = ((sy / SS) | 0) * SIZE * 4 + (((sx / SS) | 0) * 4)
      acc[o] += rgb[0] * alpha
      acc[o + 1] += rgb[1] * alpha
      acc[o + 2] += rgb[2] * alpha
      acc[o + 3] += alpha
    }
  }

  const n = SS * SS
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1))
  let p = 0
  for (let y = 0; y < SIZE; y++) {
    raw[p++] = 0 // PNG filter type: none
    for (let x = 0; x < SIZE; x++) {
      const o = y * SIZE * 4 + x * 4
      const a = acc[o + 3] / n
      // Un-premultiply so edge pixels keep their colour at partial alpha.
      const inv = a > 0 ? 1 / (a * n) : 0
      raw[p++] = Math.round(Math.min(255, acc[o] * inv))
      raw[p++] = Math.round(Math.min(255, acc[o + 1] * inv))
      raw[p++] = Math.round(Math.min(255, acc[o + 2] * inv))
      raw[p++] = Math.round(Math.min(255, a * 255))
    }
  }
  return raw
}

/* ------------------------------ PNG encoding ---------------------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c
  }
  return t
})()

function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function png(raw, size) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const out = path.join(__dirname, '..', 'build', 'icon.png')
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, png(render(), SIZE))
console.log(`wrote ${path.relative(process.cwd(), out)} (${SIZE}x${SIZE})`)
