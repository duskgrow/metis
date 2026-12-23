export type SchemaFieldType = 'string' | 'number' | 'boolean' | 'select' | 'array' | 'secret' | 'object'

export interface SchemaSelectOption {
  value: string
  label: string
  description?: string
}

export interface SchemaFieldDescriptor {
  key: string
  label: string
  type: SchemaFieldType
  description?: string
  defaultValue?: unknown
  required?: boolean
  placeholder?: string
  min?: number
  max?: number
  step?: number
  options?: SchemaSelectOption[]
  itemType?: 'string' | 'number'
  fields?: SchemaFieldDescriptor[]
}

export interface SettingsNamespaceSchema {
  namespace: string
  title: string
  description: string
  fields: SchemaFieldDescriptor[]
  values: Record<string, unknown>
}

export interface DiffLine {
  type: 'context' | 'add' | 'del'
  oldLine?: number
  newLine?: number
  content: string
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export type WorkspaceDiffScope = 'working-tree' | 'turn'

export interface DiffFileEntry {
  path: string
  oldPath?: string
  status: 'modified' | 'added' | 'deleted' | 'renamed'
  added: number
  removed: number
  kind?: 'text' | 'binary' | 'oversized'
  coarse?: boolean
  fileIndex?: number
  hunksLoaded?: boolean
  hunks: DiffHunk[]
}

export interface WorkspaceDiffResult {
  scope: WorkspaceDiffScope
  baseSha?: string
  turn?: number
  turnSeq?: number
  isGitRepo?: boolean
  expired?: boolean
  truncated?: boolean
  files: DiffFileEntry[]
}

export interface InlineDiffComment {
  id: string
  filePath: string
  line: number
  endLine?: number
  side?: 'old' | 'new'
  hunkHeader?: string
  codeExcerpt?: string
  scope?: WorkspaceDiffScope
  baseSha?: string
  turn?: number
  body: string
}

export interface WorkspaceFileNode {
  path: string
  name: string
  kind: 'file' | 'dir'
  children?: WorkspaceFileNode[]
  content?: string
  externalSymlink?: boolean
  resolvedPath?: string
  symlink?: boolean
}

export interface WorkspaceFilesSearchResult {
  readonly entries: WorkspaceFileNode[]
  readonly truncated: boolean
}

export interface WorkspaceFileReadData {
  readonly path: string
  readonly text: string | null
  readonly binary: boolean
  readonly truncated: boolean
  readonly totalLines?: number
  readonly lines?: number
  readonly startLine?: number
  readonly endLine?: number
  readonly eof?: boolean
  readonly size: number
  readonly mtimeMs?: number
  readonly mimeType?: string
  readonly imageBase64?: string
  readonly oversized?: boolean
  readonly maxImageBytes?: number
}

export interface HostFileReadData {
  readonly path: string
  readonly parentDir: string
  readonly text: string | null
  readonly binary: boolean
  readonly truncated: boolean
  readonly totalLines: number
  readonly lines: number
  readonly startLine?: number
  readonly endLine?: number
  readonly eof: boolean
  readonly size: number
  readonly mtimeMs?: number
  readonly mimeType?: string
  readonly imageBase64?: string
  readonly oversized?: boolean
  readonly maxImageBytes?: number
}

export interface HostFileListItem {
  readonly name: string
  readonly path: string
  readonly kind: 'file' | 'dir'
  readonly size?: number
  readonly symlink?: boolean
  readonly resolvedPath?: string
}

export interface HostFilesListing {
  readonly dir: string
  readonly parentDir: string | null
  readonly home: string
  readonly entries: readonly HostFileListItem[]
  readonly truncated: boolean
}

export interface TerminalTab {
  id: string
  nodeId: string
  title: string
  cwd: string
  status: 'open' | 'exited' | 'connecting' | 'error'
}

export interface DirectNodeConfig {
  id?: string
  label: string
  url: string
}

export interface HubConfigPatch {
  hubUrl?: string
  directNodes?: DirectNodeConfig[]
  deviceLabel?: string
}
