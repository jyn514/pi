import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	type LiveSteeringReservation,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import {
	createHarness,
	getAssistantTexts,
	getMessageText,
	getUserTexts,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

const correction = "please change direction";

function holdOriginal(finish: (reservation: LiveSteeringReservation) => AssistantMessage) {
	const entered = Promise.withResolvers<void>();
	const reserved = Promise.withResolvers<LiveSteeringReservation>();
	const release = Promise.withResolvers<void>();
	const step: FauxResponseStep = async (_context, options) => {
		entered.resolve();
		const reservation = await options?.liveSteering?.reserve();
		if (!reservation) throw new Error("Faux provider could not reserve input");
		reserved.resolve(reservation);
		await release.promise;
		return finish(reservation);
	};
	return { entered: entered.promise, reserved: reserved.promise, release: () => release.resolve(), step };
}

const recoveryEntries = (h: Harness) =>
	h.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === "live-steering-recovery");

const retrySettings = { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } };

const noopTool = {
	name: "lookup",
	label: "Lookup",
	description: "Produce a fixed result",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text" as const, text: "found" }], details: {} }),
};

describe("AgentSession live steering", () => {
	const harnesses: Harness[] = [];
	const directories: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const h of harnesses.splice(0)) h.cleanup();
		for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
	});

	async function harness(options: HarnessOptions = {}, persistent = false): Promise<Harness> {
		const path = persistent ? mkdtempSync(join(tmpdir(), "pi-live-steering-")) : undefined;
		if (path) directories.push(path);
		const h = await createHarness({
			...options,
			sessionManager: path ? SessionManager.create(path, path) : undefined,
		});
		harnesses.push(h);
		return h;
	}

	it.each(["expanded skill", "literal skill text", "plain text", "skill without hooks"] as const)(
		"keeps steering that needs skill-path projection in the ordinary queue (%s)",
		async (input) => {
			const blocked = input === "expanded skill" || input === "literal skill text";
			let hostPath: string;
			const fallbacks: string[] = [];
			const projected: string[][] = [];
			const h = await harness({
				tools: [],
				extensionFactories: [
					(pi) => {
						pi.on("live_steering_fallback", (event) => {
							fallbacks.push(event.reason);
						});
						if (input === "skill without hooks") return;
						pi.on("context_with_system", (event) => {
							projected.push(event.messages.filter(({ role }) => role === "user").map(getMessageText));
							for (const message of event.messages) {
								if (message.role !== "user" || typeof message.content === "string") continue;
								for (const part of message.content) {
									if (part.type === "text" && part.text.startsWith('<skill name="lookup" location="')) {
										part.text = part.text.replaceAll(hostPath, "/guest/skills/lookup");
									}
								}
							}
						});
					},
				],
			});
			hostPath = h.tempDir;
			const filePath = join(hostPath, "SKILL.md");
			writeFileSync(filePath, "Look up the answer.");
			vi.spyOn(h.session.resourceLoader, "getSkills").mockReturnValue({
				skills: [
					{
						name: "lookup",
						description: "Look up the answer",
						baseDir: hostPath,
						filePath,
						sourceInfo: { path: filePath, source: "test", scope: "temporary", origin: "top-level" },
						disableModelInvocation: false,
					},
				],
				diagnostics: [],
			});
			const skill = `<skill name="lookup" location="${filePath}">\nReferences are relative to ${hostPath}.\n\nLook up the answer.\n</skill>`;
			const expected = input === "plain text" ? correction : skill;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let reserved: LiveSteeringReservation | undefined;
			h.session.setSteeringMode("all");
			h.setResponses([
				async (_context, options) => {
					// Pending reservation is cancelled when the original response ends.
					void options?.liveSteering?.reserve().then((reservation) => {
						reserved = reservation;
						reservation?.reject();
					});
					entered.resolve();
					await release.promise;
					return fauxAssistantMessage("original answer");
				},
				(context, options) => {
					expect(options?.liveSteeringContinuation).toBeUndefined();
					const expectedText = blocked ? skill.replaceAll(hostPath, "/guest/skills/lookup") : expected;
					expect(context.messages.filter(({ role }) => role === "user").map(getMessageText)).toEqual([
						"start",
						expectedText,
						"later input",
					]);
					return fauxAssistantMessage("ordinary successor");
				},
			]);
			const run = h.session.prompt("start");
			try {
				await entered.promise;
				await h.session.steer(input === "expanded skill" ? "/skill:lookup" : expected);
				await h.session.steer("later input");
				expect(reserved?.message && getMessageText(reserved.message)).toBe(blocked ? undefined : expected);
				expect(h.session.getSteeringMessages()).toEqual([expected, "later input"]);
				release.resolve();
				await run;
				expect(getAssistantTexts(h)).toEqual(["original answer", "ordinary successor"]);
				expect(getUserTexts(h)).toEqual(["start", expected, "later input"]);
				expect(projected).toEqual(
					input === "skill without hooks" ? [] : [["start"], ["start", expected, "later input"]],
				);
				expect(fallbacks).toEqual(blocked ? ["context hook may rewrite skill text"] : []);
			} finally {
				release.resolve();
				await run;
			}
		},
	);

	it("restores only the ordinary occurrence when an identical correction is live", async () => {
		const settledRecovery: unknown[] = [];
		const h = await harness({
			tools: [],
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", (event) => {
						settledRecovery.push(event.pendingSteeringRecovery);
					});
				},
			],
		});
		h.session.setSteeringMode("all");
		const original = holdOriginal((reservation) => {
			reservation.uncertain();
			return fauxAssistantMessage("original answer");
		});
		h.setResponses([original.step]);
		const run = h.session.prompt("start");
		try {
			await original.entered;
			await h.session.steer(correction);
			const reservation = await original.reserved;
			reservation.message.content = "provider's copy";
			expect(h.eventsOfType("queue_update").at(-1)).toMatchObject({ steering: [], steeringInFlight: correction });
			await h.session.steer(correction);
			await h.session.followUp(correction);
			expect(h.session.pendingMessageCount).toBe(2);
			expect(h.session.clearQueue()).toEqual({ steering: [correction], followUp: [correction] });
			expect(h.session.getInFlightSteeringText()).toBe(correction);
			original.release();
			await run;
			expect(h.eventsOfType("queue_update").at(-1)?.steeringInFlight).toBeUndefined();
			expect(getUserTexts(h)).toEqual(["start"]);
			expect(h.session.getPendingSteeringRecovery()).toEqual([
				{ id: expect.any(String), text: correction, disposition: "unknown" },
			]);
			expect(settledRecovery).toEqual([h.session.getPendingSteeringRecovery()]);
			expect(h.session.clearQueue()).toEqual({ steering: [], followUp: [] });
			expect(() => h.session.recordSteeringRecovery()).toThrow("nonpersistent session");
		} finally {
			original.release();
			await run;
		}
	});

	it("does not retry, compact or start queued work after a no-replay error", async () => {
		let beforeSettle = 0;
		const h = await harness({
			settings: retrySettings,
			extensionFactories: [
				(pi) => {
					pi.on("agent_end", () => {
						pi.sendUserMessage("later", { deliverAs: "followUp" });
					});
					pi.on("agent_settled", () => {
						pi.sendUserMessage("deferred");
					});
					pi.on("agent_before_settle", () => {
						beforeSettle++;
						return { continue: true };
					});
				},
			],
		});
		h.setResponses([
			{
				...fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
				retryDisposition: "no-replay",
			},
			fauxAssistantMessage("must not replay"),
		]);
		await h.session.prompt("start");

		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("agent_end").map(({ willRetry }) => willRetry)).toEqual([false]);
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
		expect(h.eventsOfType("compaction_start")).toEqual([]);
		expect(h.session.getFollowUpMessages()).toEqual(["later"]);
		expect(beforeSettle).toBe(0);
	});

	it("keeps recovery in the originating session when writing its custom entry fails", async () => {
		const h = await harness({ settings: retrySettings }, true);
		const original = holdOriginal((reservation) => {
			reservation.uncertain();
			return fauxAssistantMessage("original answer");
		});
		h.setResponses([original.step]);
		const errors: string[] = [];
		await h.session.bindExtensions({ onError: ({ error }) => errors.push(error) });
		const run = h.session.prompt("start");
		try {
			await original.entered;
			await h.session.steer(correction);
			await original.reserved;
			await h.session.steer("ordinary next input");
			const persist = h.sessionManager._persist.bind(h.sessionManager);
			const block = vi.spyOn(h.sessionManager, "_persist").mockImplementation((entry) => {
				if (entry.type === "custom" && entry.customType === "live-steering-recovery")
					throw new Error("disk write failed");
				persist(entry);
			});
			original.release();
			await run;
			const leaf = h.sessionManager.getLeafEntry()!;
			await expect(h.session.navigateTree(leaf.parentId!)).rejects.toThrow("Could not save live steering recovery");
			expect(h.sessionManager.getLeafId()).toBe(leaf.id);
			expect(h.session.getLatestSteeringRecovery()).toMatchObject({ text: correction, disposition: "unknown" });
			await expect(h.session.handoff("failed")).rejects.toThrow("Could not save live steering recovery");
			expect(errors).toContain(
				"Could not save live steering recovery; the input remains available in this session.",
			);
			expect(h.session.getPendingSteeringRecovery()).toEqual([
				{ id: expect.any(String), text: correction, disposition: "unknown" },
			]);
			expect(h.session.getSteeringMessages()).toEqual(["ordinary next input"]);
			expect(recoveryEntries(h)).toEqual([]);

			block.mockRestore();
			const handoff = await h.session.handoff("retry");
			expect(handoff.pending.steering.map(getMessageText)).toEqual(["ordinary next input"]);
			expect(h.session.getPendingSteeringRecovery()).toEqual([]);
			expect(recoveryEntries(h)).toMatchObject([{ data: { text: correction, disposition: "unknown" } }]);
			const replay = SessionManager.open(handoff.sessionFile);
			expect(
				replay
					.getEntries()
					.some((entry) => entry.type === "custom" && entry.customType === "live-steering-recovery"),
			).toBe(true);
			expect(
				replay
					.buildSessionProjection()
					.messages.filter((message) => message.role !== "system")
					.map(getMessageText),
			).toEqual(["start", "original answer"]);
		} finally {
			original.release();
			await run;
		}
	});

	it("closes a tool continuation before performing a pending reload", async () => {
		const h = await harness({ tools: [noopTool], initialActiveToolNames: [noopTool.name] });
		const trace: string[] = [];
		const entered = Promise.withResolvers<void>();
		const output = fauxAssistantMessage(fauxToolCall(noopTool.name, {}, { id: "call-reload" }), {
			stopReason: "toolUse",
		});
		h.setResponses([
			async (_context, options) => {
				entered.resolve();
				const reservation = await options?.liveSteering?.reserve();
				if (!reservation) throw new Error("Faux provider could not reserve input");
				await h.session.requestReload(async () => {
					trace.push("reload");
				});
				options?.liveSteering?.offer({
					kind: "tool-results",
					close: () => {
						trace.push("close");
						reservation.reject();
					},
				});
				return output;
			},
			(context, options) => {
				trace.push("fresh request");
				expect(options?.liveSteeringContinuation).toBeUndefined();
				expect(context.messages.filter((message) => message.role !== "system").map(({ role }) => role)).toEqual([
					"user",
					"assistant",
					"toolResult",
					"user",
				]);
				return fauxAssistantMessage("after reload");
			},
		]);
		const run = h.session.prompt("start");
		await entered.promise;
		await h.session.steer(correction);
		await run;

		expect(trace).toEqual(["close", "reload", "fresh request"]);
		expect(h.eventsOfType("tool_execution_end")).toHaveLength(1);
		expect(getUserTexts(h)).toEqual(["start", correction]);
	});

	it("records the confirmed automatic correction before processing a pending reload", async () => {
		const h = await harness();
		const trace: string[] = [];
		const entered = Promise.withResolvers<void>();
		h.session.subscribe((event) => {
			if (
				event.type === "message_end" &&
				event.message.role === "user" &&
				getMessageText(event.message) === correction
			) {
				trace.push("correction");
			}
		});
		h.setResponses([
			async (_context, options) => {
				entered.resolve();
				const reservation = await options?.liveSteering?.reserve();
				if (!reservation) throw new Error("Faux provider could not reserve input");
				await h.session.requestReload(async () => {
					trace.push("reload");
				});
				reservation.confirm();
				options?.liveSteering?.offer({
					kind: "automatic",
					ready: Promise.resolve(true),
					close: () => {
						trace.push("close");
					},
				});
				return fauxAssistantMessage("original answer");
			},
			(context, options) => {
				trace.push("fresh request");
				expect(options?.liveSteeringContinuation).toBeUndefined();
				expect(context.messages.filter((message) => message.role !== "system").map(getMessageText)).toEqual([
					"start",
					"original answer",
					correction,
				]);
				return fauxAssistantMessage("after reload");
			},
		]);
		const run = h.session.prompt("start");
		await entered.promise;
		await h.session.steer(correction);
		await run;

		expect(trace).toEqual(["correction", "reload", "close", "fresh request"]);
		expect(getUserTexts(h)).toEqual(["start", correction]);
	});

	it.each([
		"unchanged",
		"tools changed",
		"append failed",
		"reload in payload hook",
		"history read in payload hook",
	] as const)("prepares an isolated tool continuation and checks the real correction (%s)", async (change) => {
		let hookCalls = 0;
		let reloadCalls = 0;
		const latestUserSeen: string[] = [];
		const declineBeforeSend = change === "reload in payload hook" || change === "history read in payload hook";
		let requestReload: (() => Promise<void>) | undefined;
		const h = await harness(
			{
				tools: [noopTool],
				initialActiveToolNames: [noopTool.name],
				extensionFactories: [
					(pi) => {
						pi.on("message_end", (event) => {
							if (
								change === "tools changed" &&
								event.message.role === "user" &&
								getMessageText(event.message) === correction
							) {
								pi.setActiveTools([]);
							}
						});
						pi.on("before_provider_request", async (_event, ctx) => {
							hookCalls++;
							if (hookCalls === 2) await requestReload?.();
							if (change === "history read in payload hook") {
								const entry = ctx.sessionManager
									.getBranch()
									.findLast((e) => e.type === "message" && e.message.role === "user");
								if (entry?.type === "message") latestUserSeen.push(getMessageText(entry.message));
							}
						});
					},
				],
			},
			true,
		);
		if (change === "reload in payload hook") {
			requestReload = () =>
				h.session.requestReload(async () => {
					reloadCalls++;
				});
		}
		const originalCall = fauxAssistantMessage(fauxToolCall(noopTool.name, {}, { id: "call-lookup" }), {
			stopReason: "toolUse",
		});
		const entered = Promise.withResolvers<void>();
		let reserved: LiveSteeringReservation | undefined;
		const outputs: string[][] = [];
		let stagedBeforeAppend: string[] = [];
		let boundReady: boolean | undefined;
		let allowedToSend: boolean | undefined;
		let stagedClosed = false;
		const underlying = h.session.agent.streamFunction;
		h.session.agent.streamFunction = async (model, context, options) => {
			await options?.onPayload?.({ input: context.messages }, model);
			outputs.push(getCurrentTools(context.messages).map(({ name }) => name));
			if (!options?.liveSteeringContinuation) return underlying(model, context, options);
			stagedBeforeAppend = context.messages.filter((message) => message.role !== "system").map(({ role }) => role);
			expect(getUserTexts(h)).toEqual(["start"]);
			allowedToSend = await options.canSendStagedSteering?.();
			if (allowedToSend) {
				reserved?.confirm();
				boundReady = await options.onLiveSteeringReady?.();
				if (boundReady) return underlying(model, context, options);
			} else {
				// The fake has definitive proof that closing before create prevents delivery.
				reserved?.reject();
			}
			options.onLiveSteeringDeclined?.();
			const finished = createAssistantMessageEventStream();
			finished.end(fauxAssistantMessage("unpublished"));
			return finished;
		};
		h.setResponses([
			async (_context, options) => {
				entered.resolve();
				reserved = await options?.liveSteering?.reserve();
				if (!reserved) throw new Error("Faux provider could not reserve input");
				options?.liveSteering?.offer({
					kind: "tool-results",
					close: () => {
						stagedClosed = true;
					},
				});
				return originalCall;
			},
			fauxAssistantMessage("visible successor"),
		]);
		if (change === "append failed") {
			const persist = h.sessionManager._persist.bind(h.sessionManager);
			vi.spyOn(h.sessionManager, "_persist").mockImplementation((entry) => {
				if (
					entry.type === "message" &&
					entry.message.role === "user" &&
					getMessageText(entry.message) === correction
				) {
					throw new Error("correction write failed");
				}
				persist(entry);
			});
		}
		const run = h.session.prompt("start");
		await entered.promise;
		await h.session.steer(correction);
		await run;

		expect(stagedBeforeAppend).toEqual(["user", "assistant", "toolResult", "user"]);
		expect(stagedClosed).toBe(true);
		expect(h.eventsOfType("tool_execution_end")).toHaveLength(1);
		expect(allowedToSend).toBe(!declineBeforeSend);
		expect(boundReady).toBe(declineBeforeSend ? undefined : change === "unchanged");
		if (change === "history read in payload hook") expect(latestUserSeen).toEqual(["start", "start", correction]);
		const committedUsers = change === "append failed" ? ["start"] : ["start", correction];
		expect(getUserTexts(h)).toEqual(committedUsers);
		for (const type of ["message_start", "message_end"] as const) {
			expect(
				h
					.eventsOfType(type)
					.map(({ message }) => message)
					.filter(({ role }) => role === "user")
					.map(getMessageText),
			).toEqual(committedUsers);
		}
		expect(hookCalls).toBe(change === "tools changed" || declineBeforeSend ? 3 : 2);
		expect(reloadCalls).toBe(change === "reload in payload hook" ? 1 : 0);
		expect(outputs).toEqual(
			change === "tools changed"
				? [["lookup"], ["lookup"], []]
				: declineBeforeSend
					? [["lookup"], ["lookup"], ["lookup"]]
					: [["lookup"], ["lookup"]],
		);
		if (change === "append failed") {
			expect(recoveryEntries(h)).toMatchObject([{ data: { text: correction, disposition: "confirmed" } }]);
			expect(getAssistantTexts(h)).toEqual([""]);
			expect(h.session.messages.filter((message) => message.role === "user").map(getMessageText)).toEqual(["start"]);
			expect(h.eventsOfType("agent_end").at(-1)).toMatchObject({
				willRetry: false,
				noAutomaticContinuation: true,
			});
		} else {
			expect(recoveryEntries(h)).toEqual([]);
			expect(getAssistantTexts(h)).toEqual(["", "visible successor"]);
		}
	});
});
