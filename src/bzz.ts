// BZZ decompression (ZP arithmetic coder + move-to-front + inverse
// Burrows-Wheeler), ported from djvu-zp and djvu-bzz 0.46.0 (MIT). The
// djvu-rs WebAssembly build does not expose the document outline, which is
// BZZ-compressed in the NAVM chunk, so the plugin reads it itself.

import { LPS_NEXT, MPS_NEXT, PROB, THRESHOLD } from "./zp-tables";

const MAX_BLOCK_SIZE = 4 * 1024 * 1024;
const MAX_OUTPUT_SIZE = 64 * 1024 * 1024;
const EOF_SLACK_BYTES = 16;

class ZpDecoder {
	a = 0;
	c = 0;
	fence = 0;
	bitBuf = 0;
	bitCount = 0;
	pos = 0;

	constructor(private data: Uint8Array) {
		if (data.length < 2) throw new Error("BZZ data too short");
		const high = this.readByte();
		const low = this.readByte();
		this.c = (high << 8) | low;
		this.refill();
		this.fence = Math.min(this.c, 0x7fff);
	}

	get pastEnd(): number {
		return Math.max(0, this.pos - this.data.length);
	}

	private readByte(): number {
		const b = this.pos < this.data.length ? this.data[this.pos] : 0xff;
		this.pos++;
		return b;
	}

	private refill(): void {
		while (this.bitCount <= 24) {
			this.bitBuf = ((this.bitBuf << 8) | this.readByte()) >>> 0;
			this.bitCount += 8;
		}
	}

	private renormalize(): void {
		// Leading ones of `a` as a 16-bit number.
		const shift = Math.clz32(~this.a & 0xffff) - 16;
		this.bitCount -= shift;
		this.a = (this.a << shift) & 0xffff;
		const mask = (1 << shift) - 1;
		this.c = ((this.c << shift) | ((this.bitBuf >>> this.bitCount) & mask)) & 0xffff;
		if (this.bitCount < 16) this.refill();
		this.fence = Math.min(this.c, 0x7fff);
	}

	private shiftOne(z: number): void {
		this.bitCount -= 1;
		this.a = (z << 1) & 0xffff;
		this.c = ((this.c << 1) | ((this.bitBuf >>> this.bitCount) & 1)) & 0xffff;
		if (this.bitCount < 16) this.refill();
		this.fence = Math.min(this.c, 0x7fff);
	}

	/** Decode one bit with the adaptive context `ctx[i]`. */
	bit(ctx: Uint8Array, i: number): number {
		const state = ctx[i];
		const mps = state & 1;
		const z = this.a + PROB[state];
		if (z <= this.fence) {
			this.a = z;
			return mps;
		}
		const boundary = 0x6000 + ((this.a + z) >>> 2);
		const zc = Math.min(z, boundary);
		if (zc > this.c) {
			const complement = 0x10000 - zc;
			this.a = (this.a + complement) & 0xffff;
			this.c = (this.c + complement) & 0xffff;
			ctx[i] = LPS_NEXT[state];
			this.renormalize();
			return 1 - mps;
		}
		if (this.a >= THRESHOLD[state]) ctx[i] = MPS_NEXT[state];
		this.shiftOne(zc);
		return mps;
	}

	/** Decode one bit with probability one half. */
	passthrough(): number {
		const z = (0x8000 + (this.a >>> 1)) & 0xffff;
		if (z > this.c) {
			const complement = 0x10000 - z;
			this.a = (this.a + complement) & 0xffff;
			this.c = (this.c + complement) & 0xffff;
			this.renormalize();
			return 1;
		}
		this.shiftOne(z);
		return 0;
	}
}

function rawBits(zp: ZpDecoder, count: number): number {
	const limit = 1 << count;
	let n = 1;
	while (n < limit) n = (n << 1) | zp.passthrough();
	return n - limit;
}

function ctxBits(zp: ZpDecoder, ctx: Uint8Array, base: number, count: number): number {
	const offset = base - 1;
	const limit = 1 << count;
	let n = 1;
	while (n < limit) n = (n << 1) | zp.bit(ctx, offset + n);
	return n - limit;
}

function decodeBlock(zp: ZpDecoder, ctx: Uint8Array, size: number): Uint8Array {
	let freqShift = 0;
	if (zp.passthrough()) {
		freqShift++;
		if (zp.passthrough()) freqShift++;
	}
	const mtf = new Uint8Array(256);
	for (let i = 0; i < 256; i++) mtf[i] = i;
	const freq = new Uint32Array(4);
	let freqAdd = 4;
	let lastPos = 3;
	let marker = -1;
	const bwt = new Uint8Array(size);
	for (let k = 0; k < size; k++) {
		if (k % 4096 === 0 && zp.pastEnd > EOF_SLACK_BYTES) throw new Error("BZZ data truncated");
		const ctxId = Math.min(lastPos, 2);
		let off = 0;
		let p: number;
		if (zp.bit(ctx, off + ctxId)) p = 0;
		else {
			off += 3;
			if (zp.bit(ctx, off + ctxId)) p = 1;
			else {
				off += 3;
				p = 256;
				// Escape levels: 2+1 bit, 4+2 bits, ... 128+7 bits, then the marker.
				for (let bits = 1, start = 2; bits <= 7; bits++, start <<= 1) {
					if (zp.bit(ctx, off)) {
						p = start + ctxBits(zp, ctx, off + 1, bits);
						break;
					}
					off += 1 << bits;
				}
			}
		}
		lastPos = p;
		if (p === 256) {
			bwt[k] = 0;
			marker = k;
			continue;
		}
		const sym = mtf[p];
		bwt[k] = sym;
		freqAdd = (freqAdd + (freqAdd >>> freqShift)) >>> 0;
		if (freqAdd > 0x10000000) {
			freqAdd >>>= 24;
			for (let f = 0; f < 4; f++) freq[f] >>>= 24;
		}
		let combined = freqAdd;
		if (p < 4) combined = Math.min(0xffffffff, combined + freq[p]);
		let at = p;
		if (at >= 4) {
			mtf.copyWithin(4, 3, at);
			at = 3;
		}
		while (at > 0) {
			const prev = freq[at - 1];
			if (combined >= prev) {
				mtf[at] = mtf[at - 1];
				freq[at] = prev;
				at--;
			} else break;
		}
		mtf[at] = sym;
		freq[at] = combined;
	}
	if (marker < 0) throw new Error("BZZ block has no marker");
	return inverseBwt(bwt, marker);
}

function inverseBwt(bwt: Uint8Array, marker: number): Uint8Array {
	const total = bwt.length;
	if (total === 0) return new Uint8Array(0);
	const count = new Uint32Array(256);
	const rank = new Uint32Array(total);
	for (let i = 0; i < total; i++) {
		if (i === marker) continue;
		const b = bwt[i];
		rank[i] = ((b << 24) | (count[b] & 0xffffff)) >>> 0;
		count[b]++;
	}
	const start = new Uint32Array(256);
	let running = 1;
	for (let b = 0; b < 256; b++) {
		start[b] = running;
		running += count[b];
	}
	const out = new Uint8Array(total - 1);
	let follow = 0;
	for (let remaining = total - 1; remaining > 0; ) {
		const enc = rank[follow];
		const b = enc >>> 24;
		out[--remaining] = b;
		follow = start[b] + (enc & 0xffffff);
	}
	return out;
}

export function bzzDecode(data: Uint8Array): Uint8Array {
	const zp = new ZpDecoder(data);
	const ctx = new Uint8Array(300);
	const blocks: Uint8Array[] = [];
	let length = 0;
	for (;;) {
		const size = rawBits(zp, 24);
		if (size === 0) break;
		if (size > MAX_BLOCK_SIZE) throw new Error("BZZ block too large");
		const block = decodeBlock(zp, ctx, size);
		length += block.length;
		if (length > MAX_OUTPUT_SIZE) throw new Error("BZZ output too large");
		blocks.push(block);
	}
	const out = new Uint8Array(length);
	let at = 0;
	for (const b of blocks) {
		out.set(b, at);
		at += b.length;
	}
	return out;
}
