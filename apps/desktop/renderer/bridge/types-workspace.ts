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

export interface DiffFileEntry {
  path: string
  status: 'modified' | 'added' | 'deleted' | 'renamed'
  added: number
  removed: number
  hunks: DiffHunk[]
}

export interface InlineDiffComment {
  id: string
  filePath: string
  line: number
  body: string
}

export interface WorkspaceFileNode {
  path: string
  name: string
  kind: 'file' | 'dir'
  children?: WorkspaceFileNode[]
  content?: string
}

export interface TerminalTab {
  id: string
  nodeId: string
  title: string
  cwd: string
  status: 'open' | 'exited' | 'connecting'
}

export interface DirectNodeConfig {
  id?: string
  label: string
  url: string
}

export interface HubConfigPatch {
  hubUrl?: string
  directNodes?: DirectNodeConfig[]
}
