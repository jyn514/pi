import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "./harness.ts";

it("folds successful work after a final answer and leaves failed tools and interrupted turns visible", async () => {
	vi.stubEnv("PI_OFFLINE", "1");
	initTheme("dark");
	const h = await createHarness();
	const runtime = new AgentSessionRuntime(
		h.session,
		{
			cwd: h.tempDir,
			agentDir: h.tempDir,
			modelRuntime: h.session.modelRuntime,
			settingsManager: h.settingsManager,
			resourceLoader: h.session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("Runtime replacement is not used in this test");
		},
	);
	const terminal = new VirtualTerminal(107, 60);
	const ui = new InteractiveMode(runtime, { terminal, tuiMode: "fullscreen" });
	const screen = async () => {
		await terminal.waitForRender();
		return terminal.getViewport().join("\n");
	};
	const file = join(h.tempDir, "field-notes.txt");
	writeFileSync(file, "The field notes are ready.");
	const finishAnswer = Promise.withResolvers<void>();
	const finishInterruptedResponse = Promise.withResolvers<void>();
	let run: Promise<void> | undefined;
	try {
		await ui.init();
		h.setResponses([
			fauxAssistantMessage([fauxText("Checking the field notes"), fauxToolCall("read", { path: file })], {
				stopReason: "toolUse",
			}),
			async () => {
				await finishAnswer.promise;
				return fauxAssistantMessage("The notes confirm the sighting.");
			},
		]);
		run = h.session.prompt("What do the field notes say?");
		await vi.waitFor(async () => {
			const live = await screen();
			expect(live).toContain("Checking the field notes");
			expect(live).toContain("field-notes.txt");
			expect(live).not.toContain("Worked for");
		});
		finishAnswer.resolve();
		await run;

		const folded = await screen();
		expect(folded).toContain("What do the field notes say?");
		expect(folded).toMatch(/Worked for <?\d+s · 1 read\b/);
		expect(folded).toContain("The notes confirm the sighting.");
		expect(folded).not.toContain("Checking the field notes");
		expect(folded).not.toContain("field-notes.txt");

		terminal.sendInput("\x1b[111;3u"); // Alt+O
		expect(await screen()).toContain("Finished turns");
		terminal.sendInput("\r");
		const disclosed = await screen();
		expect(disclosed).toContain("Checking the field notes");
		expect(disclosed).toContain("field-notes.txt");

		const map = join(h.tempDir, "trail-map.txt");
		const permit = join(h.tempDir, "trail-permit.txt");
		writeFileSync(map, "The trail starts at the river.");
		writeFileSync(permit, "The permit covers the river trail.");
		h.setResponses([
			fauxAssistantMessage(
				[
					fauxText("Checking the trail files"),
					fauxToolCall("read", { path: map }),
					fauxToolCall("read", { path: join(h.tempDir, "missing-notes.txt") }),
					fauxToolCall("read", { path: permit }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("The map and permit are available, but the trail notes are missing."),
		]);
		const mixedPrompt = "Check the map, notes, and permit";
		run = h.session.prompt(mixedPrompt);
		await run;
		const mixed = await screen();
		expect(mixed).toContain(mixedPrompt);
		const mixedTurn = mixed.slice(mixed.indexOf(mixedPrompt));
		expect(mixedTurn).toContain("missing-notes.txt");
		expect(mixedTurn.match(/\bENOENT\b/g)).toHaveLength(1);
		expect(mixedTurn).toContain("The map and permit are available, but the trail notes are missing.");
		expect(mixedTurn).toContain("Worked for");
		expect(mixedTurn).not.toContain("Checking the trail files");
		expect(mixedTurn).not.toContain("trail-map.txt");
		expect(mixedTurn).not.toContain("trail-permit.txt");

		terminal.sendInput("\x1b[111;3u"); // Alt+O
		expect(await screen()).toContain("Finished turns");
		terminal.sendInput("\r");
		const mixedDisclosed = await screen();
		expect(mixedDisclosed).toContain("Checking the trail files");
		expect(mixedDisclosed).toContain("trail-map.txt");
		expect(mixedDisclosed).toContain("missing-notes.txt");
		expect(mixedDisclosed).toContain("trail-permit.txt");
		expect(mixedDisclosed.match(/\bENOENT\b/g)).toHaveLength(1);
		expect(mixedDisclosed.indexOf("trail-map.txt")).toBeLessThan(mixedDisclosed.indexOf("missing-notes.txt"));
		expect(mixedDisclosed.indexOf("ENOENT")).toBeLessThan(mixedDisclosed.indexOf("trail-permit.txt"));

		terminal.sendInput("\x1b[1;5F"); // Ctrl+End: resume following after disclosure scrolls to the fold.
		await screen();
		h.setResponses([
			fauxAssistantMessage([fauxText("Rechecking the sighting"), fauxToolCall("read", { path: file })], {
				stopReason: "toolUse",
			}),
			async (_context, options) => {
				const signal = options?.signal;
				if (signal && !signal.aborted) {
					const aborted = Promise.withResolvers<void>();
					signal.addEventListener("abort", () => aborted.resolve(), { once: true });
					await Promise.race([aborted.promise, finishInterruptedResponse.promise]);
				}
				return fauxAssistantMessage("", { stopReason: "aborted" });
			},
		]);
		const interruptedPrompt = "Double-check the sighting";
		run = h.session.prompt(interruptedPrompt);
		await vi.waitFor(() => expect(h.getPendingResponseCount()).toBe(0));
		terminal.sendInput("\x1b"); // Escape
		await vi.waitFor(() => expect(h.session.isIdle).toBe(true));
		await run;
		const interrupted = await screen();
		expect(interrupted).toContain(interruptedPrompt);
		const interruptedTurn = interrupted.slice(interrupted.indexOf(interruptedPrompt));
		expect(interruptedTurn).toContain("Rechecking the sighting");
		expect(interruptedTurn).toContain("field-notes.txt");
		expect(interruptedTurn).toContain("Operation aborted");
		expect(interruptedTurn).not.toContain("Worked for");
	} finally {
		finishAnswer.resolve();
		finishInterruptedResponse.resolve();
		try {
			if (run && !h.session.isIdle) await h.session.abort();
			await run;
		} finally {
			ui.stop();
			h.cleanup();
			vi.unstubAllEnvs();
		}
	}
});
