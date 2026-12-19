// The page's hidden OCR text, laid over the page image so that selecting it
// highlights the words on the scan. Each word is one transparent span placed
// on its box from the text layer: the font is sized so its line box is exactly
// the box's height, and stretched horizontally to the box's width. No guess
// about the scanned typeface is involved, so nothing drifts.

export interface Zone {
	t: string;
	x: number;
	y: number;
	w: number;
	h: number;
}

const FONT_FAMILY = "sans-serif";

/** A word's box in CSS pixels of its page. */
export interface Box {
	l: number;
	t: number;
	w: number;
	h: number;
}

/**
 * The OCR box of each word span. Highlights are drawn from these, not from
 * the browser's painting of the stand-in text, so they cover exactly what the
 * file says the word covers.
 */
export const wordBoxes = new WeakMap<Element, Box>();

let measureCtx: CanvasRenderingContext2D | null = null;
let fontRatio = 0;

function ctx(): CanvasRenderingContext2D {
	if (!measureCtx) {
		measureCtx = document.createElement("canvas").getContext("2d");
		if (!measureCtx) throw new Error("No 2D canvas");
	}
	return measureCtx;
}

/** Line box height of the font as a multiple of its size. */
function lineRatio(): number {
	if (!fontRatio) {
		const c = ctx();
		c.font = `100px ${FONT_FAMILY}`;
		const m = c.measureText("Hg");
		const r = (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent) / 100;
		fontRatio = r > 0.5 && r < 2 ? r : 1.15;
	}
	return fontRatio;
}

/**
 * Zones as words. Files whose OCR stored whole lines get each line split at
 * its spaces, sharing the line's width by character count.
 */
export function splitWords(zones: Zone[]): Zone[] {
	const out: Zone[] = [];
	for (const z of zones) {
		const text = z.t.trim();
		if (!text) continue;
		if (!/\s/.test(text)) {
			out.push({ ...z, t: text });
			continue;
		}
		const chars = [...text];
		const perChar = z.w / chars.length;
		let start = 0;
		for (let i = 0; i <= chars.length; i++) {
			if (i === chars.length || /\s/.test(chars[i])) {
				if (i > start) {
					out.push({
						t: chars.slice(start, i).join(""),
						x: z.x + start * perChar,
						y: z.y,
						w: (i - start) * perChar,
						h: z.h,
					});
				}
				start = i + 1;
			}
		}
	}
	return out;
}

/** True when b starts a new line after a. */
export function newLine(a: Zone, b: Zone): boolean {
	const ca = a.y + a.h / 2;
	const cb = b.y + b.h / 2;
	return Math.abs(cb - ca) > Math.min(a.h, b.h) / 2 || b.x < a.x;
}

/**
 * Fill `layer` with spans for `zones`, whose coordinates are multiplied by
 * `scale` to reach CSS pixels of the page element, `pageWidth` CSS pixels wide.
 */
export function buildTextLayer(layer: HTMLElement, zones: Zone[], scale: number, pageWidth: number): void {
	layer.empty();
	const words = splitWords(zones);
	const ratio = lineRatio();
	const c = ctx();
	const frag = document.createDocumentFragment();
	let lastSize = 0;
	for (let i = 0; i < words.length; i++) {
		const z = words[i];
		const left = z.x * scale;
		const top = z.y * scale;
		const width = z.w * scale;
		const height = z.h * scale;
		if (width <= 0 || height <= 0) continue;
		const size = height / ratio;
		if (size !== lastSize) {
			c.font = `${size}px ${FONT_FAMILY}`;
			lastSize = size;
		}
		const measured = c.measureText(z.t).width;
		const next = words[i + 1];
		const lineEnds = !next || newLine(z, next);
		const span = document.createElement("span");
		// The space rides inside the span so copied text keeps it; it is
		// stretched with the word and falls in the gap after it.
		span.textContent = lineEnds ? z.t : z.t + " ";
		span.style.left = `${left}px`;
		span.style.top = `${top}px`;
		span.style.fontSize = `${size}px`;
		span.style.lineHeight = `${height}px`;
		if (measured > 0) span.style.transform = `scaleX(${width / measured})`;
		wordBoxes.set(span, { l: left, t: top, w: width, h: height });
		frag.appendChild(span);
		if (lineEnds && next) {
			// The line break is a newline in its own span reaching from the end
			// of the line to the page edge, not a <br>: a <br> sits in the
			// layer's normal flow at its top left, and Chromium sends a drag
			// that ends after a line's last letter, or in the margin, to it.
			const eol = document.createElement("span");
			eol.className = "djvu-rs-eol";
			eol.textContent = "\n";
			eol.style.left = `${left + width}px`;
			eol.style.top = `${top}px`;
			eol.style.width = `${Math.max(0, pageWidth - left - width)}px`;
			eol.style.fontSize = `${size}px`;
			eol.style.lineHeight = `${height}px`;
			frag.appendChild(eol);
		}
	}
	layer.appendChild(frag);
}
