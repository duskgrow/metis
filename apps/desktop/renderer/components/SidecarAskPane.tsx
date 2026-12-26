import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  Eye,
  EyeOff,
  History,
  MessageSquare,
  Plus,
  Send,
  Settings,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import type {
  RendererBridge,
  SidecarEventDto,
  SidecarMessageDto,
  SidecarPromoteResponse,
  SidecarThreadDto,
  SidecarViewportHintDto,
} from '../bridge/types'
import type { MetisPromptImageAttachment } from '@metis/protocol/runtime'
import { MarkdownBody } from './MarkdownBody'
import { formatViewportSummary } from './QuickSummonBar'
import {
  InputImageAttachButton,
  InputImageAttachmentTray,
  MessageImageAttachments,
  extractImageFilesFromClipboard,
  extractImageFilesFromDataTransfer,
  useInputImageAttachments,
} from './InputImageAttachments'
import {
  useOptionalKeyboard,
  useRegisterOverlay,
  useRegisterSidecarClose,
} from '../keyboard/context'

export type SidecarDockPosition = 'bottom' | 'right' | 'floating'

export interface SidecarPendingAsk {
  readonly id: string
  readonly question: string
  readonly attachments?: readonly MetisPromptImageAttachment[]
  readonly threadId?: string
  readonly viewportHint?: SidecarViewportHintDto | null
  readonly includeViewport?: boolean
}

export interface SidecarAskPaneProps {
  readonly open: boolean
  readonly visible?: boolean
  readonly nodeId: string
  readonly bridge: RendererBridge
  readonly dockPosition?: SidecarDockPosition
  readonly userHeightPx?: number
  readonly onChangeUserHeightPx?: (nextHeightPx: number) => void
  readonly viewportHint?: SidecarViewportHintDto | null
  readonly includeViewport?: boolean
  readonly onToggleIncludeViewport?: () => void
  readonly pendingAsk?: SidecarPendingAsk | null
  readonly onPendingAskConsumed?: (id: string) => void
  readonly onClose: () => void
  readonly onOpenModelSettings?: () => void
  readonly onPromoted?: (result: SidecarPromoteResponse, nodeId: string) => void
  readonly onOpenWorkItem?: (workId: string, nodeId: string) => void
  /** Injectable polling interval in ms (default 120 ms). */
  readonly pollIntervalMs?: number
  /** Injectable long-poll waitMs passed to getSidecarEvents (default 2500 ms). */
  readonly eventsWaitMs?: number
}

interface ActiveTurnState {
  readonly threadId: string
  readonly turnId: string
  readonly assistantMessageId: string
}

const MAX_SCRATCH_THREADS = 30
const DEFAULT_USER_HEIGHT_PX = 240
const MIN_USER_HEIGHT_PX = 180
const MAX_USER_HEIGHT_PX = 320

export function isFastAskDisabledResult(res: {
  readonly ok: boolean
  readonly code?: string
  readonly error?: string
}): boolean {
  if (res.ok) return false
  if (res.code === 'FAST_ASK_DISABLED' || res.code === 'ERR_FAST_MODEL_DISABLED') {
    return true
  }
  return Boolean(res.error && /FAST_ASK_DISABLED/i.test(res.error))
}

function clampUserHeight(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_USER_HEIGHT_PX
  return Math.max(MIN_USER_HEIGHT_PX, Math.min(MAX_USER_HEIGHT_PX, Math.round(value)))
}

function upsertRollingThread(
  list: readonly SidecarThreadDto[],
  thread: SidecarThreadDto,
): SidecarThreadDto[] {
  const without = list.filter((item) => item.id !== thread.id)
  return [thread, ...without].slice(0, MAX_SCRATCH_THREADS)
}

function applySidecarEventToMessages(
  messages: readonly SidecarMessageDto[],
  event: SidecarEventDto,
  fallbackAssistantId: string,
): SidecarMessageDto[] {
  const targetId = event.messageId || fallbackAssistantId
  const idx = messages.findIndex((m) => m.id === targetId)

  if (event.kind === 'delta') {
    const chunk = event.delta ?? ''
    if (!chunk) return [...messages]
    if (idx < 0) {
      return [
        ...messages,
        {
          seq: messages.length + 1,
          id: targetId,
          threadId: event.threadId,
          role: 'assistant',
          contentMd: chunk,
          meta: { turnId: event.turnId, status: 'streaming' },
          createdAt: event.ts,
        },
      ]
    }
    const existing = messages[idx]!
    const next = [...messages]
    next[idx] = {
      ...existing,
      contentMd: `${existing.contentMd}${chunk}`,
      meta: { ...existing.meta, turnId: event.turnId, status: 'streaming' },
    }
    return next
  }

  if (event.kind === 'completed') {
    if (event.message) {
      if (idx < 0) return [...messages, event.message]
      const next = [...messages]
      next[idx] = event.message
      return next
    }
    if (idx < 0) {
      return [
        ...messages,
        {
          seq: messages.length + 1,
          id: targetId,
          threadId: event.threadId,
          role: 'assistant',
          contentMd: event.contentMd ?? '',
          meta: { turnId: event.turnId, status: 'completed' },
          createdAt: event.ts,
        },
      ]
    }
    const existing = messages[idx]!
    const next = [...messages]
    next[idx] = {
      ...existing,
      contentMd:
        event.contentMd !== undefined ? event.contentMd : existing.contentMd,
      meta: { ...existing.meta, turnId: event.turnId, status: 'completed' },
    }
    return next
  }

  if (event.kind === 'cancelled') {
    if (idx < 0) return [...messages]
    const existing = messages[idx]!
    const next = [...messages]
    next[idx] = {
      ...existing,
      contentMd:
        event.contentMd !== undefined ? event.contentMd : existing.contentMd,
      meta: { ...existing.meta, turnId: event.turnId, status: 'cancelled' },
    }
    return next
  }

  if (event.kind === 'error') {
    if (idx < 0) return [...messages]
    const existing = messages[idx]!
    const next = [...messages]
    next[idx] = {
      ...existing,
      meta: {
        ...existing.meta,
        turnId: event.turnId,
        status: 'error',
        ...(event.error ? { error: event.error } : {}),
      },
    }
    return next
  }

  return [...messages]
}

export function SidecarAskPane({
  open,
  visible,
  nodeId,
  bridge,
  dockPosition = 'bottom',
  userHeightPx = DEFAULT_USER_HEIGHT_PX,
  onChangeUserHeightPx,
  viewportHint,
  includeViewport: controlledIncludeViewport,
  onToggleIncludeViewport,
  pendingAsk,
  onPendingAskConsumed,
  onClose,
  onOpenModelSettings,
  onPromoted,
  onOpenWorkItem,
  pollIntervalMs = 120,
  eventsWaitMs = 2500,
}: SidecarAskPaneProps) {
  const kb = useOptionalKeyboard()
  const isVisible = open && (visible ?? true)

  const [threads, setThreads] = useState<SidecarThreadDto[]>([])
  const [threadsLoading, setThreadsLoading] = useState<boolean>(false)
  const [historyOpen, setHistoryOpen] = useState<boolean>(false)
  const [activeThread, setActiveThread] = useState<SidecarThreadDto | null>(null)
  const [messages, setMessages] = useState<SidecarMessageDto[]>([])
  const [activeTurn, setActiveTurn] = useState<ActiveTurnState | null>(null)
  const [draft, setDraft] = useState<string>('')
  const [internalIncludeViewport, setInternalIncludeViewport] =
    useState<boolean>(true)
  const [internalHeightPx, setInternalHeightPx] = useState<number>(() =>
    clampUserHeight(userHeightPx),
  )
  const [fastAskDisabled, setFastAskDisabled] = useState<boolean>(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState<boolean>(false)
  const [promoting, setPromoting] = useState<boolean>(false)
  const [promotedNotice, setPromotedNotice] = useState<{
    readonly workId: string
    readonly title: string
  } | null>(null)
  const {
    attachments: imageAttachments,
    error: imageError,
    busy: imageBusy,
    addFiles: addImageFiles,
    removeAttachment: removeImageAttachment,
    clearAttachments: clearImageAttachments,
    setError: setImageError,
    toPromptAttachments,
  } = useInputImageAttachments({ disabled: !open || activeTurn !== null })
  const [isImageDragOver, setIsImageDragOver] = useState<boolean>(false)
  const imageDragDepthRef = useRef<number>(0)

  const inputRef = useRef<HTMLInputElement | null>(null)
  const messagesEndRef = useRef<HTMLDivElement | null>(null)
  const lastConsumedAskIdRef = useRef<string | null>(null)
  const mountedRef = useRef<boolean>(true)
  const activeNodeIdRef = useRef<string>(nodeId)
  activeNodeIdRef.current = nodeId
  const prevNodeIdRef = useRef<string>(nodeId)
  const activeThreadNodeIdRef = useRef<string | null>(null)
  const threadsReqSeqRef = useRef<number>(0)
  const threadLoadSeqRef = useRef<number>(0)
  const askSeqRef = useRef<number>(0)
  const afterSeqByTurnRef = useRef<Map<string, number>>(new Map())
  const resizeCleanupRef = useRef<(() => void) | null>(null)

  useRegisterOverlay(isVisible && historyOpen)
  useRegisterSidecarClose(isVisible, onClose)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      resizeCleanupRef.current?.()
    }
  }, [])

  useEffect(() => {
    if (!isVisible && historyOpen) {
      setHistoryOpen(false)
    }
  }, [isVisible, historyOpen])

  // Reset node-scoped thread/stream state whenever active node changes.
  useEffect(() => {
    if (prevNodeIdRef.current === nodeId) return
    prevNodeIdRef.current = nodeId
    threadsReqSeqRef.current += 1
    threadLoadSeqRef.current += 1
    askSeqRef.current += 1
    activeThreadNodeIdRef.current = null
    afterSeqByTurnRef.current.clear()
    setThreads([])
    setThreadsLoading(false)
    setHistoryOpen(false)
    setActiveThread(null)
    setMessages([])
    setActiveTurn(null)
    setFastAskDisabled(false)
    setErrorMessage(null)
    setStatusNotice(null)
    setCancelling(false)
    setPromoting(false)
    setPromotedNotice(null)
    clearImageAttachments()
    setImageError(null)
    setIsImageDragOver(false)
    imageDragDepthRef.current = 0
  }, [clearImageAttachments, nodeId, setImageError])

  useEffect(() => {
    setInternalHeightPx(clampUserHeight(userHeightPx))
  }, [userHeightPx])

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

  const effectiveHeightPx = clampUserHeight(
    onChangeUserHeightPx ? userHeightPx : internalHeightPx,
  )

  const viewportSummary = useMemo(
    () => formatViewportSummary(viewportHint),
    [viewportHint],
  )

  const refreshThreads = useCallback(async () => {
    if (!nodeId || !bridge.listSidecarThreads) return
    const reqSeq = ++threadsReqSeqRef.current
    const targetNodeId = nodeId
    setThreadsLoading(true)
    try {
      const res = await bridge.listSidecarThreads(targetNodeId, {
        limit: MAX_SCRATCH_THREADS,
        includePromoted: false,
      })
      if (
        !mountedRef.current ||
        threadsReqSeqRef.current !== reqSeq ||
        activeNodeIdRef.current !== targetNodeId
      ) {
        return
      }
      if (res?.ok && res.data?.threads) {
        setThreads([...res.data.threads].slice(0, MAX_SCRATCH_THREADS))
      }
    } catch {
      // Ignore transient refresh failures; errors surface on direct actions.
    } finally {
      if (
        mountedRef.current &&
        threadsReqSeqRef.current === reqSeq &&
        activeNodeIdRef.current === targetNodeId
      ) {
        setThreadsLoading(false)
      }
    }
  }, [bridge, nodeId])

  useEffect(() => {
    if (!open || !nodeId) return
    void refreshThreads()
  }, [open, nodeId, refreshThreads])

  const loadThread = useCallback(
    async (threadId: string) => {
      if (!nodeId || !bridge.getSidecarThread) return
      const reqSeq = ++threadLoadSeqRef.current
      const targetNodeId = nodeId
      setErrorMessage(null)
      setStatusNotice(null)
      setPromotedNotice(null)
      setHistoryOpen(false)
      try {
        const res = await bridge.getSidecarThread(targetNodeId, { id: threadId })
        if (
          !mountedRef.current ||
          threadLoadSeqRef.current !== reqSeq ||
          activeNodeIdRef.current !== targetNodeId
        ) {
          return
        }
        if (!res?.ok || !res.data) {
          setErrorMessage(res?.error ?? '读取便签问答记录失败')
          return
        }
        activeThreadNodeIdRef.current = targetNodeId
        setActiveThread(res.data.thread)
        setMessages([...res.data.messages])
        if (res.data.activeTurnId) {
          const lastAssistant = [...res.data.messages]
            .reverse()
            .find((m) => m.role === 'assistant')
          setActiveTurn({
            threadId: res.data.thread.id,
            turnId: res.data.activeTurnId,
            assistantMessageId:
              lastAssistant?.id ?? `pending_${res.data.activeTurnId}`,
          })
        } else {
          setActiveTurn(null)
        }
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          threadLoadSeqRef.current !== reqSeq ||
          activeNodeIdRef.current !== targetNodeId
        ) {
          return
        }
        setErrorMessage(
          err instanceof Error ? err.message : '读取便签问答记录失败',
        )
      }
    },
    [bridge, nodeId],
  )

  const handleNewThread = useCallback(() => {
    threadLoadSeqRef.current += 1
    askSeqRef.current += 1
    activeThreadNodeIdRef.current = null
    setActiveThread(null)
    setMessages([])
    setActiveTurn(null)
    setErrorMessage(null)
    setStatusNotice(null)
    setPromotedNotice(null)
    setFastAskDisabled(false)
    setHistoryOpen(false)
    clearImageAttachments()
    setImageError(null)
    inputRef.current?.focus({ preventScroll: true })
  }, [clearImageAttachments, setImageError])

  const handleDeleteThread = useCallback(
    async (threadId: string, e?: ReactMouseEvent<HTMLButtonElement>) => {
      e?.stopPropagation()
      if (!nodeId || !bridge.deleteSidecarThread) return
      const targetNodeId = nodeId
      try {
        const res = await bridge.deleteSidecarThread(targetNodeId, { id: threadId })
        if (!mountedRef.current || activeNodeIdRef.current !== targetNodeId) {
          return
        }
        if (!res?.ok) {
          setErrorMessage(res?.error ?? '删除便签记录失败')
          return
        }
        setThreads((prev) => prev.filter((item) => item.id !== threadId))
        if (activeThread?.id === threadId) {
          threadLoadSeqRef.current += 1
          activeThreadNodeIdRef.current = null
          setActiveThread(null)
          setMessages([])
          setActiveTurn(null)
          setPromotedNotice(null)
        }
      } catch (err: unknown) {
        if (!mountedRef.current || activeNodeIdRef.current !== targetNodeId) {
          return
        }
        setErrorMessage(err instanceof Error ? err.message : '删除便签记录失败')
      }
    },
    [bridge, nodeId, activeThread?.id],
  )

  const submitQuestion = useCallback(
    async (
      rawQuestion: string,
      opts?: {
        readonly threadId?: string
        readonly forceNewThread?: boolean
        readonly viewportHint?: SidecarViewportHintDto | null
        readonly includeViewport?: boolean
        readonly attachments?: readonly MetisPromptImageAttachment[]
      },
    ) => {
      const question = rawQuestion.trim()
      if (!question || !nodeId) return
      if (!bridge.askSidecar) {
        setErrorMessage('当前节点暂不支持便签问答。')
        return
      }
      const requestAttachments =
        opts?.attachments !== undefined ? opts.attachments : toPromptAttachments()

      const targetNodeId = nodeId
      const reqSeq = ++askSeqRef.current
      threadLoadSeqRef.current += 1

      setFastAskDisabled(false)
      setErrorMessage(null)
      setImageError(null)
      setStatusNotice(null)
      setPromotedNotice(null)
      setCancelling(false)

      const useViewport =
        opts?.includeViewport !== undefined
          ? opts.includeViewport
          : includeViewport
      const resolvedViewport =
        opts?.viewportHint !== undefined ? opts.viewportHint : (viewportHint ?? null)

      const canReuseActiveThread =
        !opts?.forceNewThread &&
        Boolean(activeThread) &&
        !activeThread?.promotedWorkId &&
        activeThreadNodeIdRef.current === targetNodeId
      const resolvedThreadId = opts?.threadId
        ? opts.threadId
        : canReuseActiveThread
          ? activeThread!.id
          : undefined

      try {
        const res = await bridge.askSidecar(targetNodeId, {
          ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
          question,
          ...(requestAttachments.length > 0
            ? { attachments: requestAttachments }
            : {}),
          viewportHint: useViewport ? resolvedViewport : null,
          includeViewport: useViewport,
        })
        if (
          !mountedRef.current ||
          askSeqRef.current !== reqSeq ||
          activeNodeIdRef.current !== targetNodeId
        ) {
          return
        }
        if (!res?.ok || !res.data) {
          if (isFastAskDisabledResult(res ?? { ok: false })) {
            setFastAskDisabled(true)
            return
          }
          setErrorMessage(res?.error ?? '发起便签问答失败，请稍后重试。')
          return
        }

        const { thread, userMessage, turnId, assistantMessageId } = res.data
        activeThreadNodeIdRef.current = targetNodeId
        setDraft('')
        clearImageAttachments()
        setImageError(null)
        setActiveThread(thread)
        setThreads((prev) => upsertRollingThread(prev, thread))
        setMessages((prev) => {
          const base =
            resolvedThreadId && activeThread && activeThread.id === thread.id
              ? prev
              : []
          const withUser = base.some((m) => m.id === userMessage.id)
            ? base
            : [...base, userMessage]
          if (withUser.some((m) => m.id === assistantMessageId)) {
            return withUser
          }
          return [
            ...withUser,
            {
              seq: userMessage.seq + 1,
              id: assistantMessageId,
              threadId: thread.id,
              role: 'assistant',
              contentMd: '',
              meta: { turnId, status: 'streaming' },
              createdAt: thread.updatedAt,
            },
          ]
        })
        setActiveTurn({
          threadId: thread.id,
          turnId,
          assistantMessageId,
        })
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          askSeqRef.current !== reqSeq ||
          activeNodeIdRef.current !== targetNodeId
        ) {
          return
        }
        setErrorMessage(
          err instanceof Error ? err.message : '发起便签问答失败，请稍后重试。',
        )
      }
    },
    [
      bridge,
      nodeId,
      includeViewport,
      viewportHint,
      activeThread,
      toPromptAttachments,
      clearImageAttachments,
      setImageError,
    ],
  )

  // Auto-consume handoff asks from QuickSummonBar.
  useEffect(() => {
    if (!open || !pendingAsk) return
    if (lastConsumedAskIdRef.current === pendingAsk.id) return
    lastConsumedAskIdRef.current = pendingAsk.id
    onPendingAskConsumed?.(pendingAsk.id)
    void submitQuestion(pendingAsk.question, {
      threadId: pendingAsk.threadId,
      forceNewThread: !pendingAsk.threadId,
      viewportHint: pendingAsk.viewportHint,
      includeViewport: pendingAsk.includeViewport,
      attachments: pendingAsk.attachments ?? [],
    })
  }, [open, pendingAsk, onPendingAskConsumed, submitQuestion])

  // Stream / poll `bridge.getSidecarEvents` while a turn is active.
  useEffect(() => {
    if (!open || !nodeId || !activeTurn || !bridge.getSidecarEvents) return

    let stopped = false
    let timerId: number | null = null
    const targetNodeId = nodeId
    const { threadId, turnId, assistantMessageId } = activeTurn
    const turnKey = `${targetNodeId}::${threadId}::${turnId}`
    let afterSeq = afterSeqByTurnRef.current.get(turnKey) ?? 0

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        timerId = window.setTimeout(() => {
          timerId = null
          resolve()
        }, ms)
      })

    const pump = async () => {
      while (!stopped) {
        try {
          const res = await bridge.getSidecarEvents?.(targetNodeId, {
            threadId,
            turnId,
            afterSeq,
            waitMs: eventsWaitMs,
          })
          if (
            stopped ||
            !mountedRef.current ||
            activeNodeIdRef.current !== targetNodeId
          ) {
            return
          }

          if (!res?.ok || !res.data) {
            afterSeqByTurnRef.current.delete(turnKey)
            setErrorMessage(res?.error ?? '读取便签回复流失败')
            setActiveTurn(null)
            return
          }

          const { events, latestSeq, activeTurnId } = res.data
          let lastAppliedSeq = afterSeqByTurnRef.current.get(turnKey) ?? afterSeq
          let nextAfterSeq = lastAppliedSeq
          if (typeof latestSeq === 'number' && latestSeq > nextAfterSeq) {
            nextAfterSeq = latestSeq
          }

          let reachedTerminal = false
          if (events.length > 0) {
            for (const ev of events) {
              if (ev.seq > nextAfterSeq) nextAfterSeq = ev.seq
              if (ev.seq <= lastAppliedSeq) continue
              lastAppliedSeq = ev.seq
              if (ev.threadId !== threadId) continue
              if (ev.turnId && ev.turnId !== turnId) continue

              setMessages((prev) =>
                applySidecarEventToMessages(prev, ev, assistantMessageId),
              )

              if (ev.modelLabel) {
                setActiveThread((prev) =>
                  prev && prev.id === threadId
                    ? { ...prev, modelLabel: ev.modelLabel ?? prev.modelLabel }
                    : prev,
                )
              }

              if (ev.kind === 'completed') {
                reachedTerminal = true
                setStatusNotice(null)
              } else if (ev.kind === 'cancelled') {
                reachedTerminal = true
                setStatusNotice('已停止生成')
              } else if (ev.kind === 'error') {
                reachedTerminal = true
                setErrorMessage(ev.error || '生成回复时发生错误')
              }
            }
          }

          if (nextAfterSeq > afterSeq) {
            afterSeq = nextAfterSeq
            afterSeqByTurnRef.current.set(turnKey, afterSeq)
          }

          if (reachedTerminal) {
            afterSeqByTurnRef.current.delete(turnKey)
            setCancelling(false)
            setActiveTurn(null)
            return
          }

          // Graceful completion when backend/mock already finished the turn
          // with no remaining streamed events.
          if (
            events.length === 0 &&
            (activeTurnId === null || activeTurnId === undefined)
          ) {
            if (bridge.getSidecarThread) {
              const detail = await bridge.getSidecarThread(targetNodeId, {
                id: threadId,
              })
              if (
                !stopped &&
                mountedRef.current &&
                activeNodeIdRef.current === targetNodeId &&
                detail?.ok &&
                detail.data
              ) {
                activeThreadNodeIdRef.current = targetNodeId
                setActiveThread(detail.data.thread)
                setMessages([...detail.data.messages])
              }
            }
            if (
              !stopped &&
              mountedRef.current &&
              activeNodeIdRef.current === targetNodeId
            ) {
              afterSeqByTurnRef.current.delete(turnKey)
              setCancelling(false)
              setActiveTurn(null)
            }
            return
          }

          await sleep(pollIntervalMs)
        } catch (err: unknown) {
          if (
            stopped ||
            !mountedRef.current ||
            activeNodeIdRef.current !== targetNodeId
          ) {
            return
          }
          afterSeqByTurnRef.current.delete(turnKey)
          setErrorMessage(
            err instanceof Error ? err.message : '读取便签回复流失败',
          )
          setCancelling(false)
          setActiveTurn(null)
          return
        }
      }
    }

    void pump()

    return () => {
      stopped = true
      if (timerId !== null) {
        window.clearTimeout(timerId)
      }
    }
  }, [open, nodeId, activeTurn, bridge, pollIntervalMs, eventsWaitMs])

  const handleCancelTurn = useCallback(async () => {
    if (!activeTurn || !nodeId || !bridge.cancelSidecar || cancelling) return
    const targetNodeId = nodeId
    const turnKey = `${targetNodeId}::${activeTurn.threadId}::${activeTurn.turnId}`
    setCancelling(true)
    try {
      const res = await bridge.cancelSidecar(targetNodeId, {
        threadId: activeTurn.threadId,
        turnId: activeTurn.turnId,
      })
      if (!mountedRef.current || activeNodeIdRef.current !== targetNodeId) {
        return
      }
      if (!res?.ok) {
        setErrorMessage(res?.error ?? '停止生成失败')
        setCancelling(false)
        return
      }
      afterSeqByTurnRef.current.delete(turnKey)
      setStatusNotice('已停止生成')
      setActiveTurn(null)
      setCancelling(false)
    } catch (err: unknown) {
      if (!mountedRef.current || activeNodeIdRef.current !== targetNodeId) {
        return
      }
      setErrorMessage(err instanceof Error ? err.message : '停止生成失败')
      setCancelling(false)
    }
  }, [activeTurn, nodeId, bridge, cancelling])

  const handlePromote = useCallback(async () => {
    if (!activeThread || !nodeId || !bridge.promoteSidecar || promoting) return
    const targetNodeId = nodeId
    setPromoting(true)
    setErrorMessage(null)
    try {
      const res = await bridge.promoteSidecar(targetNodeId, {
        threadId: activeThread.id,
        title: activeThread.title,
        projectKey:
          activeThread.viewport?.workspace ?? viewportHint?.workspace ?? null,
      })
      if (!mountedRef.current || activeNodeIdRef.current !== targetNodeId) {
        return
      }
      if (!res?.ok || !res.data) {
        setErrorMessage(res?.error ?? '转为事项失败，请稍后重试。')
        return
      }
      activeThreadNodeIdRef.current = targetNodeId
      setActiveThread(res.data.thread)
      setThreads((prev) =>
        prev.filter((item) => item.id !== res.data!.thread.id),
      )
      setPromotedNotice({
        workId: res.data.work.id,
        title: res.data.work.title,
      })
      onPromoted?.(res.data, targetNodeId)
    } catch (err: unknown) {
      if (!mountedRef.current || activeNodeIdRef.current !== targetNodeId) {
        return
      }
      setErrorMessage(
        err instanceof Error ? err.message : '转为事项失败，请稍后重试。',
      )
    } finally {
      if (mountedRef.current && activeNodeIdRef.current === targetNodeId) {
        setPromoting(false)
      }
    }
  }, [activeThread, nodeId, bridge, promoting, viewportHint?.workspace, onPromoted])

  const handleResizePointerDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (dockPosition !== 'bottom') return
      e.preventDefault()
      resizeCleanupRef.current?.()
      const startY = e.clientY
      const startHeight = effectiveHeightPx

      const onMove = (moveEvent: MouseEvent) => {
        const delta = startY - moveEvent.clientY
        const next = clampUserHeight(startHeight + delta)
        if (onChangeUserHeightPx) {
          onChangeUserHeightPx(next)
        } else {
          setInternalHeightPx(next)
        }
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        if (resizeCleanupRef.current === onUp) {
          resizeCleanupRef.current = null
        }
      }
      resizeCleanupRef.current = onUp
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    [dockPosition, effectiveHeightPx, onChangeUserHeightPx],
  )

  const handlePaneKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        if (historyOpen) {
          e.preventDefault()
          e.stopPropagation()
          setHistoryOpen(false)
          return
        }
        // Delegate all other Esc presses to KeyboardProvider so Layers 3–5
        // (QuickSummonBar, active chord, nodePeek) strictly preempt Layer 6.
        if (kb) return
        const activeEl =
          typeof document !== 'undefined' ? document.activeElement : null
        if (activeEl && activeEl === inputRef.current) {
          e.preventDefault()
          e.stopPropagation()
          inputRef.current.blur()
          return
        }
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    },
    [historyOpen, kb, onClose],
  )

  const handleComposerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return
      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        e.preventDefault()
        if (imageBusy) return
        void submitQuestion(draft)
      }
    },
    [draft, imageBusy, submitQuestion],
  )

  const handleImagePaste = useCallback(
    (e: ReactClipboardEvent<HTMLElement>) => {
      if (activeTurn !== null) return
      const files = extractImageFilesFromClipboard(e.clipboardData)
      if (files.length === 0) return
      e.preventDefault()
      void addImageFiles(files)
    },
    [activeTurn, addImageFiles],
  )

  const handleImageDragEnter = useCallback(
    (e: ReactDragEvent<HTMLElement>) => {
      if (activeTurn !== null) return
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
      imageDragDepthRef.current += 1
      setIsImageDragOver(true)
    },
    [activeTurn],
  )

  const handleImageDragOver = useCallback(
    (e: ReactDragEvent<HTMLElement>) => {
      if (activeTurn !== null) return
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!isImageDragOver) setIsImageDragOver(true)
    },
    [activeTurn, isImageDragOver],
  )

  const handleImageDragLeave = useCallback(
    (e: ReactDragEvent<HTMLElement>) => {
      if (activeTurn !== null) return
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
      imageDragDepthRef.current = Math.max(0, imageDragDepthRef.current - 1)
      if (imageDragDepthRef.current === 0) setIsImageDragOver(false)
    },
    [activeTurn],
  )

  const handleImageDrop = useCallback(
    (e: ReactDragEvent<HTMLElement>) => {
      if (activeTurn !== null) return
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
    [activeTurn, addImageFiles, setImageError],
  )

  if (!open) return null

  const isStreaming = activeTurn !== null
  const displayedError = errorMessage ?? imageError
  const canPromote =
    Boolean(activeThread) &&
    messages.length > 0 &&
    !activeThread?.promotedWorkId &&
    !promoting

  const paneStyle: CSSProperties | undefined =
    dockPosition === 'bottom'
      ? ({
          '--sidecar-user-height': `${effectiveHeightPx}px`,
        } as CSSProperties)
      : undefined

  return (
    <section
      className="sidecar-ask-pane"
      aria-label="便签问答"
      tabIndex={-1}
      data-focus-region="sidecar-ask"
      data-testid="sidecar-ask-pane"
      data-dock-position={dockPosition}
      data-streaming={isStreaming ? 'true' : 'false'}
      style={paneStyle}
      onKeyDown={handlePaneKeyDown}
      onPaste={handleImagePaste}
      onDragEnter={handleImageDragEnter}
      onDragOver={handleImageDragOver}
      onDragLeave={handleImageDragLeave}
      onDrop={handleImageDrop}
    >
      {dockPosition === 'bottom' && (
        <div
          className="sidecar-resize-handle"
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整便签问答高度"
          onMouseDown={handleResizePointerDown}
        />
      )}

      <header className="sidecar-header">
        <div className="sidecar-header-left">
          <MessageSquare
            size={13}
            className="sidecar-header-icon"
            aria-hidden="true"
          />
          <span className="sidecar-title">便签问答</span>
          <button
            type="button"
            className={`sidecar-history-btn${historyOpen ? ' is-open' : ''}`}
            data-testid="sidecar-history-toggle"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((v) => !v)}
          >
            <History size={12} aria-hidden="true" />
            <span className="sidecar-history-label">
              {activeThread ? activeThread.title : '历史便签'}
            </span>
            {threads.length > 0 && (
              <span className="sidecar-history-count mono">{threads.length}</span>
            )}
            <ChevronDown size={11} aria-hidden="true" />
          </button>
          {activeThread?.modelLabel && (
            <span className="sidecar-model-tag mono">
              {activeThread.modelLabel}
            </span>
          )}
        </div>

        <div className="sidecar-header-actions">
          <button
            type="button"
            className="sidecar-action-btn"
            data-testid="sidecar-new-thread-btn"
            onClick={handleNewThread}
          >
            <Plus size={12} aria-hidden="true" />
            <span>新提问</span>
          </button>

          {isStreaming && (
            <button
              type="button"
              className="sidecar-action-btn is-danger"
              data-testid="sidecar-cancel-btn"
              disabled={cancelling}
              onClick={() => void handleCancelTurn()}
            >
              <Square size={11} aria-hidden="true" />
              <span>{cancelling ? '停止中…' : '停止'}</span>
            </button>
          )}

          {activeThread && !activeThread.promotedWorkId && (
            <button
              type="button"
              className="sidecar-action-btn is-accent"
              data-testid="sidecar-promote-btn"
              disabled={!canPromote}
              onClick={() => void handlePromote()}
            >
              <ArrowUpRight size={12} aria-hidden="true" />
              <span>{promoting ? '转换中…' : '转为事项'}</span>
            </button>
          )}

          {activeThread?.promotedWorkId && (
            <button
              type="button"
              className="sidecar-action-btn is-promoted"
              data-testid="sidecar-promoted-badge"
              onClick={() => {
                if (activeThread.promotedWorkId) {
                  onOpenWorkItem?.(activeThread.promotedWorkId, nodeId)
                }
              }}
            >
              <Check size={12} aria-hidden="true" />
              <span>已转为事项</span>
            </button>
          )}

          <button
            type="button"
            className="icon-btn icon-btn-sm"
            aria-label="关闭便签问答"
            data-testid="sidecar-close-btn"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>
      </header>

      {historyOpen && (
        <div
          className="sidecar-history-drawer"
          data-testid="sidecar-thread-list"
          role="list"
          aria-label="最近便签历史"
        >
          {threadsLoading && threads.length === 0 ? (
            <div className="sidecar-history-empty">正在加载最近便签…</div>
          ) : threads.length === 0 ? (
            <div className="sidecar-history-empty">暂无未转化的历史便签</div>
          ) : (
            threads.map((item) => {
              const isSelected = activeThread?.id === item.id
              return (
                <div
                  key={item.id}
                  role="listitem"
                  className={`sidecar-thread-row${isSelected ? ' is-active' : ''}`}
                  data-testid={`sidecar-thread-row-${item.id}`}
                >
                  <button
                    type="button"
                    className="sidecar-thread-select"
                    data-testid={`sidecar-select-thread-${item.id}`}
                    onClick={() => void loadThread(item.id)}
                  >
                    <span className="sidecar-thread-title">{item.title}</span>
                    <span className="sidecar-thread-meta mono">
                      {item.messageCount} 条
                    </span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm sidecar-thread-delete"
                    aria-label={`删除便签 ${item.title}`}
                    data-testid={`sidecar-delete-thread-${item.id}`}
                    onClick={(e) => void handleDeleteThread(item.id, e)}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              )
            })
          )}
        </div>
      )}

      {fastAskDisabled && (
        <div
          className="sidecar-disabled-notice"
          role="alert"
          data-testid="sidecar-fast-ask-disabled"
        >
          <AlertTriangle
            size={14}
            className="sidecar-disabled-icon"
            aria-hidden="true"
          />
          <div className="sidecar-disabled-copy">
            <strong>便签问答未启用</strong>
            <span>
              当前已关闭快捷问答通道，请前往「设置 → 模型」启用快捷模型或复用当前引擎。
            </span>
          </div>
          {onOpenModelSettings && (
            <button
              type="button"
              className="sidecar-settings-btn"
              data-testid="sidecar-open-model-settings"
              onClick={onOpenModelSettings}
            >
              <Settings size={12} aria-hidden="true" />
              <span>前往设置 → 模型</span>
            </button>
          )}
        </div>
      )}

      {promotedNotice && (
        <div
          className="sidecar-promoted-banner"
          role="status"
          data-testid="sidecar-promoted-banner"
        >
          <Check size={12} aria-hidden="true" />
          <span>已转为事项「{promotedNotice.title}」并附带完整问答笔记。</span>
          {onOpenWorkItem && (
            <button
              type="button"
              className="sidecar-inline-link"
              data-testid="sidecar-open-promoted-work"
              onClick={() => onOpenWorkItem(promotedNotice.workId, nodeId)}
            >
              查看事项
            </button>
          )}
        </div>
      )}

      {displayedError && !fastAskDisabled && (
        <div
          className="sidecar-error-banner"
          role="alert"
          data-testid="sidecar-error-banner"
        >
          <AlertTriangle size={12} aria-hidden="true" />
          <span>{displayedError}</span>
        </div>
      )}

      <div
        className="sidecar-messages"
        data-testid="sidecar-messages"
        aria-live="polite"
      >
        {messages.length === 0 ? (
          <div className="sidecar-empty-state" data-testid="sidecar-empty-state">
            <p className="sidecar-empty-title">快速提问，不打断当前工作流</p>
            <p className="sidecar-empty-desc">
              便签问答保留最近 30 条未转化记录；有价值的结论可一键转为正式事项。
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            const isMsgStreaming =
              msg.role === 'assistant' &&
              activeTurn !== null &&
              msg.id === activeTurn.assistantMessageId
            return (
              <article
                key={msg.id}
                className={`sidecar-msg is-${msg.role}`}
                data-testid={`sidecar-msg-${msg.role}`}
              >
                <div className="sidecar-msg-role">
                  {msg.role === 'user' ? '提问' : '回复'}
                  {isMsgStreaming && (
                    <span className="sidecar-streaming-dot" aria-label="生成中" />
                  )}
                </div>
                <div className="sidecar-msg-body">
                  {msg.role === 'assistant' ? (
                    msg.contentMd ? (
                      <MarkdownBody
                        content={msg.contentMd}
                        compact
                        streaming={isMsgStreaming}
                      />
                    ) : isMsgStreaming ? (
                      <span className="sidecar-thinking">正在思考…</span>
                    ) : (
                      <span className="sidecar-thinking">（无正文内容）</span>
                    )
                  ) : (
                    <>
                      {msg.contentMd ? (
                        <p className="sidecar-user-text">{msg.contentMd}</p>
                      ) : null}
                      <MessageImageAttachments
                        meta={msg.meta}
                        testId={`sidecar-msg-images-${msg.id}`}
                      />
                    </>
                  )}
                </div>
              </article>
            )
          })
        )}
        {statusNotice && (
          <div className="sidecar-status-note" data-testid="sidecar-status-note">
            {statusNotice}
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {imageAttachments.length > 0 && (
        <div className="sidecar-image-tray-wrap">
          <InputImageAttachmentTray
            attachments={imageAttachments}
            {...(isStreaming ? {} : { onRemove: removeImageAttachment })}
            testId="sidecar-image-tray"
            variant="plain"
          />
        </div>
      )}

      <footer
        className={`sidecar-composer${isImageDragOver ? ' is-image-drag-over' : ''}`}
      >
        {viewportSummary && (
          <button
            type="button"
            className={`sidecar-viewport-chip${
              includeViewport ? ' is-active' : ' is-muted'
            }`}
            data-testid="sidecar-viewport-pill"
            aria-pressed={includeViewport}
            onClick={toggleIncludeViewport}
          >
            {includeViewport ? (
              <Eye size={11} aria-hidden="true" />
            ) : (
              <EyeOff size={11} aria-hidden="true" />
            )}
            <span>
              {includeViewport
                ? `当前视野：${viewportSummary}`
                : `未附视野：${viewportSummary}`}
            </span>
          </button>
        )}
        <InputImageAttachButton
          onFiles={(files) => void addImageFiles(files)}
          disabled={isStreaming || imageBusy}
          testId="sidecar-attach-image-btn"
          className="icon-btn icon-btn-sm sidecar-attach-btn"
        />
        <input
          ref={inputRef}
          type="text"
          className="sidecar-input"
          data-testid="sidecar-ask-input"
          data-focus-primary="true"
          value={draft}
          placeholder="继续追问或开启一个新问题…"
          aria-label="便签问答输入框"
          disabled={isStreaming}
          onChange={(e) => {
            setDraft(e.target.value)
            setImageError(null)
          }}
          onKeyDown={handleComposerKeyDown}
        />
        <button
          type="button"
          className="sidecar-send-btn"
          data-testid="sidecar-send-btn"
          disabled={isStreaming || imageBusy || draft.trim().length === 0}
          onClick={() => void submitQuestion(draft)}
        >
          <Send size={12} aria-hidden="true" />
          <span>发送</span>
        </button>
      </footer>
    </section>
  )
}
