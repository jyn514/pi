import type { AssistantMessage, Message, NestedToolCalls } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { collectFinishedTurns } from "../src/modes/interactive/finished-turns.ts";
import { collectTranscriptUnits } from "../src/modes/interactive/transcript-history.ts";

const start = Date.parse("2026-01-01T00:00:00Z");
const assistant: AssistantMessage = {
	role: "assistant",
	content: [],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "test",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: start,
};

function entry(id: string, message: Message, timestamp = start): SessionEntry {
	return { type: "message", id, parentId: null, timestamp: new Date(timestamp).toISOString(), message };
}
function prompt(id = "user"): SessionEntry {
	return entry(id, { role: "user", content: "Do work", timestamp: start });
}
function call(id: string, name = "read", text = ""): SessionEntry {
	return entry(id, {
		...assistant,
		stopReason: "toolUse",
		content: [...(text ? [{ type: "text" as const, text }] : []), { type: "toolCall", id, name, arguments: {} }],
	});
}
function result(id: string, name = "read", isError = false, nestedCalls?: NestedToolCalls): SessionEntry {
	return entry(`${id}-result`, {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [],
		isError,
		timestamp: start,
		nestedCalls,
	});
}
function answer(id = "answer", timestamp = start + 125_000): SessionEntry {
	return entry(id, { ...assistant, content: [{ type: "text", text: "Done" }], timestamp: start + 1000 }, timestamp);
}
function project(entries: SessionEntry[]) {
	return collectTranscriptUnits(entries);
}

describe("finished transcript turns", () => {
	it("selects work and retains the prompt and final answer, using persisted finish time", () => {
		const units = project([
			entry("user", { role: "user", content: "Do work", timestamp: start - 60_000 }),
			call("a", "read", "Checking"),
			result("a"),
			call("b", "bash"),
			result("b", "bash"),
			call("c", "write"),
			result("c", "write"),
			answer(),
		]);
		const [turn] = collectFinishedTurns(units);
		expect(turn.prompt).toBe(units[0]);
		expect(turn.final).toBe(units.at(-1));
		expect(turn.work).toEqual(units.slice(1, -1));
		expect(turn.label).toBe("Worked for 2m 5s · 1 read · 1 command · 1 file edit");
	});

	it("folds successful calls around a failed tool without counting or folding the failure", () => {
		const [turn] = collectFinishedTurns(
			project([
				prompt(),
				call("a", "read", "Checking"),
				result("a"),
				call("bad", "bash"),
				result("bad", "bash", true),
				call("b", "read"),
				result("b"),
				answer(),
			]),
		);
		expect(turn.work.map((unit) => unit.id)).toEqual(["a:message:0", "a:tool:1", "b:tool:0"]);
		expect(turn.label).toBe("Worked for 2m 5s · 2 reads");
	});

	it("keeps incomplete, interrupted and answerless turns open, as well as turns with no successful tools", () => {
		const badAssistant = (stopReason: AssistantMessage["stopReason"]) =>
			entry("bad", { ...assistant, stopReason, content: [{ type: "text", text: "partial" }] });
		for (const entries of [
			[prompt(), call("a"), answer()],
			[prompt(), call("a"), result("a", "read", true), answer()],
			[prompt(), badAssistant("error"), call("a"), result("a"), answer()],
			[prompt(), badAssistant("aborted"), call("a"), result("a"), answer()],
			[prompt(), badAssistant("length"), call("a"), result("a"), answer()],
			[prompt(), call("a"), result("a")],
			[prompt(), answer()],
		])
			expect(collectFinishedTurns(project(entries))).toEqual([]);
	});

	it("keeps custom entries outside work while retaining thinking", () => {
		const thinking = entry("thinking", {
			...assistant,
			stopReason: "toolUse",
			content: [{ type: "thinking", thinking: "Consider" }],
		});
		const custom: SessionEntry = {
			type: "custom",
			id: "custom",
			parentId: null,
			timestamp: new Date(start).toISOString(),
			customType: "notice",
		};
		const units = project([prompt(), thinking, custom, call("a"), result("a"), answer()]);
		const [turn] = collectFinishedTurns(units);
		expect(turn.work.map((unit) => unit.id)).toEqual(["thinking:message:0", "a:tool:0"]);
	});

	it("starts again at a steering user boundary and leaves the prefix visible", () => {
		const units = project([prompt(), call("a"), result("a"), prompt("steer"), call("b"), result("b"), answer()]);
		const [turn] = collectFinishedTurns(units);
		expect(turn.prompt.id).toBe("steer:message:0");
		expect(turn.work.map((unit) => unit.id)).toEqual(["b:tool:0"]);
	});

	it("counts recorded codemode operations, without counting its wrapper", () => {
		const nested: NestedToolCalls = {
			complete: true,
			calls: [
				{ id: "a/1", name: "read", status: "ok" },
				{ id: "a/2", name: "edit", status: "ok" },
				{ id: "a/3", name: "bash", status: "ok" },
				{ id: "a/4", name: "search", status: "ok" },
			],
		};
		const [turn] = collectFinishedTurns(
			project([prompt(), call("a", "codemode"), result("a", "codemode", false, nested), answer()]),
		);
		expect(turn.label).toBe("Worked for 2m 5s · 1 read · 1 command · 1 file edit · 1 tool call");
		const [incomplete] = collectFinishedTurns(
			project([
				prompt(),
				call("a", "codemode"),
				result("a", "codemode", false, { ...nested, complete: false }),
				answer(),
			]),
		);
		expect(incomplete.label).toBe("Worked for 2m 5s · 1 tool call");
	});

	it.each(["error", "unfinished"] as const)("keeps tracked nested %s calls visible", (status) => {
		const nested: NestedToolCalls = { complete: false, calls: [{ id: "a/1", name: "read", status }] };
		const [turn] = collectFinishedTurns(
			project([
				prompt(),
				call("a", "codemode"),
				result("a", "codemode", false, nested),
				call("b"),
				result("b"),
				answer(),
			]),
		);
		expect(turn.work.map((unit) => unit.id)).toEqual(["b:tool:0"]);
		expect(turn.label).toBe("Worked for 2m 5s · 1 read");
	});

	it("omits invalid or negative duration and ignores historical units", () => {
		const units = project([prompt(), call("a"), result("a"), answer()]);
		units.at(-1)!.entry.timestamp = "invalid";
		expect(collectFinishedTurns(units)[0].label).toBe("Worked · 1 read");
		units.at(-1)!.entry.timestamp = new Date(start - 1).toISOString();
		expect(collectFinishedTurns(units)[0].label).toBe("Worked · 1 read");
		units[1].historical = true;
		expect(collectFinishedTurns(units)).toEqual([]);
	});
});
