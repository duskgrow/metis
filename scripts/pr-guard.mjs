import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SECRET_RULES = [
  {
    id: 'private-key',
    pattern: /-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----/,
    message: 'private key material detected',
  },
  {
    id: 'github-token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/,
    message: 'GitHub personal/app token detected',
  },
  {
    id: 'provider-api-key',
    pattern: /\bsk-(?:live-|proj-|ant-)?[A-Za-z0-9_-]{24,}\b/,
    message: 'API secret key (`sk-...`) detected',
  },
  {
    id: 'env-secret-assignment',
    pattern:
      /^\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PRIVATE_KEY|PASSWORD)[A-Z0-9_]*\s*=\s*['"]?[A-Za-z0-9/+_.-]{20,}['"]?\s*$/,
    message: 'hardcoded secret environment assignment detected',
  },
]

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', '.direnv', '.metis-data', '.metis-dev'])

export function scanLinesForSecrets(lines, fileLabel) {
  const findings = []
  for (const { lineNo, text } of lines) {
    if (text.includes('pr-guard:allow')) continue
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(text)) {
        findings.push({
          file: fileLabel,
          line: lineNo,
          rule: rule.id,
          message: rule.message,
        })
      }
    }
  }
  return findings
}

export function parseAddedLinesFromDiff(diffText) {
  const entries = []
  let currentFile = '<diff>'
  let currentLine = 0

  for (const rawLine of diffText.replace(/\r\n/g, '\n').split('\n')) {
    if (rawLine.startsWith('+++ b/')) {
      currentFile = rawLine.slice(6)
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine)
    if (hunk) {
      currentLine = Number(hunk[1]) - 1
      continue
    }
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      currentLine += 1
      entries.push({ file: currentFile, lineNo: currentLine, text: rawLine.slice(1) })
    } else if (!rawLine.startsWith('-')) {
      currentLine += 1
    }
  }
  return entries
}

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectFiles(full, out)
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

export function scanWorkspaceTree(rootDir) {
  const findings = []
  for (const filePath of collectFiles(rootDir)) {
    const rel = relative(rootDir, filePath).replace(/\\/g, '/')
    if (/\.(?:png|jpg|jpeg|webp|ico|icns|lock|wasm)$/i.test(rel)) continue
    let content
    try {
      content = readFileSync(filePath, 'utf8')
    } catch {
      continue
    }
    if (content.includes('\u0000')) continue
    const lines = content.replace(/\r\n/g, '\n').split('\n').map((text, idx) => ({
      lineNo: idx + 1,
      text,
    }))
    findings.push(...scanLinesForSecrets(lines, rel))
  }
  return findings
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rootDir = fileURLToPath(new URL('..', import.meta.url))
  const args = new Set(process.argv.slice(2))
  let findings = []

  if (args.has('--staged')) {
    const diff = spawnSync('git', ['diff', '--cached', '--unified=0'], {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    if (diff.status !== 0) {
      console.error('[pr-guard] failed to read staged git diff')
      process.exitCode = 1
    } else {
      const added = parseAddedLinesFromDiff(diff.stdout || '')
      const byFile = new Map()
      for (const item of added) {
        const list = byFile.get(item.file) ?? []
        list.push(item)
        byFile.set(item.file, list)
      }
      for (const [file, lines] of byFile) {
        findings.push(...scanLinesForSecrets(lines, file))
      }
    }
  } else {
    findings = scanWorkspaceTree(rootDir)
  }

  if (findings.length > 0) {
    console.error('[pr-guard] FAILED — potential secrets detected:')
    for (const hit of findings) {
      console.error(`  - ${hit.file}:${hit.line} [${hit.rule}] ${hit.message}`)
    }
    process.exitCode = 1
  } else if (!process.exitCode) {
    console.log('[pr-guard] OK (no leaked secrets detected)')
  }
}
