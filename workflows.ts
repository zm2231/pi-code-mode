import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PlaybookDef } from "../playbooks/types.js";

export interface WorkflowSuggestion {
	name: string;
	icon: string;
	description: string;
	hotTools: string[];
	starterTools: string[];
	relatedGroups: string[];
	keywords: string[];
	useCases: string[];
	score: number;
	reason: string;
}

interface WorkflowEntry extends WorkflowSuggestion {
	searchText: string;
}

export interface WorkflowCatalog {
	suggest(query: string, limit?: number): WorkflowSuggestion[];
	get(name: string): WorkflowSuggestion | undefined;
}

function normalize(text: string): string {
	return text.trim().toLowerCase();
}

function scoreWorkflow(query: string, workflow: WorkflowEntry): { score: number; reason: string } {
	const q = normalize(query);
	if (!q) return { score: 0, reason: "" };

	let score = 0;
	let reason = "";
	const name = normalize(workflow.name);
	const description = normalize(workflow.description);

	if (name === q) {
		score += 18;
		reason = `exact workflow name match: ${workflow.name}`;
	}
	if (name.includes(q)) {
		score += 12;
		reason ||= `workflow name matches "${query}"`;
	}
	if (description.includes(q)) {
		score += 10;
		reason ||= `description matches "${query}"`;
	}

	for (const keyword of workflow.keywords) {
		const normalizedKeyword = normalize(keyword);
		if (normalizedKeyword === q) {
			score += 16;
			reason ||= `keyword match: ${keyword}`;
		} else if (normalizedKeyword.includes(q) || q.includes(normalizedKeyword)) {
			score += 11;
			reason ||= `keyword overlap: ${keyword}`;
		}
	}

	for (const useCase of workflow.useCases) {
		const normalizedUseCase = normalize(useCase);
		if (normalizedUseCase.includes(q) || q.includes(normalizedUseCase)) {
			score += 9;
			reason ||= `use case match: ${useCase}`;
		}
	}

	for (const word of q.split(/\s+/).filter(Boolean)) {
		if (name.includes(word)) score += 3;
		if (description.includes(word)) score += 2;
		if (workflow.searchText.includes(word)) score += 1;
	}

	return {
		score: score / 20,
		reason,
	};
}

function toWorkflowEntry(name: string, def: PlaybookDef): WorkflowEntry {
	const keywords = def.keywords ?? [];
	const useCases = def.useCases ?? [];
	const starterTools = def.starterTools ?? def.hot;
	const relatedGroups = def.relatedGroups ?? [];
	const stepLabels = (def.steps ?? []).map((step) => step.label);
	const stepPrompts = (def.steps ?? []).map((step) => step.prompt);
	const searchText = [
		def.description,
		...keywords,
		...useCases,
		...starterTools,
		...relatedGroups,
		...stepLabels,
		...stepPrompts,
	].join(" ").toLowerCase();

	return {
		name,
		icon: def.icon,
		description: def.description,
		hotTools: def.hot,
		starterTools,
		relatedGroups,
		keywords,
		useCases,
		score: 0,
		reason: "",
		searchText,
	};
}

export function loadWorkflowCatalog(baseDir: string): WorkflowCatalog {
	const path = join(baseDir, "playbooks.json");
	if (!existsSync(path)) {
		return {
			suggest: () => [],
			get: () => undefined,
		};
	}

	let raw: Record<string, PlaybookDef> = {};
	try {
		raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, PlaybookDef>;
	} catch {
		return {
			suggest: () => [],
			get: () => undefined,
		};
	}

	const entries = Object.entries(raw).map(([name, def]) => toWorkflowEntry(name, def));
	const byName = new Map(entries.map((entry) => [entry.name, entry]));

	return {
		suggest(query: string, limit = 3): WorkflowSuggestion[] {
			const scored = entries
				.map((entry) => {
					const result = scoreWorkflow(query, entry);
					return { ...entry, score: result.score, reason: result.reason };
				})
				.filter((entry) => entry.score >= 0.45)
				.sort((a, b) => {
					if (b.score !== a.score) return b.score - a.score;
					return a.name.localeCompare(b.name);
				})
				.slice(0, limit);

			return scored.map((entry) => ({
				name: entry.name,
				icon: entry.icon,
				description: entry.description,
				hotTools: entry.hotTools,
				starterTools: entry.starterTools,
				relatedGroups: entry.relatedGroups,
				keywords: entry.keywords,
				useCases: entry.useCases,
				score: entry.score,
				reason: entry.reason,
			}));
		},

		get(name: string): WorkflowSuggestion | undefined {
			const entry = byName.get(name);
			if (!entry) return undefined;
			return {
				name: entry.name,
				icon: entry.icon,
				description: entry.description,
				hotTools: entry.hotTools,
				starterTools: entry.starterTools,
				relatedGroups: entry.relatedGroups,
				keywords: entry.keywords,
				useCases: entry.useCases,
				score: entry.score,
				reason: entry.reason,
			};
		},
	};
}
