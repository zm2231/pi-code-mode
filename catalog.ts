/**
 * Catalog — searchable, filterable view over the manifest.
 *
 * Applies config rules (disabled, include, groups) to produce
 * the set of tools available in the current session.
 */
import type { CodeModeConfig } from "./config.js";
import type { Manifest, ManifestTool } from "./manifest.js";
import { hybridSearch, type EmbeddedTool } from "./search.js";

export interface CatalogEntry extends ManifestTool {
	group?: string;
}

export interface GroupInfo {
	name: string;
	description: string;
	toolCount: number;
	useFor: string[];
	firstSteps: string[];
	playbooks: string[];
	queryPatterns: string[];
}

export interface ScoredEntry extends CatalogEntry {
	score: number;
}

export interface Catalog {
	search(query: string, category?: string, limit?: number): CatalogEntry[];
	/** Semantic + lexical hybrid search. Async because it embeds the query. Returns scored results. */
	semanticSearch(query: string, category?: string, limit?: number): Promise<ScoredEntry[]>;
	getActiveGroups(): GroupInfo[];
	enableGroup(name: string): void;
	disableGroup(name: string): void;
	setActiveProfile(profileName: string | undefined): void;
	setEmbeddings(embeddings: EmbeddedTool[]): void;
	size(): number;
	getEntry(toolName: string): CatalogEntry | undefined;
	getGatedInfo(toolName: string): { group: string; profiles: string[] } | undefined;
	getExclusionReason(toolName: string): string | undefined;
}

/** Match a tool name against a glob pattern ("exact", "prefix.*", "prefix_*"). */
function matchesPattern(name: string, pattern: string): boolean {
	if (pattern === name) return true;
	if (pattern.endsWith(".*") || pattern.endsWith("_*")) {
		return name.startsWith(pattern.slice(0, -1));
	}
	if (pattern === "*") return true;
	return false;
}

function matchesAny(name: string, patterns: string[]): boolean {
	return patterns.some((p) => matchesPattern(name, p));
}

/** Build a catalog from manifest + config. */
export function createCatalog(manifest: Manifest, config: CodeModeConfig): Catalog {
	const disabledGroups = new Set<string>();
	let activeProfile: string | undefined;
	let toolEmbeddings: EmbeddedTool[] = [];
	const entries = new Map<string, CatalogEntry>();
	const excluded = new Map<string, string>(); // tool name → reason

	// Filter out disabled tools
	const filtered = manifest.tools.filter((t) => {
		if (matchesAny(t.name, config.disabled)) {
			excluded.set(t.name, `disabled by pattern in code-mode.json`);
			return false;
		}
		return true;
	});

	// Apply include whitelist — if a source key matches, only whitelisted tools pass
	const included = filtered.filter((t) => {
		for (const [sourceKey, allowedTools] of Object.entries(config.include)) {
			const isFromSource =
				t.name.startsWith(`${sourceKey}.`) ||
				t.source === `mcp:${sourceKey}` ||
				t.source === `extension:${sourceKey}`;
			if (isFromSource) {
				const allowed = allowedTools.some((a) => t.name === a || t.name === `${sourceKey}.${a}`);
				if (!allowed) {
					excluded.set(t.name, `not in include whitelist for "${sourceKey}" in code-mode.json`);
				}
				return allowed;
			}
		}
		return true;
	});

	// Assign groups
	for (const tool of included) {
		const entry: CatalogEntry = { ...tool };
		let excludedByGroup = false;

		for (const [groupName, group] of Object.entries(config.groups)) {
			if (!matchesAny(tool.name, group.tools)) continue;
			if (group.enabled === false) {
				excluded.set(tool.name, `group "${groupName}" is disabled in code-mode.json`);
				excludedByGroup = true;
				break;
			}
			entry.group = groupName;
			break;
		}

		if (!excludedByGroup) {
			entries.set(tool.name, entry);
		}
	}

	return {
		search(query: string, category?: string, limit = 5): CatalogEntry[] {
			let results = Array.from(entries.values());

			if (category) {
				results = results.filter((e) => e.group === category);
			}

			// Filter by disabled groups
			results = results.filter((e) => !e.group || !disabledGroups.has(e.group));

			// Filter by active profile
			if (activeProfile) {
				results = results.filter((e) => {
					if (!e.group) return true; // ungrouped tools always visible
					const group = config.groups[e.group];
					if (!group) return false;
					return group.profiles.includes("*") || group.profiles.includes(activeProfile!);
				});
			}

			// Empty query = list all (for group browsing)
			if (!query) {
				return results.slice(0, limit);
			}

			const q = query.toLowerCase();
			const scored = results.map((e) => {
				let score = 0;
				const name = e.name.toLowerCase();
				const desc = (e.description ?? "").toLowerCase();

				if (name === q) score += 20;
				if (name.includes(q)) score += 10;
				if (desc.includes(q)) score += 5;

				for (const word of q.split(/\s+/)) {
					if (name.includes(word)) score += 3;
					if (desc.includes(word)) score += 1;
				}

				if (config.hot.includes(e.name)) score += 2;
				return { entry: e, score };
			});

			return scored
				.filter((s) => s.score >= 5)
				.sort((a, b) => {
					if (b.score !== a.score) return b.score - a.score;
					const aHot = config.hot.includes(a.entry.name) ? 0 : 1;
					const bHot = config.hot.includes(b.entry.name) ? 0 : 1;
					if (aHot !== bHot) return aHot - bHot;
					return a.entry.name.localeCompare(b.entry.name);
				})
				.slice(0, limit)
				.map((s) => s.entry);
		},

		async semanticSearch(query: string, category?: string, limit = 5): Promise<ScoredEntry[]> {
			let candidates = Array.from(entries.values());

			if (category) {
				candidates = candidates.filter((e) => e.group === category);
			}
			candidates = candidates.filter((e) => !e.group || !disabledGroups.has(e.group));
			if (activeProfile) {
				candidates = candidates.filter((e) => {
					if (!e.group) return true; // ungrouped tools always visible
					const group = config.groups[e.group];
					if (!group) return false;
					return group.profiles.includes("*") || group.profiles.includes(activeProfile!);
				});
			}

			if (!query) return candidates.slice(0, limit).map((e) => ({ ...e, score: 0 }));

			const fetchLimit = Math.max(limit * 3, limit + 5);
			const results = await hybridSearch(query, candidates, toolEmbeddings, fetchLimit);
			return results
				.map((r) => {
					const entry = entries.get(r.name);
					if (!entry) return undefined;
					const hotBoost = config.hot.includes(entry.name) ? 0.08 : 0;
					return { ...entry, score: r.score + hotBoost };
				})
				.filter((e): e is ScoredEntry => e !== undefined)
				.sort((a, b) => {
					if (b.score !== a.score) return b.score - a.score;
					const aHot = config.hot.includes(a.name) ? 0 : 1;
					const bHot = config.hot.includes(b.name) ? 0 : 1;
					if (aHot !== bHot) return aHot - bHot;
					return a.name.localeCompare(b.name);
				})
				.slice(0, limit);
		},

		setEmbeddings(embeddings: EmbeddedTool[]): void {
			toolEmbeddings = embeddings;
		},

		getActiveGroups(): GroupInfo[] {
			const counts = new Map<string, number>();
			for (const entry of entries.values()) {
				if (!entry.group || disabledGroups.has(entry.group)) continue;

				// Filter by active profile
				if (activeProfile) {
					const group = config.groups[entry.group];
					if (group && !group.profiles.includes("*") && !group.profiles.includes(activeProfile)) {
						continue;
					}
				}

				counts.set(entry.group, (counts.get(entry.group) ?? 0) + 1);
			}

			return Array.from(counts.entries()).map(([name, count]) => ({
				name,
				description: config.groups[name]?.description ?? "",
				toolCount: count,
				useFor: config.groups[name]?.useFor ?? [],
				firstSteps: config.groups[name]?.firstSteps ?? [],
				playbooks: config.groups[name]?.playbooks ?? [],
				queryPatterns: config.groups[name]?.queryPatterns ?? [],
			}));
		},

		enableGroup(name: string): void {
			disabledGroups.delete(name);
		},

		disableGroup(name: string): void {
			disabledGroups.add(name);
		},

		setActiveProfile(profileName: string | undefined): void {
			activeProfile = profileName;
		},

		size(): number {
			return entries.size;
		},

		getEntry(toolName: string): CatalogEntry | undefined {
			return entries.get(toolName);
		},

		getExclusionReason(toolName: string): string | undefined {
			return excluded.get(toolName);
		},

		getGatedInfo(toolName: string): { group: string; profiles: string[] } | undefined {
			const entry = entries.get(toolName);
			if (!entry?.group) return undefined;

			const group = config.groups[entry.group];
			if (!group) return undefined;

			// Check if this tool's group is excluded by the current profile
			if (activeProfile && !group.profiles.includes("*") && !group.profiles.includes(activeProfile)) {
				return { group: entry.group, profiles: group.profiles };
			}

			// Check if the group is manually disabled
			if (disabledGroups.has(entry.group)) {
				return { group: entry.group, profiles: group.profiles };
			}

			return undefined;
		},
	};
}
