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

1. **Independent Metis brand & provider neutrality**: Frame every surface around **Metis** as an independent product suite. DeepSeek is one equal provider alongside Anthropic, OpenAI, Google, Kimi, Ollama, and custom gateways — never hardcode vendor lists or fixed 3-level reasoning tiers; render model/effort capabilities dynamically from provider metadata.
2. **Frequency-tiered placement & no double-chrome**: Permanent chrome (top bar, sidebar, 26px bottom status bar) is reserved strictly for high-frequency actions and signals. Tuck low-frequency configuration and host pruning into secondary entries; never show `2/3` healthy counters or nested-shell double-chrome on permanent bars.
3. **Rich information, restrained expression**: Prefer compact visual glyphs, status dots, signal bars, subtle `prefers-reduced-motion`-safe micro-motion, and anchored popovers over text walls or robotic status labels.
4. **Keyboard-first across Desktop and TUI**: Enforce the 6 focus regions, focus-without-activate sidebar navigation, layered IME-safe `Esc` (with active-run guard), a single `CommandRegistry` driving `Mod+K` / `?` / 250ms chord hints, and full PTY pass-through when terminal focus is active.
5. **Semantic OKLCH tokens, 4K zoom & 1-click theme**: Define colors, surfaces, borders, spacing, and radii exclusively via paired light/dark OKLCH `--metis-*` CSS custom properties (or centralized TUI theme tokens); support persistent 4K zoom (`Ctrl/Cmd +/-/0`) and a 1-click theme toggle.
6. **Honest states & zero mock fallback in live Electron runtime**: Explicitly design `idle`, `loading/connecting`, `ready`, `empty`, `offline/reconnecting`, and `error` with actionable recovery copy. Never inject fake hosts, sessions, or models in the live Electron runtime when a host or provider is offline or unconfigured.
7. **Cross-surface consistency, host lifecycle & destructive guardrails**: Keep host lifecycle states (`active` / `ephemeral` / `discovered` / `hidden`), node status semantics (`online` / `degraded` / `offline`), terminology, and risk-tiered destructive confirmations consistent across Desktop, TUI, and Mobile.
8. **Real rendered verification**: Verify actual rendered output across light/dark themes, standard and narrow window widths, and end-to-end interactive flows. Never claim alignment from static code alone; update `docs/design/guide.md` when establishing a new reusable pattern.
