/**
 * code-mode — Three-tier tool proxy for pi.
 *
 * Tier 1 (direct): builtins + configured hot tools — always visible, zero overhead
 * Tier 2 (warm): tools used this session — promoted to direct after first call
 * Tier 3 (cold): everything else — discovered via tool_search/tool_query, called via tool_call/tool_run
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { loadConfig, type CodeModeConfig } from "./config.js";
import { scanExtensionTools, scanMcpTools, refreshEnrichment } from "./scanner.js";
import { createCatalog, type Catalog } from "./catalog.js";
import { dispatch } from "./dispatch.js";
import { registerGates, type GateState } from "./gates.js";
import { loadManifest, persistManifest, type Manifest } from "./manifest.js";
import { embedTools, type EmbeddedTool } from "./search.js";
import { openSettingsTUI } from "./settings-tui.js";
import { loadWorkflowCatalog, type WorkflowCatalog, type WorkflowSuggestion } from "./workflows.js";

/** Check if code-mode should activate. */
function shouldActivate(): boolean {
	// Never activate inside a subagent subprocess. pi-subagents sets PI_SUBAGENT_DEPTH=1+
	// in every child process it spawns. If code-mode activates there, its background MCP
	// scan (pi.exec("mcporter", ...)) keeps the Node.js event loop alive after the task
	// completes, preventing the child from exiting — which hangs the parent's tool_call
	// indefinitely waiting for proc.on("close") to fire.
	const depth = parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
	if (depth > 0) return false;

	const env = process.env.CODE_MODE;
	if (env === "0") return false;
	if (env === "1") return true;
	if (process.argv.includes("--code-mode")) return true;
	return false;
}

/** Check if the active profile enables code-mode. */
function isProfileActive(): boolean {
	const profileName = process.env.PI_PROFILE;
	if (!profileName) return false;
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	if (!agentDir) return false;
	try {
		const path = join(agentDir, "profiles.json");
		if (!existsSync(path)) return false;
		const profiles = JSON.parse(readFileSync(path, "utf-8")) as Record<string, { behaviors?: string[] }>;
		return profiles[profileName]?.behaviors?.includes("codeMode") ?? false;
	} catch {
		return false;
	}
}

/** Extract required parameter names from a JSON schema. */
function extractRequired(schema: Record<string, unknown> | null): string[] {
	if (!schema) return [];
	const required = schema.required as string[] | undefined;
	if (Array.isArray(required)) return required;
	const props = schema.properties as Record<string, unknown> | undefined;
	if (!props) return [];
	return Object.keys(props).slice(0, 5);
}

function formatWorkflowSuggestion(workflow: WorkflowSuggestion): string {
	const starterTools = workflow.starterTools.slice(0, 3);
	const lines = [
		`## Recommended workflow`,
		`- ${workflow.icon} **${workflow.name}** — ${workflow.description}`,
		`  Why: ${workflow.reason || "best playbook match for this task phrasing"}`,
		`  Activate: \`/playbook ${workflow.name}\``,
	];
	if (starterTools.length > 0) {
		lines.push(`  Starter tools: ${starterTools.join(", ")}`);
	}
	return lines.join("\n");
}

function formatGroupGuidance(
	group: { name: string; description: string; useFor: string[]; firstSteps: string[]; playbooks: string[]; queryPatterns: string[] },
): string {
	const lines = [
		`## Relevant group`,
		`- **${group.name}** — ${group.description}`,
	];
	if (group.useFor.length > 0) {
		lines.push(`  Use for: ${group.useFor.join("; ")}`);
	}
	if (group.firstSteps.length > 0) {
		lines.push(`  Suggested first steps: ${group.firstSteps.join(", ")}`);
	}
	if (group.playbooks.length > 0) {
		lines.push(`  Related playbooks: ${group.playbooks.map((name) => `\`${name}\``).join(", ")}`);
	}
	if (group.queryPatterns.length > 0) {
		lines.push(`  Query patterns: ${group.queryPatterns.slice(0, 3).join("; ")}`);
	}
	return lines.join("\n");
}

function prependToolRunSummary<T>(result: T, summary: string): T {
	if (!result || typeof result !== "object") return result;
	const maybeContent = (result as { content?: Array<{ type: string; text?: string }> }).content;
	if (!Array.isArray(maybeContent)) return result;
	return {
		...(result as Record<string, unknown>),
		content: [{ type: "text", text: summary }, ...maybeContent],
	} as T;
}

function toolRunPreview(summary: string): { content: Array<{ type: "text"; text: string }>; details: undefined } {
	return {
		content: [{ type: "text", text: `${summary}\nPreview only — not executed.` }],
		details: undefined,
	};
}

/** Builtins that are always direct regardless of config. Populated at session_start from sourceInfo. */
let ALWAYS_DIRECT = ["read", "write", "edit", "bash", "code_execution"];

/**
 * Resolve tool args from params, guarding against the "args as string" failure mode.
 *
 * Some LLMs serialize nested objects as a JSON string literal. If that string is
 * then truncated upstream (framework maxLength or LLM token budget ~2048), a
 * JSON.parse deep in dispatch throws "Unexpected non-whitespace character after
 * JSON at position N". This guard catches the string case early, attempts a parse,
 * and throws a diagnostic error on failure rather than a cryptic position-N message.
 *
 * Also warns when a native-object args payload is suspiciously large (>1800 chars
 * serialized), leaving an evidence trail in the session log before any failure.
 */
function resolveArgs(toolName: string, rawArgs: unknown): Record<string, unknown> {
	if (typeof rawArgs === "string") {
		const len = rawArgs.length;
		console.warn(
			`[code-mode] tool "${toolName}" args arrived as string (len=${len}). ` +
			`Parsing defensively. If this fails, the upstream source truncated it.`,
		);
		try {
			const parsed: unknown = JSON.parse(rawArgs);
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error("did not parse to an object");
			}
			return parsed as Record<string, unknown>;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new Error(
				`Args for "${toolName}" arrived as a string (len=${len}) ` +
				`but failed to parse as JSON: ${msg}. ` +
				`The LLM likely serialized the args object as a string and it was ` +
				`truncated upstream. Check console.warn logs for the exact length.`,
			);
		}
	}
	const resolved = (rawArgs ?? {}) as Record<string, unknown>;
	const serializedLen = JSON.stringify(resolved).length;
	if (serializedLen > 1800) {
		console.warn(
			`[code-mode] tool "${toolName}" args are large (serialized len=${serializedLen}). ` +
			`If a JSON parse error follows, args were likely truncated upstream at that position.`,
		);
	}
	return resolved;
}

export default function codeMode(pi: ExtensionAPI): void {
	const envActive = shouldActivate();

	let activated = false;
	let sessionCwd: string | undefined;
	let activeProfile: string | undefined;
	let catalog: Catalog | undefined;
	let config: CodeModeConfig;
	let manifest: Manifest;
	let gateState: GateState | undefined;
	let workflowCatalog: WorkflowCatalog | undefined;
	let mcpScanPromise: Promise<void> | undefined;
	let mcpScanFailed = false;
	/** Warm tier: tools promoted to direct after first successful call. */
	const warmTools = new Set<string>();
	/** Stored embeddings for semantic search. */
	let toolEmbeddings: EmbeddedTool[] = [];

	/** Compute the current active tool set from all three tiers. */
	function computeActiveTools(): string[] {
		return [...new Set([
			...ALWAYS_DIRECT,
			...(config.direct ?? []),
			...config.hot,
			...warmTools,
			"tool_search", "tool_query", "tool_call", "tool_run",
		])];
	}

	/** Update the LLM's visible tool set. */
	function refreshActiveTools(): void {
		pi.setActiveTools(computeActiveTools());
	}

	/** Ensure MCP tools are scanned. Shared promise prevents duplicate scans. */
	function ensureMcpScanned(): Promise<void> {
		if (mcpScanPromise && !mcpScanFailed) return mcpScanPromise;
		mcpScanFailed = false;
		mcpScanPromise = (async () => {
			try {
				// Only pass extension tool names for dedup — not existing MCP tools
				// so MCP tools get re-scanned with fresh enrichment
				const extNames = new Set(
					manifest.tools.filter((t) => !t.source.startsWith("mcp:")).map((t) => t.name),
				);
				const mcpTools = await scanMcpTools(pi, extNames, config.semanticEnrichment, config.toolMetadata);

				// Replace existing MCP entries (not append) so enrichment changes take effect
				manifest.tools = [
					...manifest.tools.filter((t) => !t.source.startsWith("mcp:")),
					...mcpTools,
				];
				catalog = createCatalog(manifest, config);
				if (activeProfile) catalog.setActiveProfile(activeProfile);

				// Embed tools for semantic search (incremental — skips unchanged)
				try {
					toolEmbeddings = await embedTools(manifest.tools, toolEmbeddings);
					catalog!.setEmbeddings(toolEmbeddings);
					manifest.embeddings = toolEmbeddings;
				} catch {
					// Embedding failed — lexical search still works
				}

				if (sessionCwd) persistManifest(manifest, sessionCwd);
			} catch {
				mcpScanFailed = true;
			}
		})();
		return mcpScanPromise;
	}

	function loadPersistedGateState(cwd: string): GateState | undefined {
		const path = join(cwd, ".pi", "code-mode-state.json");
		if (!existsSync(path)) return undefined;
		try {
			const data = JSON.parse(readFileSync(path, "utf-8")) as { branch?: string; called: string[] };
			return { branch: data.branch, called: new Set(data.called), registered: false };
		} catch {
			return undefined;
		}
	}

	function persistGateState(cwd: string, state: GateState): void {
		try {
			const dir = join(cwd, ".pi");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "code-mode-state.json"), JSON.stringify({
				branch: state.branch,
				called: Array.from(state.called),
			}));
		} catch { /* non-critical */ }
	}

	// --- Proxy Tools ---

	pi.registerTool({
		name: "tool_search",
		label: "Tool Search",
		description: "Search or browse available tools by name, description, group, or exact schema.",
		promptSnippet: "tool_search: Find specific tools, schemas, and groups by name or description",
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "Search query. Omit to list a category." })),
			category: Type.Optional(Type.String({ description: "Filter by group name" })),
			limit: Type.Optional(Type.Number({ description: "Max results (default 5)" })),
			schema: Type.Optional(Type.Boolean({ description: "Include full parameter schema (default false)" })),
			name: Type.Optional(Type.String({ description: "Exact tool name lookup — returns full schema for one tool" })),
		}),
		async execute(_id, params) {
			if (!activated || !catalog) throw new Error("code-mode is not active.");
			await ensureMcpScanned();

			// Exact name lookup — single tool, always returns full schema
			if (params.name) {
				const entry = catalog!.getEntry(params.name);
				if (!entry) {
					const exclusion = catalog!.getExclusionReason(params.name);
					if (exclusion) return { content: [{ type: "text" as const, text: `"${params.name}" is excluded: ${exclusion}` }], details: undefined };
					const gated = catalog!.getGatedInfo(params.name);
					if (gated) return { content: [{ type: "text" as const, text: `"${params.name}" requires profile: ${gated.profiles.join(" or ")}` }], details: undefined };
					// Typo suggestions
					const queryWords = params.name.split(/[_.]/).join(" ");
					const suggestions = catalog!.search(queryWords, undefined, 3);
					const hint = suggestions.length ? `\nDid you mean: ${suggestions.map((s) => s.name).join(", ")}?` : "";
					return { content: [{ type: "text" as const, text: `Tool "${params.name}" not found.${hint}` }], details: undefined };
				}
				const tag = config.hot.includes(entry.name) ? " 🔥" : warmTools.has(entry.name) ? " ♨️" : "";
				const schema = entry.parameters ? JSON.stringify(entry.parameters, null, 2) : "no parameters";
				const text = `### ${entry.name}${tag}\n${entry.description}\nSource: ${entry.source}${entry.group ? ` | Group: ${entry.group}` : ""}\n\`\`\`json\n${schema}\n\`\`\``;
				return { content: [{ type: "text" as const, text }], details: undefined };
			}

			// Group listing: category only, no query — summarize the group instead of dumping tool lists
			if (!params.query && params.category) {
				const all = catalog!.search("", params.category, 500);
				if (all.length === 0) {
					return { content: [{ type: "text" as const, text: `No tools in group "${params.category}".` }], details: undefined };
				}
				const group = catalog!.getActiveGroups().find((g) => g.name === params.category);
				const hotCount = all.filter((t) => config.hot.includes(t.name)).length;
				const warmCount = all.filter((t) => warmTools.has(t.name)).length;
				const summary = [
					`## ${params.category}`,
					group?.description ?? "",
					`Tools available: ${all.length}`,
					hotCount > 0 ? `Hot in group: ${hotCount}` : "",
					warmCount > 0 ? `Warm in group: ${warmCount}` : "",
					group && group.useFor.length > 0 ? `Use for: ${group.useFor.join("; ")}` : "",
					group && group.firstSteps.length > 0 ? `Suggested first steps: ${group.firstSteps.join(", ")}` : "",
					group && group.playbooks.length > 0 ? `Related playbooks: ${group.playbooks.map((name) => `\`${name}\``).join(", ")}` : "",
					"Use tool_search with a query to search within this group, or tool_call if you already know the tool name.",
				].filter(Boolean);
				return { content: [{ type: "text" as const, text: summary.join("\n") }], details: undefined };
			}

			// No args = list all groups
			if (!params.query) {
				const groups = catalog!.getActiveGroups();
				const text = groups.map((g) => {
					const useFor = g.useFor.length > 0 ? ` — use for ${g.useFor.slice(0, 2).join("; ")}` : "";
					return `- **${g.name}** (${g.toolCount} tools): ${g.description}${useFor}`;
				}).join("\n");
				return { content: [{ type: "text" as const, text: `## Available Groups\n${text}` }], details: undefined };
			}

			// Fetch more than requested to check if there are additional results
			const requestedLimit = params.limit ?? 5;
			const fetchLimit = requestedLimit + 1; // +1 to detect "more available"
			let results = toolEmbeddings.length > 0
				? await catalog!.semanticSearch(params.query, params.category, fetchLimit)
				: catalog!.search(params.query, params.category, fetchLimit).map((e) => ({ ...e, score: 0.5 }));

			// Additive score boost — stronger than before so hot/warm tools surface earlier.
			for (const r of results) {
				if (config.hot.includes(r.name)) r.score += 0.12;
				else if (warmTools.has(r.name)) r.score += 0.07;
			}
			results.sort((a, b) => {
				if (b.score !== a.score) return b.score - a.score;
				const aRank = config.hot.includes(a.name) ? 0 : warmTools.has(a.name) ? 1 : 2;
				const bRank = config.hot.includes(b.name) ? 0 : warmTools.has(b.name) ? 1 : 2;
				if (aRank !== bRank) return aRank - bRank;
				return a.name.localeCompare(b.name);
			});

			const bestScore = results[0]?.score ?? 0;
			const resultFloor = bestScore >= 0.45
				? Math.max(0.2, bestScore * 0.7)
				: 0.2;
			results = results.filter((r) => r.score >= resultFloor);

			const hasMore = results.length > requestedLimit;
			results = results.slice(0, requestedLimit);

			if (results.length === 0) {
				// Check profile-gated
				const gated = catalog!.getGatedInfo(params.query);
				if (gated) {
					return { content: [{ type: "text" as const, text: `"${params.query}" exists in group "${gated.group}" but requires profile: ${gated.profiles.join(" or ")}.` }], details: undefined };
				}
				// Check excluded
				const exclusion = catalog!.getExclusionReason(params.query);
				if (exclusion) {
					return { content: [{ type: "text" as const, text: `"${params.query}" is excluded: ${exclusion}` }], details: undefined };
				}
				return { content: [{ type: "text" as const, text: "No matching tools found." }], details: undefined };
			}

			const showSchema = params.schema ?? false;
			const lines = results.map((r) => {
				const tag = config.hot.includes(r.name) ? " 🔥" : warmTools.has(r.name) ? " ♨️" : "";
				if (showSchema) {
					const schema = r.parameters ? JSON.stringify(r.parameters, null, 2) : "no parameters";
					return `### ${r.name}${tag}\n${r.description}\nSource: ${r.source}${r.group ? ` | Group: ${r.group}` : ""}\n\`\`\`json\n${schema}\n\`\`\``;
				}
				const required = extractRequired(r.parameters);
				const reqStr = required.length ? ` — params: ${required.join(", ")}` : "";
				return `- **${r.name}**${tag}${reqStr} — ${r.description?.slice(0, 100) ?? ""}`;
			});

			const text = [`## Matching tools\n${lines.join("\n")}`];
			if (hasMore) text.push(`_More results available — increase limit to see them._`);
			return { content: [{ type: "text" as const, text: text.join("\n\n") }], details: undefined };
		},
	});

	pi.registerTool({
		name: "tool_query",
		label: "Tool Query",
		description: "Describe a task to get relevant tools, groups, playbooks, and suggested first steps.",
		promptSnippet: "tool_query: Discover the best tools and workflows for a task before executing anything",
		parameters: Type.Object({
			query: Type.String({ description: "What you are trying to do (e.g. 'review this PR', 'debug a crash')" }),
			category: Type.Optional(Type.String({ description: "Optional group to narrow the search" })),
			limit: Type.Optional(Type.Number({ description: "Max suggested tools (default 3)" })),
			schema: Type.Optional(Type.Boolean({ description: "Include full parameter schema for suggested tools (default false)" })),
		}),
		async execute(_id, params) {
			if (!activated || !catalog) throw new Error("code-mode is not active.");
			await ensureMcpScanned();

			const requestedLimit = params.limit ?? 3;
			const fetchLimit = requestedLimit + 5;
			let results = toolEmbeddings.length > 0
				? await catalog!.semanticSearch(params.query, params.category, fetchLimit)
				: catalog!.search(params.query, params.category, fetchLimit).map((e) => ({ ...e, score: 0.5 }));

			const workflow = workflowCatalog?.suggest(params.query, 1)[0];
			const normalizedQuery = params.query.toLowerCase();
			const allGroups = catalog!.getActiveGroups();
			const matchedGroup = allGroups.find((group) => {
				if (params.category && group.name !== params.category) return false;
				if (results.some((result) => result.group === group.name)) return true;
				if (group.useFor.some((item) => normalizedQuery.includes(item.toLowerCase()))) return true;
				if (group.queryPatterns.some((pattern) => normalizedQuery.includes(pattern.toLowerCase()))) return true;
				if (workflow?.relatedGroups.includes(group.name)) return true;
				return workflow ? group.playbooks.includes(workflow.name) : false;
			});

			for (const r of results) {
				if (config.hot.includes(r.name)) r.score += 0.12;
				else if (warmTools.has(r.name)) r.score += 0.07;
				if (workflow?.starterTools.includes(r.name)) r.score += 0.24;
				if (workflow?.relatedGroups.includes(r.group ?? "")) r.score += 0.08;
				if (r.discovery?.relatedPlaybooks?.includes(workflow?.name ?? "")) r.score += 0.12;
				if (matchedGroup?.firstSteps.includes(r.name)) r.score += 0.18;
				if (r.discovery?.relatedGroups?.includes(matchedGroup?.name ?? "")) r.score += 0.1;
				if (r.discovery?.keywords?.some((keyword) => normalizedQuery.includes(keyword.toLowerCase()))) r.score += 0.08;
				if (r.discovery?.useCases?.some((useCase) => normalizedQuery.includes(useCase.toLowerCase()))) r.score += 0.06;
			}
			results.sort((a, b) => {
				if (b.score !== a.score) return b.score - a.score;
				const aRank = config.hot.includes(a.name) ? 0 : warmTools.has(a.name) ? 1 : 2;
				const bRank = config.hot.includes(b.name) ? 0 : warmTools.has(b.name) ? 1 : 2;
				if (aRank !== bRank) return aRank - bRank;
				return a.name.localeCompare(b.name);
			});

			const starterNames = [...new Set([...(workflow?.starterTools ?? []), ...(matchedGroup?.firstSteps ?? [])])];
			for (const name of starterNames) {
				if (results.some((result) => result.name === name)) continue;
				const tool = manifest.tools.find((entry) => entry.name === name);
				if (!tool) continue;
				results.push({
					...tool,
					group: matchedGroup?.name,
					score: 0.95,
				});
			}
			results.sort((a, b) => {
				const aStarterIndex = starterNames.indexOf(a.name);
				const bStarterIndex = starterNames.indexOf(b.name);
				if (aStarterIndex !== -1 || bStarterIndex !== -1) {
					if (aStarterIndex === -1) return 1;
					if (bStarterIndex === -1) return -1;
					return aStarterIndex - bStarterIndex;
				}
				if (b.score !== a.score) return b.score - a.score;
				return a.name.localeCompare(b.name);
			});

			const bestScore = results[0]?.score ?? 0;
			const resultFloor = bestScore >= 0.45 ? Math.max(0.2, bestScore * 0.7) : 0.2;
			results = results.filter((r) => r.score >= resultFloor);
			const hasMore = results.length > requestedLimit;
			results = results.slice(0, requestedLimit);

			const topResultGroup = results[0]?.group;
			const finalGroup = matchedGroup ?? (topResultGroup ? allGroups.find((group) => group.name === topResultGroup) : undefined);

			if (!workflow && results.length === 0) {
				return { content: [{ type: "text" as const, text: `No workflow or tool suggestions found for "${params.query}". Try tool_search for literal tool lookup.` }], details: undefined };
			}

			const showSchema = params.schema ?? false;
			const lines = results.map((r) => {
				const tag = config.hot.includes(r.name) ? " 🔥" : warmTools.has(r.name) ? " ♨️" : "";
				if (showSchema) {
					const schema = r.parameters ? JSON.stringify(r.parameters, null, 2) : "no parameters";
					return `### ${r.name}${tag}\n${r.description}\nSource: ${r.source}${r.group ? ` | Group: ${r.group}` : ""}\n\`\`\`json\n${schema}\n\`\`\``;
				}
				const required = extractRequired(r.parameters);
				const reqStr = required.length ? ` — params: ${required.join(", ")}` : "";
				return `- **${r.name}**${tag}${reqStr} — ${r.description?.slice(0, 100) ?? ""}`;
			});

			const blocks: string[] = [];
			if (workflow) blocks.push(formatWorkflowSuggestion(workflow));
			if (finalGroup) blocks.push(formatGroupGuidance(finalGroup));
			if (lines.length > 0) blocks.push(`## Start here\n${lines.join("\n")}`);
			if (hasMore) blocks.push(`_More results available — increase limit to see them._`);
			return { content: [{ type: "text" as const, text: blocks.join("\n\n") }], details: undefined };
		},
	});

	pi.registerTool({
		name: "tool_call",
		label: "Tool Call",
		description: "Call a tool by name with arguments. No prior search needed if you know the tool name.",
		promptSnippet: "tool_call: Execute a tool by name with arguments",
		promptGuidelines: ["If you know the tool name, call it directly. Use tool_search for literal lookup/schema checks and tool_query for task-oriented discovery."],
		parameters: Type.Object({
			tool: Type.String({ description: "Tool name (e.g. 'td', 'gitnexus_impact', 'notion.notion_query_database')" }),
			args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Tool arguments" })),
		}),
		async execute(_id, params, signal) {
			if (!activated || !catalog) throw new Error("code-mode is not active.");
			await ensureMcpScanned();

			const resolvedArgs = resolveArgs(params.tool, params.args as unknown);
			const result = await dispatch(params.tool, resolvedArgs, catalog!, pi, signal);

			// Warm tier: promote to direct on first successful call
			if (!warmTools.has(params.tool)) {
				warmTools.add(params.tool);
				refreshActiveTools();
			}

			return result;
		},
	});

	pi.registerTool({
		name: "tool_run",
		label: "Tool Run",
		description: "Route a task/intent to the best tool and call it, with compact rationale and next-step guidance.",
		promptSnippet: "tool_run: Intent-based tool routing + execution in one step",
		parameters: Type.Object({
			intent: Type.String({ description: "What you want to do (e.g. 'check blast radius of createCatalog')" }),
			args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Tool arguments to pass" })),
			preview: Type.Optional(Type.Boolean({ description: "If true, return the selected tool and rationale without executing it" })),
		}),
		async execute(_id, params, signal) {
			if (!activated || !catalog) throw new Error("code-mode is not active.");
			await ensureMcpScanned();

			// Semantic search for candidates
			const semanticResults = toolEmbeddings.length > 0
				? await catalog!.semanticSearch(params.intent, undefined, 10)
				: catalog!.search(params.intent, undefined, 10).map((e) => ({ ...e, score: 0.5 }));

			if (semanticResults.length === 0) {
				throw new Error(`No tool found for intent: "${params.intent}". Try tool_query for task discovery or tool_search for literal lookup.`);
			}

			// Additive boost — hot/warm get a bonus but semantic score still dominates
			for (const r of semanticResults) {
				if (config.hot.includes(r.name)) r.score += 0.15;
				else if (warmTools.has(r.name)) r.score += 0.08;
			}
			semanticResults.sort((a, b) => b.score - a.score);

			const workflow = workflowCatalog?.suggest(params.intent, 1)[0];
			const best = semanticResults[0];
			const relevantGroup = best.group
				? catalog!.getActiveGroups().find((group) => group.name === best.group)
				: undefined;
			const rationale = relevantGroup?.useFor[0]
				? `Why: this fits ${relevantGroup.name} work (${relevantGroup.useFor[0]}).`
				: `Why: this is the strongest tool match for "${params.intent}".`;
			const nextStep = relevantGroup?.firstSteps.find((tool) => tool !== best.name);

			// Low-confidence fallback — if best score is too low, don't force a match
			if (best.score < 0.3) {
				const top3 = semanticResults.slice(0, 3);
				const lines = top3.map((r) => {
					const tag = config.hot.includes(r.name) ? " 🔥" : warmTools.has(r.name) ? " ♨️" : "";
					const req = extractRequired(r.parameters);
					return `- **${r.name}**${tag}${req.length ? ` (${req.join(", ")})` : ""} — ${r.description?.slice(0, 80) ?? ""} [${r.score.toFixed(2)}]`;
				});
				const workflowHint = workflow
					? `\nRelated workflow: \`/playbook ${workflow.name}\` — ${workflow.description}`
					: "";
				return {
					content: [{
						type: "text" as const,
						text: `No confident match for "${params.intent}". Closest:\n${lines.join("\n")}\n\nCall tool_call with the tool you want, or refine your intent.${workflowHint}`,
					}],
					details: undefined,
				};
			}

			const hasExplicitArgs = params.args && Object.keys(params.args).length > 0;
			const bestRequired = extractRequired(best.parameters);
			const bestIsZeroParam = bestRequired.length === 0;
			const bestAutoRunnable = best.discovery?.autoRunnable ?? bestIsZeroParam;

			// Zero-param / explicitly auto-runnable auto-exec — check BEFORE disambiguation.
			// If top tool needs no args and score is confident, just run it.
			// Exception: if gap < 0.05 AND #2 is also auto-runnable, that's genuine ambiguity — surface it.
			if (!hasExplicitArgs && bestAutoRunnable && best.score >= 0.70) {
				const second = semanticResults[1] as (typeof semanticResults[0]) | undefined;
				const tooClose = second
					&& best.score - second.score < 0.05
					&& (second.discovery?.autoRunnable ?? extractRequired(second.parameters).length === 0);

				if (!tooClose) {
					const summary = [
						`Selected: **${best.name}**`,
						rationale,
						nextStep ? `Next: consider \`${nextStep}\`.` : "",
						workflow ? `Related workflow: \`/playbook ${workflow.name}\`` : "",
					].filter(Boolean).join("\n");
					if (params.preview) {
						return toolRunPreview(summary);
					}
					const result = await dispatch(best.name, {}, catalog!, pi, signal);
					if (!warmTools.has(best.name)) { warmTools.add(best.name); refreshActiveTools(); }
					return prependToolRunSummary(result, summary);
				}
			}

			// Disambiguation — if top 2 scores are within 0.1, let LLM choose.
			// Skip when args are explicitly provided: explicit args signal user confidence in the tool.
			if (!hasExplicitArgs && semanticResults.length >= 2) {
				const second = semanticResults[1];
				if (best.score - second.score < 0.1) {
					const top3 = semanticResults.slice(0, 3);
					const lines = top3.map((r) => {
						const tag = config.hot.includes(r.name) ? " 🔥" : warmTools.has(r.name) ? " ♨️" : "";
						const req = extractRequired(r.parameters);
						return `- **${r.name}**${tag}${req.length ? ` (${req.join(", ")})` : ""} — ${r.description?.slice(0, 80) ?? ""} [${r.score.toFixed(2)}]`;
					});
					return {
						content: [{
							type: "text" as const,
							text: `Multiple tools match "${params.intent}":\n${lines.join("\n")}\n\nCall tool_call with the tool you want.`,
						}],
						details: undefined,
					};
				}
			}

			const bestTool = best;

			// No args provided: schema hint for tools that require params
			if (!hasExplicitArgs) {
				if (bestAutoRunnable) {
					// Score < 0.70 but still best — run it
					const summary = [
						`Selected: **${bestTool.name}**`,
						rationale,
						nextStep ? `Next: consider \`${nextStep}\`.` : "",
						workflow ? `Related workflow: \`/playbook ${workflow.name}\`` : "",
					].filter(Boolean).join("\n");
					if (params.preview) {
						return toolRunPreview(summary);
					}
					const result = await dispatch(bestTool.name, {}, catalog!, pi, signal);
					if (!warmTools.has(bestTool.name)) { warmTools.add(bestTool.name); refreshActiveTools(); }
					return prependToolRunSummary(result, summary);
				}
				const guidance = [
					`Best match: **${bestTool.name}**`,
					bestTool.description,
					rationale,
					`Required params: ${bestRequired.join(", ")}`,
					nextStep ? `Next: after this, consider \`${nextStep}\`.` : "",
					workflow ? `Related workflow: \`/playbook ${workflow.name}\`` : "",
					`Call tool_call with tool="${bestTool.name}" and the appropriate args.`,
				].filter(Boolean);
				return {
					content: [{
						type: "text" as const,
						text: guidance.join("\n"),
					}],
					details: undefined,
				};
			}

			// Dispatch with provided args
			const summary = [
				`Selected: **${bestTool.name}**`,
				rationale,
				nextStep ? `Next: consider \`${nextStep}\`.` : "",
				workflow ? `Related workflow: \`/playbook ${workflow.name}\`` : "",
			].filter(Boolean).join("\n");
			if (params.preview) {
				return toolRunPreview(summary);
			}
			const result = await dispatch(bestTool.name, resolveArgs(bestTool.name, params.args as unknown), catalog!, pi, signal);
			if (!warmTools.has(bestTool.name)) { warmTools.add(bestTool.name); refreshActiveTools(); }
			return prependToolRunSummary(result, summary);
		},
	});

	// --- Lifecycle ---

	pi.on("session_start", async (_event, ctx) => {
		try {
			const active = envActive || isProfileActive();
			if (!active) {
				activated = false;
				return;
			}

			activated = true;
			sessionCwd = ctx.cwd;
			config = loadConfig(ctx.cwd);
			workflowCatalog = loadWorkflowCatalog(process.env.PI_CODING_AGENT_DIR ?? ctx.cwd);

			// Detect builtins from sourceInfo (0.62.0+) or fall back to hardcoded list
			const allTools = pi.getAllTools();
			const builtins = allTools
				.filter((t) => {
					const si = (t as Record<string, unknown>).sourceInfo as { source?: string } | undefined;
					return si?.source === "builtin" || si?.source === "sdk";
				})
				.map((t) => t.name);
			if (builtins.length > 0) ALWAYS_DIRECT = builtins;

			// Manifest as input: load from disk first, scan only if missing
			const saved = loadManifest(ctx.cwd);
			if (saved) {
				manifest = saved;
				// Re-apply enrichment + structured discovery metadata in case config changed since manifest was persisted
				refreshEnrichment(manifest, config.semanticEnrichment, config.toolMetadata);
			} else {
				// First run or manifest deleted — auto-scan and warn
				manifest = scanExtensionTools(pi, ALWAYS_DIRECT, config.semanticEnrichment, config.toolMetadata);
				console.error("[code-mode] No manifest found — auto-scanning. Run /code-mode scan to rebuild.");
			}

			catalog = createCatalog(manifest, config);
			activeProfile = process.env.PI_PROFILE;
			catalog.setActiveProfile(activeProfile);

			// Load stored embeddings from manifest
			if (manifest.embeddings?.length) {
				toolEmbeddings = manifest.embeddings;
				catalog.setEmbeddings(toolEmbeddings);
			}

			// Set active tools: builtins + hot + proxy tools
			refreshActiveTools();

			// Gates
			if (!gateState) gateState = loadPersistedGateState(ctx.cwd);
			gateState = registerGates(pi, config, ctx.cwd, gateState);

			// Background MCP scan (updates manifest + catalog when done)
			ensureMcpScanned().catch(() => {});
		} catch (err) {
			console.error("[code-mode] session_start failed:", err);
		}
	});

	// System prompt injection with hot lists — runs every turn
	pi.on("before_agent_start", async (event) => {
		if (!activated || !catalog) return;

		// Wait briefly for MCP scan on first turn
		if (mcpScanPromise) {
			await Promise.race([mcpScanPromise, new Promise((r) => setTimeout(r, 3000))]);
		}

		// Re-check profile every turn (handles /profile switches)
		const flagVal = pi.getFlag?.("profile");
		const currentProfile = (typeof flagVal === "string" && flagVal) || process.env.PI_PROFILE;
		if (currentProfile !== activeProfile) {
			activeProfile = currentProfile;
			catalog!.setActiveProfile(activeProfile);
		}
		// Always re-apply — profiles' setActiveTools() can overwrite ours mid-session
		refreshActiveTools();

		const groups = catalog!.getActiveGroups();
		const totalTools = catalog!.size();
		const liveGroupNames = new Set(groups.map((g) => g.name));

		// Hot list per group — prioritize hot config, then warm, then alphabetical
		const hotSet = new Set(config.hot);
		const groupLines = groups.map((g) => {
			const allInGroup = catalog!.search("", g.name, 50);
			// Sort: hot first, then warm, then alpha
			const sorted = allInGroup.map((t) => t.name).sort((a, b) => {
				const aHot = hotSet.has(a) ? 0 : warmTools.has(a) ? 1 : 2;
				const bHot = hotSet.has(b) ? 0 : warmTools.has(b) ? 1 : 2;
				if (aHot !== bHot) return aHot - bHot;
				return a.localeCompare(b);
			});
			const topTools = sorted.slice(0, 4);
			const useFor = g.useFor.length > 0 ? ` — use for ${g.useFor.slice(0, 2).join("; ")}` : "";
			const firstSteps = g.firstSteps.length > 0 ? ` — start with ${g.firstSteps.slice(0, 2).join(", ")}` : "";
			return `- **${g.name}** (${g.toolCount} tools): ${topTools.join(", ")}${useFor}${firstSteps}`;
		});

		// Config groups not yet populated (MCP scan in progress)
		for (const [name, group] of Object.entries(config.groups)) {
			if (liveGroupNames.has(name)) continue;
			if (activeProfile && !group.profiles.includes("*") && !group.profiles.includes(activeProfile)) continue;
			groupLines.push(`- **${name}** (scanning...): ${group.description}`);
		}

		// Warm tier summary
		const warmSection = warmTools.size > 0
			? `\nRecently used (direct): ${Array.from(warmTools).join(", ")}`
			: "";

		const hotSection = config.hot.length > 0
			? `\nHot tools (always direct): ${config.hot.join(", ")}`
			: "";

		const injection = [
			`\n\n## code-mode (${totalTools} tools proxied)`,
			"",
			"- tool_call({ tool, args }) — call a tool by name. No search needed if you know the name.",
			"- tool_search({ query?, category?, schema? }) — literal tool lookup by name/description/group. Omit query for group listing.",
			"- tool_query({ query, category?, limit? }) — task/query discovery: suggest relevant tools, groups, and workflows before executing anything.",
			"- tool_run({ intent, args? }) — route an intent to the best tool and execute it. Omit args to get the tool name + required params back.",
			hotSection,
			warmSection,
			"",
			groupLines.join("\n"),
		].filter(Boolean).join("\n");

		return { systemPrompt: event.systemPrompt + injection };
	});

	// Re-initialize on project switch
	pi.on("session_switch", async (_event, ctx) => {
		if (!activated) return;
		const newCwd = ctx.cwd;
		if (newCwd !== sessionCwd) {
			if (sessionCwd && gateState) persistGateState(sessionCwd, gateState);
			sessionCwd = newCwd;
			config = loadConfig(newCwd);
			warmTools.clear();

			const saved = loadManifest(newCwd);
			if (saved) {
				manifest = saved;
				refreshEnrichment(manifest, config.semanticEnrichment, config.toolMetadata);
			} else {
				manifest = scanExtensionTools(pi, ALWAYS_DIRECT, config.semanticEnrichment, config.toolMetadata);
			}

			mcpScanPromise = undefined;
			mcpScanFailed = false;
			catalog = createCatalog(manifest, config);
			activeProfile = process.env.PI_PROFILE;
			catalog.setActiveProfile(activeProfile);

			// Load embeddings from new project's manifest
			toolEmbeddings = manifest.embeddings ?? [];
			catalog.setEmbeddings(toolEmbeddings);

			const newState = loadPersistedGateState(newCwd);
			if (gateState) {
				gateState.branch = newState?.branch;
				gateState.called = newState?.called ?? new Set();
			}

			refreshActiveTools();
			ensureMcpScanned().catch(() => {});
		}
	});

	// Persist gate state
	pi.on("session_before_compact", async () => {
		if (!activated || !gateState || !sessionCwd) return;
		persistGateState(sessionCwd, gateState);
	});

	pi.on("session_shutdown", async () => {
		if (!activated || !gateState || !sessionCwd) return;
		persistGateState(sessionCwd, gateState);
	});

	// --- Commands ---

	pi.registerCommand("code-mode", {
		description: "Manage code-mode: status, scan, enable <group>, disable <group>",
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/);
			const sub = parts[0] ?? "status";

			switch (sub) {
				case "status": {
					if (!activated) {
						ctx.ui.notify("code-mode inactive. Enable: CODE_MODE=1, --code-mode, or profile with codeMode.", "info");
						return;
					}
					if (!catalog) { ctx.ui.notify("Catalog not initialized.", "warn"); return; }
					const groups = catalog.getActiveGroups();
					const active = computeActiveTools();
					const msg = [
						`Tools: ${catalog.size()} in catalog, ${active.length} direct (${ALWAYS_DIRECT.length} builtin + ${config.hot.length} hot + ${warmTools.size} warm + 3 proxy)`,
						`MCP: ${mcpScanPromise ? (mcpScanFailed ? "failed (will retry)" : "loaded") : "pending"}`,
						`Groups: ${groups.map((g) => `${g.name}(${g.toolCount})`).join(", ") || "none"}`,
						warmTools.size > 0 ? `Warm: ${Array.from(warmTools).join(", ")}` : "",
						config.hot.length > 0 ? `Hot: ${config.hot.join(", ")}` : "",
						gateState ? `Gates: ${Object.keys(config.gates).length} configured, ${gateState.called.size} satisfied` : "",
					].filter(Boolean).join("\n");
					ctx.ui.notify(msg, "info");
					break;
				}
				case "scan": {
					config = loadConfig(ctx.cwd);
					ctx.ui.notify("Scanning extension tools...", "info");
					manifest = scanExtensionTools(pi, ALWAYS_DIRECT, config.semanticEnrichment, config.toolMetadata);
					ctx.ui.notify("Scanning MCP tools...", "info");
					mcpScanPromise = undefined;
					mcpScanFailed = false;
					try {
						const extNames = new Set(manifest.tools.map((t) => t.name));
						const mcpTools = await scanMcpTools(pi, extNames, config.semanticEnrichment, config.toolMetadata);
						manifest.tools.push(...mcpTools);
						mcpScanPromise = Promise.resolve();
					} catch (err) {
						ctx.ui.notify(`MCP scan failed: ${err}`, "warn");
					}
					catalog = createCatalog(manifest, config);
					if (activeProfile) catalog.setActiveProfile(activeProfile);

					// Embed tools for semantic search
					ctx.ui.notify("Embedding tools for semantic search...", "info");
					try {
						toolEmbeddings = await embedTools(manifest.tools, toolEmbeddings);
						catalog.setEmbeddings(toolEmbeddings);
						manifest.embeddings = toolEmbeddings;
					} catch (err) {
						ctx.ui.notify(`Embedding failed: ${err}`, "warn");
					}

					persistManifest(manifest, ctx.cwd);
					const embedded = toolEmbeddings.filter((e) => e.embedding.length > 0).length;
					ctx.ui.notify(
						`Scan complete: ${manifest.tools.length} tools, ${embedded} embedded.`,
						"info",
					);
					break;
				}
				case "enable": {
					const group = parts[1];
					if (!group || !catalog) { ctx.ui.notify("Usage: /code-mode enable <group>", "warn"); return; }
					catalog.enableGroup(group);
					ctx.ui.notify(`Enabled group: ${group}`, "info");
					break;
				}
				case "disable": {
					const group = parts[1];
					if (!group || !catalog) { ctx.ui.notify("Usage: /code-mode disable <group>", "warn"); return; }
					catalog.disableGroup(group);
					ctx.ui.notify(`Disabled group: ${group}`, "info");
					break;
				}
				case "config": {
					if (!catalog) {
						ctx.ui.notify("Catalog not initialized. Run /code-mode scan first.", "warn");
						return;
					}
					const allToolNames = manifest?.tools.map((t) => t.name) ?? pi.getAllTools().map((t) => t.name);
					await openSettingsTUI(ctx, {
						config,
						catalog,
						allToolNames,
						cwd: ctx.cwd,
					});
					// Reload config after TUI closes (user may have changed settings)
					config = loadConfig(ctx.cwd);
					if (manifest) catalog = createCatalog(manifest, config);
					break;
				}
				default:
					ctx.ui.notify("Subcommands: status, scan, config, enable <group>, disable <group>", "warn");
			}
		},
	});
}
