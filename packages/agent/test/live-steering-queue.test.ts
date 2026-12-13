import type { AssistantMessage, LiveSteeringReservation, Model, UserMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { Agent, type AgentOptions, type StreamFn } from "../src/index.ts";

const model: Model<"openai-responses"> = {
	id: "test",
	name: "test",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 2048,
	maxTokens: 1024,
};

const assistant: AssistantMessage = {
	role: "assistant",
	content: [],
	api: "openai-responses",
	provider: "openai",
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
	timestamp: 0,
};

const user = (content: string): UserMessage => ({ role: "user", content, timestamp: 1 });
const userFromBlock = (text: string): UserMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp: 1,
});

async function startAgent(
	options: Omit<AgentOptions, "streamFn"> = {},
	adoptSuccessor?: (request: NonNullable<Parameters<StreamFn>[2]>) => Promise<void>,
) {
	const first = Promise.withResolvers<{
		request: Parameters<StreamFn>[2];
		complete: () => void;
	}>();
	let callCount = 0;
	const agent = new Agent({
		...options,
		initialState: { model, ...options.initialState },
		streamFn: async (_model, _context, request) => {
			const stream = createAssistantMessageEventStream();
			let completed = false;
			const complete = () => {
				if (completed) return;
				completed = true;
				stream.push({ type: "done", reason: "stop", message: { ...assistant } });
			};
			if (++callCount === 1) {
				first.resolve({ request, complete });
			} else {
				if (request?.onLiveSteeringReady) {
					if (await request.onLiveSteeringReady()) await adoptSuccessor?.(request);
					else request.onLiveSteeringDeclined?.();
				}
				complete();
			}
			return stream;
		},
	});
	const run = agent.prompt(user("start"));
	const { request, complete } = await first.promise;
	if (!request?.liveSteering) {
		complete();
		await run;
		throw new Error("First request did not expose a live steering capability");
	}
	return { agent, run, liveSteering: request.liveSteering, complete };
}

describe("Agent live steering queue", () => {
	it("removes a restorable occurrence without removing identical messages", () => {
		const agent = new Agent({
			streamFn: () => {
				throw new Error("No provider expected");
			},
		});
		const shared = user("same object");
		const first = agent.steer(shared);
		const second = agent.steer(shared);
		const followUp = agent.followUp(shared);
		expect(new Set([first, second, followUp]).size).toBe(3);
		expect(agent.removeQueuedInput(second)).toBe(shared);
		expect(agent.removeQueuedInput(second)).toBeUndefined();
		expect(agent.getQueuedInputs("steering")).toEqual([{ id: first, message: shared }]);
		expect(agent.getQueuedInputs("followUp")).toEqual([{ id: followUp, message: shared }]);
		expect(agent.takeQueuedMessages()).toMatchObject({ steering: [shared], followUp: [shared] });
	});

	it("hides a reserved occurrence and releases it in place ahead of an identical admission", async () => {
		const { agent, run, liveSteering, complete } = await startAgent({ steeringMode: "all" });
		try {
			const visible: string[][] = [];
			agent.onSteeringQueueChanged = () => visible.push(agent.getQueuedInputs("steering").map(({ id }) => id));
			const shared = user("same object");
			const next = liveSteering.reserve();
			const first = agent.steer(shared);
			const reservation = await next;
			expect(reservation?.message).toEqual(shared);
			expect(agent.hasQueuedMessages("steering")).toBe(false);
			expect(agent.peekQueuedMessages()).toEqual([]);
			expect(agent.removeQueuedInput(first)).toBeUndefined();
			const second = agent.steer(shared);
			const received: string[] = [];
			agent.subscribe((event) => {
				if (event.type === "message_start" && event.message === shared) {
					const id = agent.getEmittingInputId();
					if (id) received.push(id);
				}
			});
			reservation?.reject();
			reservation?.reject();
			reservation?.confirm();
			expect(visible).toEqual([[], [first, second]]);
			expect(agent.getQueuedInputs("steering").map(({ id }) => id)).toEqual([first, second]);
			complete();
			await run;
			expect(received).toEqual([first, second]);
			expect(agent.getQuarantinedInputs()).toEqual([]);
		} finally {
			complete();
			await run;
		}
	});

	it.each(["one-at-a-time", "all"] as const)(
		"%s: waits behind an image, not for follow-up work",
		async (steeringMode) => {
			const { agent, run, liveSteering, complete } = await startAgent({ steeringMode });
			try {
				const next = liveSteering.reserve();
				agent.followUp(user("follow-up"));
				const image: UserMessage = {
					role: "user",
					content: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }],
					timestamp: 1,
				};
				const older = agent.steer(image);
				const correction = user("steer");
				const later = agent.steer(correction);
				await Promise.resolve();
				expect(agent.getQueuedInputs("steering").map(({ id }) => id)).toEqual([older, later]);
				expect(agent.removeQueuedInput(older)).toBe(image);
				const reservation = await next;
				expect(reservation?.message).toEqual(correction);
				reservation?.reject();
			} finally {
				complete();
				await run;
			}
		},
	);

	it("reports an observed ordinary-only occurrence once, without skipping it", async () => {
		const { agent, run, liveSteering, complete } = await startAgent({ steeringMode: "all" });
		try {
			const fallbacks: string[] = [];
			const delivered: string[] = [];
			const message = user("same message");
			agent.subscribe((event) => {
				if (event.type === "live_steering_fallback") fallbacks.push(event.reason);
				if (event.type === "message_end" && event.message === message) {
					delivered.push(agent.getEmittingInputId()!);
				}
			});
			const pending = liveSteering.reserve();
			const first = agent.steer(message, { blockLiveSteering: "ordinary delivery needed" });
			await Promise.resolve();
			const second = agent.steer(message);
			await Promise.resolve();
			expect(agent.getQueuedInputs("steering").map(({ id }) => id)).toEqual([first, second]);
			complete();
			await run;
			expect(await pending).toBeUndefined();
			expect(fallbacks).toEqual(["ordinary delivery needed"]);
			expect(delivered).toEqual([first, second]);
		} finally {
			complete();
			await run;
		}
	});

	it("does not offer an older non-user message or bypass it in all mode", async () => {
		const { agent, run, liveSteering, complete } = await startAgent({ steeringMode: "all" });
		try {
			const system = { role: "system", content: "older instructions", timestamp: 1 } as const;
			const older = agent.steer(system);
			const correction = user("steer");
			const later = agent.steer(correction);
			const pending = liveSteering.reserve();
			await Promise.resolve();
			expect(agent.getQueuedInputs("steering").map(({ id }) => id)).toEqual([older, later]);
			// Ordinary one-at-a-time ordering gives user input priority over this older system input.
			agent.steeringMode = "one-at-a-time";
			const reservation = await pending;
			expect(reservation?.message).toEqual(correction);
			reservation?.reject();
		} finally {
			complete();
			await run;
		}
	});

	it("keeps an uncertain occurrence out of clear, restore, handoff, and reset", async () => {
		const { agent, run, liveSteering, complete } = await startAgent({ steeringMode: "all" });
		let id: string;
		const correction = user("unknown delivery");
		const later = user("ordinary queued input");
		try {
			id = agent.steer(correction);
			const reservation = await liveSteering.reserve();
			expect(reservation?.message).toEqual(correction);
			agent.clearAllQueues();
			reservation?.uncertain();
			reservation?.reject();
			agent.steer(later);
			expect(agent.removeQueuedInput(id)).toBeUndefined();
			expect(agent.getQuarantinedInputs()).toEqual([{ id, message: correction, disposition: "unknown" }]);
		} finally {
			complete();
			await run;
		}
		expect(agent.takeQueuedMessages()).toMatchObject({ steering: [later], followUp: [] });
		agent.clearAllQueues();
		agent.reset();
		expect(agent.getQuarantinedInputs()).toEqual([{ id, message: correction, disposition: "unknown" }]);
		agent.removeQuarantinedInput(id);
		expect(agent.getQuarantinedInputs()).toEqual([]);
	});

	it.each([false, true])("keeps exact confirmed ownership when append fails=%s", async (appendFails) => {
		const shared = userFromBlock("same object");
		const borrowedBySuccessor: UserMessage[] = [];
		let reservation: LiveSteeringReservation | undefined;
		const { agent, run, liveSteering, complete } = await startAgent({ steeringMode: "all" }, async (request) => {
			const laterReservation = await request.liveSteering?.reserve();
			if (!laterReservation) return;
			borrowedBySuccessor.push(laterReservation.message);
			reservation?.uncertain();
			reservation?.reject();
			laterReservation.reject();
		});
		try {
			const first = agent.steer(shared);
			reservation = await liveSteering.reserve();
			const second = agent.steer(shared);
			const attempted: (string | undefined)[] = [];
			const recoveredAtEnd: string[] = [];
			agent.subscribe((event) => {
				if (event.type === "agent_end") recoveredAtEnd.push(...agent.getQuarantinedInputs().map(({ id }) => id));
				if (event.type !== "message_end" || event.message.role !== "user") return;
				attempted.push(agent.getEmittingInputId());
				if (appendFails) {
					agent.state.messages = [...agent.state.messages];
					const part = typeof event.message.content === "string" ? undefined : event.message.content[0];
					if (part?.type === "text") part.text = "observer rewrite";
					throw new Error("transcript append failed");
				}
				agent.markInputRecorded(event.message);
				agent.markInputRecorded(event.message);
			});
			liveSteering.offer({
				kind: "automatic",
				ready: Promise.resolve().then(() => {
					reservation?.confirm();
					return true;
				}),
				close() {},
			});
			complete();
			await run;
			if (appendFails) {
				expect(attempted).toEqual([first]);
				expect(borrowedBySuccessor).toEqual([]);
				expect(recoveredAtEnd).toEqual([first]);
				expect(agent.state.messages.filter(({ role }) => role === "user")).toEqual([user("start")]);
				expect(agent.getQuarantinedInputs()).toEqual([
					{ id: first, message: userFromBlock("same object"), disposition: "confirmed" },
				]);
				expect(agent.getQueuedInputs("steering")).toEqual([{ id: second, message: shared }]);
			} else {
				expect(attempted).toEqual([first, second]);
				expect(borrowedBySuccessor).toEqual([shared]);
				expect(agent.getQuarantinedInputs()).toEqual([]);
			}
		} finally {
			complete();
			await run;
		}
	});

	it("fences a synthetic failure when the stream exits with an unresolved reservation", async () => {
		const { agent, run, liveSteering, complete } = await startAgent();
		const correction = user("unresolved delivery");
		try {
			const id = agent.steer(correction);
			const reservation = await liveSteering.reserve();
			expect(reservation?.message).toEqual(correction);
			let threw = false;
			agent.subscribe((event) => {
				if (event.type === "message_end" && event.message.role === "assistant" && !threw) {
					threw = true;
					throw new Error("observer failed before delivery settled");
				}
			});
			complete();
			await run;
			expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", retryDisposition: "no-replay" });
			expect(agent.getQuarantinedInputs()).toEqual([{ id, message: correction, disposition: "unknown" }]);
		} finally {
			complete();
			await run;
		}
	});

	it("settles a request waiting for input on run abort without borrowing a later admission", async () => {
		const { agent, run, liveSteering, complete } = await startAgent();
		try {
			const pending = liveSteering.reserve();
			agent.abort();
			const correction = user("after abort");
			const id = agent.steer(correction);
			expect(await pending).toBeUndefined();
			expect(agent.getQueuedInputs("steering")).toEqual([{ id, message: correction }]);
		} finally {
			complete();
			await run;
		}
	});
});
