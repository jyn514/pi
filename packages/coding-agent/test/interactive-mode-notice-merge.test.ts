import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Container, Text } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test } from "vitest";
import type { UsageEntry } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 1,
	totalTokens: 1,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
};

function warm(cost: number, note?: string): UsageEntry {
	return {
		type: "usage",
		id: "warm",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		kind: "cache_warm",
		provider: "anthropic",
		model: "test",
		usage: { ...usage, cost: { ...usage.cost, total: cost } },
		note,
	};
}

function output(container: Container): string {
	return stripAnsi(container.render(120).join("\n"));
}

const addCacheWarmingUsage = Reflect.get(InteractiveMode.prototype, "addCacheWarmingUsage") as (
	this: NoticeContext,
	entry: UsageEntry,
	destination?: Container,
) => void;
const maybeShowThinkingDropNotice = Reflect.get(InteractiveMode.prototype, "maybeShowThinkingDropNotice") as (
	this: NoticeContext,
	message: AssistantMessage,
) => void;

type NoticeContext = {
	chatContainer: Container;
	settingsManager: { getShowCacheMissNotices(): boolean };
	sessionManager: { getBranch(): Array<{ type: "message"; message: AssistantMessage }> };
	outputPadY: 0;
};

function context(isVisible: () => boolean, previous?: AssistantMessage): NoticeContext {
	return {
		chatContainer: new Container(),
		settingsManager: { getShowCacheMissNotices: isVisible },
		sessionManager: { getBranch: () => (previous ? [{ type: "message", message: previous }] : []) },
		outputPadY: 0,
	};
}

function dropped(provider: "anthropic" | "openai"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "reply" }],
		api: provider === "anthropic" ? "anthropic-messages" : "openai-responses",
		provider,
		model: "test",
		usage,
		stopReason: "stop",
		timestamp: 1,
		diagnostics:
			provider === "anthropic"
				? [
						{
							type: "anthropic_input_transformations",
							timestamp: 1,
							details: {
								transformations: [
									{ type: "thinking_dropped", path: "messages.0", reason: "prefix_binding_mismatch" },
								],
							},
						},
					]
				: [
						{
							type: "openai_input_transformations",
							timestamp: 1,
							details: {
								transformations: [
									{ type: "reasoning", id: "rs_1", action: "removed", reason: "prefix_mismatch" },
								],
							},
						},
					],
	};
}

beforeAll(() => initTheme("dark"));

describe("cache warming notices", () => {
	test("aggregates consecutive same-note warms while hidden and preserves the result across visibility changes", () => {
		let visible = false;
		const host = context(() => visible);
		addCacheWarmingUsage.call(host, warm(0.001, "scheduled"));
		addCacheWarmingUsage.call(host, warm(0.002, "scheduled"));
		expect(output(host.chatContainer)).toBe("");
		visible = true;
		expect(output(host.chatContainer)).toContain("Cache warmed (scheduled): $0.003");
		expect(output(host.chatContainer).match(/Cache warmed/g)).toHaveLength(1);
		addCacheWarmingUsage.call(host, warm(0.004, "scheduled"));
		expect(output(host.chatContainer)).toContain("Cache warmed (scheduled): $0.007");
		visible = false;
		expect(output(host.chatContainer)).toBe("");
		visible = true;
		expect(output(host.chatContainer)).toContain("Cache warmed (scheduled): $0.007");
	});

	test("keeps distinct notes and intervening chat output separate", () => {
		const host = context(() => true);
		addCacheWarmingUsage.call(host, warm(0.001, "first"));
		addCacheWarmingUsage.call(host, warm(0.002, "second"));
		host.chatContainer.addChild(new Text("intervening output", 0, 0));
		addCacheWarmingUsage.call(host, warm(0.004, "second"));
		const text = output(host.chatContainer);
		expect(text).toContain("Cache warmed (first): $0.001");
		expect(text).toContain("Cache warmed (second): $0.002");
		expect(text).toContain("Cache warmed (second): $0.004");
		expect(text.match(/Cache warmed/g)).toHaveLength(3);
	});

	test("opening a historical usage body does not change aggregation of consecutive chat warms", () => {
		const host = context(() => true);
		const history = new Container();
		addCacheWarmingUsage.call(host, warm(0.001, "scheduled"));
		addCacheWarmingUsage.call(host, warm(0.008, "old"), history);
		addCacheWarmingUsage.call(host, warm(0.002, "scheduled"));
		expect(output(history)).toContain("Cache warmed (old): $0.008");
		expect(output(host.chatContainer)).toContain("Cache warmed (scheduled): $0.003");
		expect(output(host.chatContainer).match(/Cache warmed/g)).toHaveLength(1);
	});
});

describe("dropped reasoning notices", () => {
	test.each([
		["anthropic", "Anthropic dropped 1 thinking block: prefix_binding_mismatch"],
		["openai", "OpenAI dropped 1 reasoning item: prefix_mismatch"],
	] as const)("retains %s notices created while hidden, including their reason", (provider, expected) => {
		let visible = false;
		const host = context(() => visible);
		maybeShowThinkingDropNotice.call(host, dropped(provider));
		expect(output(host.chatContainer)).toBe("");
		visible = true;
		expect(output(host.chatContainer)).toContain(expected);
		visible = false;
		expect(output(host.chatContainer)).toBe("");
		visible = true;
		expect(output(host.chatContainer)).toContain(expected);
	});

	test.each(["anthropic", "openai"] as const)("does not repeat unchanged %s drops", (provider) => {
		const message = dropped(provider);
		const host = context(() => true, message);
		maybeShowThinkingDropNotice.call(host, message);
		expect(output(host.chatContainer)).toBe("");
	});
});
