/**
 * Multi-frame zstd session log reader.
 *
 * Node's `zlib.zstdDecompressSync` stops after the first zstd frame, whereas
 * DSH session logs (`session.v4.jsonl.zstd`) are appended as concatenated
 * frames. Walk frame boundaries per RFC 8878 and decompress each frame.
 */
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { canonicalSessionId } from './paths.ts'
import type { NormalizedSessionEvent, SessionHeaderLite } from './types.ts'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MAGIC_MASK = 0xfffffff0
const SKIPPABLE_MAGIC = 0x184d2a50
export const SESSION_LOG_NAME = 'session.v4.jsonl.zstd'

/** Decompress a buffer containing one or more concatenated zstd frames. */
export function decompressZstdConcat(buf: Buffer): Buffer {
  const chunks: Buffer[] = []
  let off = 0
  while (off + 4 <= buf.length) {
    const magic = buf.readUInt32LE(off)
    if ((magic & SKIPPABLE_MAGIC_MASK) === SKIPPABLE_MAGIC) {
      if (off + 8 > buf.length) break
      off += 8 + buf.readUInt32LE(off + 4)
      continue
    }
    if (magic !== ZSTD_MAGIC) break
    const start = off
    off += 4
    if (off >= buf.length) break
    const fhd = buf[off++]!
    const fcsFlag = fhd >>> 6
    const singleSeg = (fhd & 0x20) !== 0
    const hasChecksum = (fhd & 0x04) !== 0
    const dictFlag = fhd & 0x03
    if (!singleSeg) off += 1 // Window_Descriptor
    off += dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4
    off += fcsFlag === 0 ? (singleSeg ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
    let ok = true
    while (off + 3 <= buf.length) {
      const hdr = buf[off]! | (buf[off + 1]! << 8) | (buf[off + 2]! << 16)
      off += 3
      const last = hdr & 1
      const btype = (hdr >>> 1) & 3
      const bsize = hdr >>> 3
      if (btype === 1) {
        off += 1 // RLE_Block
      } else if (btype === 0 || btype === 2) {
        off += bsize // Raw or Compressed block
      } else {
        ok = false
        break
      }
      if (last !== 0) break
    }
    if (!ok || (hasChecksum && off + 4 > buf.length) || off > buf.length) break
    if (hasChecksum) off += 4
    try {
      chunks.push(zstdDecompressSync(buf.subarray(start, off)))
    } catch {
      // Stop on a truncated/corrupt trailing frame; keep earlier complete frames.
      break
    }
  }
  return Buffer.concat(chunks)
}

/**
 * Find `$DSH_HOME/sessions/<encoded-cwd>/<dir>/session.v4.jsonl.zstd` without
 * re-implementing cwd encoding. Checks both bare UUID and full id.
 */
export async function findSessionLog(
  dshHome: string,
  sessionId: string,
  cwdDirsCache?: readonly string[],
): Promise<string | null> {
  const sessionsDir = path.join(dshHome, 'sessions')
  const cwdDirs = cwdDirsCache ?? await listSessionCwdDirs(dshHome)
  const bare = canonicalSessionId(sessionId)
  const candidates = bare === sessionId ? [bare] : [bare, sessionId]
  for (const cwdDir of cwdDirs) {
    for (const dirName of candidates) {
      const logPath = path.join(sessionsDir, cwdDir, dirName, SESSION_LOG_NAME)
      if (existsSync(logPath)) return logPath
    }
  }
  return null
}

/** List `<encoded-cwd>` subdirectories under `$DSH_HOME/sessions`. */
export async function listSessionCwdDirs(dshHome: string): Promise<string[]> {
  const sessionsDir = path.join(dshHome, 'sessions')
  try {
    const entries = await readdir(sessionsDir, { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return []
  }
}

/** Build a one-pass lookup map from session id (and canonical id) to log path. */
export async function buildSessionLogIndex(dshHome: string): Promise<Map<string, string>> {
  const sessionsDir = path.join(dshHome, 'sessions')
  const map = new Map<string, string>()
  const cwdDirs = await listSessionCwdDirs(dshHome)
  for (const cwdDir of cwdDirs) {
    const fullCwd = path.join(sessionsDir, cwdDir)
    let children: string[]
    try {
      children = await readdir(fullCwd)
    } catch {
      continue
    }
    for (const dirName of children) {
      const logPath = path.join(fullCwd, dirName, SESSION_LOG_NAME)
      if (!existsSync(logPath)) continue
      map.set(dirName, logPath)
      const canon = canonicalSessionId(dirName)
      if (!map.has(canon)) map.set(canon, logPath)
    }
  }
  return map
}

/** Read a session log and return its header plus events with `seq > afterSeq`. */
export async function readSessionLog(
  logPath: string,
  afterSeq: number,
): Promise<{ header: SessionHeaderLite | null; events: NormalizedSessionEvent[]; maxSeq: number }> {
  const raw = await readFile(logPath)
  const text = decompressZstdConcat(raw).toString('utf8')
  const lines = text.split('\n')
  let header: SessionHeaderLite | null = null
  const events: NormalizedSessionEvent[] = []
  let maxSeq = afterSeq

  for (const line of lines) {
    if (line === '') continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (parsed.type === 'session') {
      if (typeof parsed.id === 'string') {
        header = {
          id: parsed.id,
          ...(typeof parsed.cwd === 'string' ? { cwd: parsed.cwd } : {}),
          ...(typeof parsed.parentSession === 'string' ? { parentSession: parsed.parentSession } : {}),
          ...(typeof parsed.createdAt === 'number' ? { createdAt: parsed.createdAt } : {}),
        }
      }
      continue
    }
    const seq = parsed.seq
    if (typeof seq !== 'number') continue
    if (seq > maxSeq) maxSeq = seq
    if (seq <= afterSeq) continue
    events.push({
      type: String(parsed.type ?? ''),
      seq,
      time: typeof parsed.time === 'number' ? parsed.time : Date.now(),
      data: parsed.data,
    })
  }
  return { header, events, maxSeq }
}
