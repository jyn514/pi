/** Experimental opt-in: pi -e ./openai-live-steering.ts (persistent interactive OpenAI session). */
import type { Provider } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import type { ExtensionAPI, ExtensionContext, SteeringRecovery } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const base = openaiProvider();
	let enabled = false;
	const reported = new Set<string>();

	const provider: Provider<"openai-responses"> = {
		...base,
		streamSimple(model, context, options) {
			// A continuation must reach its owning adapter even if the next request is not eligible.
			if (options?.liveSteeringContinuation) {
				return base.streamSimple(model, context, {
					...options,
					transport: enabled ? "websocket" : options.transport,
					enableLiveSteering: enabled,
				});
			}
			if (!enabled || !options?.liveSteering || model.provider !== "openai" || model.api !== "openai-responses") {
				return base.streamSimple(model, context, options);
			}
			return base.streamSimple(model, context, { ...options, transport: "websocket", enableLiveSteering: true });
		},
	};
	pi.registerProvider(provider);

	const updateOptIn = (ctx: ExtensionContext) => {
		enabled = ctx.hasUI && ctx.sessionManager.getSessionFile() !== undefined && ctx.model?.provider === "openai";
	};
	const notifyRecovery = (ctx: ExtensionContext, recovery?: SteeringRecovery) => {
		if (ctx.mode !== "rpc" || !recovery || reported.has(recovery.id)) return;
		reported.add(recovery.id);
		const outcome =
			recovery.disposition === "confirmed"
				? "OpenAI confirmed the correction, but Pi could not record it as a user message."
				: "OpenAI may have received the correction. Pi did not resend it.";
		ctx.ui.notify(`${outcome} Use /recover-steering to recover it without submitting it.`, "warning");
	};

	pi.on("session_start", (_event, ctx) => {
		updateOptIn(ctx);
		if (ctx.hasUI && ctx.model?.provider === "openai" && !ctx.sessionManager.getSessionFile()) {
			ctx.ui.notify("Live steering needs a saved session so an uncertain correction can be recovered.", "warning");
		}
		if (ctx.mode !== "rpc") return;
		pi.registerCommand("recover-steering", {
			description: "Open the latest recoverable live correction without sending it",
			handler: async (_args, ctx) => {
				const recovery = ctx.getLatestSteeringRecovery();
				if (!recovery) return ctx.ui.notify("No live steering correction on this branch.", "info");
				// RPC cannot read the host's current draft. Open a separate editor instead of overwriting it.
				await ctx.ui.editor("Copy recovered steering correction", recovery.text);
			},
		});
		notifyRecovery(ctx, ctx.getLatestSteeringRecovery());
	});
	pi.on("model_select", (_event, ctx) => updateOptIn(ctx));
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant") return;
		for (const diagnostic of message.diagnostics ?? []) {
			const reason = diagnostic.details?.message;
			if (diagnostic.type === "openai_live_steering_unavailable" && typeof reason === "string") {
				ctx.ui.notify(reason, "warning");
			}
		}
	});
	pi.on("live_steering_fallback", ({ reason }, ctx) => {
		ctx.ui.notify(`Live steering fallback: ${reason}.`, "warning");
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (ctx.mode === "rpc") notifyRecovery(ctx, ctx.getLatestSteeringRecovery());
	});
}
