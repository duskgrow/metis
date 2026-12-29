import {
  parseAgentSkillDocument,
  type ParsedAgentSkillDocument,
} from '@metis/protocol/skills'

export interface BuiltinMetisSkillDefinition {
  readonly name: string
  readonly rawMarkdown: string
  readonly parsed: ParsedAgentSkillDocument
  readonly defaultAllowedRoles: readonly string[]
  readonly resources: Readonly<Record<string, string>>
}

const METIS_CONFIG_SKILL_MD = `---
name: metis-config
description: "Configure Metis roles, permission rules, environment settings, and unified Agent Skills safely via config_read and config_propose."
license: MIT
compatibility: "Metis Host Runtime (built-in)"
metadata:
  owner: metis
  category: platform-config
---

# Metis Self-Configuration Guide

Use this skill whenever the user asks to inspect or update Metis roles, permission baselines, shell/environment settings, or managed Agent Skills.

## Core Discipline

1. **Always read before proposing**: Call \`config_read\` first to inspect the live state before calling \`config_propose\`. Never guess current values or overwrite unrelated overrides.
2. **Minimal incremental overrides**: Built-in roles (\`orchestrator\`, \`planner\`, \`worker\`, \`explorer\`, \`reviewer\`) use incremental \`patch\` overrides. Preserve untouched fields and avoid duplicating defaults.
3. **Immutable \`ask_strict\` redlines**: All configuration mutations (\`write_role\`, \`write_permissions\`, \`write_env\`, \`write_skill\`) require explicit single-use human confirmation (\`ask_strict\`). Never attempt to downgrade global redlines or bypass refusals (\`REFUSAL_IS_FINAL\`).
4. **Single state root (\`$METIS_HOME\`)**: All persistent configuration and user skills live exclusively under \`$METIS_HOME\` (default \`~/.metis\`). Never write Metis config into user repositories.

## Quick Decision Matrix

| User Goal | First Call | Mutation Call | Reference |
| :--- | :--- | :--- | :--- |
| Inspect or tune roles / custom specialists | \`config_read({ target: "roles" })\` or \`target: "role"\` | \`config_propose({ target: "role", action: "upsert" \\| "delete", ... })\` | \`references/roles-and-permissions.md\` |
| Adjust global permission baseline rules | \`config_read({ target: "permissions" })\` | \`config_propose({ target: "permissions", action: "upsert", ... })\` | \`references/roles-and-permissions.md\` |
| Configure shell, \`direnv\`, or \`PATH\` | \`config_read({ target: "env" })\` | \`config_propose({ target: "env", action: "upsert", ... })\` | \`references/environment-and-skills.md\` |
| List, create, edit, enable/disable, or delete user skills | \`config_read({ target: "skills" })\` or \`target: "skill"\` | \`config_propose({ target: "skill", action: "upsert" \\| "delete", ... })\` | \`references/environment-and-skills.md\` |

## Loading Deep References

- For role archetypes, permission rule syntax, and redline constraints, load \`references/roles-and-permissions.md\` with \`skill_load({ name: "metis-config", resource_path: "references/roles-and-permissions.md" })\`.
- For shell/environment settings, \`agentskills\` authoring rules, external skill installation, trust pinning, and fast-model/MCP/ACP pointers, load \`references/environment-and-skills.md\`.
`

const ROLES_AND_PERMISSIONS_REF = `# Roles & Permissions Reference

## 1. Five Built-In Role Archetypes

| Archetype | Default Built-In Role | Typical Capabilities |
| :--- | :--- | :--- |
| \`orchestrator\` | \`orchestrator\` | End-to-end delivery, delegation, \`metis.config\`, \`work.*\` |
| \`planner\` | \`planner\` | Architecture specs & plans (strictly read-only workspace; persists managed specs under METIS_HOME via \`work_signal\`) |
| \`worker\` | \`worker\` | Scoped implementation & test execution (no nested delegation) |
| \`explorer\` | \`explorer\` | Read-only codebase search & web research (\`onAsk: "deny"\`) |
| \`reviewer\` | \`reviewer\` | Single-shot read-only adversarial audit (\`onAsk: "deny"\`) |

### Creating a Custom Specialist Role
- Pick a clear kebab-case \`id\` (e.g. \`worker-ui\`, \`worker-db\`), set \`dispatch.archetype\`, \`dispatch.useWhen\`, \`dispatch.avoidWhen\`, and optionally \`dispatch.recommendedSkills\`.
- Grant the minimum required \`capabilities\` and \`permissions.sandbox\` (\`read-only\` vs \`workspace-write\`).
- Avoid granting \`metis.config\` to non-orchestrator roles unless explicitly requested by the owner.

## 2. Four-State Permission Model

- \`allow\`: Execute without prompting.
- \`ask\`: Prompt user (may be cached as a session grant).
- \`ask_strict\`: Single-use explicit confirmation; never cached as a session grant.
- \`deny\`: Hard block (cannot be bypassed).

### Immutable Global Redlines
Global baseline rules in \`$METIS_HOME/host/permissions.json\` MUST keep \`ask_strict\` (or \`deny\`) on:
- \`metis.config\` write operations: \`write_role\`, \`write_permissions\`, \`write_env\`, \`write_skill\`.
- Sensitive credential paths (\`~/.ssh/**\`, \`~/.aws/**\`, \`~/.gnupg/**\`, \`.env*\`) remain denied for \`fs.read\` / \`fs.write\`.
- Destructive shell patterns (\`git push --force*\`, \`rm -rf *\`, \`sudo *\`) remain \`ask_strict\`.

When updating permissions via \`config_propose({ target: "permissions" })\`, always preserve all existing redline rules.
`

const ENVIRONMENT_AND_SKILLS_REF = `# Environment, Skills & Platform Settings Reference

## 1. Shell & Environment Settings (\`target: "env"\`)
- Persisted under \`$METIS_HOME/host/env-settings.json\`.
- Supports configuring login shell selection, \`direnv\` integration, extra \`PATH\` segments, and non-secret environment variables.
- Never store API keys or secrets inside plain environment settings or workspace files.

## 2. Unified Agent Skills (\`$METIS_HOME/agents/skills\`)
- Metis discovers skills strictly in precedence order:
  1. \`workspace\`: \`<projectRoot>/.agents/skills/<name>/SKILL.md\`
  2. \`user\`: \`$METIS_HOME/agents/skills/<name>/SKILL.md\`
  3. \`builtin\`: read-only virtual platform skills (e.g. \`metis-config\`)
- Authoring rules (\`strict\` mode for \`agentskills/agentskills\`):
  - Top-level YAML frontmatter keys are restricted to: \`name\`, \`description\`, \`license\`, \`compatibility\`, \`metadata\`, \`allowed-tools\`.
  - \`name\`: 1..64 lowercase alphanumeric characters separated by single hyphens; must match directory name.
  - \`description\`: 1..1024 characters; quote values containing \`: \`.
  - \`allowed-tools\` is read-only informational metadata and never auto-elevates role permissions.
  - Keep \`SKILL.md\` concise (<= 500 lines) and place bulky guides under \`references/\`.

## 3. Role Visibility (\`allowedRoles\`) & Trust Pinning
- \`allowedRoles\` (persisted in \`$METIS_HOME/host/skills-config.json\`) controls which roles see a skill in \`<available_skills>\` and \`/\`, and which roles may invoke \`skill_load\` / \`skill_run\`.
- \`config_propose({ target: "skill" })\` can create, edit, enable/disable, or delete user skills, and adjust \`allowedRoles\`, but **cannot** unilaterally sign \`trusted\` script execution status for unreviewed external code.
- External skill packages (GitHub/Git, npm \`.tgz\` with SRI verification, \`.well-known\`, \`.skill\`/\`.zip\`, or explicit local import) and trust signing are managed in **Desktop → 设置 → 技能** (or \`/api/metis/runtime/skills/install\`) after L0+L1 audit review.

## 4. Other Host Settings Surfaces
- **Fast Model & Slots**: Managed in Desktop Settings → 模型 (routes \`/api/metis/runtime/fast-model\`, \`/api/metis/runtime/fast-slots\`).
- **MCP Catalog & External ACP Engines**: Managed in Desktop Settings → 模型 / 运行时 (\`/api/metis/runtime/mcp\`, \`/api/metis/runtime/engines\`).
`

function buildBuiltinSkill(input: {
  readonly rawMarkdown: string
  readonly defaultAllowedRoles: readonly string[]
  readonly resources: Readonly<Record<string, string>>
}): BuiltinMetisSkillDefinition {
  const parsed = parseAgentSkillDocument(input.rawMarkdown, { mode: 'strict' })
  if (!parsed.valid || !parsed.frontmatter.name) {
    const reasons = parsed.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ')
    throw new Error(`Invalid built-in Metis skill definition: ${reasons}`)
  }
  return {
    name: parsed.frontmatter.name,
    rawMarkdown: input.rawMarkdown,
    parsed,
    defaultAllowedRoles: input.defaultAllowedRoles,
    resources: input.resources,
  }
}

/** Platform-bundled read-only virtual Agent Skills (zero disk writes at boot). */
export const BUILTIN_METIS_SKILLS: readonly BuiltinMetisSkillDefinition[] = [
  buildBuiltinSkill({
    rawMarkdown: METIS_CONFIG_SKILL_MD,
    defaultAllowedRoles: ['orchestrator'],
    resources: {
      'references/roles-and-permissions.md': ROLES_AND_PERMISSIONS_REF,
      'references/environment-and-skills.md': ENVIRONMENT_AND_SKILLS_REF,
    },
  }),
]

export const BUILTIN_METIS_SKILL_MAP: ReadonlyMap<string, BuiltinMetisSkillDefinition> = new Map(
  BUILTIN_METIS_SKILLS.map((skill) => [skill.name, skill]),
)
