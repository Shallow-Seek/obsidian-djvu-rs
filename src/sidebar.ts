import { setIcon } from "obsidian";
import type { OutlineEntry } from "./outline";

export type SidebarTab = "contents" | "thumbnails";

const THUMB_WIDTH = 150; // CSS px

export interface SidebarHost {
	/** Scroll the reader to a 0-based page. */
	goTo(page: number): void;
	/** Draw a 0-based page into a canvas about `width` CSS px wide. */
	drawThumbnail(page: number, width: number): HTMLCanvasElement | null;
	/** Page sizes in points, for the thumbnails' placeholders. */
	pageSize(page: number): { w: number; h: number };
	/** Remember the tab the reader chose. */
	tabChanged(tab: SidebarTab): void;
}

/** The left panel: the file's table of contents, or page thumbnails. */
export class Sidebar {
	readonly el: HTMLElement;
	private tabButtons = new Map<SidebarTab, HTMLElement>();
	private contentsEl: HTMLElement;
	private thumbsEl: HTMLElement;
	private tab: SidebarTab;
	private outline: OutlineEntry[] = [];
	private outlineItems: HTMLElement[] = [];
	private thumbs: { el: HTMLElement; drawn: boolean }[] = [];
	private visibleThumbs = new Set<number>();
	private observer: IntersectionObserver | null = null;
	private drawTimer = 0;
	private current = 0;

	constructor(parent: HTMLElement, private host: SidebarHost, tab: SidebarTab) {
		this.tab = tab;
		this.el = parent.createDiv({ cls: "djvu-rs-sidebar" });
		const tabs = this.el.createDiv({ cls: "djvu-rs-sidebar-tabs" });
		for (const [id, icon, label] of [
			["contents", "list", "Contents"],
			["thumbnails", "layout-grid", "Thumbnails"],
		] as const) {
			const button = tabs.createDiv({ cls: "clickable-icon djvu-rs-sidebar-tab", attr: { "aria-label": label } });
			setIcon(button, icon);
			button.addEventListener("click", () => {
				this.show(id);
				this.host.tabChanged(id);
			});
			this.tabButtons.set(id, button);
		}
		this.contentsEl = this.el.createDiv({ cls: "djvu-rs-contents" });
		this.thumbsEl = this.el.createDiv({ cls: "djvu-rs-thumbs" });
		this.show(tab);
	}

	/** Fill the panel for a newly opened document. */
	load(outline: OutlineEntry[], pageCount: number): void {
		this.clear();
		this.outline = outline;
		if (!outline.length) {
			this.contentsEl.createDiv({ cls: "djvu-rs-sidebar-empty", text: "This file has no table of contents." });
		}
		this.outlineItems = outline.map((entry) => {
			const item = this.contentsEl.createDiv({ cls: "djvu-rs-outline-item" });
			item.style.paddingLeft = `${8 + entry.depth * 14}px`;
			item.createSpan({ cls: "djvu-rs-outline-title", text: entry.title });
			item.createSpan({ cls: "djvu-rs-outline-page", text: String(entry.page + 1) });
			item.addEventListener("click", () => this.host.goTo(entry.page));
			return item;
		});

		this.observer = new IntersectionObserver((entries) => this.onIntersect(entries), {
			root: this.thumbsEl,
			rootMargin: "100% 0px",
		});
		for (let i = 0; i < pageCount; i++) {
			const size = this.host.pageSize(i);
			const el = this.thumbsEl.createDiv({ cls: "djvu-rs-thumb" });
			el.dataset.page = String(i);
			const frame = el.createDiv({ cls: "djvu-rs-thumb-frame" });
			frame.style.width = `${THUMB_WIDTH}px`;
			frame.style.height = `${(THUMB_WIDTH * size.h) / Math.max(size.w, 1)}px`;
			el.createDiv({ cls: "djvu-rs-thumb-label", text: String(i + 1) });
			el.addEventListener("click", () => this.host.goTo(i));
			this.thumbs.push({ el, drawn: false });
			this.observer.observe(el);
		}
		this.markCurrent(this.current, true);
	}

	clear(): void {
		window.clearTimeout(this.drawTimer);
		this.drawTimer = 0;
		this.observer?.disconnect();
		this.observer = null;
		this.visibleThumbs.clear();
		this.contentsEl.empty();
		this.thumbsEl.empty();
		this.outline = [];
		this.outlineItems = [];
		this.thumbs = [];
	}

	show(tab: SidebarTab): void {
		this.tab = tab;
		for (const [id, button] of this.tabButtons) button.toggleClass("is-active", id === tab);
		this.contentsEl.toggleClass("djvu-rs-hidden", tab !== "contents");
		this.thumbsEl.toggleClass("djvu-rs-hidden", tab !== "thumbnails");
		this.markCurrent(this.current, true);
	}

	/** Highlight the 0-based `page` and the section it is in; `reveal` scrolls them into view. */
	markCurrent(page: number, reveal = false): void {
		const changed = page !== this.current;
		this.current = page;
		this.thumbs.forEach((t, i) => t.el.toggleClass("is-current", i === page));
		let section = -1;
		for (let i = 0; i < this.outline.length; i++) if (this.outline[i].page <= page) section = i;
		this.outlineItems.forEach((item, i) => item.toggleClass("is-current", i === section));
		if (!(changed || reveal) || !this.el.isShown()) return;
		const target = this.tab === "thumbnails" ? this.thumbs[page]?.el : this.outlineItems[section];
		target?.scrollIntoView({ block: "nearest" });
	}

	private onIntersect(entries: IntersectionObserverEntry[]): void {
		for (const entry of entries) {
			const i = Number((entry.target as HTMLElement).dataset.page);
			if (entry.isIntersecting) this.visibleThumbs.add(i);
			else this.visibleThumbs.delete(i);
		}
		this.scheduleDraw();
	}

	private scheduleDraw(): void {
		if (this.drawTimer) return;
		this.drawTimer = window.setTimeout(() => {
			this.drawTimer = 0;
			const next = [...this.visibleThumbs].sort((a, b) => a - b).find((i) => !this.thumbs[i]?.drawn);
			if (next === undefined) return;
			const thumb = this.thumbs[next];
			thumb.drawn = true;
			const canvas = this.host.drawThumbnail(next, THUMB_WIDTH);
			if (canvas) thumb.el.querySelector(".djvu-rs-thumb-frame")?.appendChild(canvas);
			this.scheduleDraw();
		}, 30);
	}
}
