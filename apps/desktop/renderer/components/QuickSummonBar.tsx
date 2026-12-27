import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import {
  AlertTriangle,
  BookmarkPlus,
  Eye,
  EyeOff,
  Folder,
  GitBranch,
  MessageSquare,
  Send,
  Server,
  Sparkles,
  UserCog,
  X,
  Zap,
} from 'lucide-react'
import {
  WORK_DISPATCH_ROLE_IDS,
  type WorkDispatchRoleId,
} from '@metis/protocol/work'
import type { MetisPromptImageAttachment } from '@metis/protocol/runtime'
import {
  createQuickSummonModeCommands,
  formatBinding,
  isMacPlatform,
} from '../keyboard/registry'
import {
  useOptionalKeyboard,
  useRegisterQuickSummon,
} from '../keyboard/context'
import type {
  ActiveWorkspaceContext,
  FastSlotIntent,
  FastSlotsSuggestionDto,
  FastSlotsWorkspaceCandidateDto,
  HostNode,
  RendererBridge,
  SidecarViewportHintDto,
  WorkDispatchResponse,
  WorkId,
  WorkRecordDto,
  WorkspaceGitWorktreesResult,
} from '../bridge/types'
import {
  createQueuedCaptureUndoController,
  performFastCaptureUndoAction,
  type GenericUndoToastItem,
  type QueuedCaptureUndoController,
} from './UndoToast'
import {
  InputImageAttachButton,
  InputImageAttachmentTray,
  extractImageFilesFromClipboard,
  extractImageFilesFromDataTransfer,
  useInputImageAttachments,
} from './InputImageAttachments'

export type QuickSummonMode = FastSlotIntent

export const QUICK_SUMMON_MODES: readonly QuickSummonMode[] = [
  'capture',
  'dispatch',
  'ask',
] as const

export const QUICK_SUMMON_DRAFT_TTL_MS = 60_000

const MODE_META: Readonly<
  Record<
    QuickSummonMode,
    {
      readonly label: string
      readonly placeholder: string
      readonly submitLabel: string
      readonly shortcutIndex: '1' | '2' | '3'
    }
  >
> = {
  capture: {
    label: '记一笔',
    placeholder: '记下一条待整理事项…（输入 ! 派后台，? 或 ？ 随便问）',
    submitLabel: '记一笔',
    shortcutIndex: '1',
  },
  dispatch: {
    label: '派后台',
    placeholder: '描述要派发给后台执行的任务目标…',
    submitLabel: '派后台',
    shortcutIndex: '2',
  },
  ask: {
    label: '随便问',
    placeholder: '提出一个临时问题，在便签问答中快速获得回复…',
    submitLabel: '提问',
    shortcutIndex: '3',
  },
}

const DISPATCH_ROLE_LABELS: Readonly<Record<WorkDispatchRoleId, string>> = {
  orchestrator: '编排主管',
  planner: '方案规划',
  explorer: '只读探索',
}

interface WorkspaceOption {
  readonly key: string
  readonly project: string
  readonly cwd: string
  readonly label: string
  readonly isWorktree: boolean
  readonly isGitRepo: boolean
  readonly supportsIsolatedCheckout: boolean
  readonly branch?: string
}

export interface QuickSummonCapturePayload {
  readonly clientRequestId: string
  readonly nodeId: string
  readonly title: string
  readonly projectKey: string | null
}

export interface QuickSummonCapturedPayload {
  readonly clientRequestId: string
  readonly nodeId: string
  readonly work: WorkRecordDto
}

export interface QuickSummonAskPayload {
  readonly nodeId: string
  readonly question: string
  readonly viewportHint: SidecarViewportHintDto | null
  readonly includeViewport: boolean
  readonly attachments?: readonly MetisPromptImageAttachment[]
}

export interface QuickSummonBarProps {
  readonly open: boolean
  readonly bridge: RendererBridge
  readonly hosts: readonly HostNode[]
  readonly activeNodeId: string
  readonly activeWorkspace?: ActiveWorkspaceContext | null
  readonly worktreesByRepo?: Readonly<Record<string, WorkspaceGitWorktreesResult>>
  readonly viewportHint?: SidecarViewportHintDto | null
  readonly includeViewport?: boolean
  readonly onToggleIncludeViewport?: () => void
  readonly initialMode?: QuickSummonMode
  readonly initialDraft?: string
  readonly fastDecisionEnabled?: boolean
  readonly returnFocusElRef?: RefObject<HTMLElement | null>
  readonly captureUndoController?: QueuedCaptureUndoController
  readonly onClose: (opts?: { readonly skipRestoreFocus?: boolean }) => void
  readonly onEmitUndoToast?: (item: GenericUndoToastItem) => void
  readonly onOptimisticCapture?: (payload: QuickSummonCapturePayload) => void
  readonly onUndoCaptureOptimistic?: (clientRequestId: string) => void
  readonly onCaptured?: (payload: QuickSummonCapturedPayload) => void
  readonly onCaptureUndone?: (payload: {
    readonly clientRequestId: string
    readonly nodeId: string
    readonly workId: WorkId
  }) => void
  readonly onCaptureUndoError?: (payload: {
    readonly clientRequestId: string
    readonly nodeId: string
    readonly workId: WorkId
    readonly error: string
  }) => void
  readonly onCaptureError?: (payload: {
    readonly clientRequestId: string
    readonly nodeId: string
    readonly error: string
  }) => void
  readonly onDispatched?: (payload: {
    readonly nodeId: string
    readonly response: WorkDispatchResponse
  }) => void
  readonly onSubmitAsk?: (payload: QuickSummonAskPayload) => void
  /** Injectable clock for deterministic 60 s draft retention tests. */
  readonly nowMs?: () => number
  /** Injectable debounce duration for non-blocking slot suggestions (default 350 ms). */
  readonly suggestDebounceMs?: number
  /** Injectable platform flag for deterministic shortcut labels & modifiers. */
  readonly isMac?: boolean
  /** Injectable clientRequestId factory for deterministic tests. */
  readonly createClientRequestId?: () => string
}

export function isHostOnlineForDispatch(host: HostNode | null | undefined): boolean {
  if (!host) return false
  return host.status === 'online' || host.status === 'degraded'
}

export function parseLeadingQuickSummonPrefix(
  rawValue: string,
): { readonly mode: QuickSummonMode; readonly text: string } | null {
  if (rawValue.startsWith('! ') || rawValue.startsWith('！ ')) {
    return { mode: 'dispatch', text: rawValue.slice(2) }
  }
  if (rawValue.startsWith('? ') || rawValue.startsWith('？ ')) {
    return { mode: 'ask', text: rawValue.slice(2) }
  }
  if (rawValue.startsWith('？')) {
    return { mode: 'ask', text: rawValue.slice(1) }
  }
  return null
}

export function formatViewportSummary(
  hint: SidecarViewportHintDto | null | undefined,
): string | null {
  if (!hint) return null
  if (hint.selectionLabel?.trim()) return hint.selectionLabel.trim()
  if (hint.activeFile?.trim()) {
    const parts = hint.activeFile.trim().split(/[/\\]/)
    return parts[parts.length - 1] || hint.activeFile.trim()
  }
  if (hint.workTitle?.trim()) return hint.workTitle.trim()
  if (hint.sessionTitle?.trim()) return hint.sessionTitle.trim()
  if (hint.workspace?.trim()) return hint.workspace.trim()
  return null
}

function buildWorkspacesForHost(
  host: HostNode | null | undefined,
  activeWorkspace: ActiveWorkspaceContext | null | undefined,
  worktreesByRepo: Readonly<Record<string, WorkspaceGitWorktreesResult>> | undefined,
): readonly WorkspaceOption[] {
  if (!host) return []
  const seen = new Set<string>()
  const options: WorkspaceOption[] = []

  const addOption = (opt: WorkspaceOption) => {
    const normalized = opt.cwd.trim()
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    options.push({ ...opt, cwd: normalized })
  }

  for (const entry of host.workspaceEntries ?? []) {
    const isGit = entry.isGitRepo === true
    addOption({
      key: `${host.id}::${entry.cwd}`,
      project: entry.project,
      cwd: entry.cwd,
      label: entry.project,
      isWorktree: false,
      isGitRepo: isGit,
      supportsIsolatedCheckout: isGit,
    })
  }

  if (worktreesByRepo) {
    const hostPrefix = `${host.id}::`
    for (const [repoKey, result] of Object.entries(worktreesByRepo)) {
      if (repoKey.includes('::') && !repoKey.startsWith(hostPrefix)) continue
      const matchingWs = (host.workspaceEntries ?? []).find(
        (ws) => ws.cwd === result.repoRoot,
      )
      const fallbackProject =
        matchingWs?.project ??
        result.repoRoot.split(/[/\\]/).filter(Boolean).pop() ??
        '工作区'
      for (const wt of result.worktrees ?? []) {
        if (!wt.path) continue
        const branchLabel = wt.branch?.trim() || (wt.detached ? 'detached' : '')
        addOption({
          key: `${host.id}::${wt.path}`,
          project: fallbackProject,
          cwd: wt.path,
          label: wt.isMain
            ? fallbackProject
            : `${fallbackProject}${branchLabel ? ` (${branchLabel})` : ' (Worktree)'}`,
          isWorktree: !wt.isMain,
          isGitRepo: true,
          supportsIsolatedCheckout: true,
          ...(branchLabel ? { branch: branchLabel } : {}),
        })
      }
    }
  }

  if (activeWorkspace && activeWorkspace.hostId === host.id && activeWorkspace.cwd) {
    const matchedEntry = (host.workspaceEntries ?? []).find(
      (entry) => entry.cwd === activeWorkspace.cwd,
    )
    const isGit =
      matchedEntry?.isGitRepo === true || Boolean(activeWorkspace.worktreePath)
    addOption({
      key: `${host.id}::${activeWorkspace.cwd}`,
      project: activeWorkspace.project,
      cwd: activeWorkspace.cwd,
      label: activeWorkspace.project,
      isWorktree: Boolean(activeWorkspace.worktreePath),
      isGitRepo: isGit,
      supportsIsolatedCheckout: isGit,
    })
  }

  return options
}

function isHostStatusText(host: HostNode): string {
  switch (host.status) {
    case 'online':
      return '在线'
    case 'degraded':
      return '降级'
    case 'connecting':
    case 'reconnecting':
    case 'starting':
      return '连接中'
    case 'offline':
    default:
      return '离线'
  }
}

export function QuickSummonBar({
  open,
  bridge,
  hosts,
  activeNodeId,
  activeWorkspace,
  worktreesByRepo,
  viewportHint,
  includeViewport: controlledIncludeViewport,
  onToggleIncludeViewport,
  initialMode,
  initialDraft,
  fastDecisionEnabled = false,
  returnFocusElRef,
  captureUndoController,
  onClose,
  onEmitUndoToast,
  onOptimisticCapture,
  onUndoCaptureOptimistic,
  onCaptured,
  onCaptureUndone,
  onCaptureUndoError,
  onCaptureError,
  onDispatched,
  onSubmitAsk,
  nowMs = () => Date.now(),
  suggestDebounceMs = 350,
  isMac,
  createClientRequestId,
}: QuickSummonBarProps) {
  const kb = useOptionalKeyboard()
  const resolvedIsMac = isMac ?? isMacPlatform()
  const fallbackUndoControllerRef = useRef<QueuedCaptureUndoController | null>(null)
  if (!fallbackUndoControllerRef.current) {
    fallbackUndoControllerRef.current = createQueuedCaptureUndoController()
  }
  const undoController =
    captureUndoController ?? fallbackUndoControllerRef.current

  const [mode, setMode] = useState<QuickSummonMode>(initialMode ?? 'capture')
  const [text, setText] = useState<string>(initialDraft ?? '')
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    activeNodeId || hosts[0]?.id || '',
  )
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(
    activeWorkspace?.project ?? viewportHint?.workspace ?? null,
  )
  const [selectedCwd, setSelectedCwd] = useState<string>(
    activeWorkspace?.worktreePath || activeWorkspace?.cwd || '',
  )
  const [selectedRoleId, setSelectedRoleId] =
    useState<WorkDispatchRoleId>('orchestrator')
  const [createWorktree, setCreateWorktree] = useState<boolean>(false)
  const [planFirst, setPlanFirst] = useState<boolean>(false)
  const [internalIncludeViewport, setInternalIncludeViewport] =
    useState<boolean>(true)
  const [slotSuggestion, setSlotSuggestion] =
    useState<FastSlotsSuggestionDto | null>(null)
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [inlineError, setInlineError] = useState<string | null>(null)
  const {
    attachments: imageAttachments,
    error: imageError,
    busy: imageBusy,
    addFiles: addImageFiles,
    removeAttachment: removeImageAttachment,
    clearAttachments: clearImageAttachments,
    setError: setImageError,
    toPromptAttachments,
  } = useInputImageAttachments({ disabled: !open || submitting })
  const [isImageDragOver, setIsImageDragOver] = useState<boolean>(false)
  const imageDragDepthRef = useRef<number>(0)
  const switchToImageMode = useCallback((nextMode: QuickSummonMode) => {
    setMode(nextMode)
    setInlineError(null)
    setImageError(null)
  }, [setImageError])

  const inputRef = useRef<HTMLInputElement | null>(null)
  const tabRefs = useRef<Record<QuickSummonMode, HTMLButtonElement | null>>({
    capture: null,
    dispatch: null,
    ask: null,
  })
  const prevOpenRef = useRef<boolean>(false)
  const closedAtMsRef = useRef<number | null>(null)
  const clearedBySubmitRef = useRef<boolean>(false)
  const resetModeOnNextOpenRef = useRef<boolean>(false)
  const capturedReturnFocusRef = useRef<HTMLElement | null>(null)
  const suggestSeqRef = useRef<number>(0)
  const nowMsRef = useRef(nowMs)
  nowMsRef.current = nowMs

  const includeViewport =
    controlledIncludeViewport !== undefined
      ? controlledIncludeViewport
      : internalIncludeViewport

  const toggleIncludeViewport = useCallback(() => {
    if (onToggleIncludeViewport) {
      onToggleIncludeViewport()
    } else {
      setInternalIncludeViewport((prev) => !prev)
    }
  }, [onToggleIncludeViewport])

  const selectedHost = useMemo(
    () =>
      hosts.find((h) => h.id === selectedNodeId) ??
      hosts.find((h) => h.id === activeNodeId) ??
      hosts[0] ??
      null,
    [hosts, selectedNodeId, activeNodeId],
  )

  const effectiveNodeId = selectedHost?.id ?? activeNodeId ?? ''

  const firstOnlineHost = useMemo(
    () => hosts.find((h) => isHostOnlineForDispatch(h)) ?? null,
    [hosts],
  )

  const workspaceOptions = useMemo(
    () => buildWorkspacesForHost(selectedHost, activeWorkspace, worktreesByRepo),
    [selectedHost, activeWorkspace, worktreesByRepo],
  )

  const projectOptions = useMemo(() => {
    const set = new Set<string>()
    if (activeWorkspace?.project) set.add(activeWorkspace.project)
    if (viewportHint?.workspace) set.add(viewportHint.workspace)
    for (const ws of workspaceOptions) {
      if (ws.project) set.add(ws.project)
    }
    for (const host of hosts) {
      for (const proj of host.projects ?? []) {
        if (proj) set.add(proj)
      }
      for (const entry of host.workspaceEntries ?? []) {
        if (entry.project) set.add(entry.project)
      }
    }
    return Array.from(set)
  }, [activeWorkspace?.project, viewportHint?.workspace, workspaceOptions, hosts])

  const effectiveWorkspace = useMemo(
    () =>
      workspaceOptions.find((opt) => opt.cwd === selectedCwd) ??
      workspaceOptions[0] ??
      null,
    [workspaceOptions, selectedCwd],
  )

  const effectiveCwd = effectiveWorkspace?.cwd ?? selectedCwd

  const isSelectedNodeOffline = !isHostOnlineForDispatch(selectedHost)
  const viewportSummary = useMemo(
    () => formatViewportSummary(viewportHint),
    [viewportHint],
  )

  const restorePriorFocus = useCallback(() => {
    const target = returnFocusElRef?.current ?? capturedReturnFocusRef.current
    if (!target || typeof target.focus !== 'function') return
    if (
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      window.requestAnimationFrame(() => {
        target.focus({ preventScroll: true })
      })
    } else {
      target.focus({ preventScroll: true })
    }
  }, [returnFocusElRef])

  // Open / close lifecycle: capture & restore focus + 60 s draft retention.
  useEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = open

    if (!wasOpen && open) {
      if (typeof document !== 'undefined') {
        const activeEl = document.activeElement
        capturedReturnFocusRef.current =
          activeEl && typeof (activeEl as HTMLElement).focus === 'function'
            ? (activeEl as HTMLElement)
            : null
      }
      setInlineError(null)
      setImageError(null)
      setSubmitting(false)

      const now = nowMsRef.current()
      const draftExpired =
        closedAtMsRef.current !== null &&
        now - closedAtMsRef.current > QUICK_SUMMON_DRAFT_TTL_MS
      const shouldResetMode = resetModeOnNextOpenRef.current
      resetModeOnNextOpenRef.current = false

      if (initialDraft !== undefined && initialDraft.length > 0) {
        setText(initialDraft)
        clearImageAttachments()
        closedAtMsRef.current = null
      } else if (draftExpired) {
        setText('')
        setSlotSuggestion(null)
        clearImageAttachments()
        closedAtMsRef.current = null
      }

      if (initialMode) {
        setMode(initialMode)
      } else if (draftExpired || shouldResetMode) {
        setMode('capture')
      }
      if (activeNodeId) {
        setSelectedNodeId(activeNodeId)
      }
      const preferredProject =
        activeWorkspace?.project ?? viewportHint?.workspace ?? null
      setSelectedProjectKey(preferredProject)
      if (activeWorkspace?.worktreePath || activeWorkspace?.cwd) {
        setSelectedCwd(activeWorkspace.worktreePath || activeWorkspace.cwd)
      }

      const focusInput = () => {
        inputRef.current?.focus({ preventScroll: true })
      }
      if (
        typeof window !== 'undefined' &&
        typeof window.requestAnimationFrame === 'function'
      ) {
        window.requestAnimationFrame(focusInput)
      } else {
        focusInput()
      }
    } else if (wasOpen && !open) {
      if (clearedBySubmitRef.current) {
        clearedBySubmitRef.current = false
        resetModeOnNextOpenRef.current = true
        closedAtMsRef.current = null
      } else {
        closedAtMsRef.current = nowMsRef.current()
      }
      setIsImageDragOver(false)
      imageDragDepthRef.current = 0
    }
  }, [
    open,
    initialMode,
    initialDraft,
    activeNodeId,
    activeWorkspace?.project,
    activeWorkspace?.cwd,
    activeWorkspace?.worktreePath,
    viewportHint?.workspace,
    clearImageAttachments,
    setImageError,
  ])

  // Keep selectedCwd aligned when user switches node in dispatch mode.
  useEffect(() => {
    if (workspaceOptions.length === 0) return
    if (!workspaceOptions.some((opt) => opt.cwd === selectedCwd)) {
      setSelectedCwd(workspaceOptions[0]?.cwd ?? '')
    }
  }, [workspaceOptions, selectedCwd])

  // Reset isolated checkout toggle when switching to a workspace without isolation capability.
  useEffect(() => {
    if (createWorktree && !effectiveWorkspace?.supportsIsolatedCheckout) {
      setCreateWorktree(false)
    }
  }, [createWorktree, effectiveWorkspace?.supportsIsolatedCheckout])

  // Optional non-blocking debounced slot suggestion (never overrides user-selected mode).
  useEffect(() => {
    if (!open || !fastDecisionEnabled || !bridge.suggestFastSlots) {
      setSlotSuggestion(null)
      return
    }
    const trimmed = text.trim()
    if (trimmed.length < 2 || !effectiveNodeId) {
      setSlotSuggestion(null)
      return
    }

    const requestSeq = ++suggestSeqRef.current
    const candidates: FastSlotsWorkspaceCandidateDto[] = workspaceOptions.map(
      (ws) => ({
        projectKey: ws.project,
        label: ws.label,
        cwd: ws.cwd,
        hostId: effectiveNodeId,
      }),
    )

    const timer = window.setTimeout(() => {
      void bridge
        .suggestFastSlots?.(effectiveNodeId, {
          text: trimmed,
          currentIntent: mode,
          currentProjectKey: selectedProjectKey,
          currentCwd: effectiveCwd || null,
          workspaces: candidates,
          availableRoles: WORK_DISPATCH_ROLE_IDS,
        })
        .then((res) => {
          if (suggestSeqRef.current !== requestSeq) return
          if (res?.ok && res.data?.enabled && res.data.suggestion) {
            setSlotSuggestion(res.data.suggestion)
          } else {
            setSlotSuggestion(null)
          }
        })
        .catch(() => {
          if (suggestSeqRef.current === requestSeq) {
            setSlotSuggestion(null)
          }
        })
    }, suggestDebounceMs)

    return () => {
      window.clearTimeout(timer)
    }
  }, [
    open,
    fastDecisionEnabled,
    bridge,
    text,
    effectiveNodeId,
    mode,
    selectedProjectKey,
    effectiveCwd,
    workspaceOptions,
    suggestDebounceMs,
  ])

  const handleCloseWithDraft = useCallback(() => {
    closedAtMsRef.current = nowMsRef.current()
    clearedBySubmitRef.current = false
    onClose()
    restorePriorFocus()
  }, [onClose, restorePriorFocus])

  useRegisterQuickSummon(open, handleCloseWithDraft)

  const registerCommands = kb?.registerCommands
  useEffect(() => {
    if (!registerCommands) return
    return registerCommands(
      createQuickSummonModeCommands({
        onSelectCapture: () => {
          switchToImageMode('capture')
        },
        onSelectDispatch: () => {
          switchToImageMode('dispatch')
        },
        onSelectAsk: () => {
          switchToImageMode('ask')
        },
      }),
    )
  }, [registerCommands, switchToImageMode])

  const nextRequestId = useCallback((): string => {
    if (createClientRequestId) return createClientRequestId()
    return `fc_${nowMsRef.current()}_${Math.random().toString(36).slice(2, 8)}`
  }, [createClientRequestId])

  const handleSubmit = useCallback(
    async (overrideMode?: QuickSummonMode) => {
      const targetMode = overrideMode ?? mode
      const trimmed = text.trim()
      if (!trimmed || submitting || imageBusy) return

      setInlineError(null)
      setImageError(null)

      if (targetMode === 'capture') {
        const clientRequestId = nextRequestId()
        const targetNodeId = effectiveNodeId || activeNodeId
        const projectKey = selectedProjectKey || null
        const captureImages = toPromptAttachments()
        const shortTitle =
          trimmed.length > 36 ? `${trimmed.slice(0, 36)}…` : trimmed

        undoController.registerPending(clientRequestId, {
          onOptimisticRemove: () => {
            onUndoCaptureOptimistic?.(clientRequestId)
          },
          onPerformRemoteUndo: async ({ workId, nodeId }) => {
            try {
              const ok = await performFastCaptureUndoAction(bridge, nodeId, workId)
              if (ok) {
                onCaptureUndone?.({ clientRequestId, nodeId, workId })
              } else {
                onCaptureUndoError?.({
                  clientRequestId,
                  nodeId,
                  workId,
                  error: '撤销记一笔失败，请稍后重试',
                })
              }
            } catch (err: unknown) {
              onCaptureUndoError?.({
                clientRequestId,
                nodeId,
                workId,
                error:
                  err instanceof Error
                    ? err.message
                    : '撤销记一笔失败，请稍后重试',
              })
            }
          },
        })

        onOptimisticCapture?.({
          clientRequestId,
          nodeId: targetNodeId,
          title: trimmed,
          projectKey,
        })

        onEmitUndoToast?.({
          id: clientRequestId,
          label:
            captureImages.length > 0
              ? `已记入「${shortTitle}」（含 ${captureImages.length} 张图）`
              : `已记入「${shortTitle}」`,
          actionLabel: '撤销',
          testId: 'capture-undo-toast',
          onUndo: () => {
            void undoController.requestUndo(clientRequestId)
          },
        })

        // Optimistic < 1 s close & focus restoration.
        clearedBySubmitRef.current = true
        resetModeOnNextOpenRef.current = true
        closedAtMsRef.current = null
        setText('')
        setSlotSuggestion(null)
        clearImageAttachments()
        onClose()
        restorePriorFocus()

        if (bridge.createWork && targetNodeId) {
          void bridge
            .createWork(targetNodeId, {
              title: trimmed,
              projectKey,
              intakeMode: 'fast_capture',
              skipDedup: true,
              clientRequestId,
            })
            .then(async (res) => {
              if (res?.ok && res.result?.work) {
                const createdWork = res.result.work
                const undone = await undoController.resolveCreated(
                  clientRequestId,
                  {
                    workId: createdWork.id,
                    nodeId: targetNodeId,
                  },
                )
                if (!undone) {
                  let failedImageCount = 0
                  if (captureImages.length > 0) {
                    if (!bridge.performWorkAction) {
                      failedImageCount = captureImages.length
                    } else {
                      for (let i = 0; i < captureImages.length; i += 1) {
                        const img = captureImages[i]!
                        try {
                          const attRes = await bridge.performWorkAction(
                            targetNodeId,
                            {
                              workId: createdWork.id,
                              action: 'add_artifact',
                              artifact: {
                                kind: 'media',
                                title: img.name || `附件图片 ${i + 1}`,
                                content: img.data,
                                encoding: 'base64',
                                mimeType: img.mediaType,
                                stage: 'shaping',
                                l1Summary: `随手记图片附件 (${img.mediaType})`,
                              },
                            },
                          )
                          if (!attRes?.ok) {
                            failedImageCount += 1
                          }
                        } catch {
                          failedImageCount += 1
                        }
                      }
                    }
                  }
                  onCaptured?.({
                    clientRequestId,
                    nodeId: targetNodeId,
                    work: createdWork,
                  })
                  if (failedImageCount > 0) {
                    onCaptureError?.({
                      clientRequestId,
                      nodeId: targetNodeId,
                      error: `事项已创建，但 ${failedImageCount} 张图片附件保存失败`,
                    })
                  }
                }
              } else {
                undoController.rejectPending(clientRequestId)
                onCaptureError?.({
                  clientRequestId,
                  nodeId: targetNodeId,
                  error: res?.error ?? '记一笔保存失败',
                })
              }
            })
            .catch((err: unknown) => {
              undoController.rejectPending(clientRequestId)
              onCaptureError?.({
                clientRequestId,
                nodeId: targetNodeId,
                error: err instanceof Error ? err.message : '记一笔保存失败',
              })
            })
        }
        return
      }

      if (targetMode === 'dispatch') {
        if (overrideMode === 'dispatch' && mode !== 'dispatch') {
          setMode('dispatch')
        }
        if (isSelectedNodeOffline) {
          setInlineError('当前目标节点离线，无法派发后台任务。请切换在线节点或转为记一笔待整理。')
          return
        }
        if (!effectiveCwd) {
          setInlineError('请先选择一个目标工作区或 Worktree 目录。')
          return
        }
        if (!bridge.dispatchWork) {
          setInlineError('当前节点暂不支持派发后台任务。')
          return
        }
        setSubmitting(true)
        try {
          const clientRequestId = nextRequestId()
          const promptAttachments = toPromptAttachments()
          const useIsolated = Boolean(
            createWorktree && effectiveWorkspace?.supportsIsolatedCheckout,
          )
          const res = await bridge.dispatchWork(effectiveNodeId, {
            title: trimmed.length > 72 ? trimmed.slice(0, 72) : trimmed,
            prompt: trimmed,
            projectKey: effectiveWorkspace?.project ?? selectedProjectKey ?? null,
            cwd: effectiveCwd,
            roleId: selectedRoleId,
            isolation: useIsolated ? 'isolated' : 'in_place',
            ...(planFirst ? { planFirst: true } : {}),
            ...(promptAttachments.length > 0
              ? { attachments: promptAttachments }
              : {}),
            ...(useIsolated && effectiveWorkspace?.isGitRepo
              ? { createWorktree: true }
              : {}),
            clientRequestId,
          })
          if (!res?.ok || !res.data) {
            setInlineError(res?.error ?? '派发后台任务失败，请稍后重试。')
            return
          }
          clearedBySubmitRef.current = true
          resetModeOnNextOpenRef.current = true
          closedAtMsRef.current = null
          setText('')
          setSlotSuggestion(null)
          clearImageAttachments()
          onDispatched?.({ nodeId: effectiveNodeId, response: res.data })
          onClose()
          restorePriorFocus()
        } catch (err: unknown) {
          setInlineError(
            err instanceof Error ? err.message : '派发后台任务失败，请稍后重试。',
          )
        } finally {
          setSubmitting(false)
        }
        return
      }

      // targetMode === 'ask'
      const askAttachments = toPromptAttachments()
      const askPayload: QuickSummonAskPayload = {
        nodeId: effectiveNodeId || activeNodeId,
        question: trimmed,
        viewportHint: includeViewport ? (viewportHint ?? null) : null,
        includeViewport,
        ...(askAttachments.length > 0 ? { attachments: askAttachments } : {}),
      }
      clearedBySubmitRef.current = true
      resetModeOnNextOpenRef.current = true
      closedAtMsRef.current = null
      setText('')
      setSlotSuggestion(null)
      clearImageAttachments()
      onClose({ skipRestoreFocus: true })
      if (onSubmitAsk) {
        onSubmitAsk(askPayload)
      } else if (bridge.askSidecar && askPayload.nodeId) {
        void bridge.askSidecar(askPayload.nodeId, {
          question: askPayload.question,
          viewportHint: askPayload.viewportHint,
          includeViewport: askPayload.includeViewport,
          ...(askPayload.attachments
            ? { attachments: askPayload.attachments }
            : {}),
        })
      }
    },
    [
      mode,
      text,
      submitting,
      imageBusy,
      imageAttachments.length,
      toPromptAttachments,
      clearImageAttachments,
      setImageError,
      nextRequestId,
      effectiveNodeId,
      activeNodeId,
      selectedProjectKey,
      undoController,
      onUndoCaptureOptimistic,
      bridge,
      onOptimisticCapture,
      onEmitUndoToast,
      onClose,
      restorePriorFocus,
      onCaptured,
      onCaptureUndone,
      onCaptureUndoError,
      onCaptureError,
      isSelectedNodeOffline,
      effectiveCwd,
      effectiveWorkspace?.project,
      effectiveWorkspace?.isGitRepo,
      effectiveWorkspace?.supportsIsolatedCheckout,
      selectedRoleId,
      createWorktree,
      planFirst,
      onDispatched,
      includeViewport,
      viewportHint,
      onSubmitAsk,
    ],
  )

  const handleInputChange = useCallback((nextRaw: string) => {
    setInlineError(null)
    setImageError(null)
    const parsed = parseLeadingQuickSummonPrefix(nextRaw)
    if (parsed) {
      setMode(parsed.mode)
      setText(parsed.text)
      return
    }
    setText(nextRaw)
  }, [setImageError])

  const handleContainerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return

      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        handleCloseWithDraft()
        return
      }

      const hasMod = resolvedIsMac
        ? e.metaKey && !e.ctrlKey
        : e.ctrlKey && !e.metaKey

      if (hasMod && !e.shiftKey && !e.altKey) {
        if (e.key === '1') {
          e.preventDefault()
          switchToImageMode('capture')
          return
        }
        if (e.key === '2') {
          e.preventDefault()
          switchToImageMode('dispatch')
          return
        }
        if (e.key === '3') {
          e.preventDefault()
          switchToImageMode('ask')
          return
        }
      }

      if (hasMod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
        e.preventDefault()
        toggleIncludeViewport()
      }
    },
    [handleCloseWithDraft, resolvedIsMac, toggleIncludeViewport, switchToImageMode],
  )

  const handleTabKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault()
        const delta = e.key === 'ArrowRight' ? 1 : -1
        const nextIndex =
          (currentIndex + delta + QUICK_SUMMON_MODES.length) %
          QUICK_SUMMON_MODES.length
        const nextMode = QUICK_SUMMON_MODES[nextIndex]!
        switchToImageMode(nextMode)
        tabRefs.current[nextMode]?.focus({ preventScroll: true })
      }
    },
    [switchToImageMode],
  )

  const handleInputKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return
      if (e.key !== 'Enter') return

      const hasMod = resolvedIsMac
        ? e.metaKey && !e.ctrlKey
        : e.ctrlKey && !e.metaKey

      if (hasMod && !e.altKey) {
        e.preventDefault()
        void handleSubmit('dispatch')
        return
      }
      if (e.altKey && !hasMod) {
        e.preventDefault()
        void handleSubmit('ask')
        return
      }
      if (!e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        void handleSubmit()
      }
    },
    [resolvedIsMac, handleSubmit],
  )

  const handleContainerPaste = useCallback(
    (e: ReactClipboardEvent<HTMLDivElement>) => {
      if (submitting) return
      const files = extractImageFilesFromClipboard(e.clipboardData)
      if (files.length === 0) return
      e.preventDefault()
      void addImageFiles(files)
    },
    [addImageFiles, submitting],
  )

  const handleImageDragEnter = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (submitting) return
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
      imageDragDepthRef.current += 1
      setIsImageDragOver(true)
    },
    [submitting],
  )

  const handleImageDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (submitting) return
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!isImageDragOver) setIsImageDragOver(true)
    },
    [isImageDragOver, submitting],
  )

  const handleImageDragLeave = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (submitting) return
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
      imageDragDepthRef.current = Math.max(0, imageDragDepthRef.current - 1)
      if (imageDragDepthRef.current === 0) setIsImageDragOver(false)
    },
    [submitting],
  )

  const handleImageDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (submitting) return
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
      imageDragDepthRef.current = 0
      setIsImageDragOver(false)
      const files = extractImageFilesFromDataTransfer(e.dataTransfer)
      if (files.length > 0) {
        void addImageFiles(files)
      } else {
        setImageError('仅支持图片（PNG / JPEG / WebP / GIF）')
      }
    },
    [addImageFiles, setImageError, submitting],
  )

  const handleSwitchToOnlineNode = useCallback(() => {
    if (!firstOnlineHost) return
    setSelectedNodeId(firstOnlineHost.id)
    setInlineError(null)
    const nextWs = buildWorkspacesForHost(
      firstOnlineHost,
      activeWorkspace,
      worktreesByRepo,
    )
    setSelectedCwd(nextWs[0]?.cwd ?? '')
  }, [firstOnlineHost, activeWorkspace, worktreesByRepo])

  const handleFallbackToCapture = useCallback(() => {
    setMode('capture')
    setInlineError(null)
    inputRef.current?.focus({ preventScroll: true })
  }, [])

  const suggestedWorkspaceMatch = useMemo(() => {
    if (!slotSuggestion) return null
    const suggestedProject = slotSuggestion.projectKey?.trim() || null
    const suggestedCwd = slotSuggestion.workspaceCwd?.trim() || null
    if (!suggestedProject && !suggestedCwd) return null

    if (mode === 'capture') {
      if (!suggestedProject || suggestedProject === selectedProjectKey) {
        return null
      }
      return {
        label: suggestedProject,
        apply: () => {
          setSelectedProjectKey(suggestedProject)
          setSlotSuggestion(null)
        },
      }
    }

    if (mode === 'dispatch') {
      const matchedOpt = workspaceOptions.find(
        (opt) =>
          (suggestedCwd && opt.cwd === suggestedCwd) ||
          (suggestedProject && opt.project === suggestedProject),
      )
      if (!matchedOpt || matchedOpt.cwd === effectiveCwd) return null
      return {
        label: matchedOpt.label,
        apply: () => {
          setSelectedCwd(matchedOpt.cwd)
          setSlotSuggestion(null)
        },
      }
    }

    return null
  }, [
    slotSuggestion,
    mode,
    selectedProjectKey,
    workspaceOptions,
    effectiveCwd,
  ])

  if (!open) return null

  const activeMeta = MODE_META[mode]
  const dispatchBlocked = mode === 'dispatch' && isSelectedNodeOffline
  const submitDisabled =
    submitting ||
    imageBusy ||
    text.trim().length === 0 ||
    dispatchBlocked ||
    (mode === 'dispatch' && !effectiveCwd)

  const dispatchShortcutLabel = formatBinding('mod+enter', resolvedIsMac)
  const askShortcutLabel = formatBinding('alt+enter', resolvedIsMac)
  const viewportShortcutLabel = formatBinding('mod+shift+c', resolvedIsMac)

  return (
    <div
      className={`quick-summon-bar${isImageDragOver ? ' is-image-drag-over' : ''}`}
      role="region"
      aria-label="随手唤起"
      data-focus-region="quick-summon"
      data-testid="quick-summon-bar"
      data-mode={mode}
      onKeyDown={handleContainerKeyDown}
      onPaste={handleContainerPaste}
      onDragEnter={handleImageDragEnter}
      onDragOver={handleImageDragOver}
      onDragLeave={handleImageDragLeave}
      onDrop={handleImageDrop}
    >
      {isImageDragOver && (
        <div
          className="qs-image-drop-overlay"
          data-testid="quick-summon-image-drop-overlay"
          aria-hidden="true"
        >
          释放以添加图片
        </div>
      )}
      <div className="qs-header">
        <div
          className="qs-mode-tablist"
          role="tablist"
          aria-label="随手唤起模式"
          data-testid="quick-summon-tablist"
        >
          {QUICK_SUMMON_MODES.map((m, idx) => {
            const meta = MODE_META[m]
            const active = mode === m
            return (
              <button
                key={m}
                ref={(el) => {
                  tabRefs.current[m] = el
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className={`qs-mode-tab${active ? ' is-active' : ''}`}
                data-testid={`quick-summon-tab-${m}`}
                onClick={() => {
                  switchToImageMode(m)
                }}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                {m === 'capture' ? (
                  <BookmarkPlus size={12} aria-hidden="true" />
                ) : m === 'dispatch' ? (
                  <Zap size={12} aria-hidden="true" />
                ) : (
                  <MessageSquare size={12} aria-hidden="true" />
                )}
                <span>{meta.label}</span>
                <kbd className="qs-kbd mono">
                  {formatBinding(`mod+${meta.shortcutIndex}`, resolvedIsMac)}
                </kbd>
              </button>
            )
          })}
        </div>

        <button
          type="button"
          className="icon-btn icon-btn-sm qs-close-btn"
          aria-label="关闭随手唤起"
          data-testid="quick-summon-close-btn"
          onClick={handleCloseWithDraft}
        >
          <X size={13} />
        </button>
      </div>

      <div className="qs-input-row">
        <Sparkles size={14} className="qs-input-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          className="qs-input"
          data-testid="quick-summon-input"
          value={text}
          placeholder={activeMeta.placeholder}
          aria-label={activeMeta.label}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={handleInputKeyDown}
        />
        <InputImageAttachButton
          onFiles={(files) => void addImageFiles(files)}
          disabled={submitting || imageBusy}
          testId="quick-summon-attach-image-btn"
          className="icon-btn icon-btn-sm qs-attach-btn"
        />
        <button
          type="button"
          className="qs-submit-btn"
          data-testid="quick-summon-submit-btn"
          disabled={submitDisabled}
          onClick={() => void handleSubmit()}
        >
          <Send size={12} aria-hidden="true" />
          <span>{submitting ? '提交中…' : activeMeta.submitLabel}</span>
        </button>
      </div>

      <InputImageAttachmentTray
        attachments={imageAttachments}
        {...(submitting ? {} : { onRemove: removeImageAttachment })}
        testId="quick-summon-image-tray"
      />

      <div className="qs-context-bar" data-testid="quick-summon-context-bar">
        {mode === 'capture' && (
          <div className="qs-pill-group">
            <label
              className={`qs-pill qs-select-pill${
                suggestedWorkspaceMatch ? ' is-suggested' : ''
              }`}
              data-testid="quick-summon-project-pill"
            >
              <Folder size={12} aria-hidden="true" />
              <span className="qs-pill-prefix">项目</span>
              <select
                className="qs-select"
                aria-label="选择归属项目"
                data-testid="quick-summon-project-select"
                value={selectedProjectKey ?? ''}
                onChange={(e) => {
                  setSelectedProjectKey(e.target.value || null)
                  setSlotSuggestion(null)
                }}
              >
                <option value="">未绑定项目</option>
                {projectOptions.map((proj) => (
                  <option key={proj} value={proj}>
                    {proj}
                  </option>
                ))}
              </select>
            </label>

            {suggestedWorkspaceMatch && (
              <button
                type="button"
                className="qs-suggestion-chip"
                data-testid="quick-summon-slot-suggestion"
                onClick={suggestedWorkspaceMatch.apply}
              >
                <Sparkles size={11} aria-hidden="true" />
                <span>建议归入：{suggestedWorkspaceMatch.label}</span>
              </button>
            )}
          </div>
        )}

        {mode === 'dispatch' && (
          <div className="qs-pill-group">
            <label
              className={`qs-pill qs-select-pill${
                isSelectedNodeOffline ? ' is-offline' : ''
              }`}
              data-testid="quick-summon-node-pill"
            >
              <Server size={12} aria-hidden="true" />
              <span className="qs-pill-prefix">节点</span>
              <select
                className="qs-select"
                aria-label="选择目标节点"
                data-testid="quick-summon-node-select"
                value={effectiveNodeId}
                onChange={(e) => {
                  setSelectedNodeId(e.target.value)
                  setInlineError(null)
                }}
              >
                {hosts.map((host) => (
                  <option key={host.id} value={host.id}>
                    {host.name}（{isHostStatusText(host)}）
                  </option>
                ))}
              </select>
            </label>

            <label
              className={`qs-pill qs-select-pill${
                suggestedWorkspaceMatch ? ' is-suggested' : ''
              }`}
              data-testid="quick-summon-workspace-pill"
            >
              <Folder size={12} aria-hidden="true" />
              <span className="qs-pill-prefix">工作区</span>
              <select
                className="qs-select"
                aria-label="选择工作区或 Worktree"
                data-testid="quick-summon-workspace-select"
                value={effectiveCwd}
                disabled={workspaceOptions.length === 0}
                onChange={(e) => {
                  setSelectedCwd(e.target.value)
                  setSlotSuggestion(null)
                }}
              >
                {workspaceOptions.length === 0 ? (
                  <option value="">无可用工作区</option>
                ) : (
                  workspaceOptions.map((opt) => (
                    <option key={opt.key} value={opt.cwd}>
                      {opt.label}
                    </option>
                  ))
                )}
              </select>
            </label>

            <label
              className="qs-pill qs-select-pill"
              data-testid="quick-summon-role-pill"
            >
              <UserCog size={12} aria-hidden="true" />
              <span className="qs-pill-prefix">角色</span>
              <select
                className="qs-select"
                aria-label="选择执行角色"
                data-testid="quick-summon-role-select"
                value={selectedRoleId}
                onChange={(e) =>
                  setSelectedRoleId(e.target.value as WorkDispatchRoleId)
                }
              >
                {WORK_DISPATCH_ROLE_IDS.map((roleId) => (
                  <option key={roleId} value={roleId}>
                    {DISPATCH_ROLE_LABELS[roleId]}
                  </option>
                ))}
              </select>
            </label>

            {effectiveWorkspace?.supportsIsolatedCheckout && (
              <button
                type="button"
                className={`qs-pill qs-toggle-pill${
                  createWorktree ? ' is-active' : ''
                }`}
                data-testid="quick-summon-worktree-toggle"
                aria-pressed={createWorktree}
                onClick={() => setCreateWorktree((v) => !v)}
              >
                <GitBranch size={11} aria-hidden="true" />
                <span>
                  {effectiveWorkspace.isGitRepo ? '新建隔离分支' : '隔离执行副本'}
                </span>
              </button>
            )}

            <button
              type="button"
              className={`qs-pill qs-toggle-pill${
                planFirst ? ' is-active' : ''
              }`}
              data-testid="quick-summon-plan-first-toggle"
              aria-pressed={planFirst}
              onClick={() => setPlanFirst((v) => !v)}
            >
              <Sparkles size={11} aria-hidden="true" />
              <span>先立项出方案</span>
            </button>

            {suggestedWorkspaceMatch && (
              <button
                type="button"
                className="qs-suggestion-chip"
                data-testid="quick-summon-slot-suggestion"
                onClick={suggestedWorkspaceMatch.apply}
              >
                <Sparkles size={11} aria-hidden="true" />
                <span>建议：{suggestedWorkspaceMatch.label}</span>
              </button>
            )}
          </div>
        )}

        {mode === 'ask' && (
          <div className="qs-pill-group">
            {viewportSummary ? (
              <button
                type="button"
                className={`qs-pill qs-viewport-pill${
                  includeViewport ? ' is-active' : ' is-muted'
                }`}
                data-testid="quick-summon-viewport-pill"
                aria-pressed={includeViewport}
                onClick={toggleIncludeViewport}
                title={`切换附带当前视野（${viewportShortcutLabel}）`}
              >
                {includeViewport ? (
                  <Eye size={12} aria-hidden="true" />
                ) : (
                  <EyeOff size={12} aria-hidden="true" />
                )}
                <span>
                  {includeViewport
                    ? `当前视野：${viewportSummary}`
                    : `未附视野：${viewportSummary}`}
                </span>
                {includeViewport && (
                  <span className="qs-viewport-dismiss" aria-hidden="true">
                    ×
                  </span>
                )}
              </button>
            ) : (
              <span
                className="qs-pill qs-muted-pill"
                data-testid="quick-summon-viewport-empty"
              >
                <EyeOff size={12} aria-hidden="true" />
                <span>无当前视野上下文</span>
              </span>
            )}
            <span className="qs-hint-inline">
              <kbd className="qs-kbd mono">{viewportShortcutLabel}</kbd> 切换视野
            </span>
          </div>
        )}
      </div>

      {dispatchBlocked && (
        <div
          className="qs-offline-guard"
          role="alert"
          data-testid="quick-summon-offline-guard"
        >
          <AlertTriangle size={13} className="qs-offline-icon" aria-hidden="true" />
          <span className="qs-offline-text">
            节点「{selectedHost?.name ?? '当前节点'}」处于离线状态，已禁用派发后台任务。
          </span>
          <div className="qs-offline-actions">
            <button
              type="button"
              className="qs-inline-action"
              data-testid="quick-summon-switch-online-node"
              disabled={!firstOnlineHost}
              onClick={handleSwitchToOnlineNode}
            >
              {firstOnlineHost
                ? `切换在线节点（${firstOnlineHost.name}）`
                : '暂无在线节点'}
            </button>
            <button
              type="button"
              className="qs-inline-action is-secondary"
              data-testid="quick-summon-fallback-capture"
              onClick={handleFallbackToCapture}
            >
              转为记一笔待整理
            </button>
          </div>
        </div>
      )}

      {inlineError && !dispatchBlocked && (
        <div
          className="qs-inline-error"
          role="alert"
          data-testid="quick-summon-error"
        >
          <AlertTriangle size={12} aria-hidden="true" />
          <span>{inlineError}</span>
        </div>
      )}

      {imageError && (
        <div
          className="qs-inline-error"
          role="alert"
          data-testid="quick-summon-image-error"
        >
          <AlertTriangle size={12} aria-hidden="true" />
          <span>{imageError}</span>
        </div>
      )}

      <div className="qs-footer">
        <span className="qs-footer-hint">
          <kbd className="qs-kbd mono">Enter</kbd> 提交
          <span className="qs-footer-sep">·</span>
          <kbd className="qs-kbd mono">{dispatchShortcutLabel}</kbd> 派后台
          <span className="qs-footer-sep">·</span>
          <kbd className="qs-kbd mono">{askShortcutLabel}</kbd> 随便问
          <span className="qs-footer-sep">·</span>
          <kbd className="qs-kbd mono">Tab</kbd> 切换槽位
          <span className="qs-footer-sep">·</span>
          <kbd className="qs-kbd mono">Esc</kbd> 收起
        </span>
      </div>
    </div>
  )
}
