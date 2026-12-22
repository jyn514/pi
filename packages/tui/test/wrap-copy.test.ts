import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	excludeFromSelectionCopy,
	sliceSelectionText,
	stripTerminalSequences,
	stripWrapContinuationMarkers,
	WRAP_CONTINUATION_MARKER,
	wrapTextWithAnsi,
	wrapTextWithAnsiForCopy,
} from "../src/utils.ts";

function copied(lines: string[]): string {
	return lines
		.map((line, i) => {
			const marker = WRAP_CONTINUATION_MARKER.exec(line);
			return (i > 0 ? (marker ? marker[1] : "\n") : "") + stripTerminalSequences(line).trimEnd();
		})
		.join("");
}

describe("copying rendered columns", () => {
	it("omits decorations without moving the selected columns or splitting a wide character", () => {
		const line = `${excludeFromSelectionCopy("  ")}中${excludeFromSelectionCopy("09:07")}x`;
		assert.equal(sliceSelectionText(line, 0, 10), "中x");
		assert.equal(sliceSelectionText(line, 1, 4), "中");
		assert.equal(sliceSelectionText(line, 2, 3), "");
		assert.equal(sliceSelectionText(line, 4, 9), "");
		assert.equal(sliceSelectionText(line, 5, 10), "x");
	});
});

describe("copy-aware ANSI wrapping", () => {
	it("reconstructs dropped separators and distinguishes hard newlines", () => {
		for (const [input, width] of [
			["one two three", 5],
			["one   two", 5],
			["one   twolong", 5],
			["one\x1b[31m  \x1b[0mtwo", 4],
			["one \x1b[31m \x1b[0m two", 6],
			["abcdefghi", 3],
			["你好世界", 4],
			["one two\nthree four", 5],
		] as const) {
			const lines = wrapTextWithAnsiForCopy(input, width);
			assert.deepEqual(lines.map(stripWrapContinuationMarkers), wrapTextWithAnsi(input, width), input);
			assert.equal(copied(lines), stripTerminalSequences(input), input);
		}
	});

	it("puts the marker before inherited ANSI and keeps an existing marker when rewrapping a fitting line", () => {
		const lines = wrapTextWithAnsiForCopy("\x1b[31mone two\x1b[0m", 4);
		assert.match(lines[1]!, /^\x1b_pi:w \x07\x1b\[31m/);
		assert.deepEqual(wrapTextWithAnsiForCopy(lines[1]!, 10), [lines[1]]);
	});

	it("removes every marker without stripping other terminal sequences", () => {
		const line = "\x1b_pi:w \x07\x1b[31ma\x1b_pi:w\x07b\x1b[0m";
		assert.equal(stripWrapContinuationMarkers(line), "\x1b[31mab\x1b[0m");
		assert.equal(WRAP_CONTINUATION_MARKER.global, false);
	});
});
