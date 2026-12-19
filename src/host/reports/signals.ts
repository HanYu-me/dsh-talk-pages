/**
 * Pure signal extraction helpers for DSH session events (docs/REPORTS.md):
 *   1. deliverables/presented
 *   2. write/edit tool calls (native + agy_tool)
 *   3. bash / run_command calls and tool/result pairing
 */
import { homedir } from 'node:os'
import path from 'node:path'
import { allTrackedExtensions } from './paths.ts'
import type { NormalizedSessionEvent } from './types.ts'

const AGY_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
])
const AGY_PATH_KEYS = ['TargetFile', 'Path', 'AbsolutePath', 'file_path', 'path'] as const
const TRACKED_EXTS = allTrackedExtensions()

export interface PresentedFile {
  path: string
  description?: string
}

export interface ShellCallInfo {
  callId: string
  command: string
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/** Signal 1: extract `deliverables/presented` file entries. */
export function extractPresentedFiles(event: NormalizedSessionEvent): PresentedFile[] {
  if (event.type !== 'deliverables/presented') return []
  const data = parseJsonObject(event.data)
  if (data === null || !Array.isArray(data.files)) return []
  const out: PresentedFile[] = []
  for (const item of data.files) {
    const rec = parseJsonObject(item)
    if (rec === null || typeof rec.path !== 'string' || rec.path.trim() === '') continue
    out.push({
      path: rec.path.trim(),
      ...(typeof rec.description === 'string' && rec.description.trim() !== ''
        ? { description: rec.description.trim() }
        : {}),
    })
  }
  return out
}

/** Signal 2: extract file paths from native write/edit or agy_tool write/edit calls. */
export function extractWriteCall(event: NormalizedSessionEvent): { paths: string[]; isEdit: boolean } | null {
  if (event.type !== 'tool/call') return null
  const data = parseJsonObject(event.data)
  if (data === null || typeof data.name !== 'string') return null
  const name = data.name
  const args = parseJsonObject(data.arguments)
  if (args === null) return null

  if (name === 'write' || name === 'edit') {
    const filePath = args.file_path
    if (typeof filePath === 'string' && filePath.trim() !== '') {
      return { paths: [filePath.trim()], isEdit: name === 'edit' }
    }
    return null
  }

  if (name === 'agy_tool') {
    const tool = typeof args.tool === 'string' ? args.tool : ''
    if (!AGY_WRITE_TOOLS.has(tool)) return null
    const input = parseJsonObject(args.input)
    if (input === null) return null
    for (const key of AGY_PATH_KEYS) {
      const value = input[key]
      if (typeof value === 'string' && value.trim() !== '') {
        return { paths: [value.trim()], isEdit: tool !== 'write_file' }
      }
    }
  }
  return null
}

/** Signal 3a: extract shell command & callId from bash or agy_tool run_command. */
export function extractShellCommand(event: NormalizedSessionEvent): ShellCallInfo | null {
  if (event.type !== 'tool/call') return null
  const data = parseJsonObject(event.data)
  if (data === null || typeof data.name !== 'string' || typeof data.callId !== 'string') return null
  const args = parseJsonObject(data.arguments)
  if (args === null) return null

  if (data.name === 'bash') {
    if (typeof args.command === 'string' && args.command !== '') {
      return { callId: data.callId, command: args.command }
    }
    return null
  }
  if (data.name === 'agy_tool' && args.tool === 'run_command') {
    const input = parseJsonObject(args.input)
    const cmd = input?.CommandLine
    if (typeof cmd === 'string' && cmd !== '') {
      return { callId: data.callId, command: cmd }
    }
  }
  return null
}

/** Signal 3b: extract toolCallId from a `tool/result` event. */
export function extractToolResultCallId(event: NormalizedSessionEvent): string | null {
  if (event.type !== 'tool/result') return null
  const data = parseJsonObject(event.data)
  if (data === null) return null
  const message = parseJsonObject(data.message)
  if (message !== null && typeof message.toolCallId === 'string') return message.toolCallId
  if (typeof data.callId === 'string') return data.callId
  return null
}

function expandTilde(token: string): string {
  if (token === '~') return homedir()
  if (token.startsWith('~/')) return path.join(homedir(), token.slice(2))
  return token
}

function hasTrackedExtension(token: string): boolean {
  const ext = path.extname(token).toLowerCase()
  if (ext === '' || !TRACKED_EXTS.has(ext)) return false
  const base = path.basename(token)
  // Reject bare ".html" without a stem.
  return base.length > ext.length
}

/** Extract path-like tokens ending in a report/data extension from a shell command. */
export function extractCommandPaths(command: string, baseCwd: string): string[] {
  let effectiveCwd = baseCwd
  // Honor a leading `cd <dir>` (quoted or unquoted).
  const cdMatch = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))(?:\s*(?:&&|;|\n|\|))/.exec(command)
  if (cdMatch !== null) {
    const rawDir = cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? ''
    if (rawDir !== '' && !rawDir.includes('$')) {
      effectiveCwd = path.resolve(baseCwd, expandTilde(rawDir))
    }
  }

  const rawTokens: string[] = []
  // Match double-quoted, single-quoted, or unquoted tokens.
  const tokenRe = /"([^"\n]+)"|'([^'\n]+)'|([^\s"'`;|&<>()]+)/g
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(command)) !== null) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (raw === '') continue
    rawTokens.push(raw)
  }

  const seen = new Set<string>()
  const out: string[] = []
  for (let token of rawTokens) {
    // Handle `--out=path/to/file.html` or `OUT=file.html`.
    const eqIdx = token.indexOf('=')
    if (eqIdx >= 0 && !token.includes(' ')) {
      token = token.slice(eqIdx + 1)
    }
    token = token.replace(/[,;:)]+$/, '')
    if (token === '' || token.startsWith('-')) continue
    if (/^(?:https?|file|ftp):\/\//i.test(token)) continue
    if (/[*?<>$]/.test(token)) continue
    if (token.includes('\n')) continue
    if (!hasTrackedExtension(token)) continue
    // Reject obvious Python/JS property access like `obj.data.json`? Wait — keep real paths,
    // skip tokens with quotes/brackets or leading dot-less method chains with spaces.
    if (/[\[\]{}]/.test(token)) continue
    const resolved = path.resolve(effectiveCwd, expandTilde(token))
    if (seen.has(resolved)) continue
    seen.add(resolved)
    out.push(resolved)
  }
  return out
}

/** True when a shell command mentions the file's basename. */
export function commandMentionsBasename(command: string, absPath: string): boolean {
  const base = path.basename(absPath)
  if (base === '') return false
  return command.includes(base)
}
