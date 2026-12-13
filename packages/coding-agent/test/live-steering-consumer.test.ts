import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestUiContext, getMessageText } from "./suite/harness.ts";

const examplePath = fileURLToPath(new URL("../examples/extensions/openai-live-steering.ts", import.meta.url));
const hostedSearch = { type: "web_search", search_context_size: "medium" };

const prompt = "Make a plan";
const correction = "Keep it brief";
const apiKey = "sk-fake";
const oauthToken = "fake-chatgpt-access";
const call = {
	type: "function_call",
	id: "fc_called",
	call_id: "call_lookup",
	name: "lookup",
	arguments: "{}",
	status: "completed",
};
const resultText = "Found the status";
const resultInput = { type: "function_call_output", call_id: call.call_id, output: resultText };

class FakeSocket extends EventTarget {
	static instances: FakeSocket[] = [];
	readonly sent: unknown[] = [];
	readonly url: string;
	readonly headers: Headers;
	readyState = 0;

	constructor(url: string, init: { headers: Headers }) {
		super();
		this.url = url;
		this.headers = init.headers;
		FakeSocket.instances.push(this);
	}

	open() {
		this.readyState = 1;
		this.dispatchEvent(new Event("open"));
	}

	send(text: string) {
		this.sent.push(JSON.parse(text));
	}

	close() {
		this.readyState = 3;
		this.dispatchEvent(new Event("close"));
	}

	receive(frame: object) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
	}
}

function assistantItem(id: string, text?: string) {
	return {
		type: "message",
		id,
		role: "assistant",
		status: text === undefined ? "in_progress" : "completed",
		content: text === undefined ? [] : [{ type: "output_text", text, annotations: [] }],
	};
}

function persistedMessages(manager: SessionManager) {
	const path = manager.getSessionFile();
	if (!path) throw new Error("Expected a file-backed session");
	return SessionManager.open(path)
		.getEntries()
		.flatMap((entry) => (entry.type === "message" && entry.message.role !== "system" ? [entry.message] : []));
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	FakeSocket.instances = [];
});

describe("AgentSession with public OpenAI Responses live steering", () => {
	it.each([
		["automatic", "api_key", "gpt-6.2-sol", "tui"],
		["automatic", "oauth", "gpt-6-luna", "tui"],
		["tool-results", "api_key", "gpt-6.2-sol", "rpc"],
	] as const)(
		"records the correction before publishing its %s successor with %s auth on %s",
		async (kind, authType, modelId, mode) => {
			vi.stubGlobal("WebSocket", FakeSocket);
			vi.stubEnv("no_proxy", "api.openai.com");
			const fetch = vi.fn<typeof globalThis.fetch>(async () => {
				throw new Error("Unexpected HTTP request");
			});
			vi.stubGlobal("fetch", fetch);
			const cwd = mkdtempSync(join(tmpdir(), "pi-live-steering-consumer-"));
			onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
			const manager = SessionManager.create(cwd, cwd);
			const auth = AuthStorage.inMemory();
			await auth.modify("openai", async () =>
				authType === "oauth"
					? { type: "oauth", access: oauthToken, refresh: "fake-refresh", expires: Date.now() + 3_600_000 }
					: { type: "api_key", key: apiKey },
			);
			const registry = await createInMemoryModelRegistry(auth);
			const modelRuntime = getModelRuntime(registry);
			const diskAtSuccessorStart: string[][] = [];
			const onPayload = vi.fn((payload: unknown) => ({
				...(payload as object),
				...(authType === "api_key" ? { max_output_tokens: 72 } : {}),
				...(kind === "automatic" ? { tools: [hostedSearch] } : {}),
			}));
			const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: resultText }], details: {} }));
			const tool = {
				name: call.name,
				label: "Lookup",
				description: "Produce a fixed status",
				parameters: Type.Object({}),
				execute,
			};
			const settingsManager = SettingsManager.inMemory({
				transport: "sse",
				cacheWarming: "off",
				retry: { enabled: false, maxRetries: 0 },
			});
			const agentDir = join(cwd, "agent");
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				additionalExtensionPaths: [examplePath],
				extensionFactories: [
					(pi) => {
						pi.on("before_provider_request", ({ payload }) => onPayload(payload));
						pi.on("provider_stream_event", ({ data }) => {
							if (
								data &&
								typeof data === "object" &&
								"type" in data &&
								data.type === "response.created" &&
								"response" in data &&
								data.response &&
								typeof data.response === "object" &&
								"id" in data.response &&
								data.response.id === "resp_successor"
							) {
								diskAtSuccessorStart.push(persistedMessages(manager).map(getMessageText));
							}
						});
					},
				],
			});
			await resourceLoader.reload();
			const model = getModel("openai", modelId);
			if (!model) throw new Error(`Missing built-in model ${modelId}`);
			expect(registry.isUsingOAuth(model)).toBe(authType === "oauth");
			const { session, extensionsResult } = await createAgentSession({
				cwd,
				agentDir,
				model,
				thinkingLevel: "medium",
				sessionManager: manager,
				settingsManager,
				modelRuntime,
				resourceLoader,
				tools: kind === "tool-results" ? [tool.name] : [],
				customTools: kind === "tool-results" ? [tool] : [],
			});
			onTestFinished(() => session.dispose());
			expect(extensionsResult.errors).toEqual([]);
			const extensionErrors = vi.fn();
			await session.bindExtensions({ mode, uiContext: createTestUiContext(), onError: extensionErrors });
			const originalDelta = vi.fn();
			session.subscribe((event) => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
					originalDelta(event.assistantMessageEvent.delta);
				}
			});
			const run = session.prompt(prompt);
			void run.catch(() => {});
			try {
				const socket = await Promise.race([
					run.then(() => {
						throw new Error(`Session stopped before opening a WebSocket: ${session.agent.state.errorMessage}`);
					}),
					vi.waitFor(() => {
						const socket = FakeSocket.instances[0];
						expect(socket).toBeDefined();
						return socket;
					}),
				]);
				expect(socket.url).toBe("wss://api.openai.com/v1/responses");
				expect(socket.headers.get("authorization")).toBe(`Bearer ${authType === "oauth" ? oauthToken : apiKey}`);
				socket.open();
				await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
				expect(socket.sent[0]).toMatchObject({ type: "response.create", model: modelId });
				if (authType === "oauth") expect(socket.sent[0]).not.toHaveProperty("max_output_tokens");
				else expect(socket.sent[0]).toHaveProperty("max_output_tokens", 72);
				if (kind === "automatic") expect(socket.sent[0]).toHaveProperty("tools", [hostedSearch]);
				socket.receive({ type: "response.created", response: { id: "resp_parent" } });
				socket.receive({ type: "response.output_item.added", output_index: 0, item: assistantItem("msg_parent") });
				socket.receive({
					type: "response.output_text.delta",
					output_index: 0,
					content_index: 0,
					delta: "Original plan",
				});
				await vi.waitFor(() => expect(originalDelta).toHaveBeenCalledWith("Original plan"));
				expect(session.isStreaming).toBe(true);

				await session.prompt(correction, { streamingBehavior: "steer" });
				await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
				expect(socket.sent[1]).toEqual({
					type: "response.steer",
					previous_response_id: "resp_parent",
					input: [{ type: "message", role: "user", content: [{ type: "input_text", text: correction }] }],
				});
				socket.receive({
					type: "response.steer.accepted",
					steer: { id: "steer_one", previous_response_id: "resp_parent" },
				});
				socket.receive({
					type: "response.output_item.done",
					output_index: 0,
					item: assistantItem("msg_parent", "Original plan"),
				});
				if (kind === "tool-results") {
					socket.receive({ type: "response.output_item.done", output_index: 1, item: call });
					socket.receive({
						type: "response.output_item.added",
						output_index: 2,
						item: {
							...call,
							id: "fc_partial",
							call_id: "call_partial",
							arguments: '{"unfinished":',
							status: "in_progress",
						},
					});
					socket.receive({
						type: "response.output_item.done",
						output_index: 3,
						item: {
							...call,
							id: "fc_interrupted",
							call_id: "call_interrupted",
							status: "incomplete",
						},
					});
				}
				socket.receive({
					type: "response.incomplete",
					response: { id: "resp_parent", status: "incomplete", incomplete_details: { reason: "steered" } },
				});
				if (kind === "tool-results") {
					await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
					expect(execute).toHaveBeenCalledOnce();
					expect(persistedMessages(manager).map(getMessageText)).toEqual([prompt, "Original plan", resultText]);
					expect(onPayload.mock.calls[1][0]).toMatchObject({
						input: expect.arrayContaining([
							resultInput,
							{ role: "user", content: [{ type: "input_text", text: correction }] },
						]),
					});
					expect(socket.sent[2]).toMatchObject({
						type: "response.create",
						previous_response_id: "resp_parent",
						max_output_tokens: 72,
						input: [resultInput],
					});
				}
				socket.receive({
					type: "response.created",
					response: { id: "resp_successor", previous_response_id: "resp_parent" },
				});
				socket.receive({
					type: "response.output_item.done",
					output_index: 0,
					item: assistantItem("msg_successor", "Brief plan"),
				});
				socket.receive({ type: "response.completed", response: { id: "resp_successor", status: "completed" } });
				await run;

				const resultEntries = kind === "tool-results" ? [["toolResult", resultText]] : [];
				expect(diskAtSuccessorStart).toEqual([
					[prompt, "Original plan", ...resultEntries.map(([, text]) => text), correction],
				]);
				expect(persistedMessages(manager).map((message) => [message.role, getMessageText(message)])).toEqual([
					["user", prompt],
					["assistant", "Original plan"],
					...resultEntries,
					["user", correction],
					["assistant", "Brief plan"],
				]);
				expect(session.pendingMessageCount).toBe(0);
				expect(onPayload).toHaveBeenCalledTimes(2);
				expect(socket.sent).toHaveLength(kind === "tool-results" ? 3 : 2);
				expect(FakeSocket.instances).toHaveLength(1);
				expect(fetch).not.toHaveBeenCalled();
				expect(extensionErrors).not.toHaveBeenCalled();
			} finally {
				for (const socket of FakeSocket.instances) socket.close();
				await session.abort();
				await Promise.allSettled([run]);
			}
		},
	);
});
