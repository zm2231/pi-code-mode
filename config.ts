/**
 * Config loading — agent-dir + per-repo merge.
 *
 * Agent dir: <PI_CODING_AGENT_DIR>/code-mode.json
 * Per-repo:  <cwd>/.pi/code-mode.json (overrides agent dir)
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type ToolInteractionMode = "lookup" | "discovery" | "routing" | "execution" | "analysis" | "workflow";

export interface ToolDiscoveryMeta {
	keywords?: string[];
	useCases?: string[];
	outputs?: string[];
	relatedGroups?: string[];
	relatedPlaybooks?: string[];
	interactionMode?: ToolInteractionMode;
	autoRunnable?: boolean;
}

export interface ToolGroup {
	tools: string[];
	profiles: string[];
	description: string;
	useFor?: string[];
	firstSteps?: string[];
	playbooks?: string[];
	queryPatterns?: string[];
	enabled?: boolean;
}

export interface GateRule {
	requires: string[];
	scope: "always" | "non-trunk-branches";
	override?: string;
	message?: string;
	enabled?: boolean;
}

export interface CodeModeConfig {
	/** Tools the LLM always sees directly (builtins — never proxied). */
	direct: string[];
	/** Daily driver tools — always in the active set, bypass proxy entirely. Per-repo customizable. */
	hot: string[];
	/** Tool groups with profile scoping. */
	groups: Record<string, ToolGroup>;
	/** Glob patterns for tools that are never shown. */
	disabled: string[];
	/** Whitelist specific tools from a source; rest are excluded. */
	include: Record<string, string[]>;
	/** Workflow gates — require certain tools before others. */
	gates: Record<string, GateRule>;
	/** Structured discovery metadata for tools. Merged agent-dir + per-repo by tool name. */
	toolMetadata: Record<string, ToolDiscoveryMeta>;
	/**
	 * Semantic enrichment for tool search. Maps tool name → comma-separated action words/synonyms.
	 * Appended to description when generating embeddings — improves search without changing display.
	 * Agent-dir and per-repo values are merged (per-repo wins on conflict).
	 */
	semanticEnrichment: Record<string, string>;
}

const DEFAULTS: CodeModeConfig = {
	direct: ["read", "write", "edit", "bash", "code_execution"],
	hot: [],
	groups: {},
	disabled: [],
	include: {},
	gates: {},
	toolMetadata: {},
	semanticEnrichment: {},
};

function readJson(path: string): Partial<CodeModeConfig> | null {
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, "utf-8")) as Partial<CodeModeConfig>;
	} catch {
		return null;
	}
}

/**
 * Load and merge config. Per-repo overrides agent dir.
 * Arrays are replaced (not merged). Objects are shallow-merged.
 */
export function loadConfig(cwd: string): CodeModeConfig {
	const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent");
	const agentPath = join(agentDir, "code-mode.json");
	const projectPath = join(cwd, ".pi", "code-mode.json");

	const base = readJson(agentPath) ?? {};
	const project = readJson(projectPath) ?? {};

	return {
		direct: project.direct ?? base.direct ?? DEFAULTS.direct,
		hot: [...(base.hot ?? []), ...(project.hot ?? [])],
		groups: { ...(base.groups ?? {}), ...(project.groups ?? {}) },
		disabled: project.disabled ?? base.disabled ?? DEFAULTS.disabled,
		include: { ...(base.include ?? {}), ...(project.include ?? {}) },
		gates: { ...(base.gates ?? {}), ...(project.gates ?? {}) },
		toolMetadata: { ...(base.toolMetadata ?? {}), ...(project.toolMetadata ?? {}) },
		semanticEnrichment: { ...(base.semanticEnrichment ?? {}), ...(project.semanticEnrichment ?? {}) },
	};
}
