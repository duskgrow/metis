---
name: doc-maintenance
description: "Use when writing, updating, or reviewing documentation under README.md, CONTRIBUTING.md, docs/, or AGENTS.md. Keeps each doc scoped to one canonical responsibility, frames Metis as an independent product suite, and prevents link/fact drift."
---

# Documentation maintenance

Every document must have one clear reader and one canonical responsibility.

## Filter before adding prose

1. Can config or code state this directly? Point to the SSOT (`.node-version`, `package.json`, `pnpm-workspace.yaml`) instead of copying version numbers or flag tables.
2. Does it explain _why_ a lasting architectural tradeoff was made? Put it once in `docs/decisions/NNNN-*.md` and cite its number elsewhere.
3. Does it define product scope, current architecture, deployment recipes, Work system design, UI baseline, or dated upstream research? Put it in the matching canonical file under `docs/`.

## Product framing

- Present **Metis** as a standalone personal multi-host product suite (`Desktop`, `TUI`, `Mobile`, `Server`, `Hub`), with built-in capabilities such as **Work** described as shared Metis capabilities rather than separate products.
- Mention DeepSeek Harness accurately as the composed underlying runtime where architecturally relevant, never as the product's narrative identity.
- Describe the current state cleanly; remove obsolete alternatives rather than narrating history in user-facing docs.

## Co-evolution & checks

- Docs are written in Chinese; code, commit headers, and agent operational instructions stay in English.
- Update affected docs in the same change as behavior, command, or config updates.
- Run `pnpm run check:docs` after editing docs or skills to verify relative links, ADR numbering, and skill listing parity.
