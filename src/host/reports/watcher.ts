/**
 * Per-workspace recursive folder watcher with per-path debouncing.
 * Always passes `persistent: false` so host shutdown and tests never hang.
 */
import { existsSync, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { isIgnoredPath, isInsideStateDir, isReportOrDataKind, isStateFilePath, normalizePath } from './paths.ts'

export interface WorkspaceWatcherOptions {
  root: string
  debounceMs?: number
  onStateFileChange: () => void
  onFileChange: (absPath: string) => void
  isKnownPath: (absPath: string) => boolean
  warn?: (message: string) => void
}

export class WorkspaceWatcher {
  private readonly root: string
  private readonly debounceMs: number
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private stateTimer: ReturnType<typeof setTimeout> | undefined
  private watcher: FSWatcher | undefined
  private closed = false

  constructor(private readonly options: WorkspaceWatcherOptions) {
    this.root = normalizePath(options.root)
    this.debounceMs = options.debounceMs ?? 1500
  }

  start(): void {
    if (this.closed || this.watcher !== undefined) return
    if (!existsSync(this.root)) return
    try {
      this.watcher = watch(this.root, { recursive: true, persistent: false }, (_eventType, filename) => {
        if (this.closed || typeof filename !== 'string' || filename === '') return
        const absPath = normalizePath(path.join(this.root, filename))
        if (isStateFilePath(absPath, this.root)) {
          this.scheduleStateReload()
          return
        }
        // Ignore OneDrive conflict copies and temp files in .talk-pages/.
        if (isInsideStateDir(absPath, this.root)) return
        // Ignore untracked/ignored paths unless the file is already known (e.g. presented).
        const known = this.options.isKnownPath(absPath)
        if (!known && (isIgnoredPath(absPath, this.root) || !isReportOrDataKind(absPath))) return
        this.schedulePath(absPath)
      })
      this.watcher.on('error', (error) => {
        this.options.warn?.(`[dsh-talk-pages] watcher error for ${this.root}: ${String(error)}`)
      })
    } catch (error) {
      this.options.warn?.(`[dsh-talk-pages] cannot watch ${this.root}: ${String(error)}`)
    }
  }

  private scheduleStateReload(): void {
    if (this.stateTimer !== undefined) clearTimeout(this.stateTimer)
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined
      if (!this.closed) this.options.onStateFileChange()
    }, Math.min(this.debounceMs, 500))
    this.stateTimer.unref?.()
  }

  private schedulePath(absPath: string): void {
    const existing = this.timers.get(absPath)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.timers.delete(absPath)
      if (!this.closed) this.options.onFileChange(absPath)
    }, this.debounceMs)
    timer.unref?.()
    this.timers.set(absPath, timer)
  }

  dispose(): void {
    this.closed = true
    if (this.stateTimer !== undefined) {
      clearTimeout(this.stateTimer)
      this.stateTimer = undefined
    }
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    try {
      this.watcher?.close()
    } catch {
      // Already closed.
    }
    this.watcher = undefined
  }
}
