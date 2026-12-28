import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const DESKTOP_ROOT = fileURLToPath(new URL('.', import.meta.url))
const CLIENT_CORE_DIST = resolve(DESKTOP_ROOT, '../../packages/client-core/dist')
const CLIENT_CORE_BROWSER_VIRTUAL_ID = '\0metis-client-core-browser'

/**
 * Browser-safe barrel for `@metis/client-core` in the Electron renderer bundle.
 * Avoids pulling Node-only `@metis/protocol` auth/device-store exports (`node:crypto`,
 * `node:fs`) into Vite when renderer modules import pure selectors or DAG layout helpers.
 */
function metisClientCoreBrowserPlugin(): Plugin {
  const toImportPath = (file: string): string =>
    resolve(CLIENT_CORE_DIST, file).replace(/\\/g, '/')

  return {
    name: 'metis-client-core-browser',
    enforce: 'pre',
    resolveId(source) {
      if (source === '@metis/client-core') {
        return CLIENT_CORE_BROWSER_VIRTUAL_ID
      }
      return null
    },
    load(id) {
      if (id !== CLIENT_CORE_BROWSER_VIRTUAL_ID) return null
      return [
        `export * from ${JSON.stringify(toImportPath('config-options.js'))}`,
        `export * from ${JSON.stringify(toImportPath('external-store.js'))}`,
        `export * from ${JSON.stringify(toImportPath('mcp-budget.js'))}`,
        `export * from ${JSON.stringify(toImportPath('presentation.js'))}`,
        `export * from ${JSON.stringify(toImportPath('quota-selectors.js'))}`,
        `export * from ${JSON.stringify(toImportPath('session-catalog-feed.js'))}`,
        `export * from ${JSON.stringify(toImportPath('work-dag-layout.js'))}`,
        `export * from ${JSON.stringify(toImportPath('work-event-feed.js'))}`,
        `export * from ${JSON.stringify(toImportPath('workbench-types.js'))}`,
        `export * from ${JSON.stringify(toImportPath('workbench-selectors.js'))}`,
        `export * from ${JSON.stringify(toImportPath('workbench-store.js'))}`,
      ].join('\n')
    },
  }
}

export default defineConfig({
  root: 'renderer',
  base: './',
  plugins: [metisClientCoreBrowserPlugin(), react()],
  build: {
    outDir: '../dist/renderer',
    emptyOutDir: true,
    target: 'es2023',
    sourcemap: false,
  },
  server: {
    port: 5173,
    strictPort: true,
  },
})
