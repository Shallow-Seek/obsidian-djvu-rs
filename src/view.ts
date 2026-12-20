import { FileView, Notice, TFile, WorkspaceLeaf, debounce, setIcon } from "obsidian";
import { openDocument, type WasmDocument, type WasmPage } from "./decoder";
import { buildTextLayer, wordBoxes, type Box, type Zone } from "./textlayer";
import { readOutline } from "./outline";
import { Sidebar, type SidebarTab } from "./sidebar";
import { bands, findInPage, foldQuery, indexPage, type Hit, type PageWords } from "./search";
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
	/** Search matches. */
	hits: HTMLElement;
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
	/** A page asked for (by a link) before the file finished loading. */
	private pendingPage = 0;

	private searchEl!: HTMLElement;
	private searchInput!: HTMLInputElement;
	private searchCount!: HTMLElement;
	/** Each page's words for searching, read on first search. */
	private words: (PageWords | undefined)[] = [];
	private hits: Hit[] = [];
	/** Indices into `hits` of each page's matches. */
	private hitsByPage = new Map<number, number[]>();
	private currentHit = -1;
	private searchedQuery = "";
	private searchDone = true;
	private searchToken = 0;
	private searchTimer = 0;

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
		this.addAction("search", "Search in file", () => this.openSearch());
		this.buildSidebarButton();
		this.buildPageBox();
		this.buildSearch();

		this.registerDomEvent(this.scroller, "scroll", () => this.onScroll());
		this.registerDomEvent(document, "selectionchange", () => this.paintSoon());
		this.registerDomEvent(this.scroller, "mouseup", () => this.snapToWords());
		this.registerDomEvent(this.contentEl, "keydown", (event: KeyboardEvent) => this.onKey(event));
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
		window.clearTimeout(this.searchTimer);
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
		if (this.pendingPage) this.scrollToPage(this.pendingPage);
		this.pendingPage = 0;
		this.updateCurrentPage();
	}

	async onUnloadFile(file: TFile): Promise<void> {
		this.savePosition(file.path);
		this.release();
	}

	/**
	 * A page to show, from a link: { page: N } (as other plugins pass it) or
	 * { subpath: "#page=N" } (as Obsidian passes [[book.djvu#page=N]]).
	 */
	setEphemeralState(state: unknown): void {
		super.setEphemeralState(state);
		const s = (state ?? {}) as { page?: unknown; subpath?: unknown };
		let page = Number(s.page) || 0;
		if (!page && typeof s.subpath === "string") {
			const m = /(?:^#|[#&])page=(\d+)/.exec(s.subpath);
			if (m) page = Number(m[1]);
		}
		if (!page) return;
		if (this.doc && this.slots.length) this.scrollToPage(page);
		else this.pendingPage = page;
	}

	getEphemeralState(): Record<string, unknown> {
		return { ...super.getEphemeralState(), page: this.currentPage };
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
			const hits = el.createDiv({ cls: "djvu-rs-hits" });
			const marks = el.createDiv({ cls: "djvu-rs-marks" });
			const text = el.createDiv({ cls: "djvu-rs-text" });
			this.slots.push({ el, canvas: null, text, hits, marks, w, h, drawn: 0 });
			this.observer.observe(el);
		}
	}

	private release(): void {
		window.clearTimeout(this.drawTimer);
		this.drawTimer = 0;
		this.observer?.disconnect();
		this.observer = null;
		this.visible.clear();
		this.clearSearch();
		this.words = [];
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
				slot.el.insertBefore(canvas, slot.hits);
				slot.canvas = canvas;
			}
			const json = page.text_zones_json(dpi);
			const zones: Zone[] = json ? JSON.parse(json) : [];
			buildTextLayer(slot.text, zones, (slot.w * this.zoom) / width, slot.w * this.zoom);
			slot.drawn = this.zoom;
			this.paintHits(index);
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
				slot.hits.empty();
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

	// ---------- search ----------

	/** The search box, floating at the top right of the pages. */
	private buildSearch(): void {
		this.searchEl = this.contentEl.createDiv({ cls: "djvu-rs-search djvu-rs-hidden" });
		this.searchInput = this.searchEl.createEl("input", {
			type: "text",
			cls: "djvu-rs-search-input",
			attr: { placeholder: "Search", "aria-label": "Search in file", spellcheck: "false" },
		});
		this.searchCount = this.searchEl.createSpan({ cls: "djvu-rs-search-count" });
		const button = (icon: string, label: string, action: () => void) => {
			const b = this.searchEl.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
			setIcon(b, icon);
			this.registerDomEvent(b, "click", action);
		};
		button("chevron-up", "Previous match (Shift+Enter)", () => this.stepHit(-1));
		button("chevron-down", "Next match (Enter)", () => this.stepHit(1));
		button("x", "Close (Esc)", () => this.closeSearch());
		this.registerDomEvent(this.searchInput, "input", () => {
			window.clearTimeout(this.searchTimer);
			this.searchTimer = window.setTimeout(() => this.runSearch(), 200);
		});
		this.registerDomEvent(this.searchInput, "keydown", (event: KeyboardEvent) => {
			if (event.key === "Enter") {
				event.preventDefault();
				if (foldQuery(this.searchInput.value) !== this.searchedQuery) this.runSearch();
				else this.stepHit(event.shiftKey ? -1 : 1);
			} else if (event.key === "Escape") {
				event.preventDefault();
				this.closeSearch();
			}
		});
	}

	/** Ctrl/Cmd+F or / opens the search box; n and N step through matches. */
	private onKey(event: KeyboardEvent): void {
		const mod = event.ctrlKey || event.metaKey;
		if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
			event.preventDefault();
			event.stopPropagation();
			this.openSearch();
			return;
		}
		if (event.target !== this.scroller || mod || event.altKey) return;
		if (event.key === "/") {
			event.preventDefault();
			this.openSearch();
		} else if ((event.key === "n" || event.key === "N") && this.hits.length) {
			event.preventDefault();
			this.stepHit(event.key === "n" ? 1 : -1);
		}
	}

	openSearch(): void {
		if (!this.doc) return;
		this.searchEl.removeClass("djvu-rs-hidden");
		this.searchInput.focus();
		this.searchInput.select();
		if (foldQuery(this.searchInput.value) !== this.searchedQuery) this.runSearch();
	}

	/** Hide the box and its highlights; the query stays for next time. */
	private closeSearch(): void {
		this.searchEl.addClass("djvu-rs-hidden");
		this.clearSearch();
		this.scroller.focus({ preventScroll: true });
	}

	private clearSearch(): void {
		window.clearTimeout(this.searchTimer);
		this.searchToken++;
		this.searchedQuery = "";
		this.searchDone = true;
		this.hits = [];
		this.hitsByPage.clear();
		this.currentHit = -1;
		for (const slot of this.slots) if (slot.hits.firstChild) slot.hits.empty();
		this.searchEl?.removeClass("is-empty");
		this.searchCount?.setText("");
	}

	/**
	 * Find the query on every page, a slice at a time so typing stays smooth
	 * on long books, and go to the first match from the current page on.
	 */
	private runSearch(): void {
		const query = foldQuery(this.searchInput.value);
		this.clearSearch();
		this.searchedQuery = query;
		if (!query || !this.doc) return;
		this.searchDone = false;
		const token = this.searchToken;
		const start = this.currentPage - 1;
		const count = this.slots.length;
		let page = 0;
		const step = () => {
			if (token !== this.searchToken || !this.doc) return;
			const until = performance.now() + 12;
			const found: number[] = [];
			while (page < count && performance.now() < until) {
				const words = this.pageWords(page);
				const hits = words ? findInPage(words, page, query) : [];
				if (hits.length) {
					this.hitsByPage.set(page, hits.map((_, k) => this.hits.length + k));
					this.hits.push(...hits);
					found.push(page);
				}
				page++;
			}
			this.searchDone = page >= count;
			if (this.currentHit < 0) {
				const next = this.hits.findIndex((hit) => hit.page >= start);
				if (next >= 0) this.selectHit(next);
				else if (this.searchDone && this.hits.length) this.selectHit(0);
			}
			for (const p of found) this.paintHits(p);
			this.showCount();
			if (!this.searchDone) window.setTimeout(step, 0);
		};
		step();
	}

	/** A page's words for searching, read from its text layer once. */
	private pageWords(index: number): PageWords | undefined {
		let words = this.words[index];
		if (words || !this.doc) return words;
		let temp: WasmPage | null = null;
		try {
			const page = this.pages[index] ?? (temp = this.doc.page(index));
			const dpi = page.dpi() || 300;
			const json = page.text_zones_json(dpi);
			const zones: Zone[] = json ? JSON.parse(json) : [];
			words = indexPage(zones, page.width_at(dpi) || 1, page.height_at(dpi) || 1);
		} catch (error) {
			console.error(`djvu-rs: text of page ${index + 1}`, error);
			words = indexPage([], 1, 1);
		} finally {
			temp?.free();
		}
		this.words[index] = words;
		return words;
	}

	private showCount(): void {
		const total = this.hits.length;
		const none = this.searchDone && total === 0 && this.searchedQuery !== "";
		this.searchEl.toggleClass("is-empty", none);
		if (!this.searchedQuery) this.searchCount.setText("");
		else if (none) this.searchCount.setText("No results");
		else this.searchCount.setText(`${this.currentHit + 1} of ${total}${this.searchDone ? "" : "…"}`);
	}

	private stepHit(direction: number): void {
		if (foldQuery(this.searchInput.value) !== this.searchedQuery) {
			this.runSearch();
			return;
		}
		const total = this.hits.length;
		if (!total) return;
		const next = this.currentHit < 0 ? 0 : (this.currentHit + direction + total) % total;
		this.selectHit(next);
	}

	private selectHit(index: number): void {
		const previous = this.hits[this.currentHit];
		this.currentHit = index;
		const hit = this.hits[index];
		if (previous && previous.page !== hit.page) this.paintHits(previous.page);
		this.paintHits(hit.page);
		this.revealHit(hit);
		this.showCount();
	}

	/** Scroll a match into view, a third of the way down, unless it is already in view. */
	private revealHit(hit: Hit): void {
		const words = this.words[hit.page];
		const slot = this.slots[hit.page];
		if (!words || !slot) return;
		const box = bands(words.boxes, hit.first, hit.last)[0];
		if (!box) return;
		const sx = (slot.w * this.zoom) / words.width;
		const sy = (slot.h * this.zoom) / words.height;
		const top = slot.el.offsetTop + box.t * sy;
		const bottom = top + box.h * sy;
		const left = slot.el.offsetLeft + box.l * sx;
		const right = left + box.w * sx;
		const s = this.scroller;
		if (top < s.scrollTop || bottom > s.scrollTop + s.clientHeight) {
			s.scrollTop = top - s.clientHeight / 3;
		}
		if (left < s.scrollLeft || right > s.scrollLeft + s.clientWidth) {
			s.scrollLeft = left - s.clientWidth / 3;
		}
		this.updateCurrentPage();
	}

	/**
	 * Highlight a drawn page's matches on their words' boxes, placed in
	 * percent of the page so zooming needs no repaint.
	 */
	private paintHits(index: number): void {
		const slot = this.slots[index];
		if (!slot) return;
		if (slot.hits.firstChild) slot.hits.empty();
		const list = this.hitsByPage.get(index);
		const words = this.words[index];
		if (!list || !words || !slot.canvas) return;
		for (const i of list) {
			const hit = this.hits[i];
			for (const b of bands(words.boxes, hit.first, hit.last)) {
				const mark = slot.hits.createDiv({ cls: i === this.currentHit ? "djvu-rs-hit is-current" : "djvu-rs-hit" });
				mark.style.left = `${(100 * b.l) / words.width}%`;
				mark.style.top = `${(100 * b.t) / words.height}%`;
				mark.style.width = `${(100 * b.w) / words.width}%`;
				mark.style.height = `${(100 * b.h) / words.height}%`;
			}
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
