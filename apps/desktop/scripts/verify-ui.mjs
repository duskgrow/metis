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
  // Simulates Electron's initial empty snapshot hydrating into an active session.
  { name: 'hydrating', readySelector: '[data-testid="session-telemetry-strip"]' },
]
const THEMES = ['light', 'dark']
const VIEWPORTS = [{ name: '1440x900', width: 1440, height: 900 }, { name: '960x720', width: 960, height: 720 }]
const LANDMARKS = ['[data-testid="topbar"]', '[data-testid="sidebar"]', '[data-testid="main-pane"]', '[data-testid="global-statusbar"]']
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' }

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
        page.off('pageerror', onErr); page.off('console', onCon)
        const file = join(SNAPSHOT_DIR, `${fixture}-${theme}-${vp.name}.png`)
        await page.screenshot({ path: file }); captured.push(file)
        if (pageErrors.length || consoleErrors.length || check.overflow || check.missing.length || check.themeAttr !== theme) failures.push({ case: `${fixture}/${theme}/${vp.name}`, pageErrors, consoleErrors, ...check })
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

    // 1. Composer focus via keyboard ('i')
    await page.keyboard.press('i')
    const focusInfo = await page.evaluate(() => {
      const ta = document.querySelector('.composer-textarea'), rect = document.querySelector('.composer-card')?.getBoundingClientRect()
      return { focused: document.activeElement === ta, outlineStyle: ta ? getComputedStyle(ta).outlineStyle : null, cardOk: Boolean(rect && rect.width > 100 && rect.height > 40) }
    })
    if (!focusInfo.focused || focusInfo.outlineStyle !== 'none' || !focusInfo.cardOk) assertions.push(`composer focus failed: ${JSON.stringify(focusInfo)}`)
    await page.keyboard.press('Escape')

    // 2. SessionTelemetryStrip (TPS, 缓存 %, Context Ring %) directly beneath .composer-card with upward-anchored popovers
    const strip = page.locator('[data-testid="session-telemetry-strip"]'); await strip.waitFor({ state: 'visible', timeout: 5000 })
    const stripPos = await page.evaluate(() => {
      const card = document.querySelector('.composer-card')?.getBoundingClientRect(), el = document.querySelector('[data-testid="session-telemetry-strip"]'), rect = el?.getBoundingClientRect()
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

    // 3. Decoupled Model & Effort pickers on right side of composer
    const modelBtn = page.locator('.composer-right [data-testid="model-picker-trigger"]'), modelPop = page.locator('[data-testid="model-picker-popover"]')
    await modelBtn.click(); await modelPop.waitFor({ state: 'visible', timeout: 5000 })
    await modelPop.locator('.mep-unconf-toggle').click()
    const popText = await modelPop.textContent()
    for (const p of ['Anthropic', 'OpenAI', 'Google', 'Kimi', 'DeepSeek']) { if (!popText?.includes(p)) assertions.push(`model picker missing provider: ${p}`) }
    await modelPop.locator('.popover-item', { hasText: 'GPT-5.4 Codex' }).click(); await modelPop.waitFor({ state: 'hidden', timeout: 5000 })
    const effortBtn = page.locator('.composer-right [data-testid="effort-picker-trigger"]'), effortPop = page.locator('[data-testid="effort-picker-popover"]')
    await effortBtn.click(); await effortPop.waitFor({ state: 'visible', timeout: 5000 })
    const levelsCount = await effortPop.locator('.effort-option').count()
    await effortPop.locator('.effort-option', { hasText: 'xhigh' }).click(); await effortPop.waitFor({ state: 'hidden', timeout: 5000 })
    const effortTextAfter = (await effortBtn.textContent())?.trim()
    const effortTitleAfter = await effortBtn.getAttribute('title')
    if (levelsCount !== 5 || effortTextAfter !== 'xhigh' || !effortTitleAfter?.includes('xhigh')) assertions.push(`model/effort switch failed: levels=${levelsCount}, label=${effortTextAfter}, title=${effortTitleAfter}`)

    // 4. GlobalStatusBar (Host Health popover, Theme toggle, '?' Shortcut Sheet + Esc, NO session TPS/缓存 in bottom bar)
    const sb = page.locator('[data-testid="global-statusbar"]'), sbText = (await sb.textContent()) ?? ''
    if (sbText.includes('TPS') || sbText.includes('tok/s') || sbText.includes('缓存 ') || (await sb.locator('button[aria-label^="上下文占用"]').count()) > 0) assertions.push(`global statusbar leaked session telemetry: ${sbText}`)
    await sb.locator('button[aria-label="节点健康状态"]').click()
    const hostPop = sb.locator('[role="dialog"][aria-label="节点列表"]'); await hostPop.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape'); await hostPop.waitFor({ state: 'hidden', timeout: 5000 })
    const themeBtn = sb.locator('button[aria-label="切换明暗主题"]')
    await themeBtn.click(); const themeLight = await page.evaluate(() => document.documentElement.dataset.theme)
    await themeBtn.click(); const themeBack = await page.evaluate(() => document.documentElement.dataset.theme)
    if (themeLight !== 'light' || themeBack !== 'dark') assertions.push(`theme toggle failed: ${themeLight} -> ${themeBack}`)
    await sb.locator('button[aria-label="快捷键"]').click()
    const sheet = page.locator('.shortcut-sheet'); await sheet.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape'); await sheet.waitFor({ state: 'hidden', timeout: 5000 })

    // 5. TopBar Diff/Files inspector + full-width toggle + Terminal dock
    await page.click('button[aria-label="切换 Diff / 文件面板"]')
    const inspector = page.locator('[data-testid="inspector-pane"]'); await inspector.waitFor({ state: 'visible', timeout: 5000 })
    await inspector.locator('button[role="tab"][data-testid="inspector-tab-files"]').click(); await page.click('[data-testid="inspector-fullwidth-toggle"]')
    await inspector.locator('button[aria-label="关闭审阅面板"]').click(); await inspector.waitFor({ state: 'hidden', timeout: 5000 })
    await page.click('button[aria-label="切换底部终端"]')
    const termDock = page.locator('.terminal-dock'); await termDock.waitFor({ state: 'visible', timeout: 5000 })
    await termDock.locator('button[aria-label="收起底部终端"]').click(); await termDock.waitFor({ state: 'hidden', timeout: 5000 })

    // 6. Settings modal: 模型 / 外观 (zoom) / 节点 (hide/unhide)
    await page.click('[data-testid="unified-settings-trigger"]')
    const settings = page.locator('.settings-modal'); await settings.waitFor({ state: 'visible', timeout: 5000 })
    const headTitle = (await settings.locator('.settings-header h2').textContent())?.trim()
    if (headTitle !== '模型') assertions.push(`settings expected 模型 tab, got ${headTitle}`)
    const readyCount = await settings.locator('.st-model-row').count()
    if (readyCount < 1) assertions.push(`settings expected ready models at top, got ${readyCount}`)
    const customBtn = settings.locator('button', { hasText: '自定义 Provider' }), customForm = settings.locator('[data-testid="custom-provider-form"]')
    await customBtn.click(); await customForm.waitFor({ state: 'visible', timeout: 5000 }); await customBtn.click(); await customForm.waitFor({ state: 'hidden', timeout: 5000 })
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

async function verifyWorkViewSmoke(page, baseUrl) {
  const pageErrors = [], consoleErrors = [], assertions = [], captured = []
  const onErr = (err) => pageErrors.push(err.message), onCon = (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) }
  page.on('pageerror', onErr); page.on('console', onCon)
  try {
    // 1. WorkView renders across dark/light + 1440x900/960x720 with zero overflow
    for (const [theme, vp] of [
      ['dark', { name: '1440x900', width: 1440, height: 900 }],
      ['light', { name: '1440x900', width: 1440, height: 900 }],
      ['dark', { name: '960x720', width: 960, height: 720 }],
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await page.goto(`${baseUrl}/?fixture=normal&theme=${theme}`, { waitUntil: 'networkidle' })
      await page.locator('[data-testid="sidebar-tab-work"]').click()
      await page.locator('[data-testid="work-digest-bar"]').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('[data-testid="work-glass-card"]').first().waitFor({ state: 'visible', timeout: 10000 })
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
      if (overflow) assertions.push(`work-view horizontal overflow at ${theme}/${vp.name}`)
      const file = join(SNAPSHOT_DIR, `work-${theme}-${vp.name}.png`)
      await page.screenshot({ path: file }); captured.push(file)
    }

    // Reset to dark 1440x900 for interactive Glass-Box walkthrough
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${baseUrl}/?fixture=normal&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-testid="sidebar-tab-work"]').click()
    await page.locator('[data-testid="work-digest-bar"]').waitFor({ state: 'visible', timeout: 10000 })

    // 2. L2 0ms inline expansion
    await page.locator('[data-testid="work-card-toggle-wrk_review_ipc"]').click()
    const l2 = page.locator('[data-testid="work-card-l2"]').first()
    await l2.waitFor({ state: 'visible', timeout: 5000 })
    const l2Text = (await l2.textContent()) ?? ''
    if (!l2Text.includes('已评估并拒绝的备选方案') || !l2Text.includes('显式盲区')) {
      assertions.push(`L2 missing expected glass-box sections: ${l2Text.slice(0, 120)}`)
    }

    // 3. L3 raw truth drawer + Event Log tab + Esc close
    await page.locator('[data-testid="work-card-l3-wrk_review_ipc"]').click()
    const l3Drawer = page.locator('[data-testid="work-l3-drawer"]')
    await l3Drawer.waitFor({ state: 'visible', timeout: 5000 })
    await l3Drawer.locator('[data-testid="work-l3-tab-events"]').click()
    await l3Drawer.locator('[data-testid="work-l3-events-list"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await l3Drawer.waitFor({ state: 'hidden', timeout: 5000 })

    // 4. Intentional Friction gate on L3 conflict card
    await page.locator('[data-testid="work-card-primary-wrk_conflict_auth"]').click()
    const friction = page.locator('[data-testid="work-friction-confirm"]')
    await friction.waitFor({ state: 'visible', timeout: 5000 })
    const submitBtn = friction.locator('[data-testid="work-friction-submit"]')
    if (!(await submitBtn.isDisabled())) {
      assertions.push('intentional friction submit button should start disabled')
    }
    const boxes = friction.locator('input[type="checkbox"]')
    const boxCount = await boxes.count()
    for (let i = 0; i < boxCount; i += 1) {
      await boxes.nth(i).check()
    }
    if (await submitBtn.isDisabled()) {
      assertions.push('intentional friction submit button stayed disabled after checking all items')
    }
    await page.keyboard.press('Escape')
    await friction.waitFor({ state: 'hidden', timeout: 5000 })

    // 5. Zero-workspace quick capture
    const quickInput = page.locator('[data-testid="work-quick-capture-input"]')
    await quickInput.fill('随口记一个无工作区的新想法')
    await quickInput.press('Enter')
    await page.locator('[data-testid="work-glass-card"]', { hasText: '随口记一个无工作区的新想法' }).waitFor({ state: 'visible', timeout: 5000 })

    // 6. Cross-project Mermaid DAG tab
    await page.locator('[data-testid="work-tab-graph"]').click()
    await page.locator('[data-testid="work-graph-view"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="work-graph-view"] svg').first().waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('[data-testid="work-tab-cards"]').click()

    // 7. In-Situ Read-Only Q&A drawer + Esc close
    await page.locator('[data-testid="work-card-ask-wrk_review_ipc"]').click()
    const qaDrawer = page.locator('[data-testid="work-qa-drawer"]')
    await qaDrawer.waitFor({ state: 'visible', timeout: 5000 })
    await qaDrawer.locator('[data-testid="work-qa-readonly-badge"]').waitFor({ state: 'visible', timeout: 5000 })
    await qaDrawer.locator('[data-testid="work-qa-input"]').fill('为什么选择 404 无 code 降级？')
    await qaDrawer.locator('[data-testid="work-qa-submit"]').click()
    await qaDrawer.locator('[data-testid="work-qa-answer"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await qaDrawer.waitFor({ state: 'hidden', timeout: 5000 })

    // 7b. Context-triggered Phase 4 Userland Lenses (Learning FSRS, Forgiving Life Rhythm, Double-Loop Evolution)
    const defaultLensPanels = await page.locator('[data-testid^="work-lens-panel-"]').count()
    if (defaultLensPanels !== 0) assertions.push(`default '全部' tab should render 0 lens panels, got ${defaultLensPanels}`)

    // Learning tab -> FSRS strip + frontier chip click expands concept card
    await page.locator('[data-testid="work-lens-decaying"]').click()
    const learnPanel = page.locator('[data-testid="work-lens-panel-learning"]')
    await learnPanel.waitFor({ state: 'visible', timeout: 5000 })
    await learnPanel.locator('[data-testid="work-frontier-chip-wrk_learn_fsrs"]').click()
    await page.locator('[data-work-id="wrk_learn_fsrs"] [data-testid="work-card-l2"]').waitFor({ state: 'visible', timeout: 5000 })
    const learnOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (learnOverflow) assertions.push('work-view horizontal overflow on learning lens tab')

    // Life Rhythm tab -> pillar pills + 1-click 打卡完成
    await page.locator('[data-testid="work-lens-recurring"]').click()
    const lifePanel = page.locator('[data-testid="work-lens-panel-life"]')
    await lifePanel.waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="work-life-complete-wrk_life_walk"]').click()
    await page.locator('.work-notice-banner', { hasText: '打卡完成' }).waitFor({ state: 'visible', timeout: 5000 })
    const lifeOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (lifeOverflow) assertions.push('work-view horizontal overflow on life lens tab')

    // Self-Evolution tab -> friction clusters + idempotent 生成改进项 (MetaWork)
    await page.locator('[data-testid="work-lens-evolution"]').click()
    const evoPanel = page.locator('[data-testid="work-lens-panel-evolution"]')
    await evoPanel.waitFor({ state: 'visible', timeout: 5000 })
    await evoPanel.locator('[data-testid="work-evolve-propose-btn"]').click()
    await page.locator('.work-notice-banner', { hasText: '新增 2 条改进项 / 跳过 1 条已有项' }).waitFor({ state: 'visible', timeout: 5000 })
    await evoPanel.locator('[data-testid="work-evolve-propose-btn"]').click()
    await page.locator('.work-notice-banner', { hasText: '新增 0 条改进项 / 跳过 3 条已有项' }).waitFor({ state: 'visible', timeout: 5000 })
    const evoOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (evoOverflow) assertions.push('work-view horizontal overflow on evolution lens tab')
    await page.locator('[data-testid="work-lens-all"]').click()

    // 8. Legacy remote node 404 degradation (nix-home)
    await page.locator('[data-testid="work-host-selector"]').selectOption('nix-home')
    await page.locator('[data-testid="work-unsupported-state"]').waitFor({ state: 'visible', timeout: 5000 })
    const cardCountUnsupported = await page.locator('[data-testid="work-glass-card"]').count()
    if (cardCountUnsupported !== 0) assertions.push(`unsupported host should render 0 cards, got ${cardCountUnsupported}`)

    // 9. Hydrating transition into WorkView (zero React #310)
    await page.goto(`${baseUrl}/?fixture=hydrating&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-testid="sidebar-tab-work"]').click()
    await page.locator('[data-testid="work-glass-card"]').first().waitFor({ state: 'visible', timeout: 10000 })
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
    const workSmoke = await verifyWorkViewSmoke(page, baseUrl)
    captured.push(...workSmoke.captured)
    if (workSmoke.pageErrors.length || workSmoke.consoleErrors.length || workSmoke.assertions.length) failures.push({ case: 'work-view-smoke', pageErrors: workSmoke.pageErrors, consoleErrors: workSmoke.consoleErrors, assertions: workSmoke.assertions })
    console.log(`verify:ui captured ${captured.length} snapshots into ${SNAPSHOT_DIR}`)
    if (failures.length > 0) { console.error('verify:ui failures:', JSON.stringify(failures, null, 2)); process.exitCode = 1; return }
    console.log('verify:ui PASS: 0 pageerror, 0 console errors, 0 horizontal overflow, all landmarks & interactive smoke passed.')
  } finally { if (browser) await browser.close(); if (electronApp) await electronApp.close(); server.close() }
}

main().catch((err) => { console.error(`verify:ui failed: ${err.message}`); process.exit(1) })
