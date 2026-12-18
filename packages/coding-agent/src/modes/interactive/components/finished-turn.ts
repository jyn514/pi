import { type Component, Container, MouseRegion, truncateToWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { keyText } from "./keybinding-hints.ts";

/** Keeps the original renderers, including rows that must remain visible when the work is folded. */
export class FinishedTurnComponent extends Container {
	private open = false;
	private foldingEnabled: boolean;
	private readonly heading: Component;
	readonly label: string;
	readonly prompt: string;
	readonly rows: readonly Component[];
	private readonly work: ReadonlySet<Component>;

	constructor(
		label: string,
		prompt: string,
		rows: readonly Component[],
		work: ReadonlySet<Component>,
		foldingEnabled: boolean,
		onToggle: () => void,
	) {
		super();
		this.label = label;
		this.prompt = prompt;
		this.rows = rows;
		this.work = work;
		this.foldingEnabled = foldingEnabled;
		this.heading = new MouseRegion(
			{
				render: (width) => {
					const key = keyText("app.transcript.turns");
					const hint = key ? ` (${key})` : "";
					return [theme.fg("dim", truncateToWidth(` ${this.open ? "▾" : "▸"} ${label}${hint}`, width))];
				},
				invalidate() {},
			},
			(event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				onToggle();
				return { handled: true };
			},
		);
		this.updateRows();
	}

	get isOpen(): boolean {
		return this.open;
	}

	toggle(): void {
		this.open = !this.open;
		this.updateRows();
	}

	setFoldingEnabled(enabled: boolean): void {
		if (this.foldingEnabled === enabled) return;
		this.foldingEnabled = enabled;
		this.updateRows();
	}

	getSearchRow(component: Component, width: number): number | undefined {
		return this.getChildRow(
			this.foldingEnabled && !this.open && this.work.has(component) ? this.heading : component,
			width,
		);
	}

	override invalidate(): void {
		// Theme changes must also reach renderers that aren't currently in the layout.
		for (const row of this.rows) row.invalidate?.();
	}

	private updateRows(): void {
		if (!this.foldingEnabled) this.children = [...this.rows];
		else this.children = [this.heading, ...(this.open ? this.rows : this.rows.filter((row) => !this.work.has(row)))];
	}
}
