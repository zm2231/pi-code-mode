/**
 * Dispatch — route tool_call to extension execute() or MCPorter.
 *
 * Extension tools: pi.callTool() (bypasses active filter, preserves lifecycle hooks)
 * MCP tools: pi.exec("mcporter", ...) CLI dispatch
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import type { Catalog } from "./catalog.js";

interface ToolResult {
	content: Array<{ type: string; text: string }>;
	details?: unknown;
}

/** Dispatch a tool call to the right backend. */
export async function dispatch(
	toolName: string,
	args: Record<string, unknown>,
	catalog: Catalog,
	pi: ExtensionAPI,
	signal: AbortSignal | undefined,
): Promise<ToolResult> {
	const entry = catalog.getEntry(toolName);
	if (!entry) {
		// Check if the tool was deliberately excluded
		const exclusion = catalog.getExclusionReason(toolName);
		if (exclusion) {
			throw new Error(`Tool "${toolName}" is excluded: ${exclusion}`);
		}

		// Check if gated by profile
		const gated = catalog.getGatedInfo(toolName);
		if (gated) {
			throw new Error(
				`Tool "${toolName}" exists in group "${gated.group}" but requires profile: ${gated.profiles.join(" or ")}. Switch with /profile <name>.`,
			);
		}

		// Typo suggestions — split name by _ and . for better matching
		const queryWords = toolName.split(/[_.]/).join(" ");
		const suggestions = catalog.search(queryWords, undefined, 3);
		const hint = suggestions.length
			? `\nDid you mean: ${suggestions.map((s) => s.name).join(", ")}?`
			: "";
		throw new Error(`Tool "${toolName}" not found in catalog.${hint}`);
	}

	// Builtin tools are always-direct — LLM can call them without tool_call
	if (entry.source === "builtin") {
		return {
			content: [{
				type: "text",
				text: `**${toolName}** is a built-in tool and is always available directly.\nCall it without tool_call — just use it as a normal tool.`,
			}],
		};
	}

	if (entry.source.startsWith("mcp:")) {
		return dispatchMcp(toolName, args, catalog, pi);
	}

	return dispatchExtension(toolName, args, pi, signal);
}

/** Call an MCP tool via MCPorter CLI. */
async function dispatchMcp(
	toolName: string,
	args: Record<string, unknown>,
	catalog: Catalog,
	pi: ExtensionAPI,
): Promise<ToolResult> {
	const argsJson = JSON.stringify(args);
	try {
		const { stdout } = await pi.exec("mcporter", ["call", toolName, "--args", argsJson], {});
		// Detect validation errors and throw so LLM retries with correct params
		if (/validation error|required property|is a required/i.test(stdout)) {
			throw new Error(`${toolName} parameter error: ${stdout.slice(0, 500)}\n\nUse tool_search with schema=true to see the full parameter schema.`);
		}
		return { content: [{ type: "text", text: stdout }] };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`MCP call to ${toolName} failed: ${msg}`);
	}
}

/** Call a pi extension tool via pi.callTool(). */
async function dispatchExtension(
	toolName: string,
	args: Record<string, unknown>,
	pi: ExtensionAPI,
	signal: AbortSignal | undefined,
): Promise<ToolResult> {
	// callTool is from our pi-mono patch — not in upstream types yet
	const callTool = (pi as Record<string, unknown>).callTool as
		| ((name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>)
		| undefined;

	if (!callTool) {
		throw new Error(
			`pi.callTool() not available. code-mode requires the callTool patch in pi-mono. ` +
			`Use scripts/pi-dev.sh to run with the patched build.`,
		);
	}

	return callTool(toolName, args, signal);
}
