import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AltScreenSearchComponent,
	findAltScreenSourceMatches,
	getAltScreenSearchMatchKey,
	getAltScreenSourceExcerpt,
} from "../src/alt-screen-search.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { Container } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

describe("source search reveal", () => {
	it("hides the auto scrollbar after revealing a match without rerendering the transcript", async () => {
		const terminal = new VirtualTerminal(80, 12);
		const tui = new TuiAltScreen(terminal);
		let renders = 0;
		class Transcript extends Container {
			override render(width: number): readonly string[] {
				renders++;
				return super.render(width);
			}
		}
		const document = new Transcript();
		document.addChild(new Text(Array.from({ length: 30 }, (_, i) => `before ${i}`).join("\n"), 0, 0));
		const heading = new Text("matched heading", 0, 0);
		document.addChild(heading);
		document.addChild(new Text(Array.from({ length: 30 }, (_, i) => `after ${i}`).join("\n"), 0, 0));
		const scroll = new ScrollView(document, { primary: true, scrollbar: "auto", scrollbarHideDelayMs: 250 });
		scroll.searchSource = {
			snapshot: () => [{ id: "match", fragments: ["needle"] }],
			getAnchorRow: (_id, width) => document.getChildRow(heading, width),
		};
		tui.setLayoutRoot(scroll);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[102;6u");
			await terminal.waitForRender();
			terminal.sendInput("needle");
			await terminal.waitForRender();

			const anchor = document.getChildRow(heading, terminal.columns)!;
			const row = anchor - scroll.scrollTop;
			assert.ok(row >= 0 && row < terminal.rows);
			assert.ok(terminal.getViewport()[row]!.startsWith("matched heading"));
			assert.equal(scroll.isScrollbarVisible, true);
			assert.match(terminal.getViewport().at(-1)!, /[│┃]$/u);
			const rendersAfterReveal = renders;
			const scrollTop = scroll.scrollTop;

			await new Promise<void>((resolve) => setTimeout(resolve, 300));
			await terminal.waitForRender();
			assert.equal(scroll.isScrollbarVisible, false);
			assert.doesNotMatch(terminal.getViewport().at(-1)!, /[│┃]$/u);
			assert.equal(scroll.scrollTop, scrollTop);
			assert.ok(terminal.getViewport()[row]!.startsWith("matched heading"));
			assert.equal(renders, rendersAfterReveal);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
});

describe("original-text transcript matching", () => {
	it("preserves UTF-16 offsets, Unicode case folding, whitespace, and repeated occurrence identity", () => {
		const text = "🙂 Kelvin\t\n界  kelvin\u00a0界";
		const matches = findAltScreenSourceMatches([{ id: "unit", fragments: [text] }], "  KELVIN \n界 ");
		assert.deepEqual(matches, [
			{ unitId: "unit", fragmentIndex: 0, start: 3, end: 12 },
			{ unitId: "unit", fragmentIndex: 0, start: 14, end: 22 },
		]);
		assert.deepEqual(
			matches.map((match) => text.slice(match.start, match.end)),
			["Kelvin\t\n界", "kelvin\u00a0界"],
		);
		assert.equal(new Set(matches.map(getAltScreenSearchMatchKey)).size, 2);
	});

	it("escapes regex literals and never joins fragments or units", () => {
		const units = [
			{ id: "one", fragments: ["a.* a.*", "first", "second"] },
			{ id: "two", fragments: ["second", "first"] },
		];
		assert.equal(findAltScreenSourceMatches(units, "a.*").length, 2);
		assert.deepEqual(findAltScreenSourceMatches(units, "first second"), []);
		assert.deepEqual(findAltScreenSourceMatches(units, "second first"), []);
		assert.deepEqual(findAltScreenSourceMatches(units, " \n\t"), []);
	});

	it("bounds and sanitizes excerpts and moves mouse controls with the optional excerpt row", () => {
		const fragment = `${"前".repeat(100)}needle\x00\x07\x08\x1b[2J\x85\n${"🙂".repeat(200)}`;
		const match = findAltScreenSourceMatches([{ id: "unit", fragments: [fragment] }], "needle")[0]!;
		const excerpt = getAltScreenSourceExcerpt(fragment, match);
		assert.ok(excerpt.length < 220);
		assert.ok(excerpt.includes("needle"));
		assert.doesNotMatch(excerpt, /[\x00-\x1f\x7f-\x9f]/u);
		const component = new AltScreenSearchComponent(() => {});
		component.setExcerpt(excerpt);
		for (const width of [1, 2, 4, 8, 15, 32, 80]) {
			const lines = component.render(width).map(stripTerminalSequences);
			assert.equal(lines.length, 4);
			assert.ok(lines.every((line) => visibleWidth(line) <= width));
			if (width >= 15) assert.ok(lines[2]!.includes("needle"));
			const next = lines[3]!.indexOf("↓");
			if (next >= 0) {
				assert.equal(component.getNavigationDirectionAt(3, next), 1);
				assert.equal(component.getNavigationDirectionAt(2, next), undefined);
			}
		}
		component.setExcerpt(undefined);
		assert.equal(component.render(32).length, 3);
	});
});
