---
name: obsidian
description: Work with Obsidian vaults and files — create and edit Obsidian Flavored Markdown (.md with wikilinks, embeds, callouts, and properties), Obsidian Bases (.base views, filters, and formulas), JSON Canvas (.canvas visual boards), and interact with a running Obsidian vault via the official Obsidian CLI. Use whenever the user works in an Obsidian vault, asks to create or edit Obsidian notes, .base files, or .canvas files, or asks to search/manage notes and tasks via the Obsidian CLI.
---

# Obsidian

Use this skill when working with Obsidian vaults, notes, Bases, JSON Canvas files, or the official Obsidian CLI. Load only the reference file(s) needed for the current task.

## Reference Routing

| Task / File Type | Read First | Additional References |
|---|---|---|
| **Obsidian Markdown (`.md`)** — wikilinks, embeds, callouts, frontmatter properties, tags, comments | [references/obsidian-markdown.md](references/obsidian-markdown.md) | [references/markdown/PROPERTIES.md](references/markdown/PROPERTIES.md), [references/markdown/EMBEDS.md](references/markdown/EMBEDS.md), [references/markdown/CALLOUTS.md](references/markdown/CALLOUTS.md) |
| **Obsidian Bases (`.base`)** — table/card/list/map/kanban views, filters, formulas, summaries | [references/obsidian-bases.md](references/obsidian-bases.md) | [references/bases/FUNCTIONS_REFERENCE.md](references/bases/FUNCTIONS_REFERENCE.md) |
| **JSON Canvas (`.canvas`)** — nodes, edges, groups, mind maps, flowcharts | [references/json-canvas.md](references/json-canvas.md) | [references/canvas/EXAMPLES.md](references/canvas/EXAMPLES.md) |
| **Obsidian CLI (`obsidian`)** — search/read/create notes, tasks, properties, daily notes, plugin/theme debugging on a running Obsidian instance | [references/obsidian-cli.md](references/obsidian-cli.md) | — |

## Core Guidelines

1. **Direct file editing vs. CLI**: Prefer direct filesystem edits for `.md`, `.base`, and `.canvas` files in the workspace. Use the `obsidian` CLI when the user wants live vault operations (backlinks, search index, daily notes, tasks, commands, or plugin/theme debugging) while Obsidian desktop is open.
2. **Valid syntax before finishing**:
   - `.md`: Keep YAML frontmatter valid, use wikilinks (`[[Note]]`) for internal links, and follow Obsidian embed/callout rules.
   - `.base`: Verify valid YAML and ensure all referenced properties and `formula.*` identifiers exist.
   - `.canvas`: Verify valid JSON matching JSON Canvas Spec 1.0 with unique node/edge IDs and valid `fromNode`/`toNode` references.
   - CLI: Check availability with `obsidian help` first. The official `obsidian` command ships with Obsidian v1.12+; do **not** install the unrelated npm package `obsidian-cli`.
