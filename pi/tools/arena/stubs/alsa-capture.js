// Falsk alsa-capture: spelar FAKE_WAV (mono 16-bit 48 kHz) i realtid som stereo S32_LE i perioder om 256.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
export default class AlsaCapture extends EventEmitter {
  constructor(o) { super(); const d = readFileSync(process.env.FAKE_WAV); let p = 12, off = 44, len = d.length - 44;
    while (p + 8 <= d.length) { const id = d.toString('ascii', p, p + 4), sz = d.readUInt32LE(p + 4); if (id === 'data') { off = p + 8; len = Math.min(sz, d.length - off); break; } p += 8 + sz + (sz & 1); }
    const secs = Number(process.env.FAKE_SECS || 1e9); this.n = Math.min(len >> 1, secs * 48000); this.d = d; this.off = off; this.pos = 0; this.P = o.periodSize || 256;
    this.buf = Buffer.alloc(this.P * 8); this.t0 = 0;
    setImmediate(() => { this.t0 = performance.now(); globalThis.__audioT0 = this.t0; this.iv = setInterval(() => this.pump(), 2); });
  }
  pump() { const want = Math.floor((performance.now() - this.t0) / 1000 * 48000);
    while (this.pos + this.P <= want) { if (this.pos + this.P > this.n) { clearInterval(this.iv); globalThis.__audioDone = true; return; }
      for (let i = 0; i < this.P; i++) { const s = this.d.readInt16LE(this.off + (this.pos + i) * 2) * 65536; this.buf.writeInt32LE(s, i * 8); }   // höger kanal tyst (0) som INMP441, annars stoppar skräpkanalvakten gainens inlärning
      this.pos += this.P; this.emit('audio', this.buf); } }
  close() { clearInterval(this.iv); } stop() { clearInterval(this.iv); }
}
