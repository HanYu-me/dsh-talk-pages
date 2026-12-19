# Reports on the map (v0.3.0)

Every conversation on the map lists the files it produced or changed, with a
read state per file. Nothing is linked by hand: the host follows the
conversations' session logs live and watches the workspace folder.

This file is the contract between the host half (`src/host/reports/`) and the
client half (`src/client/`). Change it here first if either side needs a
different shape.

## Words

- **card session**: a session id that has a card on the map (`store.cards`).
- **root**: the card session a file is credited to. A subagent session is
  credited to its nearest ancestor that is a card session (walk
  `header.parentSession`; ids appear both as `session-<uuid>` and as bare
  `<uuid>`, compare both forms).
- **workspace root**: the registered workspace folder that contains the card
  session's `cwd` (longest match).
- **report kinds** by extension:
  - `report`: .html .htm .md .markdown .pdf .docx .pptx
  - `data`: .csv .tsv .xlsx .xls .json .png .jpg .jpeg .gif .svg .webp .mp4 .mov .txt
  - `tool`: .py .js .mjs .cjs .ts .sh .yml .yaml .toml .ipynb
  - `other`: anything else
- **ignored paths** (never tracked from the watcher, writes, or shell
  commands; a file the conversation explicitly presented is still tracked):
  any path segment (directory or file name) that starts with `.` or `_`, or
  equals `node_modules`, `__pycache__`.
- **working directory**: relative paths in `deliverables/presented`, write/edit
  calls, and shell command tokens resolve against the session's current cwd
  (starts from `header.cwd` and updates on `working-directory/change` events
  with `data.cwd`).

## What links a file to a conversation

All four signals are credited to the root of the session they came from.

1. `deliverables/presented` event: `data.files[] = { path, description }`.
   Strongest signal. Adds the file (owner if new), updates its description,
   re-fingerprints it.
2. Write/edit tool calls (`tool/call` events):
   - native `write` / `edit`: `JSON.parse(data.arguments).file_path`
   - `agy_tool` with `arguments.tool` in `write_file`, `edit_file`,
     `replace_file_content`, `multi_replace_file_content`: path in
     `arguments.input` under `TargetFile`, `Path`, `AbsolutePath`, `file_path`
     or `path` (check real logs; accept all of these).
   Only files inside the workspace root, not ignored, existing on disk, of kind
   `report` or `data` are added this way.
3. Shell commands: native `bash` (`arguments.command`) and `agy_tool` with
   `tool: run_command` (`input.CommandLine`). The call is open from its
   `tool/call` event until the `tool/result` whose
   `data.message.toolCallId` equals the call's `data.callId`. Path-like tokens
   in the command that end in a report/data extension are resolved against the
   session cwd (and against a leading `cd <dir>`); a file that exists and whose
   mtime falls inside the call window (start − 5 s … end + 30 s) is credited
   to that root as `command`.
4. Folder watcher (see below): a new or changed file while exactly one root
   has an open shell call (or one that ended < 30 s ago) is credited to it.
   If that command names the file's basename, the credit is certain;
   otherwise the entry is a **candidate** that the user confirms or dismisses.
   Several roots running at once: candidate, credited to the most recently
   started call. No open call: a change to a known file is `external`; a new
   unknown file is not listed at all.

Daily-review outputs, rules and templates are still listed under their
conversation when a signal links them; whether they count as unread is decided
by the exclude rules, not by the tracker.

## Live, catch-up, backfill

- Live: the host listens to `ctx.on('session/event', (session, event) => …)`
  (DSH's post-commit append feed; a plugin's host context is not agent-scoped,
  so it sees every session). `session.header` carries `id`, `cwd`,
  `parentSession`.
- Each session's last processed `seq` is kept locally in
  `$DSH_HOME/talk-pages/report-cursors.json` (`DSH_HOME` defaults to
  `~/.dsh`). Sessions are per machine, so this file is NOT in the workspace.
- Startup and every time a card is added: read every event after the cursor
  for each card session and all its descendant sessions (descendants from
  `sessionQuery.listSessions()` headers). Source: the session log
  `$DSH_HOME/sessions/<encoded-cwd>/<bare-uuid>/session.v4.jsonl.zstd`
  (newline-delimited JSON, zstd; decompress with `zlib.zstdDecompressSync`,
  Node ≥ 22.15). Find the folder by globbing `sessions/*/<bare-uuid>/` instead
  of re-implementing the cwd encoding. Run in the background with a small
  concurrency; `GET` answers `scanning: true` meanwhile.
- When DSH was closed, nothing is lost: catch-up re-reads from the cursor and
  re-fingerprints every known file.

## Folder watcher and versions

- One `fs.watch(root, { recursive: true })` per workspace root that has card
  sessions. Debounce per path 1.5 s. Filter by kind and ignored paths. The
  state file `.talk-pages/reports.json` is special-cased (another machine may
  have changed it through OneDrive: reload and merge).
- Fingerprint = sha1 of the normalized text:
  - html/htm: drop `<script>…</script>`, `<style>…</style>`, comments and
    tags, decode `&amp; &lt; &gt; &quot; &#39; &nbsp;`, collapse whitespace.
    So a script that only injects code (kline popups) is not an update.
  - md/markdown/txt: collapse whitespace.
  - other kinds: sha1 of bytes up to 20 MB, else `size:mtime`.
- Sections (html and md): split the normalized text at h1–h3 / `#`–`###`;
  keep `{ heading: shortHash }`. When the user marks a file, the current
  fingerprint and sections are saved with the mark. A later fingerprint change
  turns `reading`/`read` into `updated`, and `changedSections` lists headings
  that are new or whose hash differs.
- A known file that disappears: look for the same fingerprint among files of
  the same extension under the root (pre-filter by size), then for the same
  basename. Exactly one match: relink and keep `movedFrom`. Otherwise mark
  `missing` with up to 5 candidates.
- Version family: same folder + same stem after removing a trailing
  `_YYYYMMDD`, `-YYYY-MM-DD`, `_vN`, `(N)`/`（N）`. The client shows the newest
  and folds older ones.

## Synced state file

`<workspace root>/.talk-pages/reports.json`, synced by whatever syncs the
workspace (OneDrive, iCloud Drive, …). Paths are relative to the root; files
outside the root keep absolute paths.

```jsonc
{
  "version": 1,
  "updatedAt": 0,
  "excludeRules": ["20_工作台/21_每日复盘/"],   // rel path prefixes ("dir/") or exact rel paths
  "excludeUpdatedAt": 0,
  "files": {
    "<rel or abs path>": {
      "updatedAt": 0,              // per-entry merge key
      "kind": "report",
      "owner": { "sessionId": "", "how": "presented" },
      "touchedBy": [{ "sessionId": "", "at": 0, "how": "presented" }],
      "lastChangeBy": { "sessionId": null, "at": 0 },
      "description": "",
      "firstSeenAt": 0,
      "fingerprint": "", "sections": {},
      "mark": { "status": "read", "at": 0, "fingerprint": "", "sections": {} },
      "note": "",
      "candidate": false,
      "missing": null, "movedFrom": null
    }
  }
}
```

Write atomically (tmp + rename), debounced 1 s. On reload after an outside
change: per entry the newer `updatedAt` wins; `excludeRules` follow the newer
`excludeUpdatedAt`. Ignore OneDrive conflict copies (other files in that
folder).

## HTTP contract (host → client)

All under the existing `/talk-pages` prefix route. POSTs go through the
existing `sameOrigin` check. JSON bodies.

### `GET /talk-pages/reports?root=<workspace root path>`

`root` must be a registered workspace root (or a root that holds card
sessions); otherwise 404.

```ts
interface ReportsResponse {
  root: string
  stateFile: string
  scanning: boolean
  excludeRules: string[]
  files: ReportEntry[]
  bySession: Record<string, { total: number; reports: number; unread: number; updated: number; candidates: number; pinned: number }>
}
interface ReportEntry {
  path: string                 // absolute, this machine
  rel: string | null           // relative to root; null = outside the root
  name: string
  kind: 'report' | 'data' | 'tool' | 'other'
  owner: { sessionId: string; how: 'presented' | 'written' | 'command' | 'assigned' }
  touchedBy: { sessionId: string; at: number; how: 'presented' | 'written' | 'command' | 'edited' }[]  // newest first, ≤ 20
  lastChangeBy: { sessionId: string | null; at: number }   // null = external change
  description?: string
  firstSeenAt: number
  modifiedAt: number           // file mtime, ms
  status: 'unread' | 'reading' | 'read' | 'updated'
  markedAt?: number
  note?: string
  pinnedAt?: number            // set while the user has the file pinned
  changedSections?: string[]   // only when status === 'updated'
  excludedBy?: string          // matching exclude rule (local, or "<rule> (<root>)" when matched in another registered root)
  countsForUnread: boolean     // kind === 'report' && (presented || ext in .html/.htm/.pdf/.docx/.pptx) && !hasHiddenOrDraftSegment && !excludedBy && !missing && !candidate
  candidate?: boolean
  missing?: { since: number; candidates: string[] }
  movedFrom?: string
  family?: string              // version-family key
}
```

`bySession` keys are card session ids; `unread` counts `status === 'unread'`
and `updated` counts `status === 'updated'`, both only where
`countsForUnread`. Exclude rules follow the file's location: if an entry's
absolute path lies inside another registered workspace root, that root's
exclude rules are also applied (read-only if its bucket is not open), with
`excludedBy` naming both the rule and that root. Any path with a segment
starting with `_` or `.` (relative to the containing registered root, or the
full absolute path when outside all roots) is still listed but never counts
for unread, even when presented.

### Mutations (`POST`, each answers `{ ok: true, entry?: ReportEntry }` or `{ error }`)

| Route | Body | Effect |
|---|---|---|
| `/talk-pages/reports/mark` | `{ path, status: 'unread'\|'reading'\|'read' }` or `{ paths: string[], status }` | sets the mark against the current fingerprint (single answers `{ ok: true, entry }`; bulk answers `{ ok: true, count }`) |
| `/talk-pages/reports/note` | `{ path, note }` | note text ('' clears) |
| `/talk-pages/reports/pin` | `{ path, pinned: boolean }` | pin / unpin; stored as `pinnedAt` in the state file, independent of the read state |
| `/talk-pages/reports/exclude` | `{ root, rule, on: boolean }` | add/remove an exclude rule |
| `/talk-pages/reports/assign` | `{ path, sessionId }` | confirm a candidate or attach a file by hand (sessionId must be a card session) |
| `/talk-pages/reports/dismiss` | `{ path }` | drop a candidate or missing entry |
| `/talk-pages/reports/relink` | `{ path, newPath }` | point a missing entry at its new location |
| `/talk-pages/reports/rescan` | `{ root?: string, sessionId?: string }` | re-read logs from the start and re-fingerprint |
| `/talk-pages/reports/open` | `{ path, reveal?: boolean }` | open with the system app (`open`, `xdg-open`, `explorer`) or reveal in the file manager; only for paths that have an entry. `unread` becomes `reading`. |

### Push

The existing SSE stream `/talk-pages/events` gains
`event: reports` / `data: { "root": "<root>" }` whenever entries of that root
change. The client refetches that root (debounced).

## Client

- Card badge: `报告 N · 未读 M` (+ `有更新 K`), hidden when the card has no
  files. Click opens the report drawer for that card. Also a card context-menu
  item `报告…`.
- Report drawer (right-side panel inside the map): conversation title and its
  digest summary on top, then sections: 报告, 待确认 (candidates), 其他文件
  (data/tool kinds and excluded files, collapsed), 找不到的文件 (missing).
  Version families show the newest, older ones folded.
- Row: name, rel folder (dim), description, first-seen / modified dates,
  status chip, "12-16 由「X」改过" or "外部改动", changed sections when
  `updated`, note. Actions: 打开 / 在 Finder 中显示 / 标为读完 / 标为未读 /
  记一句 / 问这个对话 / 不计入待读 (this file, this folder) / 确认归属 /
  不是它的 / 重新定位.
- 问这个对话: target = `lastChangeBy.sessionId` when it is a card session,
  else `owner.sessionId`. Draft:
  `关于报告《{name}》（{rel}，{modified yyyy-mm-dd hh:mm} 版）：请先重新读一遍这份文件，再回答我的问题。`
  plus `\n我的疑问：{note}` when there is a note. Put it in the composer by
  writing `localStorage['dsh.conversation.<sessionId>']` (JSON object; set
  `draft`, appending to a non-empty draft with a blank line; keep the shape:
  string, or `{ text, references }`), then open the session; also copy to the
  clipboard and toast `已放进输入框（也已复制）`.
- Page "待读 N" button: a panel with every `countsForUnread` file whose status
  is `unread` or `updated`, grouped by box title (card `boxId` → box title,
  else 未分组) then by conversation. Clicking the conversation highlights its
  card.
- Search: the global search also matches report names of loaded roots and
  shows them in a 报告 section; a click highlights the card and opens the
  drawer at that file.
- Exclude rules are listed at the bottom of the drawer and can be removed.
