import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

describe("extension calls to codemode", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	async function setup() {
		const extension = (pi: ExtensionAPI) => {
			pi.registerTool({
				name: "bridge",
				label: "Bridge",
				description: "Calls codemode.",
				parameters: Type.Object({}),
				execute: async (_id, _params, _signal, _update, ctx) => {
					const outcome = await ctx.executeTool("codemode", { code: 'return "nested success";' });
					return outcome.result;
				},
			});
			pi.registerTool({
				name: "caller",
				label: "Caller",
				description: "Calls another tool.",
				parameters: Type.Object({
					via: Type.Union([Type.Literal("direct"), Type.Literal("bridge"), Type.Literal("child")]),
				}),
				execute: async (_id, { via }, _signal, _update, ctx) => {
					if (via === "child") {
						const child = await createHarness({
							initialActiveToolNames: ["codemode"],
							extensionFactories: [createCodemodeExtension()],
						});
						harnesses.push(child);
						child.setResponses([
							fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "child success";' })], {
								stopReason: "toolUse",
							}),
							fauxAssistantMessage("done"),
						]);
						await child.session.prompt("Run the script");
						const result = getToolResult(child, "codemode");
						return { content: result.content, details: {}, isError: result.isError };
					}
					const outcome = await ctx.executeTool(
						via === "bridge" ? "bridge" : "codemode",
						via === "bridge" ? {} : { code: 'return "nested success";' },
					);
					return outcome.result;
				},
			});
		};
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension(), extension],
		});
		harnesses.push(harness);
		return harness;
	}

	it.each(["direct", "bridge", "child"] as const)("runs codemode through %s", async (via) => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("caller", { via })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("Run a script");
		const result = getToolResult(harness, "caller");
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain(via === "child" ? "child success" : "nested success");
	});

	it("runs a dependent call through an intermediary when another worker is free", async () => {
		const previous = process.env.PI_CODEMODE_MAX_WORKERS;
		process.env.PI_CODEMODE_MAX_WORKERS = "2";
		try {
			const harness = await setup();
			harness.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("codemode", { code: 'return await tools.caller({ via: "bridge" });' })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("Run a nested script");
			const result = getToolResult(harness, "codemode");
			expect(result.isError).toBe(false);
			expect(getMessageText(result)).toContain("nested success");
		} finally {
			if (previous === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
			else process.env.PI_CODEMODE_MAX_WORKERS = previous;
		}
	});

	it.each(["bridge", "child"] as const)(
		"fails a dependent %s call promptly at capacity, while an independent call waits and succeeds",
		async (via) => {
			const previous = process.env.PI_CODEMODE_MAX_WORKERS;
			process.env.PI_CODEMODE_MAX_WORKERS = "1";
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered!: () => void;
			const ready = new Promise<void>((resolve) => {
				entered = resolve;
			});
			let dependentText = "";
			let dependentError = false;
			let child: Harness;
			const extension = (pi: ExtensionAPI) => {
				pi.registerTool({
					name: "dependent",
					label: "Dependent",
					description: "Calls codemode then waits.",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, _update, ctx) => {
						if (via === "child") {
							await child.session.prompt("Run child script");
							const result = getToolResult(child, "codemode");
							dependentText = getMessageText(result);
							dependentError = result.isError;
						} else {
							const outcome = await ctx.executeTool("bridge", {});
							dependentText = outcome.result.content
								.map((block) => (block.type === "text" ? block.text : ""))
								.join("\n");
							dependentError = outcome.isError;
						}
						entered();
						await held;
						return { content: [{ type: "text", text: "released" }], details: {} };
					},
				});
				pi.registerTool({
					name: "bridge",
					label: "Bridge",
					description: "Calls codemode.",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, _update, ctx) =>
						(await ctx.executeTool("codemode", { code: 'return "bridge success";' })).result,
				});
			};
			try {
				const parent = await createHarness({
					initialActiveToolNames: ["codemode"],
					extensionFactories: [createCodemodeExtension(), extension],
				});
				const independent = await createHarness({
					initialActiveToolNames: ["codemode"],
					extensionFactories: [createCodemodeExtension(), extension],
				});
				child = await createHarness({
					initialActiveToolNames: ["codemode"],
					extensionFactories: [createCodemodeExtension()],
				});
				harnesses.push(parent, independent, child);
				child.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "unreachable";' })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("done"),
				]);
				parent.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.dependent({});" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("done"),
				]);
				independent.setResponses([
					fauxAssistantMessage([fauxToolCall("bridge", {})], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("done"),
				]);
				const parentRun = parent.session.prompt("Run dependent script");
				await Promise.race([
					ready,
					new Promise<never>((_, reject) =>
						setTimeout(() => reject(new Error("dependent call did not finish promptly")), 3000),
					),
				]);
				expect(dependentError).toBe(true);
				expect(dependentText).toContain("Cannot start a nested codemode script");
				expect(dependentText).toContain("The script did not start.");
				let independentFinished = false;
				const independentRun = independent.session.prompt("Run independent script").then(() => {
					independentFinished = true;
				});
				await new Promise((resolve) => setTimeout(resolve, 100));
				expect(
					independent.eventsOfType("tool_execution_start").some((event) => event.toolName === "codemode"),
				).toBe(true);
				expect(independentFinished).toBe(false);
				release();
				await Promise.all([parentRun, independentRun]);
				const independentResult = getToolResult(independent, "bridge");
				expect(independentResult.isError).toBe(false);
				expect(getMessageText(independentResult)).toContain("bridge success");
			} finally {
				release();
				if (previous === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
				else process.env.PI_CODEMODE_MAX_WORKERS = previous;
			}
		},
		10000,
	);

	it("lets work detached from a completed callback queue while its script still runs", async () => {
		const previous = process.env.PI_CODEMODE_MAX_WORKERS;
		process.env.PI_CODEMODE_MAX_WORKERS = "1";
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const ready = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let startDetached!: () => void;
		const start = new Promise<void>((resolve) => {
			startDetached = resolve;
		});
		let detachedRun!: Promise<void>;
		let detachedFinished = false;
		try {
			const child = await createHarness({
				initialActiveToolNames: ["codemode"],
				extensionFactories: [createCodemodeExtension()],
			});
			harnesses.push(child);
			child.setResponses([
				fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "detached success";' })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
			const extension = (pi: ExtensionAPI) => {
				pi.registerTool({
					name: "detach",
					label: "Detach",
					description: "Starts work after returning.",
					parameters: Type.Object({}),
					execute: async () => {
						detachedRun = start.then(async () => {
							await child.session.prompt("Run detached script");
							detachedFinished = true;
						});
						return { content: [{ type: "text", text: "scheduled" }], details: {} };
					},
				});
				pi.registerTool({
					name: "hold",
					label: "Hold",
					description: "Waits until released.",
					parameters: Type.Object({}),
					execute: async () => {
						entered();
						await held;
						return { content: [{ type: "text", text: "released" }], details: {} };
					},
				});
			};
			const parent = await createHarness({
				initialActiveToolNames: ["codemode"],
				extensionFactories: [createCodemodeExtension(), extension],
			});
			harnesses.push(parent);
			parent.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("codemode", { code: "await tools.detach({}); return await tools.hold({});" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			const parentRun = parent.session.prompt("Schedule work");
			await Promise.race([
				ready,
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("parent did not reach hold")), 3000)),
			]);
			startDetached();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(child.eventsOfType("tool_execution_start").some((event) => event.toolName === "codemode")).toBe(true);
			expect(detachedFinished).toBe(false);
			release();
			await Promise.all([parentRun, detachedRun]);
			expect(getToolResult(child, "codemode").isError).toBe(false);
			expect(getMessageText(getToolResult(child, "codemode"))).toContain("detached success");
		} finally {
			release();
			if (previous === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
			else process.env.PI_CODEMODE_MAX_WORKERS = previous;
		}
	}, 10000);

	it("does not expose codemode to a codemode script", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: 'text("codemode" in tools);' })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("Run a nested script");
		const result = getToolResult(harness, "codemode");
		expect(getMessageText(result)).toContain("false");
		expect(result.isError).toBe(false);
	});
});
