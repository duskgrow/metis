---
name: ui-design
description: "Use when designing, building, or polishing Metis product UI/UX across Desktop, TUI, and Mobile — layouts, visual hierarchy, themes, tokens, navigation, interaction states, or copy. Applies proportional design process without heavy boilerplate."
---

# Metis UI/UX workflow

Read `docs/design/guide.md` first — it is the single baseline for Metis visual principles, semantic tokens, and state discipline.

## 1. Match process to scope

| Scope | Examples | Required process |
| --- | --- | --- |
| **Local tweak** | Fix spacing, copy, single button state, or bug in an existing component | Implement directly using existing semantic tokens; verify light/dark theme and empty/loading/error states. |
| **New surface or pattern** | Desktop shell frame redesign, node switcher, TUI layout, Mobile approval inbox, shared dialog/card pattern | Write a short brief (<= 1 page) stating user outcome, key states, and 2–3 distinct layout/interaction directions; let the owner pick before finalizing implementation. |

## 2. Non-negotiable UI rules

1. **No double-chrome / nested-shell clutter**: Metis Desktop chrome stays quiet and compact so the primary conversation/workspace remains the focal point.
2. **Semantic tokens over magic values**: Define colors, surfaces, borders, spacing, and radii through CSS custom properties (Desktop/Mobile) or centralized theme tokens (TUI) supporting both light and dark modes; avoid hardcoded hex colors scattered in components.
3. **Honest interaction states**: Every interactive surface must deliberately handle `idle`, `loading/connecting`, `ready`, `empty`, `offline/reconnecting`, and `error` with actionable recovery copy — never leave silent spinners or broken blanks.
4. **Cross-surface consistency**: Keep node status semantics (`online` / `degraded` / `offline`), terminology, and destructive action confirmations consistent across Desktop, TUI, and Mobile.
5. **Real evidence over claims**: Verify real rendered layout at both standard and narrow window widths (and light/dark modes). Do not fake screenshots; update `docs/design/guide.md` when establishing a new reusable pattern.
