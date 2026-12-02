/** Draws the app's icons (PNG, no package): a dark square with the CPU bar's three colours as a plan's rows. */
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Uint8Array) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, "ascii"); Buffer.from(data).copy(out, 8); out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };
function png(size: number): Buffer {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  const bg = [17, 24, 39], rows: [number, number[]][] = [[0.30, [34, 197, 94]], [0.48, [234, 179, 8]], [0.66, [148, 163, 184]]];
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let c = bg;
      for (const [top, ink] of rows) {
        const len = ink === rows[0]![1] ? 0.62 : ink === rows[1]![1] ? 0.48 : 0.34;
        if (y >= size * top && y < size * (top + 0.1) && x >= size * 0.2 && x < size * (0.2 + len)) c = ink;
      }
      raw.set(c, y * (size * 3 + 1) + 1 + x * 3);
    }
  }
  const head = Buffer.alloc(13); head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]);
}
for (const s of [180, 192, 512]) writeFileSync(join(import.meta.dir, "../web/static/icons/icon-" + s + ".png"), png(s));
