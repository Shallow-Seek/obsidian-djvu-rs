import { App, Modal, Plugin, PluginSettingTab, Setting } from "obsidian";
import { DjvuView, VIEW_TYPE, type SavedPosition } from "./view";
import type { SidebarTab } from "./sidebar";

interface Settings {
	invertInDarkTheme: boolean;
	rememberPosition: boolean;
	sidebarOpen: boolean;
	sidebarTab: SidebarTab;
}

const DEFAULT_SETTINGS: Settings = {
	invertInDarkTheme: true,
	rememberPosition: true,
	sidebarOpen: false,
	sidebarTab: "contents",
};

const MAX_POSITIONS = 200;

interface Data {
	settings: Settings;
	positions: Record<string, SavedPosition & { time: number }>;
}

export default class DjvuPlugin extends Plugin {
	settings: Settings = { ...DEFAULT_SETTINGS };
	private positions: Data["positions"] = {};

	async onload(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<Data>;
		this.settings = { ...DEFAULT_SETTINGS, ...(data.settings ?? {}) };
		this.positions = data.positions ?? {};

		this.registerView(VIEW_TYPE, (leaf) => new DjvuView(leaf, this));
		try {
			this.registerExtensions(["djvu", "djv"], VIEW_TYPE);
		} catch (error) {
			console.error("djvu-rs: .djvu is already claimed by another plugin", error);
		}

		const withView = (id: string, name: string, run: (view: DjvuView) => void) =>
			this.addCommand({
				id,
				name,
				checkCallback: (checking) => {
					const view = this.app.workspace.getActiveViewOfType(DjvuView);
					if (!view || !view.doc) return false;
					if (!checking) run(view);
					return true;
				},
			});
		withView("search", "Search in file", (view) => view.openSearch());
		withView("go-to-page", "Go to page", (view) => new PageModal(this.app, view).open());
		withView("zoom-in", "Zoom in", (view) => view.zoomIn());
		withView("zoom-out", "Zoom out", (view) => view.zoomOut());
		withView("fit-width", "Fit width", (view) => view.fit());
		withView("toggle-sidebar", "Toggle contents and thumbnails", (view) => view.toggleSidebar());

		this.addSettingTab(new DjvuSettingTab(this.app, this));
	}

	positionFor(path: string): SavedPosition | null {
		return this.settings.rememberPosition ? (this.positions[path] ?? null) : null;
	}

	savePosition(path: string, position: SavedPosition): void {
		if (!this.settings.rememberPosition) return;
		this.positions[path] = { ...position, time: Date.now() };
		const paths = Object.keys(this.positions);
		if (paths.length > MAX_POSITIONS) {
			paths.sort((a, b) => this.positions[a].time - this.positions[b].time);
			for (const old of paths.slice(0, paths.length - MAX_POSITIONS)) delete this.positions[old];
		}
		void this.persist();
	}

	/** Remember whether the sidebar is open and which tab it shows, for every file. */
	saveSidebar(change: { open?: boolean; tab?: SidebarTab }): void {
		if (change.open !== undefined) this.settings.sidebarOpen = change.open;
		if (change.tab !== undefined) this.settings.sidebarTab = change.tab;
		void this.persist();
	}

	async persist(): Promise<void> {
		await this.saveData({ settings: this.settings, positions: this.positions } satisfies Data);
	}

	refreshViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
			if (leaf.view instanceof DjvuView) leaf.view.applyInvert();
		}
	}
}

class PageModal extends Modal {
	constructor(app: App, private view: DjvuView) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(`Go to page (1–${this.view.pageCount})`);
		const input = this.contentEl.createEl("input", { type: "number" });
		input.value = String(this.view.currentPage);
		input.min = "1";
		input.max = String(this.view.pageCount);
		input.addClass("djvu-rs-page-input");
		input.addEventListener("keydown", (event) => {
			if (event.key !== "Enter") return;
			this.view.goToPage(Number(input.value));
			this.close();
		});
		window.setTimeout(() => input.select(), 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

class DjvuSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: DjvuPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		new Setting(containerEl)
			.setName("Invert pages in the dark theme")
			.setDesc("Show scans as light text on a dark page when Obsidian uses a dark theme.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.invertInDarkTheme).onChange(async (value) => {
					this.plugin.settings.invertInDarkTheme = value;
					this.plugin.refreshViews();
					await this.plugin.persist();
				}),
			);
		new Setting(containerEl)
			.setName("Remember position")
			.setDesc("Reopen each file at the page and zoom it was left at.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.rememberPosition).onChange(async (value) => {
					this.plugin.settings.rememberPosition = value;
					await this.plugin.persist();
				}),
			);
	}
}
