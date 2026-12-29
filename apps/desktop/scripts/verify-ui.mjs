import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, _electron as electron } from 'playwright-core'

const DESKTOP_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const DIST_DIR = join(DESKTOP_DIR, 'dist', 'renderer')
const SNAPSHOT_DIR = join(resolve(DESKTOP_DIR, '..', '..'), '.metis-dev', 'ui-snapshots')
const FIXTURES = [
  { name: 'normal' },
  { name: 'empty' },
  { name: 'running' },
  { name: 'approval' },
  { name: 'question' },
  { name: 'offline' },
  // Simulates Electron's initial empty snapshot hydrating into the live WorkLedgerView landing page.
  { name: 'hydrating', readySelector: '[data-testid="work-ledger-view"]' },
]
const THEMES = ['light', 'dark']
const VIEWPORTS = [{ name: '1440x900', width: 1440, height: 900 }, { name: '960x720', width: 960, height: 720 }]
const LANDMARKS = ['[data-testid="topbar"]', '[data-testid="sidebar"]', '[data-testid="main-pane"]', '[data-testid="global-statusbar"]']
const BANNED_JARGON = [
  '构想', '塑形', '就绪前沿', '堆肥', '背压', '穿透', 'L1', 'L2', 'L3', 'CAS', 'FSRS',
  'MetaWork', '聚簇', '双环', '自演化', '玻璃箱', '只读问答', 'work_mutate',
  '意图性摩擦', '宽容', '衰减潮汐', '今日焦点', '随手聊', '制品', '锚点', '遗产',
  'Jarvis', '贾维斯', '管家', '工作幕僚',
]

function findBannedJargonInText(text) {
  return BANNED_JARGON.filter((term) => {
    if (/^[A-Za-z0-9_]+$/.test(term)) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text)
    }
    return text.includes(term)
  })
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
}

function startStaticServer(rootDir) {
  return new Promise((res, rej) => {
    const server = createServer((req, reply) => {
      const urlPath = (req.url || '/').split('?')[0] || '/', fullPath = resolve(rootDir, urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, ''))
      if (!fullPath.startsWith(rootDir) || !existsSync(fullPath) || statSync(fullPath).isDirectory()) { reply.writeHead(404); reply.end('Not Found'); return }
      reply.writeHead(200, { 'Content-Type': MIME[extname(fullPath)] || 'application/octet-stream' }); reply.end(readFileSync(fullPath))
    })
    server.on('error', rej); server.listen(0, '127.0.0.1', () => { const addr = server.address(); res({ server, port: typeof addr === 'object' && addr ? addr.port : 0 }) })
  })
}

function findCommand(name) {
  try { return execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0] || null }
  catch { return null }
}

function findNixChromium() {
  if (!existsSync('/nix/store')) return null
  try {
    for (const entry of readdirSync('/nix/store')) {
      if (!entry.includes('-chromium-') || entry.includes('unwrapped') || entry.includes('sandbox')) continue
      const bin = join('/nix/store', entry, 'bin', 'chromium'); if (existsSync(bin)) return bin
    }
  } catch { /* ignore */ }
  return null
}

function findPlaywrightBrowser() {
  try { const builtIn = chromium.executablePath(); if (builtIn && existsSync(builtIn)) return builtIn } catch { /* ignore */ }
  const cacheDir = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright')
  if (!existsSync(cacheDir)) return null
  for (const dir of readdirSync(cacheDir).sort().reverse()) {
    if (!dir.startsWith('chromium-') && !dir.startsWith('chromium_headless_shell-')) continue
    for (const rel of [join('chrome-linux64', 'chrome'), join('chrome-headless-shell-linux64', 'chrome-headless-shell')]) {
      const bin = join(cacheDir, dir, rel); if (existsSync(bin)) return bin
    }
  }
  return null
}

function resolveBrowserPath() {
  if (process.env.METIS_PLAYWRIGHT_BROWSER && existsSync(process.env.METIS_PLAYWRIGHT_BROWSER)) return process.env.METIS_PLAYWRIGHT_BROWSER
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'msedge']) { const hit = findCommand(name); if (hit && existsSync(hit)) return hit }
  return findNixChromium() || findPlaywrightBrowser()
}

async function resolveElectronBinary() {
  if (process.env.METIS_ELECTRON_EXECUTABLE && existsSync(process.env.METIS_ELECTRON_EXECUTABLE)) return process.env.METIS_ELECTRON_EXECUTABLE
  try { const mod = await import('electron'); return typeof mod.default === 'string' && existsSync(mod.default) ? mod.default : null } catch { return null }
}

async function detectVerticalStackingAndOverflow(page) {
  return page.evaluate(() => {
    const violations = []
    const MULTI_LINE_CARD_SEL = [
      '.ledger-board-card',
      '.ledger-board-col',
      '.dock-option',
      '.bridge-choice-pill',
      '.bridge-pending-card',
      '.work-stage-drawer',
      '.ledger-list-row',
      '.ledger-row-main',
      '.sidebar-work-main',
      '.work-graph-node-item',
      '.bridge-session-link',
      '.metis-picker-item',
      '.work-stage-menu-item',
      '.wk-split-menu-item',
      '.quick-summon-item',
      '.cmd-item',
    ].join(', ')

    const rawSelectCount = document.querySelectorAll('select').length
    if (rawSelectCount > 0) {
      violations.push(`raw <select> element detected in DOM (count=${rawSelectCount})`)
    }

    const candidates = document.querySelectorAll(
      'button, [role="tab"], [class*="pill"], [class*="badge"], [class*="chip"]',
    )
    for (const el of candidates) {
      if (!(el instanceof HTMLElement)) continue
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue
      if (style.writingMode && style.writingMode.startsWith('vertical')) continue
      const rect = el.getBoundingClientRect()
      if (rect.width < 4 || rect.height < 4) continue
      // Skip elements outside viewport or inside hidden containers
      if (rect.right < 0 || rect.bottom < 0 || rect.left > window.innerWidth || rect.top > window.innerHeight) continue
      if (el.matches(MULTI_LINE_CARD_SEL)) continue

      const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
      if (!text) continue

      const fontSize = Number.parseFloat(style.fontSize) || 12
      const rawLineHeight = Number.parseFloat(style.lineHeight)
      const lineHeight = Number.isFinite(rawLineHeight) ? rawLineHeight : fontSize * 1.35

      // 1. Detect unintended single-char vertical CJK wrapping
      const hasMultiCjk = /[\u4e00-\u9fff]{2,}/.test(text)
      if (hasMultiCjk && rect.height > lineHeight * 1.8 && rect.width < fontSize * 2.5) {
        const desc = `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}("${text.slice(0, 20)}")`
        violations.push(`vertical-stacking: ${desc} rect=${Math.round(rect.width)}x${Math.round(rect.height)} font=${fontSize} lh=${Math.round(lineHeight)}`)
      }

      // 2. Detect clipped horizontal text overflow on non-truncating buttons/tabs/pills/badges/chips
      const allowsTruncate =
        style.textOverflow === 'ellipsis' ||
        el.classList.contains('is-truncate') ||
        Boolean(el.querySelector('.is-truncate, [class*="title"], [class*="label"]')) ||
        style.overflowX === 'auto' ||
        style.overflowX === 'scroll'
      if (!allowsTruncate && el.scrollWidth > el.clientWidth + 2) {
        const desc = `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}("${text.slice(0, 24)}")`
        violations.push(`text-overflow: ${desc} scrollW=${el.scrollWidth} > clientW=${el.clientWidth}`)
      }
    }
    return violations
  })
}

async function openSessionFromSidebar(page, sessionId) {
  const sidebar = page.locator('[data-testid="sidebar"]')
  let target = sidebar.locator(`.session-row[data-session-id="${sessionId}"]`).first()
  if (!(await target.isVisible().catch(() => false))) {
    const wsExpanders = sidebar.locator('button.ws-tree-chevron[aria-label^="展开"]')
    const wsMax = await wsExpanders.count()
    for (let i = 0; i < wsMax; i += 1) {
      if (await target.isVisible().catch(() => false)) break
      const btn = wsExpanders.first()
      if ((await btn.count()) === 0 || !(await btn.isVisible().catch(() => false))) break
      await btn.click()
    }
    const workExpanders = sidebar.locator('button.sidebar-work-chevron[aria-expanded="false"]')
    const workMax = await workExpanders.count()
    for (let i = 0; i < workMax; i += 1) {
      if (await target.isVisible().catch(() => false)) break
      const btn = workExpanders.first()
      if ((await btn.count()) === 0 || !(await btn.isVisible().catch(() => false))) break
      await btn.click()
    }
  }
  if (!(await target.isVisible().catch(() => false))) {
    target = sidebar.locator(`[data-session-id="${sessionId}"]`).first()
  }
  await target.click()
}

async function verifyMatrix(page, baseUrl) {
  const captured = [], failures = []
  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height })
    for (const fixtureSpec of FIXTURES) {
      const fixture = fixtureSpec.name
      for (const theme of THEMES) {
        const pageErrors = [], consoleErrors = []
        const onErr = (err) => pageErrors.push(err.message), onCon = (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) }
        page.on('pageerror', onErr); page.on('console', onCon)
        await page.goto(`${baseUrl}/?fixture=${fixture}&theme=${theme}`, { waitUntil: 'networkidle' })
        await page.waitForSelector('[data-testid="main-pane"]', { timeout: 10000 })
        if (fixtureSpec.readySelector) await page.waitForSelector(fixtureSpec.readySelector, { state: 'visible', timeout: 10000 })
        const check = await page.evaluate((selectors) => ({
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          themeAttr: document.documentElement.dataset.theme,
          missing: selectors.filter((s) => !document.querySelector(s)),
        }), LANDMARKS)
        const layoutViolations = await detectVerticalStackingAndOverflow(page)
        page.off('pageerror', onErr); page.off('console', onCon)
        const file = join(SNAPSHOT_DIR, `${fixture}-${theme}-${vp.name}.png`)
        await page.screenshot({ path: file }); captured.push(file)
        if (pageErrors.length || consoleErrors.length || check.overflow || check.missing.length || check.themeAttr !== theme || layoutViolations.length) {
          failures.push({ case: `${fixture}/${theme}/${vp.name}`, pageErrors, consoleErrors, ...check, layoutViolations })
        }
      }
    }
  }
  return { captured, failures }
}

async function verifyInteractiveSmoke(page, baseUrl) {
  const pageErrors = [], consoleErrors = [], assertions = []
  const onErr = (err) => pageErrors.push(err.message), onCon = (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) }
  page.on('pageerror', onErr); page.on('console', onCon)
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${baseUrl}/?fixture=normal&theme=dark`, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="global-statusbar"]', { timeout: 10000 })

    // 0. Startup lands directly on WorkLedgerView with unified Sidebar pinned nav (+ quick-new menu)
    await page.locator('[data-testid="work-ledger-view"]').waitFor({ state: 'visible', timeout: 5000 })
    const quickNewBtn = page.locator('[data-testid="sidebar-quick-new"]')
    await quickNewBtn.click()
    const quickNewMenu = page.locator('[data-testid="sidebar-quick-new-menu"]')
    await quickNewMenu.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await quickNewMenu.waitFor({ state: 'hidden', timeout: 5000 })

    // Enter an existing session from the unified Sidebar for ConversationPane interactive checks
    await openSessionFromSidebar(page, 's-1')
    const mainPane = page.locator('[data-testid="main-pane"]')
    await mainPane.locator('[data-testid="conversation-pane"], .composer-textarea').first().waitFor({ state: 'visible', timeout: 5000 })

    // 1. Composer focus via keyboard ('i') + Unified RunProfileCapsule & Session Grants chips
    await mainPane.locator('[data-testid="run-profile-trigger"]').waitFor({ state: 'visible', timeout: 5000 })
    const grantsTrigger = mainPane.locator('[data-testid="session-grants-trigger"]')
    await grantsTrigger.waitFor({ state: 'visible', timeout: 5000 })
    await grantsTrigger.click()
    const grantsPop = page.locator('[data-testid="session-grants-popover"]')
    await grantsPop.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await grantsPop.waitFor({ state: 'hidden', timeout: 5000 })

    await page.keyboard.press('i')
    const focusInfo = await page.evaluate(() => {
      const ta = document.querySelector('[data-testid="main-pane"] .composer-textarea'), rect = document.querySelector('[data-testid="main-pane"] .composer-card')?.getBoundingClientRect()
      return { focused: document.activeElement === ta, outlineStyle: ta ? getComputedStyle(ta).outlineStyle : null, cardOk: Boolean(rect && rect.width > 100 && rect.height > 40) }
    })
    if (!focusInfo.focused || focusInfo.outlineStyle !== 'none' || !focusInfo.cardOk) assertions.push(`composer focus failed: ${JSON.stringify(focusInfo)}`)
    await page.keyboard.press('Escape')

    // 2. SessionTelemetryStrip (TPS, 缓存 %, Context Ring %) directly beneath .composer-card with upward-anchored popovers
    const strip = mainPane.locator('[data-testid="session-telemetry-strip"]'); await strip.waitFor({ state: 'visible', timeout: 5000 })
    const stripPos = await page.evaluate(() => {
      const card = document.querySelector('[data-testid="main-pane"] .composer-card')?.getBoundingClientRect(), el = document.querySelector('[data-testid="main-pane"] [data-testid="session-telemetry-strip"]'), rect = el?.getBoundingClientRect()
      return { beneath: Boolean(card && rect && rect.top >= card.bottom - 2 && rect.top - card.bottom < 32), text: el?.textContent ?? '' }
    })
    if (!stripPos.beneath || !stripPos.text.includes('TPS') || !stripPos.text.includes('缓存') || !stripPos.text.includes('%')) assertions.push(`session telemetry strip check failed: ${JSON.stringify(stripPos)}`)
    for (const [btnSel, popSel] of [
      ['button[aria-label="生成速度详情"]', '[role="dialog"][aria-label="生成速度详情"]'],
      ['button[aria-label="提示词缓存详情"]', '[role="dialog"][aria-label="提示词缓存详情"]'],
      ['button[aria-label^="上下文占用"]', '[role="dialog"][aria-label="上下文占用"]'],
    ]) {
      const btn = strip.locator(btnSel); await btn.click()
      const pop = strip.locator(popSel); await pop.waitFor({ state: 'visible', timeout: 5000 })
      const [btnBox, popBox] = await Promise.all([btn.boundingBox(), pop.boundingBox()])
      if (!btnBox || !popBox || popBox.y + popBox.height > btnBox.y + 4) assertions.push(`session telemetry popover not upward-anchored (${btnSel}): btn=${JSON.stringify(btnBox)}, pop=${JSON.stringify(popBox)}`)
      await page.keyboard.press('Escape'); await pop.waitFor({ state: 'hidden', timeout: 5000 })
    }

    // 3. Unified RunProfileCapsule (Role + Model + Dynamic Effort) on right side of composer
    const profileBtn = mainPane.locator('.composer-right [data-testid="run-profile-trigger"]')
    const profilePop = page.locator('[data-testid="run-profile-popover"]')
    await profileBtn.click(); await profilePop.waitFor({ state: 'visible', timeout: 5000 })
    await profilePop.locator('.mep-unconf-toggle').click()
    const popText = await profilePop.textContent()
    for (const p of ['Anthropic', 'OpenAI', 'Google', 'Kimi', 'DeepSeek']) { if (!popText?.includes(p)) assertions.push(`run profile popover missing provider: ${p}`) }
    await profilePop.locator('[data-testid="run-profile-model-list"] [role="option"]', { hasText: 'GPT-5.4 Codex' }).click()
    const effortSection = profilePop.locator('[data-testid="run-profile-effort-section"]')
    await effortSection.waitFor({ state: 'visible', timeout: 5000 })
    const levelsCount = await effortSection.locator('.rpc-effort-pill').count()
    await effortSection.locator('[data-testid="run-profile-effort-option-xhigh"]').click()
    await page.keyboard.press('Escape'); await profilePop.waitFor({ state: 'hidden', timeout: 5000 })
    const effortTextAfter = (await profileBtn.locator('[data-testid="run-profile-effort-label"]').textContent())?.trim()
    const effortTitleAfter = await profileBtn.getAttribute('title')
    if (levelsCount !== 5 || effortTextAfter !== 'xhigh' || !effortTitleAfter?.includes('xhigh')) assertions.push(`model/effort switch failed: levels=${levelsCount}, label=${effortTextAfter}, title=${effortTitleAfter}`)

    // 4. GlobalStatusBar (Emergency-only Host chip hidden when all hosts online, Theme toggle, '?' Shortcut Sheet + Esc, NO session TPS/缓存 in bottom bar)
    const sb = page.locator('[data-testid="global-statusbar"]'), sbText = (await sb.textContent()) ?? ''
    if (sbText.includes('TPS') || sbText.includes('tok/s') || sbText.includes('缓存 ') || (await sb.locator('button[aria-label^="上下文占用"]').count()) > 0) assertions.push(`global statusbar leaked session telemetry: ${sbText}`)
    const healthyHostBtnCount = await sb.locator('[data-testid="sb-host-alert-slot"]').count()
    if (healthyHostBtnCount > 0) assertions.push(`global statusbar must hide host chip when all hosts are healthy/online, found count=${healthyHostBtnCount}`)
    await sb.locator('[data-testid="sb-quota-slot"]').waitFor({ state: 'visible', timeout: 5000 })
    const themeBtn = sb.locator('button[aria-label="切换明暗主题"]')
    await themeBtn.click(); const themeLight = await page.evaluate(() => document.documentElement.dataset.theme)
    await themeBtn.click(); const themeBack = await page.evaluate(() => document.documentElement.dataset.theme)
    if (themeLight !== 'light' || themeBack !== 'dark') assertions.push(`theme toggle failed: ${themeLight} -> ${themeBack}`)
    await sb.locator('button[aria-label="快捷键"]').click()
    const sheet = page.locator('.shortcut-sheet'); await sheet.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape'); await sheet.waitFor({ state: 'hidden', timeout: 5000 })

    // 5. TopBar Diff/Files unified WorkbenchRightDock + seam geometry assertions + full-width toggle + Terminal dock
    await page.click('button[aria-label="切换 Diff / 文件面板"]')
    const rightDock = page.locator('[data-testid="workbench-right-dock"]')
    await rightDock.waitFor({ state: 'visible', timeout: 5000 })
    const inspector = page.locator('[data-testid="inspector-pane"]'); await inspector.waitFor({ state: 'visible', timeout: 5000 })
    await rightDock.locator('button[role="tab"][data-testid="inspector-tab-files"]').click()
    await rightDock.locator('[data-testid="files-view"] .files-tree-header').waitFor({ state: 'visible', timeout: 5000 })
    const seamMetrics = await page.evaluate(() => {
      const stage = document.querySelector('.workbench-stage')
      const main = document.querySelector('[data-testid="main-pane"]')
      const threadHeader = document.querySelector('.thread-header:not(.is-compact)')
      const dock = document.querySelector('[data-testid="workbench-right-dock"]')
      const dockBar = document.querySelector('[data-testid="right-dock-tabs-bar"]')
      const treeHeader = document.querySelector('[data-testid="files-view"] .files-tree-header')
      const treeScroll = document.querySelector('[data-testid="files-view"] .files-tree-scroll[role="tree"]')
      const stageStyle = stage ? getComputedStyle(stage) : null
      const mainStyle = main ? getComputedStyle(main) : null
      const dockStyle = dock ? getComputedStyle(dock) : null
      const dockRect = dock?.getBoundingClientRect() ?? null
      const dockBarRect = dockBar?.getBoundingClientRect() ?? null
      const threadHeaderRect = threadHeader?.getBoundingClientRect() ?? null
      const treeHeaderRect = treeHeader?.getBoundingClientRect() ?? null
      const dockBorderLeft = dockStyle ? parseFloat(dockStyle.borderLeftWidth) || 0 : 0
      return {
        stageRadius: stageStyle ? parseFloat(stageStyle.borderTopLeftRadius) : 0,
        stageBorderWidth: stageStyle ? parseFloat(stageStyle.borderTopWidth) : 0,
        mainBorderTopWidth: mainStyle?.borderTopWidth ?? null,
        mainBorderRightWidth: mainStyle?.borderRightWidth ?? null,
        mainBorderBottomWidth: mainStyle?.borderBottomWidth ?? null,
        mainBorderLeftWidth: mainStyle?.borderLeftWidth ?? null,
        mainTopLeftRadius: mainStyle?.borderTopLeftRadius ?? null,
        mainTopRightRadius: mainStyle?.borderTopRightRadius ?? null,
        dockBarHeight: dockBarRect?.height ?? 0,
        headerBottomDelta:
          threadHeaderRect && dockBarRect
            ? Math.abs(threadHeaderRect.bottom - dockBarRect.bottom)
            : null,
        treeHeaderLeftGap:
          treeHeaderRect && dockRect
            ? Math.abs(treeHeaderRect.left - (dockRect.left + dockBorderLeft))
            : null,
        treeHeaderRightGap:
          treeHeaderRect && dockRect
            ? Math.abs(treeHeaderRect.right - dockRect.right)
            : null,
        treeHeaderOutsideScroll: Boolean(
          treeHeader && treeScroll && !treeScroll.contains(treeHeader),
        ),
        hasTreeScrollRoleTree: Boolean(treeScroll),
        treeHeaderText: treeHeader?.textContent?.trim() ?? '',
      }
    })
    if (
      seamMetrics.stageRadius < 8 ||
      seamMetrics.stageBorderWidth < 1 ||
      seamMetrics.mainBorderTopWidth !== '0px' ||
      seamMetrics.mainBorderRightWidth !== '0px' ||
      seamMetrics.mainBorderBottomWidth !== '0px' ||
      seamMetrics.mainBorderLeftWidth !== '0px' ||
      seamMetrics.mainTopLeftRadius !== '0px' ||
      seamMetrics.mainTopRightRadius !== '0px'
    ) {
      assertions.push(`unified .workbench-stage frame invariant failed: ${JSON.stringify(seamMetrics)}`)
    }
    if (
      Math.abs(seamMetrics.dockBarHeight - 40) > 1 ||
      seamMetrics.headerBottomDelta === null ||
      seamMetrics.headerBottomDelta > 1
    ) {
      assertions.push(`40px cross-seam header baseline misaligned: ${JSON.stringify(seamMetrics)}`)
    }
    if (
      seamMetrics.treeHeaderLeftGap === null ||
      seamMetrics.treeHeaderLeftGap > 1.5 ||
      seamMetrics.treeHeaderRightGap === null ||
      seamMetrics.treeHeaderRightGap > 1.5 ||
      !seamMetrics.treeHeaderOutsideScroll ||
      !seamMetrics.hasTreeScrollRoleTree ||
      seamMetrics.treeHeaderText.includes('工作区文件')
    ) {
      assertions.push(`FilesView flush header / scroll tree invariant failed: ${JSON.stringify(seamMetrics)}`)
    }
    await page.screenshot({ path: join(SNAPSHOT_DIR, 'seam-session-files-dark-1440x900.png') })
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    await page.waitForTimeout(120)
    await page.screenshot({ path: join(SNAPSHOT_DIR, 'seam-session-files-light-1440x900.png') })
    for (const atm of ['slate', 'dusk']) {
      for (const th of ['dark', 'light']) {
        await page.evaluate(([themeVal, atmVal]) => {
          document.documentElement.dataset.theme = themeVal
          document.documentElement.dataset.atmosphere = atmVal
        }, [th, atm])
        await page.waitForTimeout(120)
        const atmSeam = await page.evaluate(() => {
          const st = document.querySelector('.workbench-stage')
          const mn = document.querySelector('[data-testid="main-pane"]')
          const stCss = st ? getComputedStyle(st) : null
          const mnCss = mn ? getComputedStyle(mn) : null
          return {
            radius: stCss ? parseFloat(stCss.borderTopLeftRadius) : 0,
            mainBorderRight: mnCss?.borderRightWidth ?? null,
          }
        })
        if (atmSeam.radius < 8 || atmSeam.mainBorderRight !== '0px') {
          assertions.push(`atmosphere ${atm}/${th} seam check failed: ${JSON.stringify(atmSeam)}`)
        }
        await page.screenshot({ path: join(SNAPSHOT_DIR, `seam-session-files-${atm}-${th}-1440x900.png`) })
      }
    }
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
      document.documentElement.dataset.atmosphere = 'stone'
    })
    await page.waitForTimeout(120)
    // Open a file in FilesView to verify split resizer (zero dark gutter) & full-width wide header alignment
    const fileRow = rightDock.locator('[data-testid="files-view"] button.files-node-btn[data-file-path]').first()
    await fileRow.waitFor({ state: 'visible', timeout: 5000 })
    await fileRow.click()
    await rightDock.locator('[data-testid="files-view"] .files-viewer-head').waitFor({ state: 'visible', timeout: 5000 })
    const splitResizerBg = await page.evaluate(() => {
      const resizer = document.querySelector('[data-testid="files-view"] .files-resizer')
      return resizer ? getComputedStyle(resizer).backgroundColor : null
    })
    if (!splitResizerBg || (splitResizerBg !== 'rgba(0, 0, 0, 0)' && splitResizerBg !== 'transparent')) {
      assertions.push(`FilesView .files-resizer must stay transparent (no dark gutter), got ${splitResizerBg}`)
    }
    await page.screenshot({ path: join(SNAPSHOT_DIR, 'seam-files-split-dark-1440x900.png') })
    await rightDock.locator('[data-testid="right-dock-fullwidth"]').click()
    await page.waitForTimeout(40)
    const fullWidthSeam = await page.evaluate(() => {
      const dock = document.querySelector('[data-testid="workbench-right-dock"]')
      const dockStyle = dock ? getComputedStyle(dock) : null
      const treeHead = document.querySelector('[data-testid="files-view"] .files-tree-header')?.getBoundingClientRect()
      const viewerHead = document.querySelector('[data-testid="files-view"] .files-viewer-head')?.getBoundingClientRect()
      return {
        borderLeftWidth: dockStyle?.borderLeftWidth ?? null,
        boxShadow: dockStyle?.boxShadow ?? null,
        wideHeaderBottomDelta:
          treeHead && viewerHead ? Math.abs(treeHead.bottom - viewerHead.bottom) : null,
      }
    })
    if (
      fullWidthSeam.borderLeftWidth !== '0px' ||
      fullWidthSeam.boxShadow !== 'none' ||
      fullWidthSeam.wideHeaderBottomDelta === null ||
      fullWidthSeam.wideHeaderBottomDelta > 1.5
    ) {
      assertions.push(`full-width WorkbenchRightDock seam invariant failed: ${JSON.stringify(fullWidthSeam)}`)
    }
    await page.screenshot({ path: join(SNAPSHOT_DIR, 'seam-files-fullwidth-dark-1440x900.png') })
    await rightDock.locator('[data-testid="right-dock-close"]').click()
    await rightDock.waitFor({ state: 'hidden', timeout: 5000 })
    await page.click('button[aria-label="切换底部终端"]')
    const termDock = page.locator('.terminal-dock'); await termDock.waitFor({ state: 'visible', timeout: 5000 })
    const termSeam = await page.evaluate(() => {
      const el = document.querySelector('.terminal-dock')
      const st = el ? getComputedStyle(el) : null
      return st
        ? {
            topWidth: st.borderTopWidth,
            leftWidth: st.borderLeftWidth,
            rightWidth: st.borderRightWidth,
            bottomWidth: st.borderBottomWidth,
            topLeftRadius: st.borderTopLeftRadius,
          }
        : null
    })
    if (
      !termSeam ||
      parseFloat(termSeam.topWidth) < 1 ||
      termSeam.leftWidth !== '0px' ||
      termSeam.rightWidth !== '0px' ||
      termSeam.bottomWidth !== '0px' ||
      termSeam.topLeftRadius !== '0px'
    ) {
      assertions.push(`embedded TerminalDock seam invariant failed: ${JSON.stringify(termSeam)}`)
    }
    await page.screenshot({ path: join(SNAPSHOT_DIR, 'seam-terminal-dark-1440x900.png') })
    await termDock.locator('button[aria-label="收起底部终端"]').click(); await termDock.waitFor({ state: 'hidden', timeout: 5000 })

    // 6. Settings modal: 模型 / 外观 (zoom) / 节点 (hide/unhide)
    await page.click('[data-testid="unified-settings-trigger"]')
    const settings = page.locator('.settings-modal'); await settings.waitFor({ state: 'visible', timeout: 5000 })
    const headTitle = (await settings.locator('.settings-header h2').textContent())?.trim()
    if (headTitle !== '模型') assertions.push(`settings expected 模型 tab, got ${headTitle}`)
    const readyCount = await settings.locator('.st-model-row').count()
    if (readyCount < 1) assertions.push(`settings expected ready models at top, got ${readyCount}`)
    const settingsModelsJargon = findBannedJargonInText((await settings.textContent()) ?? '')
    if (settingsModelsJargon.length > 0) assertions.push(`settings 模型 tab leaked banned copy: ${settingsModelsJargon.join(', ')}`)
    const customBtn = settings.locator('button', { hasText: '自定义 Provider' }), customForm = settings.locator('[data-testid="custom-provider-form"]')
    await customBtn.click(); await customForm.waitFor({ state: 'visible', timeout: 5000 }); await customBtn.click(); await customForm.waitFor({ state: 'hidden', timeout: 5000 })
    await settings.locator('.settings-nav-item', { hasText: '角色与权限' }).click()
    await settings.locator('[data-testid="settings-roles-tab"]').waitFor({ state: 'visible', timeout: 5000 })
    const settingsRolesJargon = findBannedJargonInText((await settings.textContent()) ?? '')
    if (settingsRolesJargon.length > 0) assertions.push(`settings 角色与权限 tab leaked banned copy: ${settingsRolesJargon.join(', ')}`)
    const roleCardCount = await settings.locator('[data-testid^="settings-role-card-"]').count()
    if (roleCardCount !== 5) assertions.push(`expected 5 built-in roles on 角色与权限 tab, got ${roleCardCount}`)
    for (const rid of ['orchestrator', 'planner', 'worker', 'explorer', 'reviewer']) {
      await settings.locator(`[data-testid="settings-role-card-${rid}"]`).waitFor({ state: 'visible', timeout: 5000 })
    }
    const rolesOverflow = await page.evaluate(() => {
      const body = document.querySelector('.settings-body')
      return document.documentElement.scrollWidth > document.documentElement.clientWidth || Boolean(body && body.scrollWidth > body.clientWidth + 1)
    })
    if (rolesOverflow) assertions.push('horizontal overflow detected on Settings 角色与权限 tab')

    // Expand built-in planner role -> Inspect view -> click 自定义覆盖 -> Inline edit view
    await settings.locator('[data-testid="settings-role-row-planner"]').click()
    const plannerInspect = settings.locator('[data-testid="role-inspect-planner"]')
    await plannerInspect.waitFor({ state: 'visible', timeout: 5000 })
    const overrideBtn = plannerInspect.locator('[data-testid="role-edit-btn"]')
    await overrideBtn.waitFor({ state: 'visible', timeout: 5000 })
    const overrideLabel = (await overrideBtn.textContent())?.trim() ?? ''
    if (!overrideLabel.includes('自定义覆盖')) {
      assertions.push(`expected 自定义覆盖 on built-in planner inspect view, got: ${overrideLabel}`)
    }
    const rolesInspectOverflow = await page.evaluate(() => {
      const body = document.querySelector('.settings-body')
      return document.documentElement.scrollWidth > document.documentElement.clientWidth || Boolean(body && body.scrollWidth > body.clientWidth + 1)
    })
    if (rolesInspectOverflow) assertions.push('horizontal overflow detected on Settings 角色与权限 inspect view')

    await overrideBtn.click()
    await settings.locator('[data-testid="role-editor-form"]').waitFor({ state: 'visible', timeout: 5000 })
    await settings.locator('[data-testid="role-builtin-override-hint"]').waitFor({ state: 'visible', timeout: 5000 })
    const rolesEditOverflow = await page.evaluate(() => {
      const body = document.querySelector('.settings-body')
      return document.documentElement.scrollWidth > document.documentElement.clientWidth || Boolean(body && body.scrollWidth > body.clientWidth + 1)
    })
    if (rolesEditOverflow) assertions.push('horizontal overflow detected on Settings 角色与权限 inline edit view')

    // Settings 技能 tab (Master-Detail + in-place install preview, zero nested modals, zero raw <select>)
    await settings.locator('.settings-nav-item', { hasText: /^技能$/ }).click()
    await settings.locator('[data-testid="settings-skills-tab"]').waitFor({ state: 'visible', timeout: 5000 })
    await settings.locator('[data-testid="skill-list-item-firecrawl-search"]').waitFor({ state: 'visible', timeout: 5000 })
    await settings.locator('[data-testid="skill-list-item-firecrawl-search"] .st-skills-item-main').click()
    await settings.locator('[data-testid="skill-audit-card"]').waitFor({ state: 'visible', timeout: 5000 })
    const skillsJargon = findBannedJargonInText((await settings.textContent()) ?? '')
    if (skillsJargon.length > 0) assertions.push(`settings 技能 tab leaked banned copy: ${skillsJargon.join(', ')}`)
    const skillsDetailCheck = await page.evaluate(() => {
      const root = document.querySelector('[data-testid="settings-skills-tab"]')
      const rawSelects = root ? root.querySelectorAll('select').length : 0
      const overflow =
        document.documentElement.scrollWidth > document.documentElement.clientWidth ||
        Boolean(root && root.scrollWidth > root.clientWidth + 1)
      return { rawSelects, overflow }
    })
    if (skillsDetailCheck.rawSelects > 0) assertions.push('raw <select> detected on Settings 技能 tab')
    if (skillsDetailCheck.overflow) assertions.push('horizontal overflow detected on Settings 技能 tab')

    // In-place install preview flow (zero nested modal)
    await settings.locator('[data-testid="skills-install-menu-btn"]').click()
    await page.locator('[data-testid="skills-menu-install-source"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="skills-menu-install-source"]').click()
    await settings.locator('[data-testid="skill-source-input"]').fill('demo/skills#sample')
    await settings.locator('[data-testid="skill-source-preview-btn"]').click()
    await settings.locator('[data-testid="skill-install-preview-pane"]').waitFor({ state: 'visible', timeout: 5000 })
    const previewJargon = findBannedJargonInText((await settings.textContent()) ?? '')
    if (previewJargon.length > 0) assertions.push(`settings 技能 install preview leaked banned copy: ${previewJargon.join(', ')}`)

    await settings.locator('.settings-nav-item', { hasText: /^环境$/ }).click()
    await settings.locator('[data-testid="settings-environment-tab"]').waitFor({ state: 'visible', timeout: 5000 })
    const envOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (envOverflow) assertions.push('horizontal overflow detected on Settings 环境 tab')
    await settings.locator('.settings-nav-item', { hasText: '外观' }).click(); await settings.locator('button', { hasText: '110%' }).click()
    await sb.locator('.sb-zoom-badge', { hasText: '110%' }).waitFor({ state: 'visible', timeout: 5000 }); await settings.locator('button', { hasText: '100%' }).click()
    await settings.locator('.settings-nav-item', { hasText: /^节点$/ }).click(); await settings.locator('button', { hasText: '隐藏' }).first().click()
    const hiddenToggle = settings.locator('.st-hidden-toggle', { hasText: '已隐藏节点 (1)' })
    await hiddenToggle.waitFor({ state: 'visible', timeout: 5000 }); await hiddenToggle.click()
    await settings.locator('button', { hasText: '恢复显示' }).first().click(); await hiddenToggle.waitFor({ state: 'hidden', timeout: 5000 })
    await page.keyboard.press('Escape'); await settings.waitFor({ state: 'hidden', timeout: 5000 })

    // 7. Zero horizontal overflow after interactive smoke
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (overflow) assertions.push('horizontal overflow detected during interactive smoke')
  } finally { page.off('pageerror', onErr); page.off('console', onCon) }
  return { pageErrors, consoleErrors, assertions }
}

async function verifyQuestionDockSmoke(page, baseUrl) {
  const pageErrors = [], consoleErrors = [], assertions = []
  const onErr = (err) => pageErrors.push(err.message), onCon = (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) }
  page.on('pageerror', onErr); page.on('console', onCon)
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${baseUrl}/?fixture=question&theme=dark`, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="sidebar"]', { timeout: 10000 })

    // Open session s-1 which carries the pending choice question in ?fixture=question
    await openSessionFromSidebar(page, 's-1')
    const questionDock = page.locator('[data-testid="question-dock"]')
    await questionDock.waitFor({ state: 'visible', timeout: 5000 })

    const optionButtons = questionDock.locator('button.dock-option')
    const optionCount = await optionButtons.count()
    if (optionCount < 2) assertions.push(`question dock expected clickable option buttons, got ${optionCount}`)

    const submitBtn = questionDock.locator('[data-testid="question-submit-btn"]')
    await submitBtn.waitFor({ state: 'visible', timeout: 5000 })
    if (!(await submitBtn.isDisabled())) assertions.push('question dock submit button should start disabled before selecting an option')

    // 3-state Option + Supplement verification:
    // State A: Click an option -> aria-checked="true", submit says "提交选择"
    const targetOption = optionButtons.nth(1)
    const expectedLabel = (await targetOption.locator('.dock-opt-label').textContent())?.trim() ?? ''
    await targetOption.click()
    const checkedAttr = await targetOption.getAttribute('aria-checked')
    if (checkedAttr !== 'true') assertions.push(`clicked question option was not marked aria-checked="true" (got ${checkedAttr})`)
    if (await submitBtn.isDisabled()) assertions.push('question dock submit button remained disabled after clicking an option')

    // State B: Type supplement text -> option stays checked (NO mutual clear!), submit says "提交选择与补充"
    const customInput = questionDock.locator('input.dock-input').first()
    await customInput.fill('保留灰度回滚开关')
    if ((await targetOption.getAttribute('aria-checked')) !== 'true') {
      assertions.push('typing supplement cleared selected single-select option (violates 3-state AskUser invariant)')
    }
    const submitLabelB = (await submitBtn.textContent())?.trim() ?? ''
    if (!submitLabelB.includes('提交选择与补充')) {
      assertions.push(`expected submit button copy "提交选择与补充" in State B, got "${submitLabelB}"`)
    }

    // State C: Click selected option again to deselect -> supplement remains, submit says "提交自定义回答"
    await targetOption.click()
    if ((await targetOption.getAttribute('aria-checked')) !== 'false') {
      assertions.push('clicking selected single-select option did not toggle it off to State C')
    }
    if ((await customInput.inputValue()) !== '保留灰度回滚开关') {
      assertions.push('deselecting option unexpectedly cleared supplement input')
    }
    const submitLabelC = (await submitBtn.textContent())?.trim() ?? ''
    if (!submitLabelC.includes('提交自定义回答')) {
      assertions.push(`expected submit button copy "提交自定义回答" in State C, got "${submitLabelC}"`)
    }

    // Re-select option + keep supplement (State B) and submit -> verify receipt
    await targetOption.click()
    await submitBtn.click()
    await questionDock.waitFor({ state: 'hidden', timeout: 5000 })
    await page.locator('[data-testid="main-pane"] .composer-textarea').waitFor({ state: 'visible', timeout: 5000 })
    const mainText = (await page.locator('[data-testid="main-pane"]').textContent()) ?? ''
    if (!expectedLabel || !mainText.includes(expectedLabel)) {
      assertions.push(`question submission receipt missing selected label "${expectedLabel}"`)
    }
    const qLayoutViolations = await detectVerticalStackingAndOverflow(page)
    if (qLayoutViolations.length > 0) assertions.push(`question dock layout violations: ${qLayoutViolations.join('; ')}`)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (overflow) assertions.push('horizontal overflow detected during question dock smoke')
  } finally { page.off('pageerror', onErr); page.off('console', onCon) }
  return { pageErrors, consoleErrors, assertions }
}

async function verifyWorkViewSmoke(page, baseUrl) {
  const pageErrors = [], consoleErrors = [], assertions = [], captured = []
  const onErr = (err) => pageErrors.push(err.message), onCon = (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) }
  page.on('pageerror', onErr); page.on('console', onCon)
  try {
    // 1. WorkLedgerView Macro/Micro List-default L0 landing renders across dark/light + 1440x900/960x720 with zero overflow and zero banned copy
    for (const [theme, vp] of [
      ['dark', { name: '1440x900', width: 1440, height: 900 }],
      ['light', { name: '1440x900', width: 1440, height: 900 }],
      ['dark', { name: '960x720', width: 960, height: 720 }],
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await page.goto(`${baseUrl}/?fixture=normal&theme=${theme}`, { waitUntil: 'networkidle' })
      const overviewNav = page.locator('[data-testid="sidebar-nav-overview"]')
      await overviewNav.waitFor({ state: 'visible', timeout: 10000 })
      const navText = (await overviewNav.textContent()) ?? ''
      if (!navText.includes('全局总览')) assertions.push(`sidebar-nav-overview expected 全局总览 label, got: ${navText}`)

      await page.locator('[data-testid="work-ledger-view"]').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('[data-testid="ledger-list-view"]').waitFor({ state: 'visible', timeout: 10000 })
      const listTabSelected = await page.locator('[data-testid="ledger-tab-list"]').getAttribute('aria-selected')
      if (listTabSelected !== 'true') {
        assertions.push(`work-ledger-view expected default list tab aria-selected="true" at ${theme}/${vp.name}, got ${listTabSelected}`)
      }
      const litTriggers = await page.evaluate(() => ({
        orbCount: document.querySelectorAll('[data-testid="topbar-metis-orb"]').length,
        askBtnCount: document.querySelectorAll('[data-testid="ledger-ask-metis-btn"]').length,
        autopilotCount: document.querySelectorAll('[data-testid="ledger-autopilot-toggle"]').length,
      }))
      if (litTriggers.orbCount < 1 || litTriggers.askBtnCount < 1) {
        assertions.push(`Phase 4 must re-light topbar-metis-orb and ledger-ask-metis-btn at ${theme}/${vp.name}: ${JSON.stringify(litTriggers)}`)
      }
      const check = await page.evaluate((banned) => {
        const ledgerText = document.querySelector('[data-testid="work-ledger-view"]')?.textContent ?? ''
        const sidebarText = document.querySelector('[data-testid="sidebar"]')?.textContent ?? ''
        const text = `${ledgerText}\n${sidebarText}`
        const matchesTerm = (term) => {
          if (/^[A-Za-z0-9_]+$/.test(term)) {
            const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text)
          }
          return text.includes(term)
        }
        return {
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          jargon: banned.filter(matchesTerm),
        }
      }, BANNED_JARGON)
      if (check.overflow) assertions.push(`work-ledger-view horizontal overflow at ${theme}/${vp.name}`)
      if (check.jargon.length > 0) assertions.push(`work-ledger-view/sidebar leaked banned copy at ${theme}/${vp.name}: ${check.jargon.join(', ')}`)
      const file = join(SNAPSHOT_DIR, `work-ledger-${theme}-${vp.name}.png`)
      await page.screenshot({ path: file }); captured.push(file)
    }

    // 2. Macro/Micro 3-View Workbench (List + Board + Graph) -> Unified Right WorkStageDrawer -> L2 WorkItemHomeView -> L3 Breadcrumb -> Mod+[ restores L0 Graph zoom
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${baseUrl}/?fixture=normal&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-testid="work-ledger-view"]').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('[data-testid="ledger-list-view"]').waitFor({ state: 'visible', timeout: 10000 })

    // Sidebar cleanliness (D1/D2): no 已归档, no 能力包, no 按项目/按状态, no native <select>
    const sidebarClean = await page.evaluate(() => {
      const sbText = document.querySelector('[data-testid="sidebar"]')?.textContent ?? ''
      const ledgerText = document.querySelector('[data-testid="work-ledger-view"]')?.textContent ?? ''
      return {
        hasArchive: sbText.includes('已归档'),
        hasPacks: sbText.includes('能力包') || ledgerText.includes('能力包'),
        hasLegacyGroupBy: sbText.includes('按项目') || sbText.includes('按状态'),
        rawSelects: document.querySelectorAll('select').length,
      }
    })
    if (sidebarClean.hasArchive || sidebarClean.hasPacks || sidebarClean.hasLegacyGroupBy || sidebarClean.rawSelects > 0) {
      assertions.push(`sidebar/ledger D1/D2 cleanliness violation: ${JSON.stringify(sidebarClean)}`)
    }

    // Progressive Sidebar: workspaces start collapsed at 1-level depth
    const collapsedWorkspaceCount = await page.locator('[data-testid="sidebar"] button.ws-tree-chevron[aria-label^="展开"]').count()
    if (collapsedWorkspaceCount < 1) {
      assertions.push(`progressive sidebar expected collapsed workspaces by default, got ${collapsedWorkspaceCount}`)
    }

    // Resident subscription quota on WorkLedgerView (overview, no active session)
    const sbQuota = page.locator('[data-testid="global-statusbar"] [data-testid="sb-quota-slot"]')
    await sbQuota.waitFor({ state: 'visible', timeout: 5000 })

    // Frame-0 Draft Work Placement: click '+' on a Work row -> draft appears immediately inside that Work's subtree (NOT in 独立对话)
    const firstWsExpander = page.locator('[data-testid="sidebar"] button.ws-tree-chevron[aria-label^="展开"]').first()
    await firstWsExpander.click()
    const addWorkSessionBtn = page.locator('[data-testid="sidebar-work-add-session-wrk_review_ipc"]')
    await addWorkSessionBtn.waitFor({ state: 'visible', timeout: 5000 })
    await addWorkSessionBtn.click()
    await page.locator('[data-testid="main-pane"] .composer-textarea').waitFor({ state: 'visible', timeout: 5000 })
    const frame0DraftCheck = await page.evaluate(() => {
      const workSessions = document.querySelector('[data-testid="sidebar-work-sessions-wrk_review_ipc"]')
      const workDraftRow = workSessions?.querySelector('.session-row[data-draft="true"]')
      const unboundGroup = document.querySelector('[data-testid="sidebar-unbound-sessions-metis"]')
      const unboundDraftRow = unboundGroup?.querySelector('.session-row[data-draft="true"]')
      const quotaVisibleOnDraft = Boolean(document.querySelector('[data-testid="global-statusbar"] [data-testid="sb-quota-slot"]'))
      return {
        hasWorkGroup: Boolean(workSessions),
        draftInWork: Boolean(workDraftRow),
        draftInUnbound: Boolean(unboundDraftRow),
        quotaVisibleOnDraft,
      }
    })
    if (!frame0DraftCheck.draftInWork || frame0DraftCheck.draftInUnbound || !frame0DraftCheck.quotaVisibleOnDraft) {
      assertions.push(`frame-0 draft Work placement / resident quota check failed: ${JSON.stringify(frame0DraftCheck)}`)
    }
    // Return to WorkLedgerView via TopBar overview crumb
    await page.locator('[data-testid="topbar-crumb-overview"]').click()
    await page.locator('[data-testid="work-ledger-view"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="ledger-list-view"]').waitFor({ state: 'visible', timeout: 5000 })

    // List row click -> opens unified right WorkStageDrawer with shared WorkStageBar & in-place stage artifacts
    const listRow = page.locator('[data-testid="ledger-list-row-wrk_bridge_desktop"]')
    await listRow.waitFor({ state: 'visible', timeout: 5000 })
    await listRow.click()
    const stageDrawer = page.locator('[data-testid="work-stage-drawer"]')
    await stageDrawer.waitFor({ state: 'visible', timeout: 5000 })
    await stageDrawer.locator('[data-testid="work-stage-bar-drawer"]').waitFor({ state: 'visible', timeout: 5000 })
    await stageDrawer.locator('[data-testid="work-stage-artifacts"]').waitFor({ state: 'visible', timeout: 5000 })
    const listDrawerCheck = await page.evaluate((banned) => {
      const text = document.querySelector('[data-testid="work-stage-drawer"]')?.textContent ?? ''
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        jargon: banned.filter((term) => (/^[A-Za-z0-9_]+$/.test(term)
          ? new RegExp(`(?<![A-Za-z0-9_])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`).test(text)
          : text.includes(term))),
      }
    }, BANNED_JARGON)
    if (listDrawerCheck.overflow) assertions.push('work-stage-drawer (list split) horizontal overflow at dark/1440x900')
    if (listDrawerCheck.jargon.length > 0) assertions.push(`work-stage-drawer leaked banned copy: ${listDrawerCheck.jargon.join(', ')}`)
    const listDrawerLayoutViolations = await detectVerticalStackingAndOverflow(page)
    if (listDrawerLayoutViolations.length > 0) assertions.push(`work-stage-drawer layout violations: ${listDrawerLayoutViolations.join('; ')}`)
    const nestedPendingCount = await stageDrawer.locator('[data-pending-id]').count()
    if (nestedPendingCount > 0) assertions.push(`v2.1 WorkStageDrawer must NOT nest PendingEnvelopeCard, found count=${nestedPendingCount}`)
    const accCheckboxesInDrawer = await stageDrawer.locator('[data-testid="work-stage-acceptance"] input[type="checkbox"]').count()
    if (accCheckboxesInDrawer > 0) assertions.push(`v2.1 WorkAcceptanceSection must have ZERO checkboxes, found ${accCheckboxesInDrawer}`)
    const listDrawerSnap = join(SNAPSHOT_DIR, 'work-ledger-list-drawer-dark-1440x900.png')
    await page.screenshot({ path: listDrawerSnap }); captured.push(listDrawerSnap)

    // Also inspect wrk_review_ipc in drawer -> verify flat review decision strip + multi-stage artifact accordion (review open, earlier collapsed)
    const reviewRow = page.locator('[data-testid="ledger-list-row-wrk_review_ipc"]')
    if (await reviewRow.isVisible().catch(() => false)) {
      await reviewRow.click()
      await stageDrawer.locator('[data-testid="work-inline-decision-review"]').waitFor({ state: 'visible', timeout: 5000 })
      const reviewNestedCount = await stageDrawer.locator('[data-pending-id]').count()
      if (reviewNestedCount > 0) assertions.push(`v2.1 review WorkStageDrawer must NOT nest PendingEnvelopeCard, found ${reviewNestedCount}`)
      const reviewDrawerSnap = join(SNAPSHOT_DIR, 'work-v21-review-drawer-dark-1440x900.png')
      await page.screenshot({ path: reviewDrawerSnap }); captured.push(reviewDrawerSnap)
    }

    await page.keyboard.press('Escape')
    await stageDrawer.waitFor({ state: 'hidden', timeout: 5000 })

    // Board tab -> 7 columns (incl. plan_review) + cold column collapse + zero overflow
    await page.locator('[data-testid="ledger-tab-board"]').click()
    const boardView = page.locator('[data-testid="ledger-board-view"]')
    await boardView.waitFor({ state: 'visible', timeout: 5000 })
    const boardColCount = await boardView.locator('.ledger-board-col').count()
    if (boardColCount !== 7) {
      assertions.push(`expected 7 board columns, got ${boardColCount}`)
    }
    const terminalToggle = boardView.locator('[data-testid="board-col-toggle-terminal"]')
    await terminalToggle.waitFor({ state: 'visible', timeout: 5000 })
    await terminalToggle.click()
    await boardView.locator('[data-testid="board-col-terminal"]').waitFor({ state: 'visible', timeout: 5000 })
    await boardView.locator('[data-testid="board-col-toggle-terminal"]').click()
    const boardCheck = await page.evaluate((banned) => {
      const text = document.querySelector('[data-testid="ledger-board-view"]')?.textContent ?? ''
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        jargon: banned.filter((term) => (/^[A-Za-z0-9_]+$/.test(term)
          ? new RegExp(`(?<![A-Za-z0-9_])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`).test(text)
          : text.includes(term))),
      }
    }, BANNED_JARGON)
    if (boardCheck.overflow) assertions.push('ledger-board-view horizontal overflow at dark/1440x900')
    if (boardCheck.jargon.length > 0) assertions.push(`ledger-board-view leaked banned copy: ${boardCheck.jargon.join(', ')}`)
    const boardLayoutViolations = await detectVerticalStackingAndOverflow(page)
    if (boardLayoutViolations.length > 0) assertions.push(`ledger-board-view layout violations: ${boardLayoutViolations.join('; ')}`)
    const boardSnap = join(SNAPSHOT_DIR, 'work-ledger-board-dark-1440x900.png')
    await page.screenshot({ path: boardSnap }); captured.push(boardSnap)

    // Graph tab -> interactive SVG DAG: zoom in, single-click node -> unified WorkStageDrawer opens with ZERO viewport displacement
    await page.locator('[data-testid="ledger-tab-graph"]').click()
    const dag = page.locator('[data-testid="work-interactive-dag"]')
    await dag.waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('button[aria-label="放大图谱"]').click()
    const zoomBefore = await dag.getAttribute('data-dag-zoom')
    const panXBefore = await dag.getAttribute('data-dag-pan-x')
    const panYBefore = await dag.getAttribute('data-dag-pan-y')
    if (!zoomBefore || zoomBefore === '1') {
      assertions.push(`expected zoom-in button to change data-dag-zoom from 1, got ${zoomBefore}`)
    }

    const desktopNode = page.locator('[data-testid="work-dag-node-wrk_bridge_desktop"]')
    await desktopNode.click()
    await stageDrawer.waitFor({ state: 'visible', timeout: 5000 })
    const zoomDuringPeek = await dag.getAttribute('data-dag-zoom')
    const panXDuringPeek = await dag.getAttribute('data-dag-pan-x')
    const panYDuringPeek = await dag.getAttribute('data-dag-pan-y')
    if (zoomDuringPeek !== zoomBefore || panXDuringPeek !== panXBefore || panYDuringPeek !== panYBefore) {
      assertions.push(`Graph WorkStageDrawer displaced DAG viewport: before=(${zoomBefore},${panXBefore},${panYBefore}) during=(${zoomDuringPeek},${panXDuringPeek},${panYDuringPeek})`)
    }
    const peekFile = join(SNAPSHOT_DIR, 'work-graph-l1-peek-dark-1440x900.png')
    await page.screenshot({ path: peekFile }); captured.push(peekFile)

    // Esc closes WorkStageDrawer without displacing viewport
    await page.keyboard.press('Escape')
    await stageDrawer.waitFor({ state: 'hidden', timeout: 5000 })
    if ((await dag.getAttribute('data-dag-zoom')) !== zoomBefore) {
      assertions.push('Esc closing Graph WorkStageDrawer unexpectedly changed DAG zoom')
    }

    // Source / Export toggle reveals sanitized Mermaid source and toggles back cleanly
    const sourceToggle = page.locator('[data-testid="work-graph-source-toggle"]')
    await sourceToggle.click()
    await page.locator('[data-testid="work-graph-mermaid-source"]').waitFor({ state: 'visible', timeout: 5000 })
    await sourceToggle.click()
    await dag.waitFor({ state: 'visible', timeout: 5000 })

    // Double-click DAG node -> L2 WorkItemHomeView with 1-hop interactive neighborhood DAG + Runs timeline + sessionless InspectorPane
    await desktopNode.dblclick()
    const home = page.locator('[data-testid="work-item-home-view"]')
    await home.waitFor({ state: 'visible', timeout: 5000 })
    await home.locator('[data-testid="work-home-neighborhood-dag"]').waitFor({ state: 'visible', timeout: 5000 })
    await home.locator('[data-testid="work-home-runs-section"]').waitFor({ state: 'visible', timeout: 5000 })
    await home.locator('[data-testid="work-stage-bar-page"]').waitFor({ state: 'visible', timeout: 5000 })
    await home.locator('[data-testid="work-home-main-col"]').waitFor({ state: 'visible', timeout: 5000 })
    await home.locator('[data-testid="work-home-rail"]').waitFor({ state: 'visible', timeout: 5000 })
    const legacySelectCount = await home.locator('[data-testid="work-home-status-select"]').count()
    if (legacySelectCount > 0) assertions.push(`v2.1 WorkItemHomeView must replace legacy status <select>, found count=${legacySelectCount}`)
    const homeAskCount = await home.locator('[data-testid="work-home-ask-metis"]').count()
    if (homeAskCount < 1) assertions.push(`Phase 4 WorkItemHomeView must re-light work-home-ask-metis trigger, got count=${homeAskCount}`)
    const homeUnifiedDarkSnap = join(SNAPSHOT_DIR, 'work-v21-home-unified-dark-1440x900.png')
    await page.screenshot({ path: homeUnifiedDarkSnap }); captured.push(homeUnifiedDarkSnap)

    const homeCheck = await page.evaluate((banned) => {
      const text = document.querySelector('[data-testid="work-item-home-view"]')?.textContent ?? ''
      const matchesTerm = (term) => {
        if (/^[A-Za-z0-9_]+$/.test(term)) {
          const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text)
        }
        return text.includes(term)
      }
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        jargon: banned.filter(matchesTerm),
      }
    }, BANNED_JARGON)
    if (homeCheck.overflow) assertions.push('work-item-home-view horizontal overflow at dark/1440x900')
    if (homeCheck.jargon.length > 0) assertions.push(`work-item-home-view leaked banned copy: ${homeCheck.jargon.join(', ')}`)
    const homeLayoutViolations = await detectVerticalStackingAndOverflow(page)
    if (homeLayoutViolations.length > 0) assertions.push(`work-item-home-view layout violations: ${homeLayoutViolations.join('; ')}`)

    // Open sessionless InspectorPane inside unified WorkbenchRightDock directly from L2 WorkItemHomeView
    await home.locator('[data-testid="work-home-open-inspector"]').click()
    const rightDock = page.locator('[data-testid="workbench-right-dock"]')
    await rightDock.waitFor({ state: 'visible', timeout: 5000 })
    const inspector = page.locator('[data-testid="inspector-pane"]')
    await inspector.waitFor({ state: 'visible', timeout: 5000 })
    await rightDock.locator('[data-testid="inspector-tab-diff"]').waitFor({ state: 'visible', timeout: 5000 })
    await rightDock.locator('[data-testid="inspector-tab-files"]').waitFor({ state: 'visible', timeout: 5000 })
    const sessionlessArtifactsCount = await rightDock.locator('[data-testid="inspector-tab-artifacts"]').count()
    if (sessionlessArtifactsCount > 0) {
      assertions.push(`sessionless InspectorPane on L2 should hide artifacts tab, got count=${sessionlessArtifactsCount}`)
    }
    const homeHeaderSeam = await page.evaluate(() => {
      const workHead = document.querySelector('[data-testid="work-item-home-view"] .work-header')?.getBoundingClientRect()
      const dockBar = document.querySelector('[data-testid="right-dock-tabs-bar"]')?.getBoundingClientRect()
      return {
        workHeadHeight: workHead?.height ?? null,
        dockBarHeight: dockBar?.height ?? null,
        bottomDelta: workHead && dockBar ? Math.abs(workHead.bottom - dockBar.bottom) : null,
      }
    })
    if (homeHeaderSeam.bottomDelta === null || homeHeaderSeam.bottomDelta > 1.5) {
      assertions.push(`L2 WorkItemHomeView 40px header seam misaligned with WorkbenchRightDock: ${JSON.stringify(homeHeaderSeam)}`)
    }
    const homeInspFile = join(SNAPSHOT_DIR, 'work-home-l2-inspector-dark-1440x900.png')
    await page.screenshot({ path: homeInspFile }); captured.push(homeInspFile)
    await rightDock.locator('[data-testid="right-dock-close"]').click()
    await rightDock.waitFor({ state: 'hidden', timeout: 5000 })

    // Drill down from L2 to L3 bound session -> verify global TopBar 5-level interactive breadcrumb
    await home.locator('[data-testid="work-home-sessions-section"] .bridge-session-link').first().click()
    await page.locator('[data-testid="main-pane"] .composer-textarea').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="topbar-breadcrumb"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="topbar-crumb-overview"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="topbar-crumb-project"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="topbar-crumb-work"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="topbar-crumb-session"]').waitFor({ state: 'visible', timeout: 5000 })
    // Click › separator between Project and Work to verify searchable sibling switcher popover opens & closes on Esc
    const workSep = page.locator('[data-testid="topbar-crumb-sep-work"]')
    await workSep.click()
    const pickerPop = page.locator('[data-testid="topbar-picker-work"]')
    await pickerPop.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await pickerPop.waitFor({ state: 'hidden', timeout: 5000 })

    // Unified WorkbenchRightDock: 35px WorkStageBar + Single Container ([事项] | [文件与改动]) with 0px width/button jump!
    const threadStageBar = page.locator('[data-testid="work-stage-bar-thread"]')
    await threadStageBar.waitFor({ state: 'visible', timeout: 5000 })
    const threadBarBox = await threadStageBar.boundingBox()
    if (!threadBarBox || threadBarBox.height > 44) {
      assertions.push(`v2.1 thread WorkStageBar should stay sleek (~35px), got height=${threadBarBox?.height}`)
    }
    const signalChip = page.locator('[data-testid="thread-work-signal-chip"]')
    await signalChip.click()
    await rightDock.waitFor({ state: 'visible', timeout: 5000 })
    const dockModeWork = await rightDock.getAttribute('data-dock-mode')
    if (dockModeWork !== 'work') assertions.push(`expected workbench-right-dock data-dock-mode="work", got ${dockModeWork}`)
    const workMetrics = await page.evaluate(() => {
      const dock = document.querySelector('[data-testid="workbench-right-dock"]')?.getBoundingClientRect()
      const fullBtn = document.querySelector('[data-testid="right-dock-fullwidth"]')?.getBoundingClientRect()
      const closeBtn = document.querySelector('[data-testid="right-dock-close"]')?.getBoundingClientRect()
      const tabBars = document.querySelectorAll('[data-testid="right-dock-tabs-bar"]').length
      const workSlotVis = Boolean(document.querySelector('[data-testid="right-dock-slot-work"]')?.getBoundingClientRect().width)
      const inspSlot = document.querySelector('[data-testid="right-dock-slot-inspector"]')
      const inspSlotVis = Boolean(inspSlot && getComputedStyle(inspSlot).display !== 'none')
      return { dock, fullBtn, closeBtn, tabBars, workSlotVis, inspSlotVis }
    })
    if (workMetrics.workSlotVis && workMetrics.inspSlotVis) {
      assertions.push('WorkbenchRightDock must NEVER render work and inspector slots side-by-side simultaneously')
    }
    if (workMetrics.tabBars !== 1) {
      assertions.push(`WorkbenchRightDock expected exactly 1 unified top bar, got ${workMetrics.tabBars}`)
    }
    const threadDockDarkSnap = join(SNAPSHOT_DIR, 'work-v21-thread-dock-dark-1440x900.png')
    await page.screenshot({ path: threadDockDarkSnap }); captured.push(threadDockDarkSnap)

    // Switch single WorkbenchRightDock from [事项] -> [文件与改动] -> assert 0px width & action button jump!
    await rightDock.locator('[data-testid="right-dock-tab-inspector"]').click()
    await inspector.waitFor({ state: 'visible', timeout: 5000 })
    const inspMetrics = await page.evaluate(() => {
      const dock = document.querySelector('[data-testid="workbench-right-dock"]')?.getBoundingClientRect()
      const fullBtn = document.querySelector('[data-testid="right-dock-fullwidth"]')?.getBoundingClientRect()
      const closeBtn = document.querySelector('[data-testid="right-dock-close"]')?.getBoundingClientRect()
      const tabBars = document.querySelectorAll('[data-testid="right-dock-tabs-bar"]').length
      const stageBar = document.querySelector('[data-testid="work-stage-bar-thread"]')?.getBoundingClientRect()
      const subbar = document.querySelector('[data-testid="inspector-embedded-subbar"]')?.getBoundingClientRect()
      return { dock, fullBtn, closeBtn, tabBars, stageBar, subbar }
    })
    const jumpDiffs = [
      Math.abs((workMetrics.dock?.width ?? 0) - (inspMetrics.dock?.width ?? 0)),
      Math.abs((workMetrics.fullBtn?.x ?? 0) - (inspMetrics.fullBtn?.x ?? 0)),
      Math.abs((workMetrics.fullBtn?.y ?? 0) - (inspMetrics.fullBtn?.y ?? 0)),
      Math.abs((workMetrics.closeBtn?.x ?? 0) - (inspMetrics.closeBtn?.x ?? 0)),
      Math.abs((workMetrics.closeBtn?.y ?? 0) - (inspMetrics.closeBtn?.y ?? 0)),
    ]
    if (Math.max(...jumpDiffs) > 1 || inspMetrics.tabBars !== 1) {
      assertions.push(`WorkbenchRightDock width/button jump detected between 事项 & 文件与改动: diffs=${JSON.stringify(jumpDiffs)} tabBars=${inspMetrics.tabBars}`)
    }
    if (
      inspMetrics.stageBar &&
      inspMetrics.subbar &&
      Math.abs(inspMetrics.stageBar.bottom - inspMetrics.subbar.bottom) > 1.5
    ) {
      assertions.push(`35px WorkStageBar and embedded subbar baseline misaligned: stageBar=${JSON.stringify(inspMetrics.stageBar)}, subbar=${JSON.stringify(inspMetrics.subbar)}`)
    }

    // Switch back to [事项] and verify right-dock keyboard focus ring in BOTH work & inspector modes across dark & light themes
    await rightDock.locator('[data-testid="right-dock-tab-work"]').click()
    await rightDock.locator('[data-testid="right-dock-slot-work"]').waitFor({ state: 'visible', timeout: 5000 })
    await rightDock.locator('[data-testid="right-dock-tab-work"]').focus()
    await page.keyboard.press('Tab')
    await page.waitForTimeout(60)
    const verifyDockKbFocusRing = async (label) => {
      const info = await page.evaluate(() => {
        const dock = document.querySelector('[data-testid="workbench-right-dock"]')
        const embedded = document.querySelector('[data-testid="inspector-pane"][data-embedded="true"]')
        const afterStyle = dock ? getComputedStyle(dock, '::after') : null
        return {
          kbNav: document.documentElement.dataset.kbNav ?? null,
          dockRegionActive: dock?.getAttribute('data-region-active') ?? null,
          embeddedRegionActive: embedded?.getAttribute('data-region-active') ?? null,
          afterBoxShadow: afterStyle?.boxShadow ?? null,
          afterZIndex: afterStyle?.zIndex ?? null,
        }
      })
      if (
        info.kbNav !== 'true' ||
        info.dockRegionActive !== 'true' ||
        info.embeddedRegionActive !== null ||
        !info.afterBoxShadow ||
        info.afterBoxShadow === 'none' ||
        !info.afterBoxShadow.includes('inset') ||
        info.afterZIndex !== '28'
      ) {
        assertions.push(`right-dock keyboard focus ring failed (${label}): ${JSON.stringify(info)}`)
      }
    }
    await verifyDockKbFocusRing('work/dark/1440x900')
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    await page.waitForTimeout(100)
    await verifyDockKbFocusRing('work/light/1440x900')
    await page.screenshot({ path: join(SNAPSHOT_DIR, 'seam-kb-focus-dock-light-1440x900.png') })
    // Switch to inspector mode via keyboard-friendly focus retention and check light & dark focus rings
    await rightDock.locator('[data-testid="right-dock-tab-inspector"]').click()
    await inspector.waitFor({ state: 'visible', timeout: 5000 })
    await rightDock.locator('[data-testid="right-dock-tab-inspector"]').focus()
    await page.keyboard.press('Tab')
    await page.waitForTimeout(60)
    await verifyDockKbFocusRing('inspector/light/1440x900')
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
    await page.waitForTimeout(100)
    await verifyDockKbFocusRing('inspector/dark/1440x900')
    await rightDock.locator('[data-testid="right-dock-tab-work"]').click()
    await rightDock.locator('[data-testid="right-dock-slot-work"]').waitFor({ state: 'visible', timeout: 5000 })

    // Narrow 960x720 overlay verification (zero horizontal overflow + zero vertical stacking + overlay contained in .workbench-stage)
    await page.setViewportSize({ width: 960, height: 720 })
    await page.waitForTimeout(80)
    const narrowDockOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (narrowDockOverflow) assertions.push('v2.1 workbench-right-dock horizontal overflow at dark/960x720')
    // Also focus dock via keyboard in narrow overlay mode to verify popover drop-shadow is preserved alongside focus ring
    await rightDock.locator('[data-testid="right-dock-tab-work"]').focus()
    await page.keyboard.press('Tab')
    await page.waitForTimeout(60)
    const narrowOverlaySeam = await page.evaluate(() => {
      const stage = document.querySelector('.workbench-stage')?.getBoundingClientRect()
      const dock = document.querySelector('[data-testid="workbench-right-dock"]')
      const dockRect = dock?.getBoundingClientRect()
      const dockStyle = dock ? getComputedStyle(dock) : null
      const afterStyle = dock ? getComputedStyle(dock, '::after') : null
      return {
        position: dockStyle?.position ?? null,
        borderLeft: dockStyle ? parseFloat(dockStyle.borderLeftWidth) : 0,
        boxShadow: dockStyle?.boxShadow ?? null,
        afterBoxShadow: afterStyle?.boxShadow ?? null,
        containedInStage: Boolean(
          stage &&
            dockRect &&
            dockRect.right <= stage.right + 1.5 &&
            dockRect.bottom <= stage.bottom + 1.5 &&
            dockRect.top >= stage.top - 1.5,
        ),
      }
    })
    if (
      narrowOverlaySeam.position !== 'absolute' ||
      narrowOverlaySeam.borderLeft < 1 ||
      !narrowOverlaySeam.boxShadow ||
      narrowOverlaySeam.boxShadow === 'none' ||
      !narrowOverlaySeam.afterBoxShadow ||
      !narrowOverlaySeam.afterBoxShadow.includes('inset') ||
      !narrowOverlaySeam.containedInStage
    ) {
      assertions.push(`960x720 narrow overlay dock seam check failed: ${JSON.stringify(narrowOverlaySeam)}`)
    }
    const narrowDockLayoutViolations = await detectVerticalStackingAndOverflow(page)
    if (narrowDockLayoutViolations.length > 0) assertions.push(`960x720 thread+dock layout violations: ${narrowDockLayoutViolations.join('; ')}`)
    const threadDockNarrowSnap = join(SNAPSHOT_DIR, 'work-v21-thread-dock-dark-960x720.png')
    await page.screenshot({ path: threadDockNarrowSnap }); captured.push(threadDockNarrowSnap)

    // Narrow 960x720 full-width review mode: backdrop MUST NOT cover or intercept clicks on full-width right dock!
    await rightDock.locator('[data-testid="right-dock-tab-inspector"]').click()
    await inspector.waitFor({ state: 'visible', timeout: 5000 })
    await rightDock.locator('[data-testid="right-dock-fullwidth"]').click()
    await page.waitForTimeout(60)
    const narrowFullWidthHit = await page.evaluate(() => {
      const dock = document.querySelector('[data-testid="workbench-right-dock"]')
      const backdropCount = document.querySelectorAll('[data-testid="workbench-right-dock-backdrop"]').length
      const rect = dock?.getBoundingClientRect()
      const dockStyle = dock ? getComputedStyle(dock) : null
      const hitEl = rect
        ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        : null
      return {
        backdropCount,
        zIndex: dockStyle?.zIndex ?? null,
        hitInsideDock: Boolean(dock && hitEl && dock.contains(hitEl)),
        hitTag: hitEl ? `${hitEl.tagName}.${hitEl.className}` : null,
      }
    })
    if (
      narrowFullWidthHit.backdropCount !== 0 ||
      narrowFullWidthHit.zIndex !== '40' ||
      !narrowFullWidthHit.hitInsideDock
    ) {
      assertions.push(`960x720 narrow full-width dock hit-test/backdrop guard failed: ${JSON.stringify(narrowFullWidthHit)}`)
    }
    // Clicking inside full-width dock on narrow viewport must switch sub-tab cleanly without closing the dock
    await rightDock.locator('[data-testid="inspector-tab-files"]').click()
    await rightDock.locator('[data-testid="files-view"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.screenshot({ path: join(SNAPSHOT_DIR, 'seam-narrow-fullwidth-dark-960x720.png') })
    await rightDock.locator('[data-testid="right-dock-fullwidth"]').click()
    await page.waitForTimeout(40)
    await rightDock.locator('[data-testid="right-dock-tab-work"]').click()
    await rightDock.locator('[data-testid="right-dock-slot-work"]').waitFor({ state: 'visible', timeout: 5000 })

    // Light theme check at 1440x900
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    await page.waitForTimeout(60)
    const threadDockLightSnap = join(SNAPSHOT_DIR, 'work-v21-thread-dock-light-1440x900.png')
    await page.screenshot({ path: threadDockLightSnap }); captured.push(threadDockLightSnap)
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })

    // Esc closes WorkbenchRightDock cleanly without leaving session
    await page.keyboard.press('Escape')
    await rightDock.waitFor({ state: 'hidden', timeout: 5000 })
    await threadStageBar.waitFor({ state: 'visible', timeout: 5000 })

    // Mod+[ pops workbenchNavStack twice (L3 -> L2 -> L0) and restores memorized L0 zoom
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.keyboard.press(`${modKey}+[`)
    await home.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press(`${modKey}+[`)
    await dag.waitFor({ state: 'visible', timeout: 5000 })
    const restoredZoom = await dag.getAttribute('data-dag-zoom')
    if (restoredZoom !== zoomBefore) {
      assertions.push(`Mod+[ return to L0 failed to restore memorized zoom: expected=${zoomBefore}, got=${restoredZoom}`)
    }

    // Quick Capture on list tab
    await page.locator('[data-testid="ledger-tab-list"]').click()
    const quickInput = page.locator('[data-testid="work-quick-capture-input"]')
    await quickInput.fill('记一个无需代码目录的新想法')
    await quickInput.press('Enter')
    await page.locator('[data-testid="ledger-list-view"]', { hasText: '记一个无需代码目录的新想法' }).waitFor({ state: 'visible', timeout: 5000 })

    // Phase 4 E2E #1: Mod+J opens QuickSummonBar non-modally, native Tab traverses without trap, Esc restores exact prior focus
    await openSessionFromSidebar(page, 's-1')
    const composerTa = page.locator('[data-testid="main-pane"] .composer-textarea')
    await composerTa.waitFor({ state: 'visible', timeout: 5000 })
    await composerTa.focus()
    const focusedBeforeSummon = await page.evaluate(() => document.activeElement === document.querySelector('[data-testid="main-pane"] .composer-textarea'))
    if (!focusedBeforeSummon) assertions.push('composer textarea failed to focus before Mod+J summon check')

    await page.keyboard.press(`${modKey}+j`)
    const quickSummon = page.locator('[data-testid="quick-summon-bar"]')
    await quickSummon.waitFor({ state: 'visible', timeout: 5000 })
    // Session canvas remains mounted & visible (non-modal, zero ejection)
    if (!(await composerTa.isVisible())) assertions.push('Mod+J QuickSummonBar ejected user from session canvas')

    // Verify zero banned jargon across all 3 QuickSummonBar modes
    for (const modeId of ['capture', 'dispatch', 'ask']) {
      await quickSummon.locator(`[data-testid="quick-summon-tab-${modeId}"]`).click()
      const qsJargon = findBannedJargonInText((await quickSummon.textContent()) ?? '')
      if (qsJargon.length > 0) assertions.push(`quick-summon-bar (${modeId}) leaked banned copy: ${qsJargon.join(', ')}`)
    }
    await quickSummon.locator('[data-testid="quick-summon-tab-dispatch"]').click()
    await quickSummon.locator('[data-testid="quick-summon-input"]').focus()

    // Native Tab traverses across QuickSummonBar controls without trapping focus on a single element
    const tabTrail = []
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('Tab')
      const activeDesc = await page.evaluate(() => {
        const el = document.activeElement
        return el ? `${el.tagName}:${el.getAttribute('data-testid') || el.className || ''}` : 'null'
      })
      tabTrail.push(activeDesc)
    }
    const distinctTabTargets = new Set(tabTrail).size
    if (distinctTabTargets < 3) {
      assertions.push(`QuickSummonBar Tab traversal appears trapped (distinct=${distinctTabTargets}): ${JSON.stringify(tabTrail)}`)
    }

    // Esc closes QuickSummonBar and restores exact prior focus (composer textarea)
    await page.keyboard.press('Escape')
    await quickSummon.waitFor({ state: 'hidden', timeout: 5000 })
    await page.waitForTimeout(60)
    const focusedAfterEsc = await page.evaluate(() => document.activeElement === document.querySelector('[data-testid="main-pane"] .composer-textarea'))
    if (!focusedAfterEsc) {
      const actualActive = await page.evaluate(() => document.activeElement ? `${document.activeElement.tagName}.${document.activeElement.className}` : 'null')
      assertions.push(`Esc closing QuickSummonBar failed to restore exact prior focus to composer textarea (actual=${actualActive})`)
    }

    // Phase 4 E2E #2: 960x720 simultaneous InspectorPane + TerminalDock + SidecarAskPane mutual bottom-dock tabs, zero collision, zero overflow
    await page.setViewportSize({ width: 960, height: 720 })
    await page.waitForTimeout(60)
    await page.click('button[aria-label="切换 Diff / 文件面板"]')
    const narrowInspector = page.locator('[data-testid="inspector-pane"]')
    await narrowInspector.waitFor({ state: 'visible', timeout: 5000 })
    await page.click('button[aria-label="切换底部终端"]')
    const narrowTerm = page.locator('.terminal-dock')
    await narrowTerm.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press(`${modKey}+Shift+J`)
    const sidecarPane = page.locator('[data-testid="sidecar-ask-pane"]')
    await sidecarPane.waitFor({ state: 'visible', timeout: 5000 })

    // Assert shared bottom-dock mutual tab switcher ([终端] | [便签问答])
    const switcher = page.locator('[data-testid="bottom-dock-switcher"]')
    await switcher.waitFor({ state: 'visible', timeout: 5000 })
    const tabTerminal = switcher.locator('[data-testid="bottom-dock-tab-terminal"]')
    const tabSidecar = switcher.locator('[data-testid="bottom-dock-tab-sidecar"]')
    await tabTerminal.waitFor({ state: 'visible', timeout: 5000 })
    await tabSidecar.waitFor({ state: 'visible', timeout: 5000 })
    const tabSidecarSelected = await tabSidecar.getAttribute('aria-selected')
    const tabTerminalSelected = await tabTerminal.getAttribute('aria-selected')
    if (tabSidecarSelected !== 'true' || tabTerminalSelected !== 'false') {
      assertions.push(`960x720 bottom-dock expected sidecar tab selected after Mod+Shift+J: sidecar=${tabSidecarSelected}, terminal=${tabTerminalSelected}`)
    }
    const sidecarJargon = findBannedJargonInText((await sidecarPane.textContent()) ?? '')
    if (sidecarJargon.length > 0) assertions.push(`sidecar-ask-pane leaked banned copy: ${sidecarJargon.join(', ')}`)

    // Verify geometry & zero collision + TerminalDock still mounted in DOM (PTY preserved) + InspectorPane still open
    const sidecarGeo = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth
      const sidebar = document.querySelector('[data-testid="sidebar"]')?.getBoundingClientRect()
      const inspector = document.querySelector('[data-testid="inspector-pane"]')?.getBoundingClientRect()
      const bottomDock = document.querySelector('[data-testid="workbench-bottom-dock"]')?.getBoundingClientRect()
      const statusbar = document.querySelector('[data-testid="global-statusbar"]')?.getBoundingClientRect()
      const termEl = document.querySelector('.terminal-dock')
      const bottomDockEl = document.querySelector('[data-testid="workbench-bottom-dock"]')
      const sidecarEl = document.querySelector('[data-testid="sidecar-ask-pane"]')
      const bottomDockBorderTop = bottomDockEl ? parseFloat(getComputedStyle(bottomDockEl).borderTopWidth) : 0
      const sidecarBorderTop = sidecarEl ? getComputedStyle(sidecarEl).borderTopWidth : null
      return {
        overflow,
        termMounted: Boolean(termEl),
        termHidden: Boolean(termEl?.classList.contains('hidden')),
        inspectorVisible: Boolean(inspector && inspector.width >= 200 && inspector.height >= 120),
        sidebarInspectorOverlap: Boolean(sidebar && inspector && sidebar.right > inspector.left + 2),
        inspectorDockOverlap: Boolean(inspector && bottomDock && inspector.bottom > bottomDock.top + 2),
        dockStatusbarOverlap: Boolean(bottomDock && statusbar && bottomDock.bottom > statusbar.top + 2),
        bottomDockBorderTop,
        sidecarBorderTop,
      }
    })
    if (
      sidecarGeo.overflow ||
      !sidecarGeo.termMounted ||
      !sidecarGeo.termHidden ||
      !sidecarGeo.inspectorVisible ||
      sidecarGeo.sidebarInspectorOverlap ||
      sidecarGeo.inspectorDockOverlap ||
      sidecarGeo.dockStatusbarOverlap ||
      sidecarGeo.bottomDockBorderTop < 1 ||
      sidecarGeo.sidecarBorderTop !== '0px'
    ) {
      assertions.push(`960x720 sidecar+terminal+inspector geometry/preservation check failed: ${JSON.stringify(sidecarGeo)}`)
    }
    const narrowSidecarSnap = join(SNAPSHOT_DIR, 'phase4-960x720-sidecar-inspector-tabbed.png')
    await page.screenshot({ path: narrowSidecarSnap }); captured.push(narrowSidecarSnap)

    // Switch bottom-dock tab to [终端] -> TerminalDock visible, SidecarAskPane hidden via CSS, InspectorPane still open, zero collision
    await tabTerminal.click()
    await narrowTerm.waitFor({ state: 'visible', timeout: 5000 })
    const termGeo = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth
      const inspector = document.querySelector('[data-testid="inspector-pane"]')?.getBoundingClientRect()
      const bottomDock = document.querySelector('[data-testid="workbench-bottom-dock"]')?.getBoundingClientRect()
      const statusbar = document.querySelector('[data-testid="global-statusbar"]')?.getBoundingClientRect()
      const sidecarWrap = document.querySelector('[data-testid="stage-sidecar-slot"]')
      const termEl = document.querySelector('.terminal-dock')
      const termBorderTop = termEl ? getComputedStyle(termEl).borderTopWidth : null
      return {
        overflow,
        sidecarStillMounted: Boolean(sidecarWrap?.querySelector('[data-testid="sidecar-ask-pane"]')),
        sidecarHidden: Boolean(sidecarWrap?.classList.contains('is-hidden')),
        inspectorVisible: Boolean(inspector && inspector.width >= 200 && inspector.height >= 120),
        inspectorDockOverlap: Boolean(inspector && bottomDock && inspector.bottom > bottomDock.top + 2),
        dockStatusbarOverlap: Boolean(bottomDock && statusbar && bottomDock.bottom > statusbar.top + 2),
        termBorderTop,
      }
    })
    if (
      termGeo.overflow ||
      !termGeo.sidecarStillMounted ||
      !termGeo.sidecarHidden ||
      !termGeo.inspectorVisible ||
      termGeo.inspectorDockOverlap ||
      termGeo.dockStatusbarOverlap ||
      termGeo.termBorderTop !== '0px'
    ) {
      assertions.push(`960x720 terminal-tabbed geometry check failed: ${JSON.stringify(termGeo)}`)
    }
    const narrowTermSnap = join(SNAPSHOT_DIR, 'phase4-960x720-terminal-inspector-tabbed.png')
    await page.screenshot({ path: narrowTermSnap }); captured.push(narrowTermSnap)

    // Opening QuickSummonBar at 960x720 must NEVER close InspectorPane
    await page.keyboard.press(`${modKey}+j`)
    await quickSummon.waitFor({ state: 'visible', timeout: 5000 })
    if (!(await narrowInspector.isVisible())) {
      assertions.push('Opening QuickSummonBar at 960x720 forcibly closed InspectorPane')
    }
    await page.keyboard.press('Escape')
    await quickSummon.waitFor({ state: 'hidden', timeout: 5000 })
    await page.setViewportSize({ width: 1440, height: 900 })

    // 3. Empty / Offline / Hydrating / Approval / Question fixtures land cleanly on WorkLedgerView
    for (const fx of ['empty', 'offline', 'hydrating', 'approval', 'question']) {
      await page.goto(`${baseUrl}/?fixture=${fx}&theme=dark`, { waitUntil: 'networkidle' })
      await page.locator('[data-testid="work-ledger-view"]').waitFor({ state: 'visible', timeout: 10000 })
      if (fx === 'offline') {
        const offlineHostBtn = page.locator('[data-testid="global-statusbar"] [data-testid="sb-host-alert-slot"]')
        await offlineHostBtn.waitFor({ state: 'visible', timeout: 5000 })
      }
    }
  } finally { page.off('pageerror', onErr); page.off('console', onCon) }
  return { pageErrors, consoleErrors, assertions, captured }
}

async function main() {
  if (!existsSync(join(DIST_DIR, 'index.html'))) throw new Error(`Missing built renderer at ${DIST_DIR}. Run vite build first.`)
  mkdirSync(SNAPSHOT_DIR, { recursive: true })
  const { server, port } = await startStaticServer(DIST_DIR), baseUrl = `http://127.0.0.1:${port}`
  let browser = null, electronApp = null
  try {
    const browserPath = resolveBrowserPath()
    let page
    if (browserPath) { browser = await chromium.launch({ executablePath: browserPath, headless: true }); page = await (await browser.newContext()).newPage() }
    else {
      const electronBin = await resolveElectronBinary()
      if (!electronBin) throw new Error('No Chromium or Electron binary found. Set METIS_PLAYWRIGHT_BROWSER.')
      if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw new Error('No headless Chromium found and Electron requires DISPLAY/WAYLAND_DISPLAY.')
      electronApp = await electron.launch({ executablePath: electronBin, args: ['--no-sandbox'] }); page = await electronApp.firstWindow()
    }
    const { captured, failures } = await verifyMatrix(page, baseUrl)
    const smoke = await verifyInteractiveSmoke(page, baseUrl)
    if (smoke.pageErrors.length || smoke.consoleErrors.length || smoke.assertions.length) failures.push({ case: 'interactive-smoke/normal/dark/1440x900', ...smoke })
    const questionSmoke = await verifyQuestionDockSmoke(page, baseUrl)
    if (questionSmoke.pageErrors.length || questionSmoke.consoleErrors.length || questionSmoke.assertions.length) failures.push({ case: 'question-dock-smoke/question/dark/1440x900', ...questionSmoke })
    const workSmoke = await verifyWorkViewSmoke(page, baseUrl)
    captured.push(...workSmoke.captured)
    if (workSmoke.pageErrors.length || workSmoke.consoleErrors.length || workSmoke.assertions.length) failures.push({ case: 'work-view-smoke', pageErrors: workSmoke.pageErrors, consoleErrors: workSmoke.consoleErrors, assertions: workSmoke.assertions })
    console.log(`verify:ui captured ${captured.length} snapshots into ${SNAPSHOT_DIR}`)
    if (failures.length > 0) { console.error('verify:ui failures:', JSON.stringify(failures, null, 2)); process.exitCode = 1; return }
    console.log('verify:ui PASS: 0 pageerror, 0 console errors, 0 horizontal overflow, all landmarks & interactive smoke passed.')
  } finally { if (browser) await browser.close(); if (electronApp) await electronApp.close(); server.close() }
}

main().catch((err) => { console.error(`verify:ui failed: ${err.message}`); process.exit(1) })
