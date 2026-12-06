// PNG read/write for the visual compare (pngjs: pure JavaScript, no native build) and PHP's mt_rand, so the
// Node and PHP editions pick the same sample pages for the compare.
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');

/** {width, height, data: RGBA Buffer} or null */
export function readPng(f) {
  try { const p = PNG.sync.read(fs.readFileSync(f)); return { width: p.width, height: p.height, data: p.data }; } catch { return null; }
}
export function writePng(f, width, height, rgba) {
  const p = new PNG({ width, height });
  rgba.copy(p.data);
  fs.writeFileSync(f, PNG.sync.write(p, { colorType: 2 }));
}

/** PHP 7.1+ mt_srand($seed) / mt_rand($min, $max): MT19937 + PHP's unbiased range reduction. */
export class MtRand {
  constructor(seed) {
    this.s = new Uint32Array(624);
    this.s[0] = seed >>> 0;
    for (let i = 1; i < 624; i++) { const x = this.s[i - 1] ^ (this.s[i - 1] >>> 30); this.s[i] = (Math.imul(1812433253, x) + i) >>> 0; }
    this.reload();
  }
  reload() {
    const s = this.s;
    const twist = (m, u, v) => (m ^ ((((u & 0x80000000) | (v & 0x7fffffff)) >>> 1)) ^ ((-(v & 1)) & 0x9908b0df)) >>> 0;
    let i = 0;
    for (; i < 624 - 397; i++) s[i] = twist(s[i + 397], s[i], s[i + 1]);
    for (; i < 623; i++) s[i] = twist(s[i - 227], s[i], s[i + 1]);
    s[623] = twist(s[396], s[623], s[0]);
    this.left = 624; this.next = 0;
  }
  u32() {
    if (this.left === 0) this.reload();
    this.left--;
    let y = this.s[this.next++];
    y ^= y >>> 11; y = (y ^ ((y << 7) & 0x9d2c5680)) >>> 0; y = (y ^ ((y << 15) & 0xefc60000)) >>> 0;
    return (y ^ (y >>> 18)) >>> 0;
  }
  range(min, max) {
    let umax = max - min, r = this.u32();
    if (umax === 0xffffffff) return r + min;
    umax++;
    if ((umax & (umax - 1)) !== 0) { const limit = 0xffffffff - (0xffffffff % umax) - 1; while (r > limit) r = this.u32(); }
    return (r % umax) + min;
  }
}
