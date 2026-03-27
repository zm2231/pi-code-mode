/**
 * Code-mode settings TUI — in-terminal overlay for configuring code-mode.
 *
 * Sections:
 *   Hot Tools  — always-direct tools (bypass proxy)
 *   Groups     — tool groupings with glob patterns + profile scoping
 *   Disabled   — tools/globs to hide entirely
 *   Gates      — workflow gates (e.g. codex-review before push)
 *   Enrichment — semantic search keywords per tool
 */

import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	Key,
	type SettingItem,
	SettingsList,
	type SettingsListTheme,
	matchesKey,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@mariozechner/pi-tui";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Catalog } from "./catalog.js";
import type { CodeModeConfig, GateRule } from "./config.js";

type Section = "hot" | "groups" | "disabled" | "gates" | "enrichment";
type SectionAccent = "accent" | "success" | "warning" | "error" | "text";

const SECTIONS: { key: Section; label: string; accent: SectionAccent }[] = [
	{ key: "hot", label: "Hot Tools", accent: "accent" },
	{ key: "groups", label: "Groups", accent: "success" },
	{ key: "disabled", label: "Disabled", accent: "error" },
	{ key: "gates", label: "Gates", accent: "warning" },
	{ key: "enrichment", label: "Enrichment", accent: "text" },
];

interface SettingsTUIOptions {
	config: CodeModeConfig;
	catalog: Catalog | null;
	allToolNames: string[];
	cwd: string;
}

function saveConfig(config: CodeModeConfig): void {
	const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent");
	const path = join(agentDir, "code-mode.json");
	writeFileSync(path, JSON.stringify(config, null, "\t") + "\n", "utf-8");
}

function boolLabel(value: boolean): "enabled" | "disabled" {
	return value ? "enabled" : "disabled";
}

function parseCsv(value: string): string[] {
	return value
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
}

function summarizeList(values: string[], empty = "none"): string {
	if (values.length === 0) return empty;
	const joined = values.join(", ");
	return joined.length > 48 ? `${joined.slice(0, 45)}...` : joined;
}

function summarizeText(value: string, empty = "empty"): string {
	const trimmed = value.trim();
	if (!trimmed) return empty;
	return trimmed.length > 48 ? `${trimmed.slice(0, 45)}...` : trimmed;
}

function sortedToolNames(allToolNames: string[], direct: string[]): string[] {
	return allToolNames
		.filter((name) => !direct.includes(name))
		.slice()
		.sort((a, b) => a.localeCompare(b));
}

class TextPromptComponent implements Component, Focusable {
	focused = true;
	private readonly input = new Input();

	constructor(
		private readonly title: string,
		private readonly subtitle: string,
		private readonly hint: string,
		initialValue: string,
		private readonly onSubmitValue: (value: string) => void,
		private readonly onCancelPrompt: () => void,
		private readonly style: {
			accent: (text: string) => string;
			title: (text: string) => string;
			muted: (text: string) => string;
		},
	) {
		this.input.setValue(initialValue);
		this.input.onSubmit = (value) => this.onSubmitValue(value);
		this.input.onEscape = () => this.onCancelPrompt();
	}

	render(width: number): string[] {
		this.input.focused = this.focused;
		const lines: string[] = [];
		lines.push(this.style.title(this.title));
		lines.push(this.style.muted("─".repeat(Math.max(12, Math.min(width, 56)))));
		if (this.subtitle) {
			for (const line of wrapTextWithAnsi(this.subtitle, Math.max(10, width - 2))) {
				lines.push(this.style.muted(line));
			}
			lines.push("");
		}
		lines.push(...this.input.render(width));
		lines.push("");
		lines.push(this.style.muted(this.hint));
		return lines.map((line) => truncateToWidth(line, width));
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
	}

	invalidate(): void {
		this.input.invalidate();
	}
}

export function openSettingsTUI(
	ctx: ExtensionContext,
	options: SettingsTUIOptions,
): Promise<void> {
	const { config, allToolNames } = options;
	const eligibleToolNames = sortedToolNames(allToolNames, config.direct);

	return ctx.ui.custom<void>((tui, theme, _kb, done) => {
		let activeSectionIndex = 0;
		let activeSection: Section = SECTIONS[activeSectionIndex]!.key;
		let settingsList: SettingsList;

		function accentFor(section: Section): SectionAccent {
			return SECTIONS.find((entry) => entry.key === section)?.accent ?? "accent";
		}

		function makeSettingsTheme(section: Section): SettingsListTheme {
			const accent = accentFor(section);
			return {
				label: (text, selected) => selected ? theme.bold(theme.fg(accent, text)) : theme.fg("text", text),
				value: (text, selected) => selected ? theme.fg(accent, text) : theme.fg("muted", text),
				description: (text) => theme.fg("dim", text),
				cursor: theme.fg(accent, "❯"),
				hint: (text) => theme.fg("dim", text),
			};
		}

		function sectionCount(section: Section): number {
			switch (section) {
				case "hot":
					return config.hot.filter((name) => !config.direct.includes(name)).length;
				case "groups":
					return Object.values(config.groups).filter((group) => group.enabled !== false).length;
				case "disabled":
					return config.disabled.length;
				case "gates":
					return Object.values(config.gates).filter((gate) => gate.enabled !== false).length;
				case "enrichment":
					return Object.keys(config.semanticEnrichment).length;
			}
		}

		function sectionTitle(section: Section): string {
			const label = SECTIONS.find((entry) => entry.key === section)?.label ?? section;
			return `${label} (${sectionCount(section)})`;
		}

		function persistAndRefreshRoot(): void {
			saveConfig(config);
			settingsList = buildSettingsList();
			tui.requestRender();
		}

		function setHotEnabled(name: string, enabled: boolean): void {
			const without = config.hot.filter((tool) => tool !== name);
			config.hot = enabled ? [...without, name].sort((a, b) => a.localeCompare(b)) : without;
			persistAndRefreshRoot();
		}

		function buildHotItems(): SettingItem[] {
			const hotSet = new Set(config.hot);
			return eligibleToolNames
				.slice()
				.sort((a, b) => {
					const rankA = hotSet.has(a) ? 0 : 1;
					const rankB = hotSet.has(b) ? 0 : 1;
					return rankA === rankB ? a.localeCompare(b) : rankA - rankB;
				})
				.map((name) => {
					const enabled = hotSet.has(name);
					return {
						id: name,
						label: name,
						currentValue: boolLabel(enabled),
						values: ["enabled", "disabled"],
						description: enabled
							? "Pinned into the hot tier — always direct."
							: "Available, but not pinned into the hot tier.",
					};
				});
		}

		function handleHotChange(id: string, newValue: string): void {
			setHotEnabled(id, newValue === "enabled");
		}

		function makeTextPrompt(
			title: string,
			subtitle: string,
			hint: string,
			initialValue: string,
			onSubmitValue: (value: string) => void,
			onCancelPrompt: () => void,
		): Component {
			const accent = accentFor(activeSection);
			return new TextPromptComponent(
				title,
				subtitle,
				hint,
				initialValue,
				onSubmitValue,
				onCancelPrompt,
				{
					accent: (text) => theme.fg(accent, text),
					title: (text) => theme.bold(theme.fg(accent, text)),
					muted: (text) => theme.fg("dim", text),
				},
			);
		}

		function makeMenuComponent(
			title: string,
			subtitle: string,
			section: Section,
			buildItems: (refreshMenu: () => void, closeMenu: () => void) => SettingItem[],
			onChange: (id: string, newValue: string, closeMenu: () => void) => void,
			closeMenu: () => void,
		): Component {
			let menuList: SettingsList;
			const refreshMenu = (): void => {
				menuList = new SettingsList(
					buildItems(refreshMenu, closeMenu),
					16,
					makeSettingsTheme(section),
					(id, newValue) => {
						onChange(id, newValue, closeMenu);
						refreshMenu();
						persistAndRefreshRoot();
					},
					() => closeMenu(),
					{ enableSearch: true },
				);
			};
			refreshMenu();

			return {
				render(width: number): string[] {
					const lines: string[] = [];
					lines.push(theme.bold(theme.fg(accentFor(section), title)));
					lines.push(theme.fg("dim", "─".repeat(Math.max(12, Math.min(width, 56)))));
					for (const line of wrapTextWithAnsi(subtitle, Math.max(10, width - 2))) {
						lines.push(theme.fg("dim", line));
					}
					lines.push("");
					lines.push(...menuList.render(width));
					return lines.map((line) => truncateToWidth(line, width));
				},
				handleInput(data: string): void {
					menuList.handleInput(data);
					tui.requestRender();
				},
				invalidate(): void {
					menuList.invalidate();
				},
			};
		}

		function buildDisabledItems(): SettingItem[] {
			const patternItems = config.disabled
				.slice()
				.sort((a, b) => a.localeCompare(b))
				.map<SettingItem>((pattern) => ({
					id: `pattern:${pattern}`,
					label: pattern,
					currentValue: "disabled",
					values: ["enabled", "disabled"],
					description: "Persisted disabled pattern. Toggle to enabled to remove it.",
				}));
			const toolItems = eligibleToolNames
				.filter((name) => !config.disabled.includes(name))
				.map<SettingItem>((name) => ({
					id: `tool:${name}`,
					label: name,
					currentValue: "enabled",
					values: ["enabled", "disabled"],
					description: "Toggle to disabled to hide this tool completely.",
				}));
			return [
				{
					id: "disabled:add-pattern",
					label: "+ Add pattern",
					currentValue: "create",
					description: "Add a disabled glob pattern like drift.* or foo_*.",
					submenu: (_currentValue, close) => makeTextPrompt(
						"Add disabled pattern",
						"Enter a tool name or glob to hide globally from code-mode.",
						"Enter to save · Esc to cancel",
						"",
						(value) => {
							const pattern = value.trim();
							if (!pattern) {
								close();
								return;
							}
							if (!config.disabled.includes(pattern)) {
								config.disabled = [...config.disabled, pattern].sort((a, b) => a.localeCompare(b));
								persistAndRefreshRoot();
							}
							close();
						},
						() => close(),
					),
				},
				...patternItems,
				...toolItems,
			];
		}

		function handleDisabledChange(id: string, newValue: string): void {
			if (id.startsWith("pattern:")) {
				const pattern = id.slice("pattern:".length);
				config.disabled = newValue === "disabled"
					? [...new Set([...config.disabled, pattern])].sort((a, b) => a.localeCompare(b))
					: config.disabled.filter((entry) => entry !== pattern);
				persistAndRefreshRoot();
				return;
			}
			if (id.startsWith("tool:")) {
				const name = id.slice("tool:".length);
				config.disabled = newValue === "disabled"
					? [...new Set([...config.disabled, name])].sort((a, b) => a.localeCompare(b))
					: config.disabled.filter((entry) => entry !== name);
				persistAndRefreshRoot();
			}
		}

		function makeGroupEditor(name: string): (currentValue: string, doneMenu: (selectedValue?: string) => void) => Component {
			return (_currentValue, doneMenu) => makeMenuComponent(
				`Group: ${name}`,
				"Toggle the group, edit its description/profile scope, and manage tool globs inline.",
				"groups",
				(refreshMenu, _closeMenu) => {
					const group = config.groups[name];
					if (!group) {
						return [];
					}
					return [
						{
							id: "group:status",
							label: "Enabled",
							currentValue: boolLabel(group.enabled !== false),
							values: ["enabled", "disabled"],
							description: "Disabled groups are hidden from code-mode results.",
						},
						{
							id: "group:description",
							label: "Description",
							currentValue: summarizeText(group.description, "empty"),
							description: group.description || "Describe what this group is for.",
							submenu: (_value, close) => makeTextPrompt(
								"Edit description",
								`Update the description for group "${name}".`,
								"Enter to save · Esc to cancel",
								group.description,
								(value) => {
									const current = config.groups[name];
									if (!current) return close();
									current.description = value.trim();
									saveConfig(config);
									refreshMenu();
									persistAndRefreshRoot();
									close();
								},
								() => close(),
							),
						},
						{
							id: "group:profiles",
							label: "Profiles",
							currentValue: summarizeList(group.profiles, "none"),
							description: "Comma-separated profile names. Use * for all profiles.",
							submenu: (_value, close) => makeTextPrompt(
								"Edit profiles",
								`Set profile scope for group "${name}".`,
								"Comma-separated values · Enter to save · Esc to cancel",
								group.profiles.join(", "),
								(value) => {
									const current = config.groups[name];
									if (!current) return close();
									current.profiles = parseCsv(value);
									saveConfig(config);
									refreshMenu();
									persistAndRefreshRoot();
									close();
								},
								() => close(),
							),
						},
						{
							id: "group:add-tool",
							label: "+ Add tool glob",
							currentValue: "create",
							description: "Add an exact tool name or glob like gitnexus.*.",
							submenu: (_value, close) => makeTextPrompt(
								"Add tool glob",
								`Append a tool name or glob to group "${name}".`,
								"Enter to save · Esc to cancel",
								"",
								(value) => {
									const glob = value.trim();
									const current = config.groups[name];
									if (!current || !glob) return close();
									if (!current.tools.includes(glob)) {
										current.tools = [...current.tools, glob].sort((a, b) => a.localeCompare(b));
										saveConfig(config);
										refreshMenu();
										persistAndRefreshRoot();
									}
									close();
								},
								() => close(),
							),
						},
						...group.tools
							.slice()
							.sort((a, b) => a.localeCompare(b))
							.map<SettingItem>((toolGlob) => ({
								id: `group:tool:${toolGlob}`,
								label: toolGlob,
								currentValue: "enabled",
								values: ["enabled", "disabled"],
								description: "Toggle to disabled to remove this glob from the group.",
							})),
					];
				},
				(id, newValue, closeMenu) => {
					const group = config.groups[name];
					if (!group) return;
					if (id === "group:status") {
						group.enabled = newValue === "enabled";
						return;
					}
					if (id.startsWith("group:tool:")) {
						const glob = id.slice("group:tool:".length);
						group.tools = newValue === "enabled"
							? [...new Set([...group.tools, glob])].sort((a, b) => a.localeCompare(b))
							: group.tools.filter((entry) => entry !== glob);
						return;
					}
					if (id === "group:delete" && newValue === "disabled") {
						delete config.groups[name];
						closeMenu();
					}
				},
				doneMenu,
			);
		}

		function buildGroupItems(): SettingItem[] {
			const groupItems = Object.entries(config.groups)
				.sort(([nameA, groupA], [nameB, groupB]) => {
					const rankA = groupA.enabled === false ? 1 : 0;
					const rankB = groupB.enabled === false ? 1 : 0;
					return rankA === rankB ? nameA.localeCompare(nameB) : rankA - rankB;
				})
				.map<SettingItem>(([name, group]) => ({
					id: name,
					label: name,
					currentValue: `${boolLabel(group.enabled !== false)} · ${group.tools.length} globs`,
					description: group.description || "No description",
					submenu: makeGroupEditor(name),
				}));
			return [
				{
					id: "group:new",
					label: "+ New group",
					currentValue: "create",
					description: "Create a new tool group, then edit its globs and scope inline.",
					submenu: (_value, close) => makeTextPrompt(
						"Create group",
						"Enter a unique group name.",
						"Enter to create · Esc to cancel",
						"",
						(value) => {
							const name = value.trim();
							if (!name) return close();
							if (!config.groups[name]) {
								config.groups[name] = { tools: [], profiles: ["*"], description: "", enabled: true };
								persistAndRefreshRoot();
							}
							close();
						},
						() => close(),
					),
				},
				...groupItems,
			];
		}

		function makeGateEditor(pattern: string): (currentValue: string, doneMenu: (selectedValue?: string) => void) => Component {
			return (_currentValue, doneMenu) => makeMenuComponent(
				`Gate: ${pattern}`,
				"Toggle the gate, edit its scope, required tools, override command, and message inline.",
				"gates",
				(refreshMenu, _closeMenu) => {
					const gate = config.gates[pattern];
					if (!gate) return [];
					return [
						{
							id: "gate:status",
							label: "Enabled",
							currentValue: boolLabel(gate.enabled !== false),
							values: ["enabled", "disabled"],
							description: "Disabled gates do not block commands.",
						},
						{
							id: "gate:scope",
							label: "Scope",
							currentValue: gate.scope,
							values: ["always", "non-trunk-branches"],
							description: "When the gate should apply.",
						},
						{
							id: "gate:requires",
							label: "Requires",
							currentValue: summarizeList(gate.requires, "none"),
							description: "Comma-separated tools or requirements that satisfy this gate.",
							submenu: (_value, close) => makeTextPrompt(
								"Edit requirements",
								`Update required tools for gate "${pattern}".`,
								"Comma-separated values · Enter to save · Esc to cancel",
								gate.requires.join(", "),
								(value) => {
									const current = config.gates[pattern];
									if (!current) return close();
									current.requires = parseCsv(value);
									saveConfig(config);
									refreshMenu();
									persistAndRefreshRoot();
									close();
								},
								() => close(),
							),
						},
						{
							id: "gate:override",
							label: "Override",
							currentValue: summarizeText(gate.override ?? "", "none"),
							description: "Optional slash command that bypasses the gate.",
							submenu: (_value, close) => makeTextPrompt(
								"Edit override",
								`Set an optional override command for gate "${pattern}".`,
								"Leave empty to clear · Enter to save · Esc to cancel",
								gate.override ?? "",
								(value) => {
									const current = config.gates[pattern];
									if (!current) return close();
									const trimmed = value.trim();
									current.override = trimmed || undefined;
									saveConfig(config);
									refreshMenu();
									persistAndRefreshRoot();
									close();
								},
								() => close(),
							),
						},
						{
							id: "gate:message",
							label: "Message",
							currentValue: summarizeText(gate.message ?? "", "default"),
							description: "Optional custom message shown when the gate blocks a command.",
							submenu: (_value, close) => makeTextPrompt(
								"Edit message",
								`Set a custom message for gate "${pattern}".`,
								"Leave empty to clear · Enter to save · Esc to cancel",
								gate.message ?? "",
								(value) => {
									const current = config.gates[pattern];
									if (!current) return close();
									const trimmed = value.trim();
									current.message = trimmed || undefined;
									saveConfig(config);
									refreshMenu();
									persistAndRefreshRoot();
									close();
								},
								() => close(),
							),
						},
					];
				},
				(id, newValue) => {
					const gate = config.gates[pattern];
					if (!gate) return;
					if (id === "gate:status") {
						gate.enabled = newValue === "enabled";
						return;
					}
					if (id === "gate:scope") {
						gate.scope = newValue as GateRule["scope"];
					}
				},
				doneMenu,
			);
		}

		function buildGateItems(): SettingItem[] {
			const gateItems = Object.entries(config.gates)
				.sort(([nameA, gateA], [nameB, gateB]) => {
					const rankA = gateA.enabled === false ? 1 : 0;
					const rankB = gateB.enabled === false ? 1 : 0;
					return rankA === rankB ? nameA.localeCompare(nameB) : rankA - rankB;
				})
				.map<SettingItem>(([pattern, gate]) => ({
					id: pattern,
					label: pattern,
					currentValue: `${boolLabel(gate.enabled !== false)} · ${gate.scope}`,
					description: `Requires: ${summarizeList(gate.requires, "none")}`,
					submenu: makeGateEditor(pattern),
				}));
			return [
				{
					id: "gate:new",
					label: "+ New gate",
					currentValue: "create",
					description: "Create a new workflow gate keyed by a command pattern.",
					submenu: (_value, close) => makeTextPrompt(
						"Create gate",
						"Enter the command pattern to gate, for example git push.",
						"Enter to create · Esc to cancel",
						"",
						(value) => {
							const pattern = value.trim();
							if (!pattern) return close();
							if (!config.gates[pattern]) {
								config.gates[pattern] = {
									requires: [],
									scope: "non-trunk-branches",
									enabled: true,
								};
								persistAndRefreshRoot();
							}
							close();
						},
						() => close(),
					),
				},
				...gateItems,
			];
		}

		function makeEnrichmentEditor(toolName: string): (currentValue: string, doneMenu: (selectedValue?: string) => void) => Component {
			return (_currentValue, doneMenu) => makeMenuComponent(
				`Enrichment: ${toolName}`,
				"Edit semantic search keywords or disable this enrichment entry.",
				"enrichment",
				(refreshMenu, _closeMenu) => {
					const keywords = config.semanticEnrichment[toolName] ?? "";
					return [
						{
							id: "enrichment:status",
							label: "Enabled",
							currentValue: boolLabel(Boolean(config.semanticEnrichment[toolName])),
							values: ["enabled", "disabled"],
							description: "Disabled entries are removed from semantic enrichment.",
						},
						{
							id: "enrichment:keywords",
							label: "Keywords",
							currentValue: summarizeText(keywords, "empty"),
							description: keywords || "Comma-separated search hints appended to the tool description.",
							submenu: (_value, close) => makeTextPrompt(
								"Edit keywords",
								`Update semantic enrichment keywords for "${toolName}".`,
								"Enter to save · Esc to cancel",
								keywords,
								(value) => {
									const trimmed = value.trim();
									if (!trimmed) {
										delete config.semanticEnrichment[toolName];
									} else {
										config.semanticEnrichment[toolName] = trimmed;
									}
									saveConfig(config);
									refreshMenu();
									persistAndRefreshRoot();
									close();
								},
								() => close(),
							),
						},
					];
				},
				(id, newValue, closeMenu) => {
					if (id === "enrichment:status" && newValue === "disabled") {
						delete config.semanticEnrichment[toolName];
						closeMenu();
					}
				},
				doneMenu,
			);
		}

		function buildEnrichmentItems(): SettingItem[] {
			const items = Object.entries(config.semanticEnrichment)
				.sort(([nameA], [nameB]) => nameA.localeCompare(nameB))
				.map<SettingItem>(([toolName, keywords]) => ({
					id: toolName,
					label: toolName,
					currentValue: `${boolLabel(Boolean(keywords.trim()))} · ${keywords.split(",").filter(Boolean).length} hints`,
					description: keywords,
					submenu: makeEnrichmentEditor(toolName),
				}));
			return [
				{
					id: "enrichment:new",
					label: "+ New enrichment",
					currentValue: "create",
					description: "Create a semantic enrichment entry for a tool name.",
					submenu: (_value, close) => makeTextPrompt(
						"Create enrichment",
						"Enter a tool name to add semantic enrichment keywords for.",
						"Enter to create · Esc to cancel",
						"",
						(value) => {
							const toolName = value.trim();
							if (!toolName) return close();
							if (!(toolName in config.semanticEnrichment)) {
								config.semanticEnrichment[toolName] = "";
								persistAndRefreshRoot();
							}
							close();
						},
						() => close(),
					),
				},
				...items,
			];
		}

		function buildSettingsList(): SettingsList {
			let items: SettingItem[];
			let onChange: (id: string, newValue: string) => void;

			switch (activeSection) {
				case "hot":
					items = buildHotItems();
					onChange = handleHotChange;
					break;
				case "groups":
					items = buildGroupItems();
					onChange = () => {};
					break;
				case "disabled":
					items = buildDisabledItems();
					onChange = handleDisabledChange;
					break;
				case "gates":
					items = buildGateItems();
					onChange = () => {};
					break;
				case "enrichment":
					items = buildEnrichmentItems();
					onChange = () => {};
					break;
			}

			return new SettingsList(
				items,
				Math.min(Math.max(10, items.length + 1), 18),
				makeSettingsTheme(activeSection),
				(id, newValue) => {
					onChange(id, newValue);
					settingsList = buildSettingsList();
					tui.requestRender();
				},
				() => done(undefined),
				{ enableSearch: true },
			);
		}

		settingsList = buildSettingsList();

		function switchSection(direction: number): void {
			activeSectionIndex = (activeSectionIndex + direction + SECTIONS.length) % SECTIONS.length;
			activeSection = SECTIONS[activeSectionIndex]!.key;
			settingsList = buildSettingsList();
			tui.requestRender();
		}

		const component: Component = {
			render(width: number): string[] {
				const accent = accentFor(activeSection);
				const lines: string[] = [];
				const innerWidth = Math.max(10, width - 2);
				const border = "─".repeat(Math.max(0, width - 2));
				lines.push(theme.fg(accent, `┌${border}┐`));
				lines.push(truncateToWidth(theme.bold(theme.fg(accent, " Code-mode Settings v2 ")), width));
				lines.push(theme.fg("dim", " Toggle tiers, edit nested config inline, and save instantly to code-mode.json."));
				lines.push("");

				const tabParts: string[] = [];
				for (const [index, section] of SECTIONS.entries()) {
					const label = ` ${sectionTitle(section.key)} `;
					if (index === activeSectionIndex) {
						tabParts.push(theme.bg("selectedBg", theme.fg(section.accent, theme.bold(label))));
					} else {
						tabParts.push(theme.fg("dim", label));
					}
				}
				lines.push(truncateToWidth(tabParts.join(theme.fg("dim", "│")), width));
				lines.push(theme.fg(accent, "─".repeat(Math.min(innerWidth, 80))));
				lines.push(theme.bold(theme.fg(accent, sectionTitle(activeSection))));

				const summary = (() => {
					switch (activeSection) {
						case "hot":
							return "Pinned tools float to the top and stay direct.";
						case "groups":
							return "Enter a group to toggle it, edit globs, descriptions, and profile scope.";
						case "disabled":
							return "Disabled entries sink out of circulation and persist in code-mode.json.";
						case "gates":
							return "Enter a gate to toggle it, set scope, and edit requirements.";
						case "enrichment":
							return "Enter a tool to edit semantic search keywords inline.";
					}
				})();
				for (const line of wrapTextWithAnsi(summary, Math.max(12, width - 2))) {
					lines.push(theme.fg("dim", line));
				}
				lines.push("");
				lines.push(...settingsList.render(width));
				lines.push("");
				lines.push(theme.fg("dim", " tab/shift+tab switch sections • ↑/↓ navigate • enter/space toggle or open • / search • esc close"));
				lines.push(theme.fg(accent, `└${border}┘`));
				return lines.map((line) => truncateToWidth(line, width));
			},

			handleInput(data: string): void {
				if (matchesKey(data, Key.shift("tab"))) {
					switchSection(-1);
					return;
				}
				if (matchesKey(data, Key.tab)) {
					switchSection(1);
					return;
				}
				settingsList.handleInput(data);
				tui.requestRender();
			},

			invalidate(): void {
				settingsList.invalidate();
			},
		};

		return component;
	}, { overlay: true });
}
