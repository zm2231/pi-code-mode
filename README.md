# pi-code-mode

A three-tier tool proxy extension for [pi](https://github.com/badlogic/pi-mono).

Some tools need to be active every session. Some are utilities you reach for a couple times a week. Some only make sense for the repo you're in. Pi doesn't distinguish between them; load them all and the agent picks wrong. More options, less signal.

code-mode fixes this. Extensions plug in as-is, no modifications needed on their end. The agent sees 7 tools instead of 40 and can still reach anything on demand.

## How it works

Three tiers:

**Direct** — builtins + configured hot tools. Always visible.

**Warm** — promoted to direct after first call in a session. Stays there for the rest of the session.

**Cold** — everything else. Discovered via `tool_search`/`tool_query`, dispatched via `tool_call`/`tool_run`.

Four proxy tools replace the full catalog in the LLM context:

| Tool | What it does |
|------|-------------|
| `tool_search` | Literal lookup by name, description, or group |
| `tool_query` | Task-oriented discovery — describe what you want to do |
| `tool_call` | Direct invocation by name |
| `tool_run` | Intent routing + execution in one step |

## Features

**Per-profile hot tools.** Configure which tools are always direct per profile.

**Per-repo overrides.** `.pi/code-mode.json` layers on top of the global config. Different hot tools per project.

**Cross-extension gating.** Configurable workflow gates that span extensions. Block a push until a review runs, regardless of which extension owns the push tool.

**Workflows.** Roast-inspired step sequences. Each step scopes its own tool set.

**Warm promotion.** Tools surface to direct automatically as you use them. Search results boost tools you've already called this session.

**Semantic search.** Hybrid cosine + lexical ranking for tool discovery.

**MCP support.** MCP tools route through MCPorter alongside extension tools.

## Setup

Copy `extensions/code-mode/` into your `PI_CODING_AGENT_DIR/extensions/` directory and add it to `settings.json`:

```json
{
  "extensions": ["extensions/code-mode/index.ts"]
}
```

Activate with `CODE_MODE=1`, `--code-mode`, or add `"codeMode"` to a profile's `behaviors` array.

Configure with `code-mode.json` at your agent dir root. See `code-mode.example.json` for the full schema.

## Requirements

- [pi](https://github.com/badlogic/pi-mono) coding agent
- `pi.callTool()` on `ExtensionAPI` — proposed upstream at [badlogic/pi-mono](https://github.com/badlogic/pi-mono/issues). Until merged, point pi at a local build with the patch from [zm2231/pi-mono](https://github.com/zm2231/pi-mono/tree/zain/calltool).
- [MCPorter](https://github.com/badlogic/pi-mono) for MCP routing (optional)
