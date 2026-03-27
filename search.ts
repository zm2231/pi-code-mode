/**
 * Semantic + lexical hybrid search for code-mode catalog.
 *
 * Uses embeddings from pi-episodic-memory for semantic similarity,
 * combined with lexical scoring for exact matches.
 *
 * Hybrid score = 0.7 * cosine + 0.3 * lexical (normalized)
 */
import { embed, embedBatch } from "../vendor/pi-episodic-memory/embeddings.js";
import type { ManifestTool } from "./manifest.js";
import { createHash } from "node:crypto";

export interface EmbeddedTool {
	name: string;
	embedding: number[];
	contentHash: string;
}

/** Compute content hash for a tool. Includes semanticText so enrichment changes trigger re-embed. */
export function toolContentHash(tool: ManifestTool): string {
	const text = tool.semanticText ?? tool.description ?? "";
	return createHash("md5").update(`${tool.name}|${text}`).digest("hex").slice(0, 12);
}

/** Embed tools that are new or changed. Reuses existing embeddings where hash matches. */
export async function embedTools(
	tools: ManifestTool[],
	existing: EmbeddedTool[],
): Promise<EmbeddedTool[]> {
	const existingMap = new Map(existing.map((e) => [e.name, e]));
	const results: EmbeddedTool[] = [];
	const toEmbed: { index: number; tool: ManifestTool }[] = [];

	for (let i = 0; i < tools.length; i++) {
		const tool = tools[i];
		const hash = toolContentHash(tool);
		const prev = existingMap.get(tool.name);

		if (prev && prev.contentHash === hash && prev.embedding.length > 0) {
			results.push(prev);
		} else {
			results.push({ name: tool.name, embedding: [], contentHash: hash });
			toEmbed.push({ index: i, tool });
		}
	}

	if (toEmbed.length === 0) return results;

	try {
		// Use semanticText for embedding — richer than description (includes promptSnippet + enrichment tags)
		const texts = toEmbed.map((e) => `${e.tool.name}: ${e.tool.semanticText ?? e.tool.description ?? ""}`);
		const embeddings = await embedBatch(texts);

		for (let i = 0; i < toEmbed.length; i++) {
			const { index } = toEmbed[i];
			results[index] = {
				...results[index],
				embedding: Array.from(embeddings[i]),
			};
		}
	} catch (err) {
		console.error("[code-mode] Embedding failed, falling back to lexical only:", err instanceof Error ? err.message : err);
	}

	return results;
}

/** Cosine similarity. Normalizes if vectors aren't unit length. */
function cosineSimilarity(a: number[], b: Float32Array): number {
	const len = Math.min(a.length, b.length);
	let dot = 0, normA = 0, normB = 0;
	for (let i = 0; i < len; i++) {
		dot += a[i] * b[i];
		normA += a[i] * a[i];
		normB += b[i] * b[i];
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	return denom > 0 ? dot / denom : 0;
}

/** Levenshtein edit distance. */
function editDistance(a: string, b: string): number {
	if (a.length === 0) return b.length;
	if (b.length === 0) return a.length;
	const matrix: number[][] = [];
	for (let i = 0; i <= a.length; i++) matrix[i] = [i];
	for (let j = 0; j <= b.length; j++) matrix[0][j] = j;
	for (let i = 1; i <= a.length; i++) {
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			matrix[i][j] = Math.min(
				matrix[i - 1][j] + 1,
				matrix[i][j - 1] + 1,
				matrix[i - 1][j - 1] + cost,
			);
		}
	}
	return matrix[a.length][b.length];
}

/** Lexical score: 0-1 normalized. Includes edit-distance for typo tolerance. */
function lexicalScore(query: string, name: string, description: string, semanticText?: string): number {
	const q = query.toLowerCase();
	const n = name.toLowerCase();
	const d = description.toLowerCase();
	let score = 0;

	if (n === q) score += 20;
	if (n.includes(q)) score += 10;
	if (d.includes(q)) score += 5;

	// Split name into parts for word-level matching
	const nameParts = n.split(/[_.-]/);

	// Words from semanticText (enrichment tags + promptSnippet) for extended matching
	const semanticWords = semanticText
		? semanticText.toLowerCase().split(/[\s,|]+/).filter((w) => w.length >= 3)
		: [];

	for (const word of q.split(/\s+/)) {
		if (word.length < 2) continue;
		if (n.includes(word)) score += 3;
		if (d.includes(word)) score += 1;

		// Edit distance against name parts — typo tolerance (primary signal)
		for (const part of nameParts) {
			if (part.length < 2) continue;
			const dist = editDistance(word, part);
			if (dist === 0) continue; // exact match already counted above
			if (dist === 1 && word.length >= 4) score += 4;
			else if (dist === 2 && word.length >= 5) score += 2;
		}

		// Edit distance against enrichment/semanticText words — secondary signal (+2/+1)
		// Lower than name-part boost so enrichment helps typos without over-ranking on tags alone
		const checked = new Set<string>();
		for (const sw of semanticWords) {
			if (checked.has(sw)) continue;
			checked.add(sw);
			if (sw === word) { score += 1; continue; } // exact tag match = description-level
			const dist = editDistance(word, sw);
			if (dist === 1 && word.length >= 4) score += 2;
			else if (dist === 2 && word.length >= 5) score += 1;
		}
	}

	// Normalize to 0-1 range (max realistic score ~30)
	return Math.min(score / 30, 1);
}

export interface SearchResult {
	name: string;
	score: number;
}

/** Hybrid search: semantic + lexical. */
export async function hybridSearch(
	query: string,
	tools: ManifestTool[],
	embeddings: EmbeddedTool[],
	limit: number,
): Promise<SearchResult[]> {
	const embeddingMap = new Map(embeddings.map((e) => [e.name, e.embedding]));
	let queryEmbedding: Float32Array | undefined;

	// Try to get query embedding
	try {
		queryEmbedding = await embed(query);
	} catch {
		// Embedding unavailable — fall back to pure lexical
	}

	const scored = tools.map((tool) => {
		const lex = lexicalScore(query, tool.name, tool.description ?? "", tool.semanticText);

		if (queryEmbedding) {
			const toolEmb = embeddingMap.get(tool.name);
			if (toolEmb && toolEmb.length > 0) {
				const semantic = cosineSimilarity(toolEmb, queryEmbedding);
				// Hybrid: 0.7 semantic + 0.3 lexical
				const finalScore = 0.7 * Math.max(0, semantic) + 0.3 * lex;
				return { name: tool.name, score: finalScore };
			}
		}

		// Pure lexical fallback
		return { name: tool.name, score: lex };
	});

	const sorted = scored
		.filter((s) => s.score > 0.12)
		.sort((a, b) => b.score - a.score);

	if (sorted.length === 0) return [];

	const bestScore = sorted[0].score;
	const minScore = bestScore >= 0.45
		? Math.max(0.18, bestScore * 0.62)
		: 0.18;

	return sorted
		.filter((s) => s.score >= minScore)
		.slice(0, limit);
}

/** Get embedding dimension for manifest storage. */
