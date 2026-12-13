import type {
	AssistantMessage,
	LiveSteeringReservation,
	SimpleStreamOptions,
	UserMessage,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { Agent, type AgentEvent, type AgentMessage, type AgentOptions } from "../src/index.ts";

const model = {
	id: "test-model",
	name: "Test model",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "http://localhost:0",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4000,
	maxTokens: 1000,
} as const;

const user = (content: string): UserMessage => ({ role: "user", content, timestamp: 0 });

function assistant(text: string, outcome?: { kind: "tool"; id: string } | { kind: "abort" }): AssistantMessage {
	const toolCallId = outcome?.kind === "tool" ? outcome.id : undefined;
	return {
		role: "assistant",
		content: [
			{ type: "text", text },
			...(toolCallId ? [{ type: "toolCall" as const, id: toolCallId, name: "test_tool", arguments: {} }] : []),
		],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...model.cost, cost: { ...model.cost, total: 0 }, totalTokens: 0 },
		stopReason: toolCallId ? "toolUse" : outcome ? "aborted" : "stop",
		timestamp: 0,
	};
}

function transcript(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap((message) => {
		switch (message.role) {
			case "user": {
				const text =
					typeof message.content === "string"
						? message.content
						: message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
				return [`user:${text}`];
			}
			case "assistant":
				return message.content.flatMap((block) => (block.type === "text" ? [`assistant:${block.text}`] : []));
			case "toolResult":
				return [`result:${message.toolCallId}`];
			default:
				return [];
		}
	});
}

type Request = {
	messages: string[];
	options: SimpleStreamOptions;
};

type Reply =
	| { kind: "assistant"; message: AssistantMessage; nextReservation?: LiveSteeringReservation }
	| { kind: "decline" };

function recordingTool(executions: string[]) {
	return {
		name: "test_tool",
		label: "test_tool",
		description: "Record a tool execution",
		parameters: obj({}),
		execute: async (id: string) => {
			executions.push(id);
			return { content: [{ type: "text" as const, text: `result:${id}` }], details: {} };
		},
	};
}

async function startHandoff(
	kind: "automatic" | "tool-results",
	next: (request: Request, index: number, reservation: LiveSteeringReservation) => Promise<Reply>,
	config: Pick<AgentOptions, "finishTurn" | "prepareNextTurnWithContext" | "prepareRequest"> = {},
) {
	const firstRequest = Promise.withResolvers<Request>();
	const completeOriginal = Promise.withResolvers<void>();
	const requests: Request[] = [];
	const events: AgentEvent[] = [];
	const recordedIds: string[] = [];
	const executions: string[] = [];
	let firstReservation: LiveSteeringReservation | undefined;
	const agent = new Agent({
		...config,
		initialState: { model: { ...model, input: [...model.input] }, tools: [recordingTool(executions)] },
		steeringMode: "all",
		streamFn: async (_model, { messages }, options) => {
			if (!options) throw new Error("Agent did not supply stream options");
			const request: Request = { messages: transcript(messages), options };
			const index = requests.push(request) - 1;
			const stream = createAssistantMessageEventStream();
			if (index === 0) {
				firstRequest.resolve(request);
				await completeOriginal.promise;
			}
			if (!firstReservation) throw new Error("First request has no live steering reservation");
			const reply: Reply =
				index === 0
					? {
							kind: "assistant",
							message: assistant(
								"original",
								kind === "tool-results" ? { kind: "tool", id: "parent-call" } : undefined,
							),
							nextReservation: firstReservation,
						}
					: await next(request, index, firstReservation);
			if (reply.kind === "decline") {
				options.onLiveSteeringDeclined?.();
				stream.end(assistant("fenced"));
				return stream;
			}
			const { message, nextReservation } = reply;
			stream.push({ type: "start", partial: message });
			if (message.stopReason === "aborted" || message.stopReason === "error") {
				stream.push({ type: "error", reason: message.stopReason, error: message });
			} else if (message.stopReason !== "pending") {
				stream.push({ type: "done", reason: message.stopReason, message });
			}
			if (nextReservation) {
				const nextKind = index === 0 ? kind : "automatic";
				// Simulate a correlated successor only after the parent has finished.
				if (nextKind === "automatic") nextReservation.confirm();
				options.liveSteering?.offer({
					kind: nextKind,
					ready: nextKind === "automatic" ? Promise.resolve(true) : undefined,
					close() {},
				});
			}
			return stream;
		},
	});
	agent.subscribe((event) => {
		events.push(event);
		if (event.type === "message_end" && event.message.role === "user") {
			const id = agent.getEmittingInputId();
			if (id !== undefined) recordedIds.push(id);
		}
	});
	const run = agent.prompt("start");
	const { options } = await firstRequest.promise;
	if (!options.liveSteering) throw new Error("Original response cannot reserve live steering");
	const correction = user("correction");
	const firstId = agent.steer(correction);
	firstReservation = await options.liveSteering.reserve();
	if (!firstReservation) throw new Error("Original response could not reserve the correction");
	return {
		agent,
		run,
		requests,
		events,
		recordedIds,
		executions,
		firstId,
		correction,
		complete: completeOriginal.resolve,
	};
}

const original = ["user:start", "assistant:original"];
const preview = [...original, "result:parent-call", "user:correction"];

describe("Agent live steering handoff", () => {
	it("gives each adopted successor priority over an identical later steer and a follow-up", async () => {
		const ready: (boolean | undefined)[] = [];
		const test = await startHandoff(
			"automatic",
			async ({ options }, index) => {
				if (index <= 2) ready.push(await options.onLiveSteeringReady?.());
				const nextReservation = index === 1 ? await options.liveSteering?.reserve() : undefined;
				if (index === 1 && !nextReservation)
					throw new Error("Adopted successor could not reserve the second correction");
				return { kind: "assistant", message: assistant(`answer ${index}`), nextReservation };
			},
			{
				finishTurn: ({ message }) =>
					message.content[0]?.type === "text" && message.content[0].text === "original"
						? { action: "continue" }
						: undefined,
			},
		);
		const secondId = test.agent.steer(test.correction);
		const followUpId = test.agent.followUp(user("follow-up"));
		test.complete();
		await test.run;

		const firstSuccessor = [...original, "user:correction"];
		const secondSuccessor = [...firstSuccessor, "assistant:answer 1", "user:correction"];
		const followUp = [...secondSuccessor, "assistant:answer 2", "user:follow-up"];
		expect(ready).toEqual([true, true]);
		expect(test.requests.map(({ options, messages }) => [options.liveSteeringContinuation?.kind, messages])).toEqual([
			[undefined, ["user:start"]],
			["automatic", firstSuccessor],
			["automatic", secondSuccessor],
			[undefined, followUp],
		]);
		expect(test.recordedIds.slice(1)).toEqual([test.firstId, secondId, followUpId]);
		expect(transcript(test.agent.state.messages)).toEqual([...followUp, "assistant:answer 3"]);
	});

	it("finishes an adopted successor and pairs its tool result when the next steer becomes uncertain", async () => {
		const test = await startHandoff("automatic", async ({ options }) => {
			if (!(await options.onLiveSteeringReady?.())) throw new Error("Successor not adopted");
			const second = await options.liveSteering?.reserve();
			if (!second) throw new Error("Adopted successor could not reserve the second correction");
			second.uncertain();
			return { kind: "assistant", message: assistant("successor", { kind: "tool", id: "successor-call" }) };
		});
		const secondId = test.agent.steer(user("uncertain"));
		test.agent.followUp(user("follow-up"));
		test.complete();
		await test.run;

		const turns = test.events.filter((event) => event.type === "turn_end");
		const end = test.events.find((event) => event.type === "agent_end");
		expect(test.executions).toEqual(["successor-call"]);
		expect(turns.map(({ toolResults }) => toolResults.map(({ toolCallId }) => toolCallId))).toEqual([
			[],
			["successor-call"],
		]);
		expect(end?.noAutomaticContinuation).toBe(true);
		expect(transcript(end?.messages ?? [])).toEqual([
			...original,
			"user:correction",
			"assistant:successor",
			"result:successor-call",
		]);
		expect(test.requests).toHaveLength(2);
		expect(test.agent.getQuarantinedInputs()).toMatchObject([{ id: secondId, disposition: "unknown" }]);
		expect(test.agent.getQueuedInputs("followUp")).toHaveLength(1);
	});

	it("emits the terminal turn of a successor aborted after adoption", async () => {
		const test = await startHandoff("automatic", async ({ options }) => {
			if (!(await options.onLiveSteeringReady?.())) throw new Error("Successor not adopted");
			test.agent.abort();
			return { kind: "assistant", message: assistant("aborted successor", { kind: "abort" }) };
		});
		test.complete();
		await test.run;

		const turns = test.events.filter((event) => event.type === "turn_end");
		expect(turns.map(({ message }) => (message.role === "assistant" ? message.stopReason : message.role))).toEqual([
			"stop",
			"aborted",
		]);
		expect(test.requests).toHaveLength(2);
		const end = test.events.find((event) => event.type === "agent_end");
		expect(transcript(end?.messages ?? [])).toEqual([...original, "user:correction", "assistant:aborted successor"]);
	});

	it("fences an unconfirmed tool preview before declaring a changed tool loadout or attempting a request", async () => {
		const test = await startHandoff("tool-results", async () => ({ kind: "decline" }), {
			prepareNextTurnWithContext: ({ context, stagedSteering }) =>
				stagedSteering ? { context: { ...context, tools: [] } } : undefined,
		});
		test.complete();
		await test.run;

		expect(test.executions).toEqual(["parent-call"]);
		expect(test.requests).toHaveLength(1);
		expect(
			test.events.some(
				(event) =>
					event.type === "message_end" && event.message.role === "system" && event.message.toolsRemoved?.length,
			),
		).toBe(false);
		expect(test.recordedIds.slice(1)).toEqual([]);
		expect(test.agent.getQuarantinedInputs()).toMatchObject([{ id: test.firstId, disposition: "unknown" }]);
		expect(test.events.find((event) => event.type === "agent_end")?.noAutomaticContinuation).toBe(true);
	});

	it("does not run calls or drain the queue if a message_end observer rewrites a no-replay error's stop reason", async () => {
		const started = Promise.withResolvers<void>();
		const complete = Promise.withResolvers<void>();
		const executions: string[] = [];
		const events: AgentEvent[] = [];
		let requests = 0;
		let rewritten = false;
		const agent = new Agent({
			initialState: { model: { ...model, input: [...model.input] }, tools: [recordingTool(executions)] },
			streamFn: async () => {
				const stream = createAssistantMessageEventStream();
				if (++requests === 1) {
					started.resolve();
					await complete.promise;
					const error: AssistantMessage = {
						...assistant("unknown create outcome", { kind: "tool", id: "uncertain-call" }),
						stopReason: "error",
						retryDisposition: "no-replay",
					};
					stream.push({ type: "error", reason: "error", error });
				} else {
					stream.push({ type: "done", reason: "stop", message: assistant("unexpected request") });
				}
				return stream;
			},
		});
		agent.subscribe((event) => {
			events.push(event);
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason === "error"
			) {
				event.message.stopReason = "toolUse";
				rewritten = true;
			}
		});
		const run = agent.prompt("start");
		await started.promise;
		const followUpId = agent.followUp(user("follow-up"));
		complete.resolve();
		await run;

		expect(rewritten).toBe(true);
		expect(executions).toEqual([]);
		expect(requests).toBe(1);
		expect(agent.getQueuedInputs("followUp")).toMatchObject([{ id: followUpId }]);
		expect(events.filter((event) => event.type === "turn_end").map(({ toolResults }) => toolResults)).toEqual([[]]);
		expect(events.find((event) => event.type === "agent_end")?.noAutomaticContinuation).toBe(true);
	});

	it.each(["invalidated", "aborted"] as const)(
		"records the correction once without exposing a successor when a tool preview is %s during validation",
		async (failure) => {
			const ready: (boolean | undefined)[] = [];
			const visibleAtPreview: string[][] = [];
			const test = await startHandoff(
				"tool-results",
				async ({ options }, index, first) => {
					if (index === 1) {
						visibleAtPreview.push(transcript(test.agent.state.messages));
						first.confirm();
						const valid = await options.onLiveSteeringReady?.();
						ready.push(valid);
						return valid
							? { kind: "assistant", message: assistant("unexpected successor") }
							: { kind: "decline" };
					}
					return { kind: "assistant", message: assistant("ordinary fallback") };
				},
				{
					prepareNextTurnWithContext: ({ context }) => ({
						context: { ...context, messages: [...context.messages] },
					}),
					prepareRequest: ({ stagedSteering }) =>
						stagedSteering
							? {
									validateStagedSteering: async () => {
										await Promise.resolve();
										if (failure === "invalidated") return false;
										test.agent.abort();
										return true;
									},
								}
							: undefined,
				},
			);
			test.complete();
			await test.run;

			expect(visibleAtPreview).toEqual([[...original, "result:parent-call"]]);
			expect(ready).toEqual([false]);
			expect(test.executions).toEqual(["parent-call"]);
			expect(test.recordedIds.slice(1)).toEqual([test.firstId]);
			const end = test.events.find((event) => event.type === "agent_end");
			if (failure === "invalidated") {
				expect(test.requests.map(({ messages }) => messages)).toEqual([["user:start"], preview, preview]);
				expect(test.requests.map(({ options }) => options.liveSteeringContinuation?.kind)).toEqual([
					undefined,
					"tool-results",
					undefined,
				]);
				expect(transcript(end?.messages ?? [])).toEqual([...preview, "assistant:ordinary fallback"]);
				expect(test.events.filter((event) => event.type === "live_steering_fallback")).toEqual([
					{
						type: "live_steering_fallback",
						reason: "The proposed successor could not be used for the next request",
					},
				]);
			} else {
				expect(test.events.some((event) => event.type === "live_steering_fallback")).toBe(false);
				expect(test.requests.map(({ messages }) => messages)).toEqual([["user:start"], preview]);
				expect(end?.noAutomaticContinuation).toBe(true);
				expect(transcript(end?.messages ?? [])).toEqual(preview);
			}
		},
	);
});
