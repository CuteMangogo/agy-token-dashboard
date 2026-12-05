# agy-token-dashboard — Antigravity Token Analytics MCP App

An interactive visual token analytics dashboard for **Google Antigravity** (side panel & auxiliary pane), implemented according to the **[SEP-1865 MCP Apps](https://github.com/modelcontextprotocol/ext-apps)** specification.

It reads Antigravity's local conversation transcripts strictly read-only from disk, calibrates a local token estimator against observed usage metadata, and renders an offline, CSP-safe SVG dashboard directly inside the host UI.

---

## Architecture & Directory Structure

```text
agy-token-dashboard/
├── plugin.json               # Antigravity plugin manifest (auto-discovered)
├── mcp_config.json           # MCP stdio server definition (${PLUGIN_ROOT} / ${PLUGIN_DATA})
├── assets/logo.svg           # Plugin icon
├── bin/
│   ├── server.mjs            # MCP stdio server (JSON-RPC; stdout carries protocol frames only)
│   ├── run.cmd               # Windows launcher helper with Node discovery
│   └── lib/
│       ├── text.mjs          # Local CJK/non-CJK token estimator + weighted least-squares calibrator
│       ├── scanner.mjs       # Read-only transcript.jsonl parser
│       ├── stats.mjs         # Aggregator (conversations / daily trends / categories / context growth)
│       └── quota.mjs         # Flexible quota_cache.json reader/writer
├── app/
│   ├── build.mjs             # esbuild bundler -> self-contained dist/app.html
│   └── src/                  # Frontend source (main / render / charts / format / styles)
├── dist/app.html             # Pre-built single-file MCP App UI (zero external requests)
├── install.mjs               # Installer for ~/.gemini/config/plugins/
├── test_mcp_app.mjs          # End-to-end stdio contract & ground-truth parser tests
└── tools/verify-installed.mjs# Host-command expansion & startup verifier
```

---

## Data Source & Privacy Guarantees

The server reads **only** Antigravity's local transcript logs on disk:

```text
~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
```

**Explicit guarantees:**
- **Zero network requests**: No telemetry, no external CDN assets, no remote fonts.
- **Zero host probing**: Does not scan internal ports or invoke undocumented local RPCs.
- **Pure read-only transcript parsing**: Writes only user preferences (`prefs.json`) and optional quota snapshots (`quota_cache.json`) inside `${PLUGIN_DATA}`.
- **Strict CSP compliance**: Works under `default-src 'none'` using inline JS/CSS and native SVG charts.

### Three Measurement Views

1. **Billed (`billed`)**: Uses actual `input_tokens + cache_read_tokens + output_tokens` wherever present in `PLANNER_RESPONSE` entries, falling back to calibrated estimates for older turns.
2. **Estimated (`estimate`)**: Breaks down every turn into user input, assistant text, thinking tokens, and tool calls. Automatically calibrates CJK vs. non-CJK token ratios via weighted least-squares regression against real observed `output_tokens` on your machine.
3. **Raw Characters (`chars`)**: Unweighted character counts for quick verification.

---

## Quota Slot (`5h` Rolling & Weekly)

The dashboard optionally reads `${PLUGIN_DATA}/quota_cache.json` and normalizes common CLI/tool schemas:

```json
{
  "updatedAt": "2026-11-23T13:44:00Z",
  "source": "antigravity-usage",
  "weekly": { "usedPercent": 63.5, "resetsAt": "2026-11-26T16:00:00Z" },
  "rolling5h": { "usedPercent": 41, "resetsAt": "2026-11-23T15:10:00Z" }
}
```

You can also update values directly from the UI's **Manual Calibration** modal via `app_save_quota_snapshot` without overwriting unknown keys written by external CLIs.

---

## Installation

`dist/app.html` is included pre-built, so no build dependencies are required to install and run the plugin:

```bash
# 1. Install into ~/.gemini/config/plugins/agy-token-dashboard
node install.mjs

# 2. Verify end-to-end MCP stdio contract and transcript parser
node test_mcp_app.mjs
```

> **Note on `mcp_config.json`:** By default, `mcp_config.json` uses `"command": "node"`. If your Antigravity host environment does not include `node` on `PATH`, update `"command"` to the full path of your `node.exe` / `node` binary (or use `bin/run.cmd` for manual runs).

Once installed, open **Token Dashboard** from Antigravity's left sidebar or the right auxiliary pane `+` menu.

---

## MCP Tools Exposed

| Tool | Visibility | Purpose |
| --- | --- | --- |
| `open_token_dashboard` | Model + App | Entrypoint tool; returns KPI summary and slim payload (`< 1 MiB`) |
| `app_get_usage_stats` | App-only | Full daily series, conversation rankings, category splits |
| `app_get_conversation_detail` | App-only | Step-by-step token breakdown for a single conversation |
| `app_save_quota_snapshot` | App-only | Persist manual quota calibration to `quota_cache.json` |
| `app_get_quota` | App-only | Read normalized 5h/weekly quota state |
| `app_save_prefs` | App-only | Persist selected view, date range, sorting, and active conversation |

---

## Development & Verification

```bash
# Run full MCP stdio end-to-end test suite
node test_mcp_app.mjs

# Verify an installed plugin copy using host ${PLUGIN_ROOT}/${PLUGIN_DATA} expansion
node tools/verify-installed.mjs

# Rebuild dist/app.html from app/src/ (requires @modelcontextprotocol/ext-apps & esbuild)
node app/build.mjs
```

---

## License

[MIT](LICENSE) © 2026 CuteMangogo
