import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ALLOWED_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'license',
  'allowed-tools',
  'metadata',
])

/**
 * Parse top-level YAML frontmatter in SKILL.md and catch unquoted `: ` scalars
 * that break strict YAML parsers.
 */
export function parseSkillFrontmatter(content) {
  const normalized = content.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { error: 'missing opening YAML frontmatter delimiter (`---`)' }
  }
  const endIdx = normalized.indexOf('\n---\n', 4)
  if (endIdx === -1) {
    return { error: 'missing closing YAML frontmatter delimiter (`---`)' }
  }
  const rawBlock = normalized.slice(4, endIdx)
  const fields = {}
  const errors = []

  for (const [idx, line] of rawBlock.split('\n').entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const sep = trimmed.indexOf(':')
    if (sep <= 0) {
      errors.push(`frontmatter line ${idx + 2}: expected \`key: value\``)
      continue
    }
    const key = trimmed.slice(0, sep).trim()
    const rawVal = trimmed.slice(sep + 1).trim()
    if (!ALLOWED_FRONTMATTER_KEYS.has(key)) {
      errors.push(`frontmatter key \`${key}\` is outside allowlist`)
      continue
    }
    if (!rawVal) {
      errors.push(`frontmatter key \`${key}\` is empty`)
      continue
    }
    let value = rawVal
    if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      value = rawVal.slice(1, -1).replace(/\\"/g, '"')
    } else if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
      value = rawVal.slice(1, -1).replace(/''/g, "'")
    } else if (rawVal.includes(': ')) {
      errors.push(`frontmatter key \`${key}\` contains unquoted \`: \`; wrap it in quotes`)
    }
    fields[key] = value
  }

  return { fields, errors }
}

/** Extract skill names listed under `## Skills` in AGENTS.md. */
export function extractListedSkills(agentsContent) {
  const normalized = agentsContent.replace(/\r\n/g, '\n')
  const startMatch = /^## Skills[^\n]*\n/m.exec(normalized)
  if (!startMatch) return []
  const rest = normalized.slice(startMatch.index + startMatch[0].length)
  const nextHeading = /^## /m.exec(rest)
  const body = nextHeading ? rest.slice(0, nextHeading.index) : rest
  const names = []
  for (const line of body.split('\n')) {
    const match = /^\s*-\s+`([a-z0-9-]+)`\s+—/.exec(line)
    if (match) names.push(match[1])
  }
  return names
}

/** Collect relative markdown links outside fenced code blocks and inline code. */
export function extractRelativeMarkdownLinks(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const links = []
  let inFence = false
  for (const [idx, line] of normalized.split('\n').entries()) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const stripped = line.replace(/`[^`]*`/g, '')
    for (const match of stripped.matchAll(/\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1]
      if (
        !target ||
        target.startsWith('#') ||
        target.startsWith('http://') ||
        target.startsWith('https://') ||
        target.startsWith('mailto:')
      ) {
        continue
      }
      links.push({ line: idx + 1, target: target.split('#')[0] })
    }
  }
  return links
}

function collectMarkdownFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectMarkdownFiles(full, out)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full)
    }
  }
  return out
}

export function validateDocsAndSkills(rootDir) {
  const errors = []
  const agentsPath = join(rootDir, 'AGENTS.md')
  const skillsRoot = join(rootDir, '.agents', 'skills')

  // 1. Validate skills frontmatter and AGENTS.md listing parity
  const diskSkills = new Set()
  if (existsSync(skillsRoot)) {
    for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      diskSkills.add(entry.name)
      const skillFile = join(skillsRoot, entry.name, 'SKILL.md')
      if (!existsSync(skillFile)) {
        errors.push(`.agents/skills/${entry.name}: missing SKILL.md`)
        continue
      }
      const parsed = parseSkillFrontmatter(readFileSync(skillFile, 'utf8'))
      if (parsed.error) {
        errors.push(`.agents/skills/${entry.name}/SKILL.md: ${parsed.error}`)
        continue
      }
      for (const err of parsed.errors) {
        errors.push(`.agents/skills/${entry.name}/SKILL.md: ${err}`)
      }
      if (parsed.fields.name !== entry.name) {
        errors.push(
          `.agents/skills/${entry.name}/SKILL.md: frontmatter name \`${parsed.fields.name ?? ''}\` must match directory`,
        )
      }
      if (!parsed.fields.description) {
        errors.push(`.agents/skills/${entry.name}/SKILL.md: missing description`)
      }
    }
  }

  if (existsSync(agentsPath)) {
    const listedSkills = new Set(extractListedSkills(readFileSync(agentsPath, 'utf8')))
    for (const name of diskSkills) {
      if (!listedSkills.has(name)) {
        errors.push(`skill \`${name}\` exists in .agents/skills/ but is not listed in AGENTS.md`)
      }
    }
    for (const name of listedSkills) {
      if (!diskSkills.has(name)) {
        errors.push(`skill \`${name}\` is listed in AGENTS.md but missing in .agents/skills/`)
      }
    }
  }

  // 2. Validate ADR naming & unique numbers under docs/decisions/
  const adrDir = join(rootDir, 'docs', 'decisions')
  if (existsSync(adrDir) && statSync(adrDir).isDirectory()) {
    const seen = new Map()
    for (const file of readdirSync(adrDir)) {
      if (!file.endsWith('.md')) continue
      const match = /^(\d{4})-[a-z0-9-]+\.md$/.exec(file)
      if (!match) {
        errors.push(`docs/decisions/${file}: filename must match NNNN-kebab-title.md`)
        continue
      }
      if (seen.has(match[1])) {
        errors.push(`docs/decisions/${file}: duplicate ADR number ${match[1]} (used by ${seen.get(match[1])})`)
      }
      seen.set(match[1], file)
    }
  }

  // 3. Validate all relative markdown links across root docs, docs/, apps/*/README.md, and skills
  const markdownFiles = [
    ...['README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'CHANGELOG.md']
      .map((name) => join(rootDir, name))
      .filter((p) => existsSync(p)),
    ...collectMarkdownFiles(join(rootDir, 'docs')),
    ...collectMarkdownFiles(join(rootDir, 'apps')),
    ...collectMarkdownFiles(skillsRoot),
  ]

  for (const filePath of markdownFiles) {
    const content = readFileSync(filePath, 'utf8')
    for (const link of extractRelativeMarkdownLinks(content)) {
      if (!link.target) continue
      const resolved = resolve(dirname(filePath), link.target)
      if (!existsSync(resolved)) {
        errors.push(`${relative(rootDir, filePath)}:${link.line}: broken relative link -> ${link.target}`)
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    skillsChecked: diskSkills.size,
    docsChecked: markdownFiles.length,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rootDir = fileURLToPath(new URL('..', import.meta.url))
  const result = validateDocsAndSkills(rootDir)
  if (!result.ok) {
    console.error('[check-docs] FAILED:')
    for (const err of result.errors) console.error(`  - ${err}`)
    process.exitCode = 1
  } else {
    console.log(`[check-docs] OK (${result.skillsChecked} skills, ${result.docsChecked} markdown docs verified)`)
  }
}
