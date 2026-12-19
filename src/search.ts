// Text search over the pages' OCR words. Each page is read once into a plain
// string with a map from every character back to its word, so a match
// becomes a run of whole words and is highlighted on their boxes, the same
// boxes the selection uses.

import { newLine, splitWords, type Box, type Zone } from "./textlayer";

/** A page's words, boxes in pixels of a `width` by `height` page. */
export interface PageWords {
	width: number;
	height: number;
	boxes: Box[];
	/** Normalized text of the page. */
	text: string;
	/** For each character of `text`, the index of its word, or -1 between words. */
	owner: Int32Array;
}

export interface Hit {
	/** 0-based page. */
	page: number;
	/** First and last word of the match. */
	first: number;
	last: number;
}

/** Lower case, accents and ligatures folded, so "Ecole" finds "École". */
export function fold(text: string): string {
	return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** The query as searched: folded, runs of white space made one space. */
export function foldQuery(query: string): string {
	return fold(query).replace(/\s+/g, " ").trim();
}

/**
 * Index a page's zones, in pixels of a `width` by `height` page. A word
 * hyphenated across a line end is joined, so "contin- uity" is found as
 * "continuity".
 */
export function indexPage(zones: Zone[], width: number, height: number): PageWords {
	const words = splitWords(zones);
	const boxes: Box[] = [];
	let text = "";
	const owner: number[] = [];
	for (let i = 0; i < words.length; i++) {
		const z = words[i];
		boxes.push({ l: z.x, t: z.y, w: z.w, h: z.h });
		let folded = fold(z.t);
		const next = words[i + 1];
		const lineEnds = !next || newLine(z, next);
		const hyphenated = lineEnds && next && /\p{L}-$/u.test(folded) && /^\p{Ll}/u.test(next.t);
		if (hyphenated) folded = folded.slice(0, -1);
		text += folded;
		for (let k = 0; k < folded.length; k++) owner.push(i);
		if (next && !hyphenated) {
			text += " ";
			owner.push(-1);
		}
	}
	return { width, height, boxes, text, owner: Int32Array.from(owner) };
}

/** Every match of the folded `query` on one page. */
export function findInPage(words: PageWords, page: number, query: string): Hit[] {
	const hits: Hit[] = [];
	if (!query) return hits;
	let from = 0;
	for (;;) {
		const at = words.text.indexOf(query, from);
		if (at < 0) break;
		let first = words.owner[at];
		let last = words.owner[at + query.length - 1];
		if (first < 0) first = words.owner[at + 1];
		if (last < 0) last = words.owner[at + query.length - 2];
		if (first >= 0 && last >= first) hits.push({ page, first, last });
		from = at + Math.max(1, query.length);
	}
	return hits;
}

/** Boxes of words first..last joined into one band per line. */
export function bands(boxes: Box[], first: number, last: number): Box[] {
	const out: Box[] = [];
	let band: Box | null = null;
	for (let i = first; i <= last; i++) {
		const box = boxes[i];
		if (!box) continue;
		const sameLine =
			band &&
			Math.abs(box.t + box.h / 2 - (band.t + band.h / 2)) < Math.min(box.h, band.h) / 2 &&
			box.l >= band.l + band.w - box.h;
		if (band && sameLine) {
			const top = Math.min(band.t, box.t);
			const bottom = Math.max(band.t + band.h, box.t + box.h);
			band.w = Math.max(band.l + band.w, box.l + box.w) - band.l;
			band.t = top;
			band.h = bottom - top;
		} else {
			band = { ...box };
			out.push(band);
		}
	}
	return out;
}
