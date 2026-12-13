import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { Response, ResponseOutputItem, ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { expect, it } from "vitest";
import { convertResponsesMessages, processResponsesStream } from "../../../ai/src/api/openai-responses-shared.ts";
import { AssistantMessageEventStream } from "../../../ai/src/utils/event-stream.ts";
import { normalizeContext } from "../../../ai/src/utils/transcript.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { SessionManager } from "../../src/core/session-manager.ts";

it.each(["item events", "terminal output"] as const)(
	"replays Responses search and assistant message items from %s after reopening",
	async (source) => {
		const model: Model<"openai-responses"> = {
			id: "test-model",
			name: "Test Model",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.test/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const assistant: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: 2,
		};
		const reasoning = {
			type: "reasoning",
			id: "rs_test",
			summary: [],
			encrypted_content: "encrypted reasoning",
		} satisfies ResponseOutputItem;
		const search = {
			type: "web_search_call",
			id: "ws_query",
			action: { type: "search", queries: ["paper title"] },
			status: "completed",
		} satisfies ResponseOutputItem;
		const open = {
			type: "web_search_call",
			id: "ws_open",
			action: { type: "open_page", url: "https://example.test/paper" },
			status: "failed",
		} satisfies ResponseOutputItem;
		const text = {
			type: "message",
			role: "assistant",
			id: "msg_test",
			status: "completed",
			phase: "commentary",
			content: [
				{ type: "output_text", text: "Paper ", annotations: [], logprobs: [] },
				{
					type: "output_text",
					text: "found.",
					annotations: [
						{
							type: "url_citation",
							url: "https://example.test/paper",
							title: "Paper",
							start_index: 6,
							end_index: 12,
						},
					],
				},
			],
		} satisfies ResponseOutputItem;
		const local = {
			type: "function_call",
			id: "fc_local",
			call_id: "call_local",
			name: "read",
			arguments: '{"path":"notes.txt"}',
		} satisfies ResponseOutputItem;
		async function* events(): AsyncIterable<ResponseStreamEvent> {
			let sequence_number = 0;
			const pending = {
				...search,
				id: "ws_pending",
				status: "searching",
			} satisfies ResponseOutputItem;
			const items = [reasoning, search, open, text, local, pending];
			for (const [output_index, item] of items.entries()) {
				yield {
					type: "response.output_item.added",
					output_index,
					sequence_number: sequence_number++,
					item: item.type === "web_search_call" ? { ...item, status: "in_progress" } : item,
				};
			}
			// The order of completion may differ from the order the items were added.
			for (const output_index of source === "item events" ? [0, 2, 1, 3, 4] : [0, 3, 4]) {
				const item = items[output_index];
				yield {
					type: "response.output_item.done",
					output_index,
					sequence_number: sequence_number++,
					item:
						source === "terminal output" && item.type === "message"
							? { ...item, content: [{ type: "output_text", text: "Paper found.", annotations: [] }] }
							: item,
				};
			}
			// Codex can send an empty terminal output array.
			yield {
				type: "response.completed",
				sequence_number,
				response: {
					id: "resp_test",
					status: "completed",
					output: source === "item events" ? [] : items,
				} as Response,
			};
		}
		const stream = new AssistantMessageEventStream();
		await processResponsesStream(events(), assistant, stream, model);
		expect(assistant.stopReason).toBe("toolUse");
		expect(assistant.content.map((block) => block.type)).toEqual([
			"thinking",
			"webSearch",
			"webSearch",
			"text",
			"toolCall",
		]);

		const dir = mkdtempSync(join(tmpdir(), "pi-web-search-replay-"));
		try {
			const session = SessionManager.create(dir, dir);
			session.appendMessage({ role: "user", content: "Check the paper", timestamp: 1 });
			session.appendMessage(assistant);
			session.appendMessage({
				role: "toolResult",
				toolCallId: "call_local|fc_local",
				toolName: "read",
				content: [{ type: "text", text: "local notes" }],
				isError: false,
				timestamp: 3,
			});
			const restored = SessionManager.open(session.getSessionFile()!).buildSessionContext();
			expect(restored.messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
			expect(restored.messages[1]).toEqual(assistant);

			const context = normalizeContext({ messages: convertToLlm(restored.messages) });
			const allowedProviders = new Set(["openai"]);
			const input = convertResponsesMessages(model, context, allowedProviders);
			expect(input).toEqual([
				expect.objectContaining({ role: "user" }),
				reasoning,
				search,
				open,
				text,
				local,
				{ type: "function_call_output", call_id: "call_local", output: "local notes" },
			]);
			const foreignInput = convertResponsesMessages(
				{ ...model, provider: "azure-openai" },
				context,
				allowedProviders,
			);
			expect(foreignInput.map((item) => item.type)).toEqual([
				undefined,
				"message",
				"function_call",
				"function_call_output",
			]);
			const fallbackContent = [{ type: "output_text", text: "Paper found.", annotations: [] }];
			for (const destination of [
				{ ...model, id: "different-model" },
				{ ...model, api: "azure-openai-responses" as const },
			]) {
				expect(
					convertResponsesMessages(destination, context, allowedProviders).find((item) => item.type === "message"),
				).toMatchObject({ content: fallbackContent });
			}
			expect(foreignInput[1]).toMatchObject({ content: fallbackContent });
			const textBlock = assistant.content.find((block) => block.type === "text")!;
			const replayText = (block: typeof textBlock) =>
				convertResponsesMessages(
					model,
					normalizeContext({ messages: [{ ...assistant, content: [block] }] }),
					allowedProviders,
				)[0];
			expect(replayText({ ...textBlock, text: "Edited" })).toMatchObject({
				content: [{ type: "output_text", text: "Edited", annotations: [] }],
			});
			expect(
				replayText({ type: "text", text: textBlock.text, textSignature: textBlock.textSignature }),
			).toMatchObject({ id: text.id, phase: text.phase, content: fallbackContent });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
