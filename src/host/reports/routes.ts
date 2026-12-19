/**
 * HTTP route handler for `/talk-pages/reports*` (contract: docs/REPORTS.md).
 * Invoked from `mountTalkMapRoutes` AFTER the existing `sameOrigin` check on POSTs.
 */
import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import type { ReportsTracker } from './tracker.ts'

const markSingleBody = z.object({
  path: z.string().min(1),
  status: z.enum(['unread', 'reading', 'read']),
})
const markBulkBody = z.object({
  paths: z.array(z.string().min(1)),
  status: z.enum(['unread', 'reading', 'read']),
})
const markBody = z.union([markSingleBody, markBulkBody])
const noteBody = z.object({
  path: z.string().min(1),
  note: z.string(),
})
const pinBody = z.object({
  path: z.string().min(1),
  pinned: z.boolean(),
})
const excludeBody = z.object({
  root: z.string().min(1),
  rule: z.string().min(1),
  on: z.boolean(),
})
const assignBody = z.object({
  path: z.string().min(1),
  sessionId: z.string().min(1),
})
const dismissBody = z.object({
  path: z.string().min(1),
})
const relinkBody = z.object({
  path: z.string().min(1),
  newPath: z.string().min(1),
})
const rescanBody = z.object({
  root: z.string().optional(),
  sessionId: z.string().optional(),
}).optional()
const openBody = z.object({
  path: z.string().min(1),
  reveal: z.boolean().optional(),
})

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(payload)
}

export async function handleReportsRoute(
  route: string,
  url: URL,
  response: ServerResponse,
  readBody: () => Promise<unknown>,
  tracker: ReportsTracker | undefined,
): Promise<boolean> {
  if (url.pathname !== '/talk-pages/reports' && !url.pathname.startsWith('/talk-pages/reports/')) {
    return false
  }
  if (tracker === undefined) {
    sendJson(response, 503, { error: 'reports layer unavailable' })
    return true
  }

  if (route === 'GET /talk-pages/reports') {
    const root = url.searchParams.get('root') ?? ''
    if (root === '') {
      sendJson(response, 404, { error: 'missing root query parameter' })
      return true
    }
    const result = await tracker.getReports(root)
    if (result === null) {
      sendJson(response, 404, { error: `unknown workspace root: ${root}` })
      return true
    }
    sendJson(response, 200, result)
    return true
  }

  if (route === 'POST /talk-pages/reports/mark') {
    const body = markBody.parse(await readBody())
    if ('paths' in body) {
      const count = await tracker.markMany(body.paths, body.status)
      sendJson(response, 200, { ok: true, count })
      return true
    }
    const entry = await tracker.mark(body.path, body.status)
    if (entry === null) {
      sendJson(response, 404, { error: `no entry for ${body.path}` })
      return true
    }
    sendJson(response, 200, { ok: true, entry })
    return true
  }

  if (route === 'POST /talk-pages/reports/note') {
    const body = noteBody.parse(await readBody())
    const entry = await tracker.setNote(body.path, body.note)
    if (entry === null) {
      sendJson(response, 404, { error: `no entry for ${body.path}` })
      return true
    }
    sendJson(response, 200, { ok: true, entry })
    return true
  }

  if (route === 'POST /talk-pages/reports/pin') {
    const body = pinBody.parse(await readBody())
    const entry = await tracker.setPinned(body.path, body.pinned)
    if (entry === null) {
      sendJson(response, 404, { error: `no entry for ${body.path}` })
      return true
    }
    sendJson(response, 200, { ok: true, entry })
    return true
  }

  if (route === 'POST /talk-pages/reports/exclude') {
    const body = excludeBody.parse(await readBody())
    const result = await tracker.setExclude(body.root, body.rule, body.on)
    if ('error' in result) {
      sendJson(response, 404, result)
      return true
    }
    sendJson(response, 200, result)
    return true
  }

  if (route === 'POST /talk-pages/reports/assign') {
    const body = assignBody.parse(await readBody())
    const result = await tracker.assign(body.path, body.sessionId)
    if (result.error !== undefined) {
      sendJson(response, 400, { error: result.error })
      return true
    }
    sendJson(response, 200, { ok: true, entry: result.entry })
    return true
  }

  if (route === 'POST /talk-pages/reports/dismiss') {
    const body = dismissBody.parse(await readBody())
    const result = await tracker.dismiss(body.path)
    if ('error' in result) {
      sendJson(response, 400, result)
      return true
    }
    sendJson(response, 200, result)
    return true
  }

  if (route === 'POST /talk-pages/reports/relink') {
    const body = relinkBody.parse(await readBody())
    const result = await tracker.relink(body.path, body.newPath)
    if (result.error !== undefined) {
      sendJson(response, 400, { error: result.error })
      return true
    }
    sendJson(response, 200, { ok: true, entry: result.entry })
    return true
  }

  if (route === 'POST /talk-pages/reports/rescan') {
    const body = rescanBody.parse(await readBody())
    const result = await tracker.rescan({
      ...(body?.root !== undefined ? { root: body.root } : {}),
      ...(body?.sessionId !== undefined ? { sessionId: body.sessionId } : {}),
    })
    if ('error' in result) {
      sendJson(response, 404, result)
      return true
    }
    sendJson(response, 200, result)
    return true
  }

  if (route === 'POST /talk-pages/reports/open') {
    const body = openBody.parse(await readBody())
    const result = await tracker.open(body.path, body.reveal === true)
    if (result.error !== undefined) {
      sendJson(response, result.notFound ? 404 : 400, { error: result.error })
      return true
    }
    sendJson(response, 200, { ok: true, entry: result.entry })
    return true
  }

  sendJson(response, 404, { error: `no such route: ${route}` })
  return true
}
