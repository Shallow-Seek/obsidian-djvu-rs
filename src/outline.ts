// The table of contents of a multi-page DjVu file: the NAVM chunk's
// bookmarks, with targets resolved to pages through the DIRM directory.
// Follows djvu-rs 0.46.0 and Thinread's mapping of bookmark URLs to pages.

import { bzzDecode } from "./bzz";

export interface OutlineEntry {
	title: string;
	/** 0-based page. */
	page: number;
	depth: number;
}

interface Bookmark {
	title: string;
	url: string;
	children: Bookmark[];
}

const MAX_DEPTH = 256;

/** Top-level chunks of a FORM:DJVM file, by id. */
export function djvmChunks(bytes: Uint8Array): Map<string, Uint8Array> {
	const chunks = new Map<string, Uint8Array>();
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const id = (at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
	let pos = id(0) === "AT&T" ? 4 : 0;
	if (bytes.length < pos + 12 || id(pos) !== "FORM" || id(pos + 8) !== "DJVM") return chunks;
	const end = Math.min(bytes.length, pos + 8 + view.getUint32(pos + 4));
	pos += 12;
	while (pos + 8 <= end) {
		const name = id(pos);
		const size = view.getUint32(pos + 4);
		const start = pos + 8;
		if (start + size > end) break;
		if (!chunks.has(name) && name !== "FORM") chunks.set(name, bytes.subarray(start, start + size));
		pos = start + size + (size & 1);
	}
	return chunks;
}

/** Ids of the page components, in page order. */
export function pageIds(dirm: Uint8Array | undefined): string[] {
	if (!dirm || dirm.length < 3) return [];
	const n = (dirm[1] << 8) | dirm[2];
	const bundled = (dirm[0] & 0x80) !== 0;
	const meta = bzzDecode(dirm.subarray(3 + (bundled ? n * 4 : 0)));
	const flagsStart = n * 3;
	if (flagsStart + n > meta.length) return [];
	const decoder = new TextDecoder();
	let pos = flagsStart + n;
	const readString = () => {
		const nul = meta.indexOf(0, pos);
		if (nul < 0) return "";
		const text = decoder.decode(meta.subarray(pos, nul));
		pos = nul + 1;
		return text;
	};
	const ids: string[] = [];
	for (let i = 0; i < n; i++) {
		const flag = meta[flagsStart + i];
		const id = readString();
		if (flag & 0x80) readString();
		if (flag & 0x40) readString();
		if ((flag & 0x3f) === 1) ids.push(id);
	}
	return ids;
}

function bookmarks(navm: Uint8Array | undefined): Bookmark[] {
	if (!navm) return [];
	const data = bzzDecode(navm);
	if (data.length < 2) return [];
	const total = (data[0] << 8) | data[1];
	// Titles are nominally UTF-8; old Windows tools wrote CP1252.
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	const cp1252 = new TextDecoder("windows-1252");
	let pos = 2;
	let count = 0;
	const text = () => {
		if (pos + 3 > data.length) throw new Error("NAVM truncated");
		const len = (data[pos] << 16) | (data[pos + 1] << 8) | data[pos + 2];
		pos += 3;
		const bytes = data.subarray(pos, pos + len);
		if (bytes.length < len) throw new Error("NAVM truncated");
		pos += len;
		try {
			return utf8.decode(bytes);
		} catch {
			return cp1252.decode(bytes);
		}
	};
	const entry = (depth: number): Bookmark => {
		if (depth > MAX_DEPTH || pos >= data.length) throw new Error("NAVM malformed");
		const children = data[pos++];
		const title = text();
		const url = text();
		count++;
		const kids: Bookmark[] = [];
		for (let i = 0; i < children; i++) kids.push(entry(depth + 1));
		return { title, url, children: kids };
	};
	const out: Bookmark[] = [];
	while (count < total) out.push(entry(0));
	return out;
}

/** The page a bookmark URL points at: `#12`, `#page12`, `#page=12` or `#<page id>`. */
function bookmarkPage(url: string, ids: string[], total: number): number | null {
	if (!url.startsWith("#")) return null;
	const fragment = url.slice(1).trim();
	const numbered = fragment.startsWith("page") ? fragment.slice(4).replace(/^[=_]+/, "") : fragment;
	let page: number;
	if (/^\d+$/.test(numbered)) page = Number(numbered) - 1;
	else page = ids.indexOf(fragment);
	return page >= 0 && page < total ? page : null;
}

/** The outline as a flat list; a heading with no target opens its first child's page. */
export function readOutline(bytes: Uint8Array, pageCount: number): OutlineEntry[] {
	const chunks = djvmChunks(bytes);
	const navm = chunks.get("NAVM");
	if (!navm) return [];
	const ids = pageIds(chunks.get("DIRM"));
	const out: OutlineEntry[] = [];
	const firstPage = (b: Bookmark): number | null => {
		const own = bookmarkPage(b.url, ids, pageCount);
		if (own !== null) return own;
		for (const c of b.children) {
			const p = firstPage(c);
			if (p !== null) return p;
		}
		return null;
	};
	const flatten = (list: Bookmark[], depth: number) => {
		for (const b of list) {
			const page = firstPage(b);
			if (page !== null) out.push({ title: b.title.replace(/[\s\0�]+$/, ""), page, depth });
			flatten(b.children, depth + 1);
		}
	};
	flatten(bookmarks(navm), 0);
	return out;
}
