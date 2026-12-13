import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type LiveSteeringReservation } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, getMessageText, getUserTexts } from "./harness.ts";

it.each(["commit", "reject", "uncertain"] as const)(
	"renders live steering in the normal queue area through %s",
	async (outcome) => {
		vi.stubEnv("PI_OFFLINE", "1");
		initTheme("dark");
		const correction = "please change direction\nkeep the existing tests";
		const followUp = "ordinary follow-up";
		const entered = Promise.withResolvers<void>();
		const allowReservation = Promise.withResolvers<void>();
		const reserved = Promise.withResolvers<LiveSteeringReservation>();
		const finishResponse = Promise.withResolvers<void>();
		const committing = Promise.withResolvers<void>();
		const allowCommit = Promise.withResolvers<void>();
		let editor!: { getEditorText(): string; setEditorText(text: string): void };
		const dir = mkdtempSync(join(tmpdir(), "pi-live-steering-tui-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const h = await createHarness({
			tools: [],
			sessionManager: SessionManager.create(dir, dir),
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						editor = ctx.ui;
					});
					pi.on("message_end", async (event) => {
						if (outcome !== "commit" || event.message.role !== "user") return;
						if (getMessageText(event.message) !== correction) return;
						committing.resolve();
						await allowCommit.promise;
					});
				},
			],
		});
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
		const terminal = new VirtualTerminal(100, 30);
		const tui = new InteractiveMode(runtime, { terminal, tuiMode: "fullscreen" });
		const screen = async () => {
			await terminal.waitForRender();
			return terminal.getViewport().map((line) => line.trim());
		};
		h.setResponses([
			async (_context, options) => {
				entered.resolve();
				await allowReservation.promise;
				const reservation = await options?.liveSteering?.reserve();
				if (reservation) reserved.resolve(reservation);
				await finishResponse.promise;
				if (outcome === "commit" && reservation) {
					reservation.confirm();
					options?.liveSteering?.offer({ kind: "automatic", ready: Promise.resolve(true), close() {} });
				}
				return fauxAssistantMessage("original answer");
			},
			fauxAssistantMessage("successor answer"),
		]);
		let run: Promise<void> | undefined;
		try {
			await tui.init();
			run = h.session.prompt("start");
			await entered.promise;
			editor.setEditorText(correction);
			terminal.sendInput("\r");
			await vi.waitFor(() => expect(h.session.getSteeringMessages()).toEqual([correction]));
			expect(await screen()).toContain("Steering: please change direction");

			allowReservation.resolve();
			const reservation = await reserved.promise;
			const inFlightScreen = await screen();
			const row = inFlightScreen.indexOf("Steering in flight: please change direction");
			expect(row).toBeGreaterThanOrEqual(0);
			expect(inFlightScreen[row + 1]).toBe("keep the existing tests");
			expect(inFlightScreen).not.toContain("Steering: please change direction");
			expect(inFlightScreen.some((line) => line.startsWith("↳"))).toBe(false);
			terminal.sendInput("\x1b[1;3A"); // Alt+Up
			expect(editor.getEditorText()).toBe("");

			editor.setEditorText(followUp);
			terminal.sendInput("\x1b[13;3u"); // Alt+Enter
			await vi.waitFor(() => expect(h.session.getFollowUpMessages()).toEqual([followUp]));
			expect(await screen()).toContain(`Follow-up: ${followUp}`);
			terminal.sendInput("\x1b[1;3A");
			expect(editor.getEditorText()).toBe(followUp);
			expect(await screen()).toContain("Steering in flight: please change direction");

			if (outcome === "commit") {
				finishResponse.resolve();
				await committing.promise;
				const beforeCommit = await screen();
				expect(beforeCommit).toContain("Steering in flight: please change direction");
				expect(beforeCommit).not.toContain("please change direction");
				allowCommit.resolve();
			} else if (outcome === "reject") {
				reservation.reject();
				const rejected = await screen();
				expect(rejected).not.toContain("Steering in flight: please change direction");
				expect(rejected).toContain("Steering: please change direction");
				terminal.sendInput("\x1b[1;3A");
				expect(editor.getEditorText()).toBe(`${correction}\n\n${followUp}`);
			} else {
				reservation.uncertain();
				expect(await screen()).not.toContain("Steering in flight: please change direction");
				terminal.sendInput("\x1b[1;3A");
				expect(editor.getEditorText()).toBe(followUp);
			}
			finishResponse.resolve();
			await run;
			const settled = await screen();
			expect(settled).not.toContain("Steering in flight: please change direction");
			expect(settled).not.toContain("Live-steered");
			if (outcome === "commit") {
				const row = settled.indexOf("please change direction");
				expect(row).toBeGreaterThanOrEqual(0);
				expect(settled[row + 1]).toBe("keep the existing tests");
			}
			if (outcome === "uncertain") {
				const leaf = h.sessionManager.getLeafEntry();
				expect(leaf).toMatchObject({ type: "custom", customType: "live-steering-recovery" });
				expect(settled.join(" ")).toContain("may have received");
				terminal.sendInput("\x1b[1;3A");
				expect(editor.getEditorText()).toBe(followUp);

				expect(await screen()).toContain("Recover steering correction?");
				terminal.sendInput("\x1b");
				expect(editor.getEditorText()).toBe(followUp);

				terminal.sendInput("\x1b[1;3A");
				expect(await screen()).toContain("Recover steering correction?");
				await h.session.navigateTree(leaf!.parentId!);
				terminal.sendInput("\x1b[B");
				terminal.sendInput("\r");
				expect((await screen()).join(" ")).toContain("The session changed while recovery was open");
				expect(editor.getEditorText()).toBe(followUp);
				terminal.sendInput("\x1b[1;3A");
				expect((await screen()).join(" ")).toContain("No queued messages to restore");
				await h.session.navigateTree(leaf!.id);

				terminal.sendInput("\x1b[1;3A");
				expect(await screen()).toContain("Recover steering correction?");
				terminal.sendInput("\x1b[B");
				terminal.sendInput("\r");
				await vi.waitFor(() => expect(editor.getEditorText()).toBe(`${correction}\n\n${followUp}`));
				expect(h.session.pendingMessageCount).toBe(0);
				expect(h.getPendingResponseCount()).toBe(1);
			}
			expect(getUserTexts(h)).toEqual(outcome === "commit" ? ["start", correction] : ["start"]);
		} finally {
			allowReservation.resolve();
			finishResponse.resolve();
			allowCommit.resolve();
			try {
				if (run && !h.session.isIdle) await h.session.abort();
				await run;
			} finally {
				tui.stop();
				h.cleanup();
				vi.unstubAllEnvs();
			}
		}
	},
);
