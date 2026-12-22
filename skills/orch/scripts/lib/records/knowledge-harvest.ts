// 요청 닫기와 세션 마무리가 쓰는 지식 후보 읽기. 후보 폴더와 보드를 읽어 core/knowledge-harvest.ts 의 순수 함수에 넘긴다.
// from-workers/knowledge/ 지식 파일의 옮김 기록(state/knowledge-harvest.json)과 압축 기록(state/compact/<세션 id>.json)도 읽고 쓴다.
// 옮김 기록 쓰기는 후보와 같은 knowledge/.lock 잠금 안에서 한다(lib/records/knowledge.ts 의 underLock 과 같은 경로).
// 날짜 변환(이 머신의 달력 날짜, 한국 시간 06시 경계)은 여기서 하고 core 에는 날짜 문자열만 넘긴다.
// 요청 모듈이 이 파일을 부르므로 lib/records/knowledge.ts, request/, lib/coordinator/requests.ts, lib/cleanup/ 을 import 하지 않는다(설계 「책임과 경계」).

import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import {
  chosenLine,
  emptyHarvestRecord,
  type HarvestLine,
  type HarvestRecord,
  parseHarvestRecord,
  todayCandidates,
  unmovedFiles,
  validSessionId,
  workerCandidateLines,
  type WorkerSpan,
} from "../../core/knowledge-harvest.ts"
import { boardItemObject } from "../board/board.ts"
import { boardPath } from "../board/board-file.ts"
import { realPath } from "../fs.ts"
import { ensure, NAMES, orchDir } from "../paths.ts"
import { knowledgeDir, scan } from "./knowledge-read.ts"
import { nightDate } from "./night-log.ts"
import { localDate } from "./study.ts"

function validDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.trim() === "") return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

// 보드 항목의 worker 가 일하던 기간에 적은 후보 줄. 보드나 후보 폴더를 읽지 못하면 빈 목록이다(설계 「실패와 일관성」)
export function requestWorkerLines(repo: string, boardItem: string, now: Date): HarvestLine[] {
  try {
    const item = boardItemObject(realPath(boardPath(repo)), boardItem)
    if (item === null) return []
    const spans: WorkerSpan[] = []
    for (const row of boardWorkerRows(item)) {
      const at = validDate(row.at)
      if (at === null) continue
      const ended = validDate(row.endedAt)
      spans.push({ worktree: row.worktree, from: localDate(at), to: localDate(ended ?? now) })
    }
    if (spans.length === 0) return []
    return workerCandidateLines(scan(knowledgeDir(repo)).candidates, spans)
  } catch {
    return []
  }
}

// 코디네이터가 고른 후보 줄. 없는 id 나 뺀 후보면 그 id 로 실패다
export function chosenLines(repo: string, ids: readonly string[]): { ok: true; lines: HarvestLine[] } | { ok: false; id: string } {
  if (ids.length === 0) return { ok: true, lines: [] }
  const byId = new Map(scan(knowledgeDir(repo)).candidates.map((c) => [c.id, c]))
  const lines: HarvestLine[] = []
  for (const id of ids) {
    const candidate = byId.get(id)
    const line = candidate ? chosenLine(candidate) : null
    if (line === null) return { ok: false, id }
    lines.push({ id, line })
  }
  return { ok: true, lines }
}

// 세션 마무리의 오늘 후보. 한국 시간 06시 경계의 날과 이 머신의 달력 날 둘 다 센다. 읽기 실패는 예외로 던진다
export function todayKnowledge(repo: string, now: Date): ReturnType<typeof todayCandidates> {
  const dates = [...new Set([nightDate(now), localDate(now)])]
  return todayCandidates(scan(knowledgeDir(repo)).candidates, dates)
}

// ---- from-workers/knowledge/ 지식 파일 거두기 ----------------------------------------------------------------
// 경로 함수는 orch 루트를 받는다. orch cleanup handoff --orch-dir 가 준 루트도 같은 규칙으로 본다

export function knowledgeFilesDir(root: string): string {
  return join(root, NAMES["from-workers"], "knowledge")
}

export function harvestRecordFile(root: string): string {
  return join(root, NAMES.state, "knowledge-harvest.json")
}

export type KnowledgeFile = { rel: string; path: string; sha256: string }

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")

// 하위 폴더까지 일반 파일. 점으로 시작하는 이름과 심볼릭 링크는 뺀다. 폴더가 없으면 빈 목록이다
export function listKnowledgeFiles(root: string): KnowledgeFile[] {
  const base = knowledgeFilesDir(root)
  const out: KnowledgeFile[] = []
  const walk = (dir: string) => {
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const name of names) {
      if (name.startsWith(".")) continue
      const path = join(dir, name)
      const stat = lstatSync(path)
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile()) out.push({ rel: relative(base, path).split(sep).join("/"), path, sha256: sha256(readFileSync(path)) })
    }
  }
  walk(base)
  return out
}

// 옮김 기록. 파일이 없으면 빈 기록이고 깨졌으면 던진다
export function readHarvestRecord(root: string): HarvestRecord {
  let text: string
  try {
    text = readFileSync(harvestRecordFile(root), "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyHarvestRecord()
    throw e
  }
  return parseHarvestRecord(text)
}

// 옮기지 않은 지식 파일의 절대경로. 기록을 읽지 못하면 던진다
export function unmovedKnowledgeFiles(root: string): string[] {
  const files = listKnowledgeFiles(root)
  if (files.length === 0) return []
  const byRel = new Map(files.map((file) => [file.rel, file.path]))
  return unmovedFiles(files, readHarvestRecord(root)).map((rel) => byRel.get(rel) as string)
}

// 저장소의 기본 orch 루트로 본 옮기지 않은 지식 파일
export function unmovedKnowledgeFilesOf(repo: string): string[] {
  return unmovedKnowledgeFiles(orchDir(repo))
}

// 정리가 from-workers 에서 남길 이름. 옮기지 않은 파일이 있으면 knowledge 다. 기록이 깨졌으면 지금 규칙을 따르고 경고를 돌려준다
export function harvestKeep(root: string): { keep: Set<string>; warning: string | null } {
  try {
    return { keep: new Set(unmovedKnowledgeFiles(root).length > 0 ? ["knowledge"] : []), warning: null }
  } catch (e) {
    return { keep: new Set(), warning: `지식 파일 옮김 기록을 읽지 못해 from-workers/knowledge 를 지금 규칙으로 판정한다: ${(e as Error).message.replace(/\s+/g, " ")}` }
  }
}

function saveAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export type MoveResult = { ok: true; rel: string; sha256: string } | { ok: false; reason: string }

// 지식 파일 하나를 옮겼다고 적는다. ids 는 옮긴 후보 id, none 은 옮길 것이 없는 이유다(둘 가운데 하나).
// file 은 cwd 기준으로 풀고, 실경로가 from-workers/knowledge/ 안의 일반 파일이어야 한다. 파일은 읽기만 한다
export function markKnowledgeMoved(repo: string, file: string, opts: { ids: readonly string[]; none: string | null; now?: Date; cwd?: string }): MoveResult {
  const root = orchDir(repo)
  let base: string
  try {
    base = realpathSync(knowledgeFilesDir(root))
  } catch {
    return { ok: false, reason: `지식 파일 폴더가 없다: ${knowledgeFilesDir(root)}` }
  }
  const given = resolve(opts.cwd ?? process.cwd(), file)
  let real: string
  try {
    if (!lstatSync(given).isFile()) return { ok: false, reason: `일반 파일이 아니다: ${given}` }
    real = realpathSync(given)
  } catch {
    return { ok: false, reason: `파일이 없다: ${given}` }
  }
  if (!real.startsWith(base + sep)) return { ok: false, reason: `지식 파일 폴더(${base}) 밖의 파일이다: ${given}` }
  const parts = relative(base, real).split(sep)
  if (parts.some((part) => part.startsWith("."))) return { ok: false, reason: `점으로 시작하는 이름은 거두지 않는다: ${given}` }
  const rel = parts.join("/")
  const dir = ensure("knowledge", repo)
  return withFileLock(`${dir}${sep}`, (): MoveResult => {
    if (opts.ids.length > 0) {
      const known = new Set(scan(dir).candidates.map((c) => c.id))
      const missing = opts.ids.find((id) => !known.has(id))
      if (missing !== undefined) return { ok: false, reason: `없는 후보 id 다: ${missing}` }
    }
    let record: HarvestRecord
    try {
      record = readHarvestRecord(root)
    } catch (e) {
      return { ok: false, reason: `옮김 기록을 읽지 못해 고치지 않았다: ${(e as Error).message}` }
    }
    const digest = sha256(readFileSync(real))
    record.files[rel] = { sha256: digest, at: (opts.now ?? new Date()).toISOString(), ids: [...opts.ids], none: opts.none }
    saveAtomic(harvestRecordFile(root), `${JSON.stringify(record, null, 2)}\n`)
    return { ok: true, rel, sha256: digest }
  })
}

// ---- 압축 기록 -----------------------------------------------------------------------------------------------
// 압축 직전 훅이 <orch 루트>/state/compact/<세션 id>.json 에 대화 기록 위치와 크기를 남기고, 압축 직후 훅이 읽는다

export type CompactMark = { version: 1; session_id: string; transcript_path: string; trigger: string | null; size: number | null; at: string }

const COMPACT_KEEP_MS = 7 * 86_400_000

export function compactMarkDir(repo: string): string {
  return join(orchDir(repo), NAMES.state, "compact")
}

// 세션 id 가 꼴에 맞지 않으면 null 이다
export function compactMarkFile(repo: string, sessionId: string): string | null {
  return validSessionId(sessionId) ? join(compactMarkDir(repo), `${sessionId}.json`) : null
}

// 기록을 쓰고 수정 시각이 7일 지난 기록을 지운다. 세션 id 가 꼴에 맞지 않으면 쓰지 않고 null 이다
export function writeCompactMark(repo: string, input: { sessionId: string; transcriptPath: string; trigger: string | null; size: number | null }, now = new Date()): string | null {
  const file = compactMarkFile(repo, input.sessionId)
  if (file === null) return null
  const mark: CompactMark = { version: 1, session_id: input.sessionId, transcript_path: input.transcriptPath, trigger: input.trigger, size: input.size, at: now.toISOString() }
  saveAtomic(file, `${JSON.stringify(mark, null, 2)}\n`)
  const dir = compactMarkDir(repo)
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (path === file || !name.endsWith(".json")) continue
    try {
      if (now.getTime() - statSync(path).mtimeMs > COMPACT_KEEP_MS) rmSync(path, { force: true })
    } catch {
      /* 지우지 못한 옛 기록은 다음 쓰기가 다시 본다 */
    }
  }
  return file
}

// 같은 세션의 기록. 없거나 꼴이 다르면 null 이다
export function readCompactMark(repo: string, sessionId: string): CompactMark | null {
  const file = compactMarkFile(repo, sessionId)
  if (file === null) return null
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as Partial<CompactMark>
    if (data.session_id !== sessionId || typeof data.transcript_path !== "string") return null
    return {
      version: 1,
      session_id: sessionId,
      transcript_path: data.transcript_path,
      trigger: typeof data.trigger === "string" ? data.trigger : null,
      size: typeof data.size === "number" ? data.size : null,
      at: String(data.at ?? ""),
    }
  } catch {
    return null
  }
}
