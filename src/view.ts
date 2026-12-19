import { FileView, Notice, TFile, WorkspaceLeaf, debounce, setIcon } from "obsidian";
import { openDocument, type WasmDocument, type WasmPage } from "./decoder";
import { buildTextLayer, wordBoxes, type Box, type Zone } from "./textlayer";
import { readOutline } from "./outline";
import { Sidebar, type SidebarTab } from "./sidebar";
import type DjvuPlugin from "./main";

export const VIEW_TYPE = "djvu-rs-view";

const PAGE_GAP = 12; // CSS px between pages
const SIDE_PAD = 16; // CSS px left and right of the widest page in fit-width
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const MAX_RENDER_PIXELS = 24e6; // a bigger page is drawn at lower resolution
const KEEP_RENDERED = 4; // pages kept drawn on each side of the visible ones

interface PageSlot {
	el: HTMLElement;
	canvas: HTMLCanvasElement | null;
	text: HTMLElement;
	/** Selection highlights, drawn from the words' boxes. */
	marks: HTMLElement;
	/** Page size in points (1/72 in). */
	w: number;
	h: number;
	/** Zoom the page was last drawn at; 0 when not drawn. */
	drawn: number;
}

/**
 * The resolution to decode a page at for `target` dpi on screen. djvu-rs draws
 * the image geometrically exact only at a whole fraction or multiple of the
 * page's own resolution; at others it comes out stretched by up to a few
 * percent while the text boxes do not, which shows as highlights drifting off
 * the words. So take the smallest such resolution at or above the target and
 * let the canvas scale it, staying under MAX_RENDER_PIXELS (`points` is the
 * page's area in points).
 */
export function renderDpi(native: number, target: number, points: number): number {
	const fits = (dpi: number) => points * (dpi / 72) ** 2 <= MAX_RENDER_PIXELS;
	const steps: number[] = [];
	for (let k = 2; k <= 64; k++) if (native % k === 0) steps.push(native / k);
	steps.reverse(); // ascending
	for (let k = 1; k <= 8; k++) steps.push(native * k);
	const usable = steps.filter(fits);
	if (!usable.length) return steps[0] ?? native;
	return usable.find((dpi) => dpi >= target) ?? usable[usable.length - 1];
}

export interface SavedPosition {
	page: number;
	/** Fraction of the page above the top of the view. */
	within: number;
	/** null for fit width. */
	zoom: number | null;
}

export class DjvuView extends FileView {
	plugin: DjvuPlugin;
	doc: WasmDocument | null = null;
	/** The 1-based page at the top of the view (read by other plugins). */
	currentPage = 1;
	/** Text access in the shape other plugins expect from a DjVu view. */
	engine = {
		getPageText: async (page: number): Promise<string> => this.pageText(page),
	};

	private pages: WasmPage[] = [];
	private slots: PageSlot[] = [];
	private scroller!: HTMLElement;
	private pagesEl!: HTMLElement;
	private pageBox!: HTMLElement;
	private pageInput!: HTMLInputElement;
	private pageTotal!: HTMLElement;
	private sidebar!: Sidebar;
	private sidebarButton: HTMLElement | null = null;
	private zoom = 1;
	private fitWidth = true;
	private visible = new Set<number>();
	private observer: IntersectionObserver | null = null;
	private resizeObserver: ResizeObserver | null = null;
	private drawTimer = 0;
	private loadToken = 0;

	constructor(leaf: WorkspaceLeaf, plugin: DjvuPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.allowNoFile = false;
	}

	getViewType(): string {
		return VIEW_TYPE;
	}

	getDisplayText(): string {
		return this.file ? this.file.basename : "DjVu";
	}

	getIcon(): string {
		return "book-open";
	}

	canAcceptExtension(extension: string): boolean {
		return extension === "djvu" || extension === "djv";
	}

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("djvu-rs-view");
		this.sidebar = new Sidebar(
			this.contentEl,
			{
				goTo: (page) => this.scrollToPage(page + 1),
				drawThumbnail: (page, width) => this.drawThumbnail(page, width),
				pageSize: (page) => this.slots[page] ?? { w: 612, h: 792 },
				tabChanged: (tab) => this.plugin.saveSidebar({ tab }),
			},
			this.plugin.settings.sidebarTab,
		);
		this.scroller = this.contentEl.createDiv({ cls: "djvu-rs-scroller" });
		this.scroller.tabIndex = 0;
		this.pagesEl = this.scroller.createDiv({ cls: "djvu-rs-pages" });
		this.setSidebarOpen(this.plugin.settings.sidebarOpen);

		// Obsidian adds each action to the left of the ones before it.
		this.addAction("maximize", "Fit width", () => this.setFitWidth());
		this.addAction("zoom-in", "Zoom in", () => this.zoomBy(1.2));
		this.addAction("zoom-out", "Zoom out", () => this.zoomBy(1 / 1.2));
		this.buildSidebarButton();
		this.buildPageBox();

		this.registerDomEvent(this.scroller, "scroll", () => this.onScroll());
		this.registerDomEvent(document, "selectionchange", () => this.paintSoon());
		this.registerDomEvent(this.scroller, "mouseup", () => this.snapToWords());
		this.registerDomEvent(
			this.scroller,
			"wheel",
			(event: WheelEvent) => {
				if (!event.ctrlKey && !event.metaKey) return;
				event.preventDefault();
				this.zoomBy(Math.exp(-event.deltaY * 0.002), event);
			},
			{ passive: false },
		);
		this.resizeObserver = new ResizeObserver(() => {
			if (this.fitWidth && this.slots.length) this.applyZoom(this.fitZoom());
		});
		this.resizeObserver.observe(this.scroller);
		this.applyInvert();
	}

	async onClose(): Promise<void> {
		if (this.paintFrame) window.cancelAnimationFrame(this.paintFrame);
		this.paintFrame = 0;
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
		this.release();
	}

	async onLoadFile(file: TFile): Promise<void> {
		const token = ++this.loadToken;
		this.release();
		this.pagesEl.createDiv({ cls: "djvu-rs-loading", text: "Loading…" });
		let doc: WasmDocument;
		let bytes: ArrayBuffer;
		try {
			bytes = await this.app.vault.readBinary(file);
			doc = await openDocument(bytes);
		} catch (error) {
			if (token !== this.loadToken) return;
			this.pagesEl.empty();
			this.pagesEl.createDiv({ cls: "djvu-rs-error", text: `Cannot open ${file.name}: ${error}` });
			return;
		}
		if (token !== this.loadToken) {
			doc.free();
			return;
		}
		this.doc = doc;
		this.buildSlots();
		let outline: ReturnType<typeof readOutline> = [];
		try {
			outline = readOutline(new Uint8Array(bytes), this.slots.length);
		} catch (error) {
			console.error("djvu-rs: table of contents", error);
		}
		this.sidebar.load(outline, this.slots.length);
		this.pageTotal.setText(`of ${this.slots.length}`);
		this.pageBox.toggleClass("djvu-rs-hidden", false);
		const saved = this.plugin.positionFor(file.path);
		this.fitWidth = !saved || saved.zoom === null;
		this.applyZoom(this.fitWidth || !saved?.zoom ? this.fitZoom() : saved.zoom);
		if (saved) this.scrollToPage(saved.page, saved.within);
		this.updateCurrentPage();
	}

	async onUnloadFile(file: TFile): Promise<void> {
		this.savePosition(file.path);
		this.release();
	}

	/** Called by the plugin when the invert setting or theme changes. */
	applyInvert(): void {
		this.contentEl.toggleClass("djvu-rs-invert", this.plugin.settings.invertInDarkTheme);
	}

	// ---------- pages ----------

	private page(index: number): WasmPage {
		let page = this.pages[index];
		if (!page) {
			page = this.doc!.page(index);
			this.pages[index] = page;
		}
		return page;
	}

	private buildSlots(): void {
		const doc = this.doc!;
		const count = doc.page_count();
		this.pagesEl.empty();
		this.slots = [];
		this.observer?.disconnect();
		this.observer = new IntersectionObserver((entries) => this.onIntersect(entries), {
			root: this.scroller,
			rootMargin: "50% 0px",
		});
		for (let i = 0; i < count; i++) {
			let w = 612;
			let h = 792;
			try {
				const page = doc.page(i);
				w = page.width_at(72) || w;
				h = page.height_at(72) || h;
				// Only the size is needed now; pages are opened again when drawn.
				page.free();
			} catch (error) {
				console.error(`djvu-rs: page ${i + 1}`, error);
			}
			const el = this.pagesEl.createDiv({ cls: "djvu-rs-page" });
			el.dataset.page = String(i);
			el.style.marginBottom = `${PAGE_GAP}px`;
			const marks = el.createDiv({ cls: "djvu-rs-marks" });
			const text = el.createDiv({ cls: "djvu-rs-text" });
			this.slots.push({ el, canvas: null, text, marks, w, h, drawn: 0 });
			this.observer.observe(el);
		}
	}

	private release(): void {
		window.clearTimeout(this.drawTimer);
		this.drawTimer = 0;
		this.observer?.disconnect();
		this.observer = null;
		this.visible.clear();
		for (const page of this.pages) page?.free();
		this.pages = [];
		this.slots = [];
		this.doc?.free();
		this.doc = null;
		this.pagesEl?.empty();
		this.sidebar?.clear();
		this.pageBox?.toggleClass("djvu-rs-hidden", true);
	}

	private pageText(page: number): string {
		if (!this.doc || page < 1 || page > this.slots.length) return "";
		try {
			return this.page(page - 1).text() ?? "";
		} catch (error) {
			console.error("djvu-rs: text", error);
			return "";
		}
	}

	// ---------- zoom ----------

	private fitZoom(): number {
		const widest = Math.max(...this.slots.map((s) => s.w), 1);
		const avail = Math.max(this.scroller.clientWidth - 2 * SIDE_PAD, 100);
		return avail / widest;
	}

	private setFitWidth(): void {
		this.fitWidth = true;
		this.applyZoom(this.fitZoom());
	}

	private zoomBy(factor: number, anchor?: MouseEvent): void {
		if (!this.slots.length) return;
		this.fitWidth = false;
		this.applyZoom(this.zoom * factor, anchor);
	}

	/** Resize every page for `zoom`, keeping the point under `anchor` (or the top) still. */
	private applyZoom(zoom: number, anchor?: MouseEvent): void {
		zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
		const rect = this.scroller.getBoundingClientRect();
		const ax = anchor ? anchor.clientX - rect.left : 0;
		const ay = anchor ? anchor.clientY - rect.top : 0;
		const ratio = zoom / this.zoom;
		const x = (this.scroller.scrollLeft + ax) * ratio - ax;
		// Vertical gaps do not scale, so keep the page under the anchor instead.
		const keep = this.pageAt(this.scroller.scrollTop + ay);
		this.zoom = zoom;
		for (const slot of this.slots) {
			slot.el.style.width = `${slot.w * zoom}px`;
			slot.el.style.height = `${slot.h * zoom}px`;
		}
		if (keep) {
			const el = this.slots[keep.index].el;
			this.scroller.scrollTop = el.offsetTop + keep.within * el.offsetHeight - ay;
		}
		this.scroller.scrollLeft = x;
		this.scheduleDraw();
	}

	// ---------- scrolling ----------

	/** The page at a scroll offset, and how far down it the offset falls. */
	private pageAt(y: number): { index: number; within: number } | null {
		const slots = this.slots;
		if (!slots.length) return null;
		let lo = 0;
		let hi = slots.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (slots[mid].el.offsetTop <= y) lo = mid;
			else hi = mid - 1;
		}
		const el = slots[lo].el;
		const within = Math.min(1, Math.max(0, (y - el.offsetTop) / Math.max(el.offsetHeight, 1)));
		return { index: lo, within };
	}

	private scrollToPage(page: number, within = 0): void {
		const slot = this.slots[Math.min(this.slots.length, Math.max(1, page)) - 1];
		if (!slot) return;
		this.scroller.scrollTop = slot.el.offsetTop + within * slot.el.offsetHeight;
		this.updateCurrentPage();
	}

	private onScroll(): void {
		this.updateCurrentPage();
		this.saveSoon();
	}

	private updateCurrentPage(): void {
		const at = this.pageAt(this.scroller.scrollTop + this.scroller.clientHeight / 3);
		if (!at) return;
		this.currentPage = at.index + 1;
		if (this.pageInput.ownerDocument.activeElement !== this.pageInput) {
			this.pageInput.value = String(this.currentPage);
		}
		this.sidebar.markCurrent(at.index);
	}

	private saveSoon = debounce(() => {
		if (this.file) this.savePosition(this.file.path);
	}, 800, true);

	private savePosition(path: string): void {
		const at = this.pageAt(this.scroller.scrollTop);
		if (!at) return;
		this.plugin.savePosition(path, {
			page: at.index + 1,
			within: at.within,
			zoom: this.fitWidth ? null : this.zoom,
		});
	}

	// ---------- drawing ----------

	private onIntersect(entries: IntersectionObserverEntry[]): void {
		for (const entry of entries) {
			const index = Number((entry.target as HTMLElement).dataset.page);
			if (entry.isIntersecting) this.visible.add(index);
			else this.visible.delete(index);
		}
		this.scheduleDraw();
	}

	private scheduleDraw(): void {
		if (this.drawTimer) return;
		this.drawTimer = window.setTimeout(() => {
			this.drawTimer = 0;
			this.drawNext();
		}, 16);
	}

	/** Draw one stale visible page, nearest the current page first, then yield. */
	private drawNext(): void {
		if (!this.doc) return;
		const current = this.currentPage - 1;
		const stale = [...this.visible]
			.filter((i) => this.slots[i] && this.slots[i].drawn !== this.zoom)
			.sort((a, b) => Math.abs(a - current) - Math.abs(b - current));
		if (stale.length) {
			this.draw(stale[0]);
			if (stale.length > 1) this.scheduleDraw();
		}
		this.dropFarPages();
	}

	private draw(index: number): void {
		const slot = this.slots[index];
		const page = this.page(index);
		const ratio = window.devicePixelRatio || 1;
		const dpi = renderDpi(page.dpi() || 300, 72 * this.zoom * ratio, slot.w * slot.h);
		try {
			const width = page.width_at(dpi);
			const height = page.height_at(dpi);
			const pixels = page.render(dpi);
			if (pixels.length !== width * height * 4) throw new Error("unexpected raster size");
			const canvas = slot.canvas ?? createEl("canvas", { cls: "djvu-rs-canvas" });
			canvas.width = width;
			canvas.height = height;
			canvas.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
			if (!slot.canvas) {
				slot.el.insertBefore(canvas, slot.marks);
				slot.canvas = canvas;
			}
			const json = page.text_zones_json(dpi);
			const zones: Zone[] = json ? JSON.parse(json) : [];
			buildTextLayer(slot.text, zones, (slot.w * this.zoom) / width, slot.w * this.zoom);
			slot.drawn = this.zoom;
			this.paintSoon();
		} catch (error) {
			console.error(`djvu-rs: page ${index + 1}`, error);
			slot.drawn = this.zoom;
			slot.text.empty();
			const msg = slot.text.createDiv({ cls: "djvu-rs-error" });
			setIcon(msg.createSpan(), "alert-triangle");
			msg.createSpan({ text: ` Page ${index + 1} could not be drawn: ${error}` });
		}
	}

	/** Free the rasters of pages far from the visible ones. */
	private dropFarPages(): void {
		if (!this.visible.size) return;
		const lo = Math.min(...this.visible) - KEEP_RENDERED;
		const hi = Math.max(...this.visible) + KEEP_RENDERED;
		this.slots.forEach((slot, i) => {
			if ((i < lo || i > hi) && slot.canvas) {
				slot.canvas.remove();
				slot.canvas = null;
				slot.text.empty();
				slot.marks.empty();
				slot.drawn = 0;
				if (this.pages[i]) {
					this.pages[i].free();
					delete this.pages[i];
				}
			}
		});
	}

	// ---------- title bar and sidebar ----------

	/**
	 * The sidebar button, at the far left of the title bar before the back and
	 * forward arrows, on the side the sidebar opens.
	 */
	private buildSidebarButton(): void {
		const left = this.containerEl.querySelector(".view-header-left");
		if (!left) {
			this.addAction("sidebar-left", "Contents and thumbnails", () => this.toggleSidebar());
			return;
		}
		const button = createEl("button", {
			cls: "clickable-icon view-action djvu-rs-sidebar-button",
			attr: { "aria-label": "Contents and thumbnails" },
		});
		setIcon(button, "sidebar-left");
		this.sidebarButton = button;
		button.toggleClass("is-active", this.contentEl.hasClass("djvu-rs-with-sidebar"));
		left.insertBefore(button, left.querySelector(".view-header-nav-buttons"));
		this.registerDomEvent(button, "click", () => this.toggleSidebar());
		this.register(() => button.remove());
	}

	/** The page number box, in the title bar left of the buttons. */
	private buildPageBox(): void {
		const actions = this.containerEl.querySelector(".view-actions") ?? this.contentEl;
		this.pageBox = createDiv({ cls: "djvu-rs-page-box djvu-rs-hidden" });
		actions.prepend(this.pageBox);
		this.pageInput = this.pageBox.createEl("input", { type: "text", cls: "djvu-rs-page-input" });
		this.pageInput.setAttribute("aria-label", "Page");
		this.pageInput.inputMode = "numeric";
		this.pageTotal = this.pageBox.createSpan({ cls: "djvu-rs-page-total" });
		this.registerDomEvent(this.pageInput, "focus", () => this.pageInput.select());
		this.registerDomEvent(this.pageInput, "keydown", (event: KeyboardEvent) => {
			if (event.key === "Enter") {
				event.preventDefault();
				const page = Number(this.pageInput.value.trim());
				if (Number.isInteger(page) && page >= 1 && page <= this.slots.length) this.scrollToPage(page);
				this.pageInput.blur();
			} else if (event.key === "Escape") {
				this.pageInput.blur();
			}
		});
		this.registerDomEvent(this.pageInput, "blur", () => {
			this.pageInput.value = String(this.currentPage);
			this.scroller.focus({ preventScroll: true });
		});
	}

	toggleSidebar(): void {
		const open = !this.contentEl.hasClass("djvu-rs-with-sidebar");
		this.setSidebarOpen(open);
		this.plugin.saveSidebar({ open });
	}

	private setSidebarOpen(open: boolean): void {
		this.contentEl.toggleClass("djvu-rs-with-sidebar", open);
		this.sidebarButton?.toggleClass("is-active", open);
		if (open) this.sidebar.markCurrent(this.currentPage - 1, true);
	}

	/** A page drawn small, at an exact scale of its resolution (see renderDpi). */
	private drawThumbnail(index: number, width: number): HTMLCanvasElement | null {
		if (!this.doc || !this.slots[index]) return null;
		const slot = this.slots[index];
		let page: WasmPage | null = null;
		try {
			page = this.doc.page(index);
			const ratio = window.devicePixelRatio || 1;
			const dpi = renderDpi(page.dpi() || 300, (72 * width * ratio) / slot.w, slot.w * slot.h);
			const w = page.width_at(dpi);
			const h = page.height_at(dpi);
			const pixels = page.render(dpi);
			if (pixels.length !== w * h * 4) return null;
			const canvas = createEl("canvas", { cls: "djvu-rs-thumb-canvas" });
			canvas.width = w;
			canvas.height = h;
			canvas.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(pixels), w, h), 0, 0);
			return canvas;
		} catch (error) {
			console.error(`djvu-rs: thumbnail ${index + 1}`, error);
			return null;
		} finally {
			page?.free();
		}
	}

	// ---------- selection ----------

	private paintFrame = 0;

	private paintSoon(): void {
		if (this.paintFrame) return;
		this.paintFrame = window.requestAnimationFrame(() => {
			this.paintFrame = 0;
			this.paintSelection();
		});
	}

	/** The selection inside this view, if any. */
	private selectedRange(): Range | null {
		const sel = this.scroller.ownerDocument.getSelection();
		if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
		const range = sel.getRangeAt(0);
		return range.intersectsNode(this.pagesEl) ? range : null;
	}

	/** True when `range` covers at least one letter of the word in `span`. */
	private static coversWord(range: Range, span: Element): boolean {
		if (!range.intersectsNode(span)) return false;
		const node = span.firstChild;
		if (!node) return false;
		const word = (node.textContent ?? "").trimEnd().length;
		if (range.endContainer === node && range.endOffset === 0) return false;
		if (range.startContainer === node && range.startOffset >= word) return false;
		return true;
	}

	/**
	 * Fill the boxes of the selected words, whole words as Thinread does,
	 * joining neighbours on a line into one band.
	 */
	private paintSelection(): void {
		const range = this.selectedRange();
		for (const slot of this.slots) {
			if (slot.marks.firstChild) slot.marks.empty();
			if (!range || !slot.text.firstChild || !range.intersectsNode(slot.text)) continue;
			let band: Box | null = null;
			const bands: Box[] = [];
			for (const span of Array.from(slot.text.children)) {
				const box = wordBoxes.get(span);
				if (!box || !DjvuView.coversWord(range, span)) continue;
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
					bands.push(band);
				}
			}
			for (const b of bands) {
				const mark = slot.marks.createDiv({ cls: "djvu-rs-mark" });
				mark.style.left = `${b.l}px`;
				mark.style.top = `${b.t}px`;
				mark.style.width = `${b.w}px`;
				mark.style.height = `${b.h}px`;
			}
		}
	}

	/** After a drag, widen the selection to whole words so a copy matches the marks. */
	private snapToWords(): void {
		const sel = this.scroller.ownerDocument.getSelection();
		const range = this.selectedRange();
		if (!sel || !range) return;
		const wordOf = (node: Node): Element | null => {
			const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element);
			return el && wordBoxes.has(el) ? el : null;
		};
		const start = wordOf(range.startContainer);
		const end = wordOf(range.endContainer);
		let changed = false;
		const snapped = range.cloneRange();
		if (start?.firstChild && range.startOffset > 0) {
			const len = (start.textContent ?? "").trimEnd().length;
			if (range.startOffset < len) {
				snapped.setStart(start.firstChild, 0);
				changed = true;
			}
		}
		if (end?.firstChild && range.endOffset > 0) {
			const len = (end.textContent ?? "").trimEnd().length;
			if (range.endOffset < len) {
				snapped.setEnd(end.firstChild, len);
				changed = true;
			}
		}
		if (!changed) return;
		const backward =
			sel.anchorNode === range.endContainer && sel.anchorOffset === range.endOffset && !range.collapsed;
		if (backward) sel.setBaseAndExtent(snapped.endContainer, snapped.endOffset, snapped.startContainer, snapped.startOffset);
		else sel.setBaseAndExtent(snapped.startContainer, snapped.startOffset, snapped.endContainer, snapped.endOffset);
	}

	get pageCount(): number {
		return this.slots.length;
	}

	/** Scroll to a 1-based page. */
	goToPage(page: number): void {
		if (page >= 1 && page <= this.slots.length) this.scrollToPage(page);
		else new Notice("No such page");
	}

	zoomIn(): void {
		this.zoomBy(1.2);
	}

	zoomOut(): void {
		this.zoomBy(1 / 1.2);
	}

	fit(): void {
		this.setFitWidth();
	}
}
