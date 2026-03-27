/**
 * Gates — configurable workflow gates that require certain tools
 * before others are allowed.
 *
 * Generalizes the review-gate pattern. Defined in config, not hardcoded.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import type { CodeModeConfig } from "./config.js";

/** Branches that count as trunk. */
const TRUNK = /^(main|master|develop)$/;

export interface GateState {
	branch: string | undefined;
	called: Set<string>;
	registered: boolean;
}

/**
 * Register gate handlers based on config.
 *
 * Returns the gate state object so it can be persisted/restored.
 * Handlers are registered only once — subsequent calls update config/state only.
 */
export function registerGates(
	pi: ExtensionAPI,
	config: CodeModeConfig,
	cwd: string,
	state?: GateState,
): GateState {
	const gateState: GateState = state ?? { branch: undefined, called: new Set(), registered: false };

	if (!config.gates || Object.values(config.gates).every((rule) => rule.enabled === false)) return gateState;

	// Only register event handlers once to prevent leaks
	if (gateState.registered) return gateState;
	gateState.registered = true;

	// Track successful tool calls for gate resolution (tool_result = after execution)
	pi.on("tool_result", async (event) => {
		if (event.isError) return; // Don't count failed calls

		// Track proxied tool calls
		if (event.toolName === "tool_call") {
			const toolArg = event.input?.tool as string | undefined;
			if (toolArg) gateState.called.add(toolArg);
		}
		// Track direct tool calls
		gateState.called.add(event.toolName);

		// Match bash commands against gate requirements
		// e.g. "codex-review" requirement satisfied by bash command containing "codex...review"
		if (event.toolName === "bash") {
			const cmd = (event.input?.command as string) ?? "";
			for (const [, rule] of Object.entries(config.gates)) {
				if (rule.enabled === false) continue;
				for (const req of rule.requires) {
					// Convert requirement name to a regex: "codex-review" → /\bcodex\b.*\breview\b/i
					const words = req.split(/[-_\s]+/).filter(Boolean);
					if (words.length < 2) continue;
					const pattern = new RegExp(words.map((w) => `\\b${w}\\b`).join(".*"), "i");
					if (pattern.test(cmd)) {
						gateState.called.add(req);
					}
				}
			}
		}
	});

	// Gate bash commands
	pi.on("tool_call", async (event) => {
		if (event.toolName !== "bash") return;
		const cmd = (event.input?.command as string) ?? "";

		for (const [pattern, rule] of Object.entries(config.gates)) {
			if (rule.enabled === false) continue;
			// Build regex from pattern — escape special chars, allow flexible whitespace
			const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
			if (!new RegExp(escaped).test(cmd)) continue;

			// Check scope
			if (rule.scope === "non-trunk-branches") {
				try {
					const { stdout } = await pi.exec("git", ["branch", "--show-current"], { cwd });
					const branch = stdout.trim();

					// Reset tracking on branch change
					if (branch !== gateState.branch) {
						gateState.branch = branch;
						gateState.called.clear();
					}

					if (TRUNK.test(branch)) continue;
				} catch {
					continue; // Not a git repo — skip gate
				}
			}

			// Check if required tools have been called
			const missing = rule.requires.filter((r) => !gateState.called.has(r));
			if (missing.length === 0) continue;

			const msg =
				rule.message ??
				`Gate: ${missing.join(", ")} must be called before "${pattern}".` +
					(rule.override ? ` Use ${rule.override} to bypass.` : "");

			return { block: true, reason: msg };
		}
	});

	// Register override commands from gates
	for (const rule of Object.values(config.gates)) {
		if (rule.enabled === false || !rule.override) continue;

		const cmdName = rule.override.replace(/^\//, "");
		pi.registerCommand(cmdName, {
			description: `Bypass gate: mark ${rule.requires.join(", ")} as satisfied`,
			handler: async (_args, ctx) => {
				for (const req of rule.requires) {
					gateState.called.add(req);
				}
				ctx.ui.notify(`Gate bypassed: ${rule.requires.join(", ")} marked as called`, "info");
			},
		});
	}

	return gateState;
}
