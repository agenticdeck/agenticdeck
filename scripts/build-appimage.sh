#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT_DIR/dist-portable"
SEA_BIN="$OUT_DIR/local_code-linux-x64"
APPDIR="$OUT_DIR/local_code.AppDir"
APPIMAGE_OUT="$OUT_DIR/local_code-x86_64.AppImage"
TOOL_CACHE="$OUT_DIR/.appimagetool-x86_64.AppImage"

if [[ ! -x "$SEA_BIN" ]]; then
  echo "Missing $SEA_BIN — run 'pnpm build:portable' first." >&2
  exit 1
fi

rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/share/icons/hicolor/256x256/apps" "$APPDIR/usr/share/icons/hicolor/scalable/apps"

cp "$SEA_BIN" "$APPDIR/usr/bin/local_code"
chmod +x "$APPDIR/usr/bin/local_code"

cat > "$APPDIR/AppRun" <<'EOF'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/usr/bin/local_code" "$@"
EOF
chmod +x "$APPDIR/AppRun"

cat > "$APPDIR/local_code.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=AgenticDeck
Comment=Local-first agentic coding studio for offline LM Studio models
Exec=local_code
Icon=local_code
Terminal=false
Categories=Development;IDE;
StartupNotify=true
EOF

cat > "$APPDIR/usr/share/icons/hicolor/scalable/apps/local_code.svg" <<'EOF'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
  <rect width="256" height="256" rx="48" fill="#121419"/>
  <rect x="14" y="14" width="228" height="228" rx="38" fill="none" stroke="#2a2f3a" stroke-width="4"/>
  <path d="M68 92 L114 128 L68 164" fill="none" stroke="#e6dcc8" stroke-width="18" stroke-linecap="round" stroke-linejoin="round"/>
  <line x1="128" y1="164" x2="188" y2="164" stroke="#38b87c" stroke-width="18" stroke-linecap="round"/>
</svg>
EOF

# Generate a valid 256x256 PNG icon using built-in Node zlib (no external deps)
node - "$APPDIR/local_code.png" <<'NODE_EOF'
const fs = require('node:fs');
const zlib = require('node:zlib');

const W = 256, H = 256;
const raw = Buffer.alloc((W * 4 + 1) * H);

function distToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function insideRoundedRect(x, y, rx, ry, rw, rh, r) {
  const cx = Math.max(rx + r, Math.min(rx + rw - r, x));
  const cy = Math.max(ry + r, Math.min(ry + rh - r, y));
  return Math.hypot(x - cx, y - cy) <= r;
}

for (let y = 0; y < H; y++) {
  const rowStart = y * (W * 4 + 1);
  raw[rowStart] = 0;
  for (let x = 0; x < W; x++) {
    const off = rowStart + 1 + x * 4;
    if (!insideRoundedRect(x, y, 4, 4, 248, 248, 46)) {
      raw[off] = raw[off + 1] = raw[off + 2] = raw[off + 3] = 0;
      continue;
    }
    // Base obsidian fill (#121419)
    let r = 18, g = 20, b = 25, a = 255;
    // Subtle inner border (#2a2f3a)
    if (!insideRoundedRect(x, y, 12, 12, 232, 232, 40)) {
      r = 42; g = 47; b = 58;
    }
    // Ivory ">" chevron (#e6dcc8)
    const d1 = distToSeg(x, y, 68, 92, 114, 128);
    const d2 = distToSeg(x, y, 114, 128, 68, 164);
    if (Math.min(d1, d2) <= 9.5) {
      r = 230; g = 220; b = 200;
    }
    // Emerald "_" cursor (#38b87c)
    if (distToSeg(x, y, 128, 164, 188, 164) <= 9.5) {
      r = 56; g = 184; b = 124;
    }
    raw[off] = r; raw[off + 1] = g; raw[off + 2] = b; raw[off + 3] = a;
  }
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0)),
]);
fs.writeFileSync(process.argv[2], png);
NODE_EOF

cp "$APPDIR/local_code.png" "$APPDIR/usr/share/icons/hicolor/256x256/apps/local_code.png"

if [[ ! -x "$TOOL_CACHE" ]]; then
  echo "Downloading appimagetool..."
  curl -fsSL "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage" -o "$TOOL_CACHE"
  chmod +x "$TOOL_CACHE"
fi

echo "Building $APPIMAGE_OUT..."
ARCH=x86_64 "$TOOL_CACHE" --appimage-extract-and-run --no-appstream "$APPDIR" "$APPIMAGE_OUT"
chmod +x "$APPIMAGE_OUT"

ls -lh "$APPIMAGE_OUT"
