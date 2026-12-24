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
  // Simulates Electron's initial empty snapshot hydrating into the live Control Room.
  { name: 'hydrating', readySelector: '[data-testid="bridge-control-room"]' },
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

    // 0. Startup lands directly on Bridge Control Room with unified Sidebar top row (+ quick-new menu)
    await page.locator('[data-testid="bridge-control-room"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="bridge-telemetry-strip"]').waitFor({ state: 'visible', timeout: 5000 })
    const quickNewBtn = page.locator('[data-testid="sidebar-quick-new"]')
    await quickNewBtn.click()
    const quickNewMenu = page.locator('[data-testid="sidebar-quick-new-menu"]')
    await quickNewMenu.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await quickNewMenu.waitFor({ state: 'hidden', timeout: 5000 })

    // Enter an existing session from the unified Sidebar for ConversationPane interactive checks
    await page.locator('[data-testid="sidebar"] [data-session-id="s-1"]').first().click()
    await page.locator('.composer-textarea').waitFor({ state: 'visible', timeout: 5000 })

    // 1. Composer focus via keyboard ('i') + Unified RunProfileCapsule & Session Grants chips
    await page.locator('[data-testid="run-profile-trigger"]').waitFor({ state: 'visible', timeout: 5000 })
    const grantsTrigger = page.locator('[data-testid="session-grants-trigger"]')
    await grantsTrigger.waitFor({ state: 'visible', timeout: 5000 })
    await grantsTrigger.click()
    const grantsPop = page.locator('[data-testid="session-grants-popover"]')
    await grantsPop.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await grantsPop.waitFor({ state: 'hidden', timeout: 5000 })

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

    // 3. Unified RunProfileCapsule (Role + Model + Dynamic Effort) on right side of composer
    const profileBtn = page.locator('.composer-right [data-testid="run-profile-trigger"]')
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
    await page.locator('.composer-textarea').waitFor({ state: 'visible', timeout: 5000 })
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
    '意图性摩擦', '宽容', '衰减潮汐', '今日焦点', '随手聊', '账本', '制品', '锚点', '遗产',
  ]
  page.on('pageerror', onErr); page.on('console', onCon)
  try {
    // 1. Bridge Control Room renders across dark/light + 1440x900/960x720 with zero overflow and zero banned jargon
    for (const [theme, vp] of [
      ['dark', { name: '1440x900', width: 1440, height: 900 }],
      ['light', { name: '1440x900', width: 1440, height: 900 }],
      ['dark', { name: '960x720', width: 960, height: 720 }],
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await page.goto(`${baseUrl}/?fixture=normal&theme=${theme}`, { waitUntil: 'networkidle' })
      const workTab = page.locator('[data-testid="sidebar-tab-work"]')
      const tabText = (await workTab.textContent()) ?? ''
      if (!tabText.includes('控制室')) assertions.push(`sidebar-tab-work expected 控制室 label, got: ${tabText}`)
      // Lands directly on Bridge Control Room on startup (no click needed)
      await page.locator('[data-testid="bridge-control-room"]').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('[data-testid="bridge-telemetry-strip"]').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('[data-testid="bridge-pending-card"]').first().waitFor({ state: 'visible', timeout: 10000 })
      const check = await page.evaluate((banned) => {
        const text = document.querySelector('[data-testid="main-pane"]')?.textContent ?? ''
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
      if (check.overflow) assertions.push(`bridge-control-room horizontal overflow at ${theme}/${vp.name}`)
      if (check.jargon.length > 0) assertions.push(`bridge-control-room leaked banned jargon at ${theme}/${vp.name}: ${check.jargon.join(', ')}`)
      const file = join(SNAPSHOT_DIR, `work-${theme}-${vp.name}.png`)
      await page.screenshot({ path: file }); captured.push(file)
    }

    // Reset to dark 1440x900 for full Bridge v4 interactive walkthrough (lands directly on Control Room)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${baseUrl}/?fixture=normal&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-testid="bridge-control-room"]').waitFor({ state: 'visible', timeout: 10000 })

    // 1b. Hover Workspace header -> unoccluded 规划 button inside .ws-tree-actions opens workspace Co-Pilot
    const metisHeader = page.locator('[data-testid="sidebar"] .ws-tree-header', { hasText: 'metis' }).first()
    await metisHeader.hover()
    const planBtn = metisHeader.locator('[data-testid="sidebar-ws-plan-metis"]')
    await planBtn.waitFor({ state: 'visible', timeout: 5000 })
    await planBtn.click()
    const scopeAfterPlanClick = await page.locator('[data-testid="copilot-scope-select"]').inputValue()
    if (scopeAfterPlanClick !== 'workspace:metis') assertions.push(`workspace hover plan button did not switch copilot scope, got: ${scopeAfterPlanClick}`)
    await page.locator('[data-testid="copilot-scope-select"]').selectOption('global')

    // 2. 6-slot PendingEnvelopeCard: expand rationale + resolve work_review + conflict confirmation guard
    const reviewCard = page.locator('[data-pending-id="pending_review_wrk_review_ipc"]')
    await reviewCard.waitFor({ state: 'visible', timeout: 5000 })
    await reviewCard.locator('[data-testid="bridge-rationale-toggle"]').click()
    await reviewCard.locator('[data-testid="bridge-rationale-body"]').waitFor({ state: 'visible', timeout: 5000 })
    await reviewCard.locator('[data-testid="bridge-action-approve"]').click()
    await reviewCard.waitFor({ state: 'hidden', timeout: 5000 })

    const conflictCard = page.locator('[data-pending-id="pending_conflict_wrk_conflict_auth"]')
    await conflictCard.waitFor({ state: 'visible', timeout: 5000 })
    await conflictCard.locator('[data-testid="bridge-action-resolve_keep_new"]').click()
    const friction = page.locator('[data-testid="work-friction-confirm"]')
    await friction.waitFor({ state: 'visible', timeout: 5000 })
    const submitBtn = friction.locator('[data-testid="work-friction-submit"]')
    if (!(await submitBtn.isDisabled())) assertions.push('confirmation modal submit button should start disabled')
    const boxes = friction.locator('input[type="checkbox"]')
    const boxCount = await boxes.count()
    for (let i = 0; i < boxCount; i += 1) { await boxes.nth(i).check() }
    if (await submitBtn.isDisabled()) assertions.push('confirmation modal submit button stayed disabled after checking all items')
    await page.keyboard.press('Escape')
    await friction.waitFor({ state: 'hidden', timeout: 5000 })

    // 3. Zero-workspace quick capture
    const quickInput = page.locator('[data-testid="work-quick-capture-input"]')
    await quickInput.fill('记一个无需代码目录的新想法')
    await quickInput.press('Enter')
    await page.locator('[data-testid="bridge-standalone-section"]', { hasText: '记一个无需代码目录的新想法' }).waitFor({ state: 'visible', timeout: 5000 })

    // 4. 因果关系 sparse SVG tab + archived toggle
    await page.locator('[data-testid="bridge-tab-causal"]').click()
    const causalGraph = page.locator('[data-testid="bridge-causal-graph"]')
    await causalGraph.waitFor({ state: 'visible', timeout: 5000 })
    await causalGraph.locator('svg.bridge-causal-svg').waitFor({ state: 'visible', timeout: 5000 })
    await causalGraph.locator('[data-testid="bridge-causal-archived-toggle"]').check()
    const causalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (causalOverflow) assertions.push('bridge causal graph horizontal overflow')
    await page.locator('[data-testid="bridge-tab-overview"]').click()

    // 5. CoPilotDock scope switch, real FloatingComposer + SessionTelemetryStrip + unclipped ModelPicker
    const copilot = page.locator('[data-testid="bridge-copilot-dock"]')
    await copilot.waitFor({ state: 'visible', timeout: 5000 })
    await copilot.locator('[data-testid="copilot-refresh-window-btn"]').waitFor({ state: 'visible', timeout: 5000 })
    await copilot.locator('[data-testid="composer-input"]').waitFor({ state: 'visible', timeout: 5000 })

    // On global scope (bound to s-1), SessionTelemetryStrip renders cleanly beneath FloatingComposer
    const copilotStrip = copilot.locator('[data-testid="session-telemetry-strip"]')
    await copilotStrip.waitFor({ state: 'visible', timeout: 5000 })
    const copilotCtxBtn = copilotStrip.locator('button[aria-label^="上下文占用"]')
    await copilotCtxBtn.click()
    const copilotCtxPop = copilotStrip.locator('[role="dialog"][aria-label="上下文占用"]')
    await copilotCtxPop.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await copilotCtxPop.waitFor({ state: 'hidden', timeout: 5000 })

    // Switch to workspace:metis (pre-materialization) and verify ModelPicker opens upwards with ZERO clipping
    await copilot.locator('[data-testid="copilot-scope-select"]').selectOption('workspace:metis')
    const selectedScope = await copilot.locator('[data-testid="copilot-scope-select"]').inputValue()
    if (selectedScope !== 'workspace:metis') assertions.push(`copilot scope switch failed, got: ${selectedScope}`)

    const copilotProfileBtn = copilot.locator('[data-testid="run-profile-trigger"]')
    const copilotProfilePop = copilot.locator('[data-testid="run-profile-popover"]')
    await copilotProfileBtn.click()
    await copilotProfilePop.waitFor({ state: 'visible', timeout: 5000 })

    const clipCheck = await page.evaluate(() => {
      const vw = window.innerWidth
      const vh = window.innerHeight
      const pop = document.querySelector('[data-testid="bridge-copilot-dock"] [data-testid="run-profile-popover"]')
      if (!pop) return { ok: false, reason: 'missing popover' }
      const search = pop.querySelector('[data-testid="run-profile-model-search"]')
      const options = Array.from(pop.querySelectorAll('[data-testid="run-profile-model-list"] [role="option"]'))
      const rectInfo = (el) => {
        const r = el.getBoundingClientRect()
        return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
      }
      const inViewport = (r) =>
        r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 && r.right <= vw && r.bottom <= vh

      // Also check that no ancestor with clipping overflow slices the popover
      const popRect = rectInfo(pop)
      const clippingAncestors = []
      let cur = pop.parentElement
      while (cur && cur !== document.documentElement) {
        const cs = getComputedStyle(cur)
        const ox = cs.overflowX
        const oy = cs.overflowY
        const clipsX = ox === 'hidden' || ox === 'clip' || ox === 'scroll' || ox === 'auto'
        const clipsY = oy === 'hidden' || oy === 'clip' || oy === 'scroll' || oy === 'auto'
        if (clipsX || clipsY) {
          const ar = rectInfo(cur)
          const slicedX = clipsX && (popRect.left < ar.left - 1 || popRect.right > ar.right + 1)
          const slicedY = clipsY && (popRect.top < ar.top - 1 || popRect.bottom > ar.bottom + 1)
          if (slicedX || slicedY) {
            clippingAncestors.push({
              tag: cur.tagName,
              cls: cur.className,
              overflowX: ox,
              overflowY: oy,
              ancestor: ar,
              pop: popRect,
            })
          }
        }
        cur = cur.parentElement
      }

      const searchRect = search ? rectInfo(search) : null
      const optionRects = options.map((opt) => ({
        text: (opt.textContent ?? '').trim(),
        rect: rectInfo(opt),
      }))
      const ok =
        inViewport(popRect) &&
        Boolean(searchRect && inViewport(searchRect)) &&
        optionRects.length > 0 &&
        optionRects.some((o) => inViewport(o.rect)) &&
        clippingAncestors.length === 0
      return { ok, vw, vh, popRect, searchRect, optionCount: optionRects.length, firstOption: optionRects[0] ?? null, clippingAncestors }
    })
    if (!clipCheck.ok) {
      assertions.push(`copilot RunProfileCapsule clipped or outside viewport: ${JSON.stringify(clipCheck)}`)
    }

    const copilotPickerFile = join(SNAPSHOT_DIR, 'work-copilot-model-picker.png')
    await page.screenshot({ path: copilotPickerFile }); captured.push(copilotPickerFile)

    await copilotProfilePop.locator('[data-testid="run-profile-model-list"] [role="option"]', { hasText: 'GPT-5.4 Codex' }).click()
    await page.keyboard.press('Escape')
    await copilotProfilePop.waitFor({ state: 'hidden', timeout: 5000 })
    const copilotModelLabelAfter = (await copilotProfileBtn.textContent())?.trim() ?? ''
    if (!copilotModelLabelAfter.includes('GPT-5.4 Codex')) {
      assertions.push(`copilot model switch failed, expected GPT-5.4 Codex, got: ${copilotModelLabelAfter}`)
    }

    // 6. Click WorkItem -> WorkItemHomeView -> inline spec edit & lock
    await page.locator('[data-testid="bridge-work-node-wrk_bridge_desktop"]').click()
    const home = page.locator('[data-testid="work-item-home-view"]')
    await home.waitFor({ state: 'visible', timeout: 5000 })
    await home.locator('[data-testid="work-home-edit-spec"]').click()
    await home.locator('[data-testid="work-home-spec-textarea"]').fill('手写锁定说明：保持四层零黑箱下钻一致体验')
    await home.locator('[data-testid="work-home-save-spec"]').click()
    await home.locator('[data-testid="work-home-spec-locked"]').waitFor({ state: 'visible', timeout: 5000 })
    const homeOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (homeOverflow) assertions.push('work-item-home-view horizontal overflow')

    // 7. Click bound Session -> real ConversationPane with Work breadcrumb
    await home.locator('.bridge-session-link').first().click()
    await page.locator('[data-testid="thread-work-breadcrumb"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="session-telemetry-strip"]').waitFor({ state: 'visible', timeout: 5000 })

    // 8. CapabilityPacksModal from Sidebar -> remove & re-add 代码工作区 (verifies live Terminal toggle gating)
    await page.locator('[data-testid="sidebar-packs-trigger"]').click()
    const packsModal = page.locator('[data-testid="capability-packs-modal"]')
    await packsModal.waitFor({ state: 'visible', timeout: 5000 })
    const termToggle = page.locator('button[aria-label="切换底部终端"]')
    await termToggle.waitFor({ state: 'visible', timeout: 5000 })
    await packsModal.locator('[data-testid="pack-toggle-code_workspace"]').click()
    await termToggle.waitFor({ state: 'hidden', timeout: 5000 })
    await packsModal.locator('[data-testid="pack-toggle-code_workspace"]').click()
    await termToggle.waitFor({ state: 'visible', timeout: 5000 })
    await page.keyboard.press('Escape')
    await packsModal.waitFor({ state: 'hidden', timeout: 5000 })

    // 9. Legacy remote node 404 degradation (nix-home)
    await page.locator('[data-testid="sidebar-tab-work"]').click()
    await page.locator('[data-testid="work-host-selector"]').selectOption('nix-home')
    await page.locator('[data-testid="work-unsupported-state"]').waitFor({ state: 'visible', timeout: 5000 })
    const pendingUnsupported = await page.locator('[data-testid="bridge-pending-card"]').count()
    if (pendingUnsupported !== 0) assertions.push(`unsupported host should render 0 pending cards, got ${pendingUnsupported}`)

    // 10. Day-1 zero-works (empty fixture) keeps BridgeControlRoom + CoPilotDock 100% live
    await page.goto(`${baseUrl}/?fixture=empty&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-testid="bridge-control-room"]').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('[data-testid="bridge-telemetry-strip"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="bridge-copilot-dock"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="work-empty-state"]').waitFor({ state: 'visible', timeout: 5000 })

    // 11. Hydrating transition into Bridge Control Room (zero React #310)
    await page.goto(`${baseUrl}/?fixture=hydrating&theme=dark`, { waitUntil: 'networkidle' })
    await page.locator('[data-testid="bridge-control-room"]').waitFor({ state: 'visible', timeout: 10000 })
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
