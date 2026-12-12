export type DesktopUiMode = 'native'

/**
 * Resolve which Desktop renderer shell should boot.
 *
 * Wave 3 removed the legacy `apps/desktop/shell/` (`WebContentsView`) shell;
 * Metis Desktop always boots the standalone single-window native renderer.
 *
 * @deprecated Kept for export compatibility; always returns `'native'`.
 */
export function resolveDesktopUiMode(_env: NodeJS.ProcessEnv = process.env): DesktopUiMode {
  return 'native'
}
