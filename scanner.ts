/**
 * Scanner — discover tools from pi extensions + MCP servers.
 *
 * Extension tools: pi.getAllTools() — synchronous, always available.
 * MCP tools: mcporter list (text) for servers, mcporter list <server> --json for details.
 * Falls back to text parsing if JSON output exceeds pi.exec buffer (64KB).
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import type { ManifestTool, Manifest, ManifestToolDiscovery } from "./manifest.js";
import type { ToolDiscoveryMeta } from "./config.js";

/** Our own proxy tools and meta-proxies — skip during scan. */
const SKIP_TOOLS = new Set(["tool_search", "tool_query", "tool_call", "tool_run", "mcporter"]);

/** Scan extension tools only (synchronous, for session_start). */
export function scanExtensionTools(
	pi: ExtensionAPI,
	directTools: string[],
	enrichment: Record<string, string> = {},
	toolMetadata: Record<string, ToolDiscoveryMeta> = {},
): Manifest {
	const directSet = new Set(directTools);
	const tools: ManifestTool[] = [];

	for (const tool of pi.getAllTools()) {
		if (SKIP_TOOLS.has(tool.name)) continue;

		const source = inferExtensionSource(tool);
		const description = tool.description ?? "";

		// Builtin tools are always-direct — include in catalog for searchability
		// but mark source "builtin" so dispatch returns a "call directly" hint.
		const isBuiltin =
			directSet.has(tool.name) || source === "extension:builtin" || source === "extension:sdk";

		const discovery = buildDiscoveryMetadata(tool.name, tool.parameters ?? null, toolMetadata[tool.name]);
		tools.push({
			name: tool.name,
			source: isBuiltin ? "builtin" : source,
			description,
			parameters: tool.parameters ?? null,
			discovery,
			semanticText: buildSemanticText(tool.name, description, tool, enrichment, discovery),
		});
	}

	return { generatedAt: new Date().toISOString(), tools };
}

/** Build semanticText for an MCP tool (no promptSnippet available). */
function hasRequiredParams(parameters: Record<string, unknown> | null): boolean {
	if (!parameters) return false;
	const required = parameters.required;
	return Array.isArray(required) && required.length > 0;
}

function buildDiscoveryMetadata(
	name: string,
	parameters: Record<string, unknown> | null,
	override?: ToolDiscoveryMeta,
): ManifestToolDiscovery | undefined {
	const inferredAutoRunnable = !hasRequiredParams(parameters);
	const discovery: ManifestToolDiscovery = {
		interactionMode: override?.interactionMode ?? "execution",
		keywords: override?.keywords,
		useCases: override?.useCases,
		outputs: override?.outputs,
		relatedGroups: override?.relatedGroups,
		relatedPlaybooks: override?.relatedPlaybooks,
		autoRunnable: override?.autoRunnable ?? inferredAutoRunnable,
	};

	if (!discovery.keywords?.length && !discovery.useCases?.length && !discovery.outputs?.length &&
		!discovery.relatedGroups?.length && !discovery.relatedPlaybooks?.length &&
		discovery.interactionMode === "execution" && discovery.autoRunnable === inferredAutoRunnable) {
		return {
			interactionMode: discovery.interactionMode,
			autoRunnable: discovery.autoRunnable,
		};
	}

	return discovery;
}

function discoveryText(discovery: ManifestToolDiscovery | undefined): string[] {
	if (!discovery) return [];
	return [
		discovery.interactionMode ? `mode: ${discovery.interactionMode}` : "",
		discovery.keywords?.length ? `keywords: ${discovery.keywords.join(", ")}` : "",
		discovery.useCases?.length ? `use cases: ${discovery.useCases.join(", ")}` : "",
		discovery.outputs?.length ? `outputs: ${discovery.outputs.join(", ")}` : "",
		discovery.relatedGroups?.length ? `groups: ${discovery.relatedGroups.join(", ")}` : "",
		discovery.relatedPlaybooks?.length ? `playbooks: ${discovery.relatedPlaybooks.join(", ")}` : "",
		typeof discovery.autoRunnable === "boolean" ? `auto runnable: ${discovery.autoRunnable ? "yes" : "no"}` : "",
	].filter(Boolean);
}

/** Build semanticText for an MCP tool (no promptSnippet available). */
function mcpSemanticText(
	description: string,
	tags: string | undefined,
	discovery?: ManifestToolDiscovery,
): string | undefined {
	const parts = [description.trim(), tags?.trim(), ...discoveryText(discovery)].filter(Boolean);
	return parts.length > 1 ? parts.join(" | ") : undefined;
}

/**
 * Re-apply enrichment to a loaded manifest.
 * Ensures semanticText reflects current config even when manifest was persisted with old enrichment.
 */
export function refreshEnrichment(
	manifest: Manifest,
	enrichment: Record<string, string>,
	toolMetadata: Record<string, ToolDiscoveryMeta> = {},
): void {
	for (const tool of manifest.tools) {
		tool.discovery = buildDiscoveryMetadata(tool.name, tool.parameters, toolMetadata[tool.name]);
		const parts = [tool.description].filter(Boolean);
		const tags = enrichment[tool.name];
		if (tags) parts.push(tags);
		parts.push(...discoveryText(tool.discovery));
		const full = parts.join(" | ");
		tool.semanticText = full !== tool.description ? full : undefined;
	}
}

/**
 * Build the text used for embedding.
 * Layers: description + promptSnippet (0.55.4+) + config enrichment tags.
 * Falls back to description when no enrichment exists.
 */
function buildSemanticText(
	name: string,
	description: string,
	tool: unknown,
	enrichment: Record<string, string>,
	discovery?: ManifestToolDiscovery,
): string | undefined {
	const parts: string[] = [];

	if (description.trim()) parts.push(description.trim());

	// promptSnippet from ToolDefinition (0.55.4+) — action-word summary
	const snippet = (tool as Record<string, unknown>).promptSnippet as string | undefined;
	if (snippet?.trim()) parts.push(snippet.trim());

	// Config-level enrichment: action words, synonyms, outcomes
	const tags = enrichment[name];
	if (tags?.trim()) parts.push(tags.trim());

	parts.push(...discoveryText(discovery));

	// Only set semanticText when it adds something beyond description
	if (parts.length <= 1) return undefined;
	return parts.join(" | ");
}

/**
 * Scan MCP tools. Uses text output for server discovery,
 * then JSON per server for full details (with text fallback for large servers).
 */
export async function scanMcpTools(
	pi: ExtensionAPI,
	extensionToolNames: Set<string>,
	enrichment: Record<string, string> = {},
	toolMetadata: Record<string, ToolDiscoveryMeta> = {},
): Promise<ManifestTool[]> {
	const tools: ManifestTool[] = [];

	try {
		// Get server list from text output (always fits in buffer)
		const { stdout } = await pi.exec("mcporter", ["list"], {});

		const serverPattern = /^- (\S+).*?\((\d+) tools?/gm;
		const servers: string[] = [];
		let match: RegExpExecArray | null;
		while ((match = serverPattern.exec(stdout)) !== null) {
			servers.push(match[1]);
		}

		if (servers.length === 0) return tools;

		// Fetch per-server details (parallel)
		const results = await Promise.allSettled(
			servers.map((server) => scanServer(pi, server, extensionToolNames, enrichment, toolMetadata)),
		);

		const failedServers: string[] = [];
		for (let i = 0; i < results.length; i++) {
			const result = results[i];
			if (result.status === "fulfilled") {
				tools.push(...result.value);
			} else {
				failedServers.push(servers[i]);
			}
		}
		if (failedServers.length > 0) {
			console.error(`[code-mode] MCP servers failed: ${failedServers.join(", ")}`);
		}
	} catch (err) {
		console.error("[code-mode] MCP scan failed:", err instanceof Error ? err.message : err);
		throw err;
	}

	return tools;
}

/** Scan a single MCP server. Tries JSON first, falls back to text. */
async function scanServer(
	pi: ExtensionAPI,
	server: string,
	extensionToolNames: Set<string>,
	enrichment: Record<string, string> = {},
	toolMetadata: Record<string, ToolDiscoveryMeta> = {},
): Promise<ManifestTool[]> {
	// Try JSON mode first (has schemas + accurate descriptions)
	try {
		const { stdout } = await pi.exec("mcporter", ["list", server, "--json"], {});
		const data = JSON.parse(stdout) as {
			tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
		};

		if (data.tools) {
			return data.tools
				.filter((t) => !isDuplicate(t.name, server, extensionToolNames))
				.map((t) => {
					const name = `${server}.${t.name}`;
					const description = t.description ?? "";
					const tags = enrichment[name];
					const discovery = buildDiscoveryMetadata(name, t.inputSchema ?? null, toolMetadata[name]);
					return {
						name,
						source: `mcp:${server}`,
						description,
						parameters: t.inputSchema ?? null,
						discovery,
						semanticText: mcpSemanticText(description, tags, discovery),
					};
				});
		}
	} catch {
		// JSON parse failed (likely truncated at 64KB) — fall back to text
	}

	// Text fallback: gets names + descriptions but no schemas
	try {
		const { stdout } = await pi.exec("mcporter", ["list", server], {});
		const tools: ManifestTool[] = [];

		// Parse function declarations and their preceding JSDoc
		const blocks = stdout.split(/(?=\s*\/\*\*)/);
		for (const block of blocks) {
			const fnMatch = block.match(/function\s+([\w-]+)\s*\(/);
			if (!fnMatch) continue;

			const toolName = fnMatch[1];
			if (isDuplicate(toolName, server, extensionToolNames)) continue;

			// Extract first line of JSDoc
			const descMatch = block.match(/\/\*\*\s*\n\s*\*\s*(.+)/);
			const description = descMatch?.[1]?.trim() ?? "";
			const name = `${server}.${toolName}`;
			const tags = enrichment[name];
			const discovery = buildDiscoveryMetadata(name, null, toolMetadata[name]);

			tools.push({
				name,
				source: `mcp:${server}`,
				description,
				parameters: null,
				discovery,
				semanticText: mcpSemanticText(description, tags, discovery),
			});
		}

		return tools;
	} catch {
		return [];
	}
}

/**
 * Check if an MCP tool duplicates an extension tool.
 * Extension tools often wrap MCP tools with naming patterns:
 *   MCP: server=gitnexus, tool=impact → extension: gitnexus_impact
 *   MCP: server=axon, tool=axon_query → extension: axon_query (same name)
 */
function isDuplicate(mcpToolName: string, server: string, extensionToolNames: Set<string>): boolean {
	// Exact match: extension has same name as MCP tool
	if (extensionToolNames.has(mcpToolName)) return true;
	// Selector match: extension registered as server.tool
	if (extensionToolNames.has(`${server}.${mcpToolName}`)) return true;
	// Prefix pattern: server_toolname (e.g. gitnexus_impact for server=gitnexus, tool=impact)
	if (extensionToolNames.has(`${server}_${mcpToolName}`)) return true;
	return false;
}

/** Infer extension source from sourceInfo (0.62.0+) or name heuristics. */
function inferExtensionSource(tool: { name: string }): string {
	const si = (tool as Record<string, unknown>).sourceInfo as { source?: string } | undefined;
	if (si?.source) return `extension:${si.source}`;

	if (tool.name.includes("_")) {
		return `extension:${tool.name.split("_")[0]}`;
	}

	return "extension:unknown";
}
