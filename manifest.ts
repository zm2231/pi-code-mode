/**
 * Manifest — the stable input to code-mode's runtime.
 *
 * Written by `/code-mode scan`. Loaded at session_start.
 * If missing, auto-scans once and warns.
 */
import { existsSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface ManifestToolDiscovery {
	interactionMode?: "lookup" | "discovery" | "routing" | "execution" | "analysis" | "workflow";
	keywords?: string[];
	useCases?: string[];
	outputs?: string[];
	relatedGroups?: string[];
	relatedPlaybooks?: string[];
	autoRunnable?: boolean;
}

export interface ManifestTool {
	/** Tool name. MCP tools use "server.tool" format. */
	name: string;
	/** Source identifier: "extension:<name>" or "mcp:<server>" */
	source: string;
	/** LLM-facing description */
	description: string;
	/** JSON schema for inputs */
	parameters: Record<string, unknown> | null;
	/** Structured discovery metadata — used by search/query/run and embedding generation. */
	discovery?: ManifestToolDiscovery;
	/**
	 * Text used for embedding generation — richer than description.
	 * Built from: description + tool.promptSnippet (if present) + config semanticEnrichment tags + structured discovery metadata.
	 * Falls back to description when absent. Never shown to the user directly.
	 */
	semanticText?: string;
}

export interface Manifest {
	generatedAt: string;
	tools: ManifestTool[];
	/** Stored embeddings for semantic search. Keyed by tool name. */
	embeddings?: Array<{ name: string; embedding: number[]; contentHash: string }>;
}

const MANIFEST_FILE = "code-mode-manifest.json";

/** Load manifest from disk. Returns undefined if not found. */
export function loadManifest(cwd: string): Manifest | undefined {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const paths = [
		join(cwd, ".pi", MANIFEST_FILE),
		agentDir ? join(agentDir, ".pi", MANIFEST_FILE) : undefined,
		agentDir ? join(agentDir, MANIFEST_FILE) : undefined,
	].filter(Boolean) as string[];

	for (const p of paths) {
		if (existsSync(p)) {
			try {
				return JSON.parse(readFileSync(p, "utf-8")) as Manifest;
			} catch {
				continue;
			}
		}
	}

	return undefined;
}

/** Write manifest to .pi/ for persistence. */
export function persistManifest(manifest: Manifest, cwd: string): void {
	try {
		const dir = join(cwd, ".pi");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
	} catch {
		// Non-critical
	}
}
