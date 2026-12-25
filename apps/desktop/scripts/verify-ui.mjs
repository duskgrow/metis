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
  // Simulates Electron's initial empty snapshot hydrating into the live Metis Chief stage.
  { name: 'hydrating', readySelector: '[data-chief-surface="true"][data-presentation="stage"]' },
]
const THEMES = ['light', 'dark']
const VIEWPORTS = [{ name: '1440x900', width: 1440, height: 900 }, { name: '960x720', width: 960, height: 720 }]
const LANDMARKS = ['[data-testid="topbar"]', '[data-testid="sidebar"]', '[data-testid="main-pane"]', '[data-testid="global-statusbar"]']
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

    // 0. Startup lands directly on Metis Chief stage with unified Sidebar pinned nav (+ quick-new menu)
    await page.locator('[data-chief-surface="true"][data-presentation="stage"]').waitFor({ state: 'visible', timeout: 5000 })
    const quickNewBtn = page.locator('[data-testid="sidebar-quick-new"]')
    await quickNewBtn.click()
    const quickNewMenu = page.locator('[data-testid="sidebar-quick-new-menu"]')
    await quickNewMenu.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await quickNewMenu.waitFor({ state: 'hidden', timeout: 5000 })

    // Enter an existing session from the unified Sidebar for ConversationPane interactive checks
    await page.locator('[data-testid="sidebar"] [data-session-id="s-1"]').first().click()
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
    await settings.locator('.settings-nav-item', { hasText: '角色与权限' }).click()
    await settings.locator('[data-testid="settings-roles-tab"]').waitFor({ state: 'visible', timeout: 5000 })
    const roleCardCount = await settings.locator('[data-testid^="settings-role-card-"]').count()
    if (roleCardCount !== 6) assertions.push(`expected 6 built-in roles on 角色与权限 tab, got ${roleCardCount}`)
    for (const rid of ['orchestrator', 'chief', 'planner', 'worker', 'explorer', 'reviewer']) {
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
    await page.locator('[data-testid="sidebar"] [data-session-id="s-1"]').first().click()
    const questionDock = page.locator('[data-testid="question-dock"]')
    await questionDock.waitFor({ state: 'visible', timeout: 5000 })

    const optionButtons = questionDock.locator('button.dock-option')
    const optionCount = await optionButtons.count()
    if (optionCount < 2) assertions.push(`question dock expected clickable option buttons, got ${optionCount}`)

    const submitBtn = questionDock.locator('[data-testid="question-submit-btn"]')
    await submitBtn.waitFor({ state: 'visible', timeout: 5000 })
    if (!(await submitBtn.isDisabled())) assertions.push('question dock submit button should start disabled before selecting an option')

    // Click an option button and verify selection enables submission
    const targetOption = optionButtons.nth(1)
    const expectedLabel = (await targetOption.locator('.dock-opt-label').textContent())?.trim() ?? ''
    await targetOption.click()
    const checkedAttr = await targetOption.getAttribute('aria-checked')
    if (checkedAttr !== 'true') assertions.push(`clicked question option was not marked aria-checked="true" (got ${checkedAttr})`)
    if (await submitBtn.isDisabled()) assertions.push('question dock submit button remained disabled after clicking an option')

    // Submit the selected option and verify dock resolves into receipt + composer
    await submitBtn.click()
    await questionDock.waitFor({ state: 'hidden', timeout: 5000 })
    await page.locator('[data-testid="main-pane"] .composer-textarea').waitFor({ state: 'visible', timeout: 5000 })
    const mainText = (await page.locator('[data-testid="main-pane"]').textContent()) ?? ''
    if (!expectedLabel || !mainText.includes(expectedLabel)) {
      assertions.push(`question submission receipt missing selected label "${expectedLabel}"`)
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (overflow) assertions.push('horizontal overflow detected during question dock smoke')
  } finally { page.off('pageerror', onErr); page.off('console', onCon) }
  return { pageErrors, consoleErrors, assertions }
}

async function verifyWorkViewSmoke(page, baseUrl) {
  const pageErrors = [], consoleErrors = [], assertions = [], captured = []
  const onErr = (err) => pageErrors.push(err.message), onCon = (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) }
  const BANNED_JARGON = [
    '塑形', '就绪前沿', '堆肥', '背压', '穿透', 'L1', 'L2', 'L3', 'CAS', 'FSRS',
    'MetaWork', '聚簇', '双环', '自演化', '玻璃箱', '只读问答', 'work_mutate',
    '意图性摩擦', '宽容', '衰减潮汐', '今日焦点', '随手聊', '制品', '锚点', '遗产',
    'Jarvis', '贾维斯', '管家', '工作幕僚',
  ]
  page.on('pageerror', onErr); page.on('console', onCon)
  try {
    // 1. Metis Chief stage renders across dark/light + 1440x900/960x720 with zero overflow and zero banned copy
    for (const [theme, vp] of [
      ['dark', { name: '1440x900', width: 1440, height: 900 }],
      ['light', { name: '1440x900', width: 1440, height: 900 }],
      ['dark', { name: '960x720', width: 960, height: 720 }],
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await page.goto(`${baseUrl}/?fixture=normal&theme=${theme}`, { waitUntil: 'networkidle' })
      const metisNav = page.locator('[data-testid="sidebar-nav-metis"]')
      const metisText = (await metisNav.textContent()) ?? ''
      if (!metisText.includes('Metis')) assertions.push(`sidebar-nav-metis expected Metis label, got: ${metisText}`)
      const workTab = page.locator('[data-testid="sidebar-tab-work"]')
      const tabText = (await workTab.textContent()) ?? ''
      if (!tabText.includes('事项账本')) assertions.push(`sidebar-tab-work expected 事项账本 label, got: ${tabText}`)

      await page.locator('[data-chief-surface="true"][data-presentation="stage"]').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('[data-testid="chief-work-card"]').first().waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('[data-testid="chief-delegation-card"]').first().waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('[data-testid="chief-delegation-timer"]').first().waitFor({ state: 'visible', timeout: 5000 })
      const check = await page.evaluate((banned) => {
        const text = document.querySelector('[data-chief-surface="true"]')?.textContent ?? ''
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
      if (check.overflow) assertions.push(`metis-chief-stage horizontal overflow at ${theme}/${vp.name}`)
      if (check.jargon.length > 0) assertions.push(`metis-chief-stage leaked banned copy at ${theme}/${vp.name}: ${check.jargon.join(', ')}`)
      const file = join(SNAPSHOT_DIR, `chief-stage-${theme}-${vp.name}.png`)
      await page.screenshot({ path: file }); captured.push(file)

      // Open Memory Popover in stage mode at 1440x900 (dark & light)
      if (vp.name === '1440x900') {
        const memTrigger = page.locator('[data-testid="chief-memory-trigger"]')
        await memTrigger.click()
        const memPop = page.locator('[data-testid="chief-memory-popover"]')
        await memPop.waitFor({ state: 'visible', timeout: 5000 })
        const memCheck = await page.evaluate((banned) => {
          const el = document.querySelector('[data-testid="chief-memory-popover"]')
          const text = el?.textContent ?? ''
          const rect = el?.getBoundingClientRect()
          return {
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            clippedRight: Boolean(rect && rect.right > window.innerWidth + 1),
            clippedLeft: Boolean(rect && rect.left < -1),
            jargon: banned.filter((term) => (/^[A-Za-z0-9_]+$/.test(term) ? new RegExp(`(?<![A-Za-z0-9_])${term}(?![A-Za-z0-9_])`).test(text) : text.includes(term))),
          }
        }, BANNED_JARGON)
        if (memCheck.overflow || memCheck.clippedRight || memCheck.clippedLeft) assertions.push(`chief-memory-popover overflow at ${theme}/${vp.name}: ${JSON.stringify(memCheck)}`)
        if (memCheck.jargon.length > 0) assertions.push(`chief-memory-popover leaked banned copy at ${theme}: ${memCheck.jargon.join(', ')}`)
        const memFile = join(SNAPSHOT_DIR, `chief-memory-${theme}-${vp.name}.png`)
        await page.screenshot({ path: memFile }); captured.push(memFile)
        if (theme === 'dark') {
          const prefInput = memPop.locator('[data-testid="chief-memory-pref-input"]')
          await prefInput.fill('偏好验证前先汇报影响范围')
          await memPop.locator('[data-testid="chief-memory-pref-add"]').click()
          await memPop.locator('[data-testid="chief-memory-prefs-list"]', { hasText: '偏好验证前先汇报影响范围' }).waitFor({ state: 'visible', timeout: 5000 })
        }
        await page.keyboard.press('Escape')
        await memPop.waitFor({ state: 'hidden', timeout: 5000 })
      }
    }

    // 2. Active session -> Mod+J summon drawer over session with passive foreground viewport context pill -> Esc layered close
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${baseUrl}/?fixture=normal&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-testid="sidebar"] [data-session-id="s-1"]').first().click()
    await page.locator('[data-chief-surface="true"][data-presentation="hidden"]').waitFor({ state: 'attached', timeout: 5000 })

    const summonOrb = page.locator('[data-testid="topbar-metis-orb"]')
    await summonOrb.click()
    const drawer = page.locator('[data-chief-surface="true"][data-presentation="drawer"]')
    await drawer.waitFor({ state: 'visible', timeout: 5000 })
    await drawer.locator('[data-testid="chief-viewport-pill"]').waitFor({ state: 'visible', timeout: 5000 })
    const drawerFile = join(SNAPSHOT_DIR, 'chief-drawer-dark-1440x900.png')
    await page.screenshot({ path: drawerFile }); captured.push(drawerFile)

    // Open memory popover inside drawer -> Esc closes popover first while keeping drawer open
    await drawer.locator('[data-testid="chief-memory-trigger"]').click()
    const drawerMemPop = drawer.locator('[data-testid="chief-memory-popover"]')
    await drawerMemPop.waitFor({ state: 'visible', timeout: 5000 })
    const drawerMemCheck = await page.evaluate(() => {
      const pop = document.querySelector('[data-testid="chief-memory-popover"]')?.getBoundingClientRect()
      const dr = document.querySelector('[data-chief-surface="true"][data-presentation="drawer"]')?.getBoundingClientRect()
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        outsideDrawer: Boolean(pop && dr && (pop.left < dr.left - 1 || pop.right > dr.right + 1)),
      }
    })
    if (drawerMemCheck.overflow || drawerMemCheck.outsideDrawer) assertions.push(`drawer memory popover layout issue: ${JSON.stringify(drawerMemCheck)}`)
    const drawerMemFile = join(SNAPSHOT_DIR, 'chief-memory-drawer-dark-1440x900.png')
    await page.screenshot({ path: drawerMemFile }); captured.push(drawerMemFile)
    await page.keyboard.press('Escape')
    await drawerMemPop.waitFor({ state: 'hidden', timeout: 5000 })
    await drawer.waitFor({ state: 'visible', timeout: 5000 })

    // Layered Esc: close drawer (blur composer if focused)
    await page.keyboard.press('Escape')
    if (await drawer.isVisible()) await page.keyboard.press('Escape')
    await drawer.waitFor({ state: 'hidden', timeout: 5000 })

    // 3. WorkLedgerView (on-demand via sidebar) + quick capture + graph tab + WorkItemHomeView + 问 Metis drawer
    await page.locator('[data-testid="sidebar-tab-work"]').click()
    await page.locator('[data-testid="work-ledger-view"]').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('[data-testid="bridge-pending-card"]').first().waitFor({ state: 'visible', timeout: 10000 })
    const ledgerFile = join(SNAPSHOT_DIR, 'work-ledger-dark-1440x900.png')
    await page.screenshot({ path: ledgerFile }); captured.push(ledgerFile)

    const quickInput = page.locator('[data-testid="work-quick-capture-input"]')
    await quickInput.fill('记一个无需代码目录的新想法')
    await quickInput.press('Enter')
    await page.locator('[data-testid="bridge-standalone-section"]', { hasText: '记一个无需代码目录的新想法' }).waitFor({ state: 'visible', timeout: 5000 })

    await page.locator('[data-testid="ledger-tab-graph"]').click()
    await page.locator('[data-testid="work-graph-view"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="ledger-tab-overview"]').click()

    await page.locator('[data-testid="bridge-work-node-wrk_bridge_desktop"]').click()
    const home = page.locator('[data-testid="work-item-home-view"]')
    await home.waitFor({ state: 'visible', timeout: 5000 })
    await home.locator('[data-testid="work-home-ask-metis"]').click()
    await page.locator('[data-chief-surface="true"][data-presentation="drawer"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="chief-drawer-close-btn"]').click()

    // 4. Approval & Question fixtures render risk-tiered inline approval_card synced with backend
    await page.goto(`${baseUrl}/?fixture=approval&theme=dark`, { waitUntil: 'networkidle' })
    const apCard = page.locator('[data-testid="chief-approval-card"][data-risk-level="destructive"]')
    await apCard.waitFor({ state: 'visible', timeout: 10000 })
    await apCard.locator('[data-testid="chief-high-risk-hint"]').waitFor({ state: 'visible', timeout: 5000 })
    const apFile = join(SNAPSHOT_DIR, 'chief-approval-dark-1440x900.png')
    await page.screenshot({ path: apFile }); captured.push(apFile)
    await apCard.locator('[data-testid="chief-approval-allow"]').click()
    const stillPending = await apCard.getAttribute('data-resolved')
    if (stillPending !== 'false') assertions.push(`destructive inline approval resolved on single click: ${stillPending}`)

    await page.goto(`${baseUrl}/?fixture=question&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-testid="chief-approval-card"][data-card-subtype="question"]').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('[data-testid="chief-question-option"]').first().waitFor({ state: 'visible', timeout: 5000 })

    // 5. Empty fixture shows calm Metis welcome intro (zero fake history)
    await page.goto(`${baseUrl}/?fixture=empty&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-testid="chief-empty-state"]').waitFor({ state: 'visible', timeout: 10000 })

    // 5. Offline fixture keeps remote host cached state read-only without crashing
    await page.goto(`${baseUrl}/?fixture=offline&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-chief-surface="true"][data-presentation="stage"]').waitFor({ state: 'visible', timeout: 10000 })

    // 6. Hydrating fixture transitions cleanly into Metis Chief stage
    await page.goto(`${baseUrl}/?fixture=hydrating&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-chief-surface="true"][data-presentation="stage"]').waitFor({ state: 'visible', timeout: 10000 })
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
