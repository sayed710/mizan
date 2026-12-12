/** Bounded header validation shared by local writes and sync. */
export function validSignatureImage(file) {
  if (!file || typeof file.data !== 'string' || file.data.length > 700000) return false;
  const match = /^data:image\/(png|jpeg);base64,([a-z0-9+/]+={0,2})$/i.exec(file.data);
  if (!match) return false;
  try {
    const raw = atob(match[2]);
    if (!raw.length || raw.length > 512 * 1024) return false;
    const b = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    const u16 = (i) => b[i] * 256 + b[i + 1];
    const u32 = (i) => b[i] * 16777216 + b[i + 1] * 65536 + b[i + 2] * 256 + b[i + 3];
    if (match[1].toLowerCase() === 'png') {
      if (b.length < 33 || ![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => b[i] === v) || u32(8) !== 13 || String.fromCharCode(...b.slice(12, 16)) !== 'IHDR') return false;
      const w = u32(16), h = u32(20);
      return w > 0 && h > 0 && w <= 2000 && h <= 2000;
    }
    if (b[0] !== 255 || b[1] !== 216) return false;
    let p = 2;
    while (p + 4 <= b.length) {
      if (b[p++] !== 255) return false;
      while (b[p] === 255) p++;
      const marker = b[p++];
      if (marker === 0xd9 || marker === 0xda) return false;
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const len = u16(p);
      if (len < 2 || p + len > b.length) return false;
      if ([0xc0, 0xc1, 0xc2].includes(marker) && len >= 8) {
        const h = u16(p + 3), w = u16(p + 5);
        return w > 0 && h > 0 && w <= 2000 && h <= 2000;
      }
      p += len;
    }
    return false;
  } catch { return false; }
}
