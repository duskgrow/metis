import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ALLOWED_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'allowed-tools',
  'metadata',
])

const AGENT_SKILL_NAME_RE = /^[\p{Ll}\p{Nd}]+(?:-[\p{Ll}\p{Nd}]+)*$/u
const MAX_SKILL_NAME_LEN = 64
const MAX_SKILL_DESC_LEN = 1024
const MAX_SKILL_LICENSE_LEN = 256
const MAX_SKILL_COMPAT_LEN = 500
const MAX_SKILL_RECOMMENDED_LINES = 500

function countLeadingSpaces(line) {
  let n = 0
  while (n < line.length && line[n] === ' ') n += 1
  return n
}

function unquoteScalar(rawVal) {
  if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
    return { value: rawVal.slice(1, -1).replace(/\\"/g, '"'), quoted: true }
  }
  if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
    return { value: rawVal.slice(1, -1).replace(/''/g, "'"), quoted: true }
  }
  return { value: rawVal, quoted: false }
}

/**
 * Parse top-level YAML frontmatter in SKILL.md against the `agentskills/agentskills`
 * strict 6-field specification (supports multiline block scalars `|`/`>` and 1-level `metadata`).
 */
export function parseSkillFrontmatter(content) {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { error: 'missing opening YAML frontmatter delimiter (`---`)' }
  }
  const endMatch = /\n(?:---|\.\.\.)(?:\n|$)/.exec(normalized.slice(3))
  if (!endMatch) {
    return { error: 'missing closing YAML frontmatter delimiter (`---`)' }
  }
  const rawBlock = normalized.slice(4, 3 + endMatch.index)
  const fields = {}
  const errors = []
  const warnings = []
  const lines = rawBlock.split('\n')

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (countLeadingSpaces(line) > 0) {
      errors.push(`frontmatter line ${idx + 2}: unexpected indentation`)
      continue
    }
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

    // Multiline block scalars (|, |-, |+, >, >-, >+)
    if (/^[|>][+-]?$/.test(rawVal)) {
      const folded = rawVal.startsWith('>')
      const collected = []
      let contentIndent
      let nextIdx = idx + 1
      while (nextIdx < lines.length) {
        const sub = lines[nextIdx]
        if (sub.trim() === '') {
          collected.push('')
          nextIdx += 1
          continue
        }
        const ind = countLeadingSpaces(sub)
        if (ind === 0) break
        if (contentIndent === undefined) contentIndent = ind
        collected.push(sub.slice(Math.min(ind, contentIndent)))
        nextIdx += 1
      }
      idx = nextIdx - 1
      const joined = folded ? collected.join(' ').replace(/\s+/g, ' ').trim() : collected.join('\n').trim()
      if (!joined) {
        errors.push(`frontmatter key \`${key}\` is empty`)
        continue
      }
      fields[key] = joined
      continue
    }

    // Indented 1-level `metadata` map or `allowed-tools` list
    if (!rawVal) {
      if (key === 'metadata') {
        const meta = {}
        let nextIdx = idx + 1
        let blockIndent
        while (nextIdx < lines.length) {
          const sub = lines[nextIdx]
          const subTrim = sub.trim()
          if (!subTrim || subTrim.startsWith('#')) {
            nextIdx += 1
            continue
          }
          const ind = countLeadingSpaces(sub)
          if (ind === 0) break
          if (blockIndent === undefined) blockIndent = ind
          if (ind > blockIndent) {
            errors.push(`frontmatter line ${nextIdx + 2}: \`metadata\` must be a 1-level string map in strict mode`)
            nextIdx += 1
            continue
          }
          const subSep = subTrim.indexOf(':')
          if (subSep <= 0) {
            errors.push(`frontmatter line ${nextIdx + 2}: expected \`key: value\` under \`metadata\``)
            nextIdx += 1
            continue
          }
          const mk = subTrim.slice(0, subSep).trim()
          const mv = subTrim.slice(subSep + 1).trim()
          if (!mv) {
            errors.push(`frontmatter line ${nextIdx + 2}: \`metadata.${mk}\` must be a scalar string`)
          } else {
            meta[mk] = unquoteScalar(mv).value
          }
          nextIdx += 1
        }
        idx = nextIdx - 1
        if (Object.keys(meta).length === 0) {
          errors.push('frontmatter key `metadata` is empty')
        } else {
          fields.metadata = meta
        }
        continue
      }
      if (key === 'allowed-tools') {
        const items = []
        let nextIdx = idx + 1
        while (nextIdx < lines.length) {
          const sub = lines[nextIdx]
          const subTrim = sub.trim()
          if (!subTrim || subTrim.startsWith('#')) {
            nextIdx += 1
            continue
          }
          if (countLeadingSpaces(sub) === 0) break
          if (subTrim.startsWith('- ')) {
            items.push(unquoteScalar(subTrim.slice(2).trim()).value)
          }
          nextIdx += 1
        }
        idx = nextIdx - 1
        if (items.length === 0) {
          errors.push('frontmatter key `allowed-tools` is empty')
        } else {
          fields['allowed-tools'] = items
        }
        continue
      }
      errors.push(`frontmatter key \`${key}\` is empty`)
      continue
    }

    const { value, quoted } = unquoteScalar(rawVal)
    if (!quoted && rawVal.includes(': ')) {
      errors.push(`frontmatter key \`${key}\` contains unquoted \`: \`; wrap it in quotes`)
    }
    fields[key] = value
  }

  // Validate strict agentskills length & name constraints
  if (typeof fields.name === 'string') {
    const normName = fields.name.normalize('NFKC')
    if (normName.length === 0 || normName.length > MAX_SKILL_NAME_LEN || !AGENT_SKILL_NAME_RE.test(normName)) {
      errors.push(
        `frontmatter \`name\` \`${fields.name}\` must be 1..${MAX_SKILL_NAME_LEN} lowercase alphanumeric chars separated by single hyphens`,
      )
    }
  }
  if (typeof fields.description === 'string' && fields.description.length > MAX_SKILL_DESC_LEN) {
    errors.push(`frontmatter \`description\` exceeds ${MAX_SKILL_DESC_LEN} characters`)
  }
  if (typeof fields.license === 'string' && fields.license.length > MAX_SKILL_LICENSE_LEN) {
    errors.push(`frontmatter \`license\` exceeds ${MAX_SKILL_LICENSE_LEN} characters`)
  }
  if (typeof fields.compatibility === 'string' && fields.compatibility.length > MAX_SKILL_COMPAT_LEN) {
    errors.push(`frontmatter \`compatibility\` exceeds ${MAX_SKILL_COMPAT_LEN} characters`)
  }
  const lineCount = normalized.split('\n').length
  if (lineCount > MAX_SKILL_RECOMMENDED_LINES) {
    warnings.push(`SKILL.md exceeds ${MAX_SKILL_RECOMMENDED_LINES} lines (${lineCount})`)
  }

  return { fields, errors, warnings }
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
