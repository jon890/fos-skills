// 루프 부모가 하루 한 번 설치된 Codex CLI 의 모델 목록을 읽어 새 모델과 같은 계열의 새 세대를 알아챈다(스펙 REQ5, REQ7).
// 계약은 docs/features/routing/worker-model-choice/spec.md 와 design.md 다. 이름 꼴과 세대 비교는 lib/accounts/model-generation.ts 가 소유한다.
//
// 기록: <머신 폴더>/model-watch.json(lib/machine/machine.ts). Codex CLI 와 계정이 머신에 하나라 목록 읽기는 머신에 한 번이다.
//     { checked_at, baseline, models, found, decided: { <모델>: { at, via } }, repos: { <저장소>: { checked_at, announced, tables: { "<키>": { at } } } } }
//     checked_at 은 목록을 마지막으로 읽은 시각(ms), models 는 그때 읽은 목록, found 는 기준점 뒤에 나타난 현재 세대 모델이다.
//     repos 는 저장소마다 마지막으로 본 시각, 알린 모델(announced), 보드에 쓴 모델(boarded), 표에서 다룬 바꿈이다. 옆 잠금 파일 안에서 읽고 rename 으로 쓴다.
// 주기: 머신의 checked_at 에서 WATCH_MS(24시간)가 지나면 어느 저장소의 루프든 목록을 다시 읽는다. 읽지 못해도(codex 없음, 실패) checked_at 을 쓴다.
//     저장소의 checked_at 이 머신의 checked_at 보다 이르면 그 저장소의 루프가 저장된 목록으로 자기 일(알림, 보드, 표)을 한다.
//     다른 저장소의 루프가 먼저 목록을 읽어도 fos-skills 의 루프가 같은 목록으로 표를 본다.
// 새 모델: 첫 목록에 보이는(visibility list) 모델을 기준점으로 남긴다. 단 FIRST_COMPARE 는 기준점에 넣지 않는다(스펙 DECISION13).
//     그 뒤 목록에 보이고 현재 세대(isCurrent)인데 기준점에 없는 모델을 found 에 넣는다.
//     저장소마다 announced 에 없는 found 모델을 한 번 알린다. `MODEL-NEW <모델> <설명>` 을 등록된 Run 에 보내고,
//     그 저장소의 보드 파일이 있으면 decide 항목 `model-new-<모델>`(제목 「새 모델 <모델>」)을 더한다. 보드에 쓰지 못하면 `MODEL-BOARD-FAIL <모델>: <이유>` 다.
//     보드 쓰기에 성공한 모델은 boarded 에 따로 둔다. 실패한 모델은 다음에 목록을 읽을 때 같은 항목 ID 로 보드 쓰기만 다시 한다.
//     보내지 못해도 announced 에 넣는다. 같은 모델을 다시 알리지 않는다는 스펙을 따른다. 루프 로그에는 남는다.
// 결정 기록: 부를 때마다 그 저장소 보드에서 done 인 `model-new-<모델>` 항목을 찾아 머신 기록의 decided 에 { at, via: 보드 경로 } 로 남긴다.
//     decided 에 든 모델은 어느 저장소에도 MODEL-NEW 를 보내지 않고 보드 항목도 더하지 않는다. 결정의 기록이 보드 항목 상태뿐이라
//     보드를 옮기거나 지우면 결정이 사라져 다른 저장소의 루프가 같은 질문을 다시 올렸다(2026-11-23 OCR, gpt-6.2-astra).
//     보드 기록은 이미 있는 항목을 다시 쓰지 않는다. 닫은 항목을 decide 로 되살리지 않기 위해서다.
// 낡은 목록: 새로 읽은 목록에서 어느 계열의 최신 세대가 이미 본 세대(저장된 목록의 현재 세대, 기준점, found)보다 낮으면(olderList)
//     현재 세대(isCurrent)끼리 비교한다. 높은 세대가 Previous generation 으로만 남은 목록도 낮아진 목록이다.
//     models 를 덮지 않고 저장된 목록을 둔다. checked_at 은 쓰고 `MODEL-LIST-OLDER <이유>` 를 한 번 알린다. 다음 날 다시 읽는다.
//     Codex CLI 는 서버 목록을 받지 못하면 실행 파일에 든 기본 목록을 낸다. 2026-11-22 이 머신의 감지 기록이 codex-cli 0.166.0 의
//     기본 목록(gpt-6.1-sol 이 「Latest」, gpt-6.2-* 없음)으로 덮였다(docs/features/routing/worker-model-choice/design.md 「낡은 모델 목록의 관찰」).
//     목록에서 사라진 계열은 보지 않는다. 계열이 없어진 것과 낡은 목록은 구분하지 못하고, 없어진 계열로는 띄우지 않는다.
// 낡은 표 행: 저장된 목록으로 모델 표의 행마다 launch 와 같은 기준(staleRows, lib/accounts/model-generation.ts)으로 새 세대를 본다.
//     표 파일(TABLE_PATH)이 이 저장소에 있으면(fos-skills) origin 기본 브랜치를 받아 그 글에서 행을 읽고(rowsFromSource), 없으면 번들의 값을 쓴다.
//     받은 코드를 실행하지 않는다. 글에서 행을 하나도 읽지 못하면 표를 읽지 못한 것으로 보고 행을 알리지 않는다.
//     옛 세대를 가리키는 행마다 `MODEL-TABLE-STALE <행> <옛> → <새>` 를 한 번 보내고, 새 세대마다 보드에 decide 항목
//     `model-table-<새>`(제목 「모델 표를 <새> 로 바꿀 때」)를 한 번 더한다. 보드에 쓰지 못하면 `MODEL-BOARD-FAIL` 이고 다음에 목록을 읽을 때 다시 한다.
//     루프는 표를 고치지 않는다. 코디네이터가 작은 worker 로 PR 을 내 고친다(스펙 REQ7, DECISION14). 띄우기는 그동안에도 launch 가 새 세대로 바꾼다.
//     tables 에 `stale:<행>:<옛>><새>` 와 `board:<새>` 로 알린 것을 둔다.
// Claude 새 세대: Claude 는 모델 목록을 내는 명령이 없어 그 저장소의 띄우기 기록(lib/launch/launched.ts)과 띄우기 이력(launch-history.ts)만 본다. 모델을 부르거나 claude 를 실행하지 않는다.
//     계열 이름으로 띄우면 Claude Code 가 최신으로 띄우므로, 세션 기록에서 읽은 effective.modelId 가 CURRENT_FAMILY_IDS 의 같은 계열보다 새 세대이면 감지한 것이다.
//     model 칸은 읽지 못했을 때 표의 ID 가 남아 근거로 쓰지 않는다. 비교 후보 계열만 보고 끝의 날짜는 세대로 읽지 않는다(newerClaude).
//     저장소마다 하루 한 번 본다. 새 모델마다 `MODEL-TABLE-STALE <옛> → <새> (바꿀 곳: …)` 를 한 번 알리고, Codex 표 행과 같은 보드 항목 `model-table-<새>` 를 더한다.
//     값은 고치지 않는다. tables 에 `claude-checked`(마지막으로 본 시각), `stale:claude:<새>`, `board:<새>` 를 둔다.
//     알림의 행 이름은 원격을 받지 않고 로컬의 표에서 읽는다. Codex 목록 읽기와 서로 실패에 영향받지 않는다.
// 테스트는 상태 파일, 시각, 명령 실행기, 알림을 주입한다. 실제 codex 와 gh 를 부르지 않는다.
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { CURRENT_FAMILY_IDS, modelItemId } from "../core/model-names.ts"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { withFileLock } from "../../../../modules/file-lock.ts"
import { defaultBase } from "../lib/git.ts"
import { machineDir } from "../lib/machine/machine.ts"
import { codexBin, compareGeneration, isCurrent, parseCodexModels, parseModel, staleRows, claudeRows, newerClaude, type CodexModel, type RowCandidates } from "../lib/accounts/model-generation.ts"
import { boardPath, writeBoard } from "../lib/board/board-file.ts"
import { readBoard } from "../lib/board/board.ts"
import { run } from "../lib/proc.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { MODEL_ROWS, type Agent } from "../core/model-table.ts"
import { allLaunches } from "../lib/launch/launched.ts"
import { launchHistory } from "../lib/launch/launch-history.ts"

export const WATCH_MS = 24 * 60 * 60 * 1000
export const FIRST_COMPARE: readonly string[] = ["gpt-6.2-astra"]
export const TABLE_PATH = "skills/orch/scripts/core/model-table.ts"

export type RepoWatch = { checked_at: number | null; announced: string[]; boarded: string[]; tables: Record<string, { at: number }> }
export type WatchState = {
  checked_at: number | null
  baseline: string[] | null
  models: CodexModel[] | null
  found: string[]
  decided: Record<string, { at: number; via: string }>
  repos: Record<string, RepoWatch>
}
export type Notice = { kind: string; text: string }
type Exec = (argv: string[], opts?: RunOptions) => RunResult
// board 는 보드에 항목을 더한다. 성공하면 null, 보드가 없어 건너뛰었으면 BOARD_SKIPPED, 실패하면 이유를 낸다.
// 건너뛴 것은 기록하지 않는다. 보드를 나중에 만든 저장소도 다음에 목록을 읽을 때 항목을 받는다
export const BOARD_SKIPPED = Symbol("board-skipped")
type BoardResult = string | null | typeof BOARD_SKIPPED
// decisions 는 그 저장소 보드에서 done 인 항목 id 와 보드 경로를 낸다. 보드가 없거나 읽지 못하면 빈 목록이다
export type Decisions = () => { ids: Set<string>; via: string }
export type WatchOptions = {
  stateFile?: string
  now?: number
  exec?: Exec
  notify: (notice: Notice) => void
  board?: (id: string, title: string) => BoardResult
  decisions?: Decisions
  currentClaude?: Readonly<Record<string, string>>
}

export function watchFile(): string {
  return join(machineDir(), "model-watch.json")
}

const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null)
const object = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {})

export function readWatch(file: string): WatchState {
  let raw: Record<string, any> = {}
  try {
    raw = object(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    /* 없거나 깨졌으면 처음부터 */
  }
  const repos: Record<string, RepoWatch> = {}
  for (const [repo, value] of Object.entries(object(raw.repos))) {
    const r = object(value)
    repos[repo] = {
      checked_at: typeof r.checked_at === "number" ? r.checked_at : null,
      announced: list(r.announced) ?? [],
      boarded: list(r.boarded) ?? list(r.announced) ?? [],
      tables: object(r.tables),
    }
  }
  return {
    checked_at: typeof raw.checked_at === "number" ? raw.checked_at : null,
    baseline: list(raw.baseline),
    models: Array.isArray(raw.models) ? (raw.models as CodexModel[]) : null,
    found: list(raw.found) ?? [],
    decided: Object.fromEntries(
      Object.entries(object(raw.decided)).flatMap(([slug, value]) => {
        const d = object(value)
        return typeof d.at === "number" ? [[slug, { at: d.at, via: typeof d.via === "string" ? d.via : "" }]] : []
      }),
    ),
    repos,
  }
}

function writeWatch(file: string, state: WatchState): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\n`)
}

// 기준점과 기준점 뒤에 나타난 현재 세대 모델(found). 상태를 바꾼 사본이다
export function newModels(state: WatchState, models: CodexModel[]): WatchState {
  const listed = models.filter((m) => m.visibility === "list").map((m) => m.slug)
  const baseline = state.baseline ?? listed.filter((slug) => !FIRST_COMPARE.includes(slug))
  const found = [...state.found]
  for (const model of models.filter(isCurrent)) if (!baseline.includes(model.slug) && !found.includes(model.slug)) found.push(model.slug)
  return { ...state, baseline, found, models }
}

// 새로 읽은 목록이 이미 본 세대보다 낡았으면 그 이유, 아니면 null 이다(머리 주석 「낡은 목록」)
export function olderList(state: WatchState, models: CodexModel[]): string | null {
  const newest = (slugs: string[]) => {
    const best = new Map<string, { slug: string; generation: number[] | null }>()
    for (const slug of slugs) {
      const name = parseModel(slug)
      if (!name || name.provider !== "codex") continue
      const had = best.get(name.family)
      if (!had || compareGeneration(name.generation, had.generation) > 0) best.set(name.family, { slug, generation: name.generation })
    }
    return best
  }
  const seen = newest([...(state.models ?? []).filter(isCurrent).map((m) => m.slug), ...(state.baseline ?? []), ...state.found])
  const read = newest(models.filter(isCurrent).map((m) => m.slug))
  for (const [family, before] of seen) {
    const now = read.get(family)
    if (now && compareGeneration(now.generation, before.generation) < 0) return `${family} 계열의 최신이 ${before.slug} 에서 ${now.slug} 로 낮아진 목록이라 저장된 목록을 둔다`
  }
  return null
}

// 보드에 새 모델 항목을 더한다. 보드 파일이 없는 저장소는 건너뛴다
export function boardWriter(repo: string): (id: string, title: string) => BoardResult {
  return (id, title) => {
    let file: string
    try {
      file = boardPath(repo)
    } catch (e) {
      return (e as Error).message
    }
    if (!existsSync(file)) return BOARD_SKIPPED
    try {
      if (readBoard(file).some((item) => item?.id === id)) return null
    } catch {
      /* 읽지 못하면 보드 명령이 판단한다 */
    }
    const done = writeBoard(file, [{ kind: "set", id, status: "decide", fields: { title } }])
    return done.code === 0 ? null : (done.stderr || done.stdout).trim().split("\n").pop() || `종료 코드 ${done.code}`
  }
}

// 그 저장소 보드에서 done 인 항목 id. 보드가 없거나 읽지 못하면 빈 목록이다
export function boardDecisions(repo: string): ReturnType<Decisions> {
  let file = ""
  try {
    file = boardPath(repo)
    if (!existsSync(file)) return { ids: new Set(), via: file }
    return {
      ids: new Set(
        readBoard(file)
          .filter((item) => item?.status === "done")
          .map((item) => String(item.id)),
      ),
      via: file,
    }
  } catch {
    return { ids: new Set(), via: file }
  }
}

// 표 파일의 글에서 MODEL_ROWS 의 행 id 와 후보를 읽는다. 이 파일의 값과 같은지는 model-watch.spec.ts 가 본다
export function rowsFromSource(source: string): RowCandidates[] {
  const rows = /export const MODEL_ROWS\b[^=]*= \[\n([\s\S]*?)\n\]/.exec(source)?.[1] ?? ""
  return rows
    .split(/(?=\bid: ")/)
    .slice(1)
    .map((row) => ({
      id: /^id: "([^"]+)"/.exec(row)?.[1] ?? "",
      candidates: [...row.matchAll(/\b(claude|codex|grok)\("([^"]+)", "([^"]+)"\)/g)].map(([, agent, model, effort]) => ({ agent: agent as Agent, model, effort })),
    }))
}

// 모델 표의 행. 표 파일이 이 저장소에 있으면 origin 기본 브랜치를 받아 그 것, 없으면 번들의 것이다. 읽지 못하면 null 이다.
// 받지 않으면 다른 체크아웃이 기본 브랜치에 올린 옛 세대 행을 놓친다. 받지 못하면 마지막으로 받은 것을 읽는다
// fetch 가 false 면 원격에 접속하지 않고 마지막으로 받은 origin 기본 브랜치의 표를 읽는다(Claude 감지, 스펙 REQ7)
function tableOf(repo: string, exec: Exec, fetch = true): readonly RowCandidates[] | null {
  if (!existsSync(join(repo, TABLE_PATH))) return MODEL_ROWS
  const base = defaultBase(repo) ?? "main"
  // refspec 를 적어야 작업 브랜치만 받은(--single-branch) 체크아웃에도 origin/<기본 브랜치> 가 생긴다
  if (fetch) exec(["git", "-C", repo, "fetch", "-q", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], { timeoutMs: 60_000 })
  const shown = exec(["git", "-C", repo, "show", `origin/${base}:${TABLE_PATH}`], { timeoutMs: 30_000 })
  const rows = rowsFromSource(shown.code === 0 ? shown.stdout : readFileSync(join(repo, TABLE_PATH), "utf8"))
  return rows.length > 0 ? rows : null
}

// 보드 항목 ID 와 제목. Codex 표 행과 Claude 새 세대가 같은 꼴을 쓴다
const tableItem = (to: string) => [`model-table-${to.replace(/[^a-z0-9-]/g, "-")}`, `모델 표를 ${to} 로 바꿀 때`] as const

function watchClaude(repo: string, file: string, now: number, exec: Exec, board: (id: string, title: string) => BoardResult, opts: WatchOptions): void {
  const state = readWatch(file)
  const mine: RepoWatch = state.repos[repo] ?? { checked_at: null, announced: [], boarded: [], tables: {} }
  const checked = mine.tables["claude-checked"]
  if (checked && now - checked.at < WATCH_MS) return
  // 띄우기 기록은 정리가 지운다. 보드 쓰기를 다시 하거나 루프가 오래 꺼졌다 켜져도 보게 지우지 않는 이력(launch-history.jsonl)도 읽는다
  const used = [...allLaunches(repo), ...launchHistory(repo)].flatMap((launch) => launch.effective?.modelId ?? [])
  const notices: Notice[] = []
  const found = newerClaude(used, opts.currentClaude ?? CURRENT_FAMILY_IDS)
  const table = found.some(({ to }) => !mine.tables[`stale:claude:${to}`]) ? tableOf(repo, exec, false) : null
  for (const { from, to } of found) {
    if (!mine.tables[`stale:claude:${to}`]) {
      mine.tables[`stale:claude:${to}`] = { at: now }
      const rows = table ? claudeRows(table, to).join(", ") || "옛 세대 행 없음" : "표를 읽지 못함"
      notices.push({
        kind: "MODEL-TABLE-STALE",
        text: `${from} → ${to} (바꿀 곳: 지금 세대 scripts/core/model-names.ts 의 CURRENT_FAMILY_IDS, 모델 표 scripts/core/model-table.ts 의 행 ${rows}, 같은 파일의 등급, 한도 대체, 단가)`,
      })
    }
    if (mine.tables[`board:${to}`]) continue
    const failed = board(...tableItem(to))
    if (typeof failed === "string") notices.push({ kind: "MODEL-BOARD-FAIL", text: `${to}: ${failed}` })
    else if (failed === null) mine.tables[`board:${to}`] = { at: now }
  }
  mine.tables["claude-checked"] = { at: now }
  // 알림을 보내기 전에 기록한다. 보내다 죽어도 같은 모델을 다시 알리지 않는다
  writeWatch(file, { ...state, repos: { ...state.repos, [repo]: mine } })
  for (const notice of notices) opts.notify(notice)
}

export function watchModels(repo: string, opts: WatchOptions): void {
  const file = opts.stateFile ?? watchFile()
  const now = opts.now ?? Date.now()
  const exec = opts.exec ?? run
  const board = opts.board ?? boardWriter(repo)
  mkdirSync(dirname(file), { recursive: true })
  const watchCodex = () => {
    let state = readWatch(file)
    if (state.checked_at === null || now - state.checked_at >= WATCH_MS) {
      state = { ...state, checked_at: now }
      const listed = exec([codexBin(), "debug", "models"], { timeoutMs: 30_000, maxBuffer: 64 * 1024 * 1024 })
      const parsed = listed.code === 0 ? parseCodexModels(listed.stdout) : null
      const older = parsed && parsed.failure === null ? olderList(state, parsed.models) : null
      if (parsed && parsed.failure === null && older === null) state = newModels(state, parsed.models)
      writeWatch(file, state)
      if (older) opts.notify({ kind: "MODEL-LIST-OLDER", text: older })
    }
    // 결정 기록은 목록을 다시 읽지 않는 틱에도 본다. 보드 항목을 닫은 뒤 보드를 옮겨도 결정이 남는다
    const open = state.found.filter((slug) => !state.decided[slug])
    if (open.length > 0) {
      const done = (opts.decisions ?? (() => boardDecisions(repo)))()
      const decided = open.filter((slug) => done.ids.has(modelItemId(slug)))
      if (decided.length > 0) {
        state = { ...state, decided: { ...state.decided, ...Object.fromEntries(decided.map((slug) => [slug, { at: now, via: done.via }])) } }
        writeWatch(file, state)
      }
    }
    const mine: RepoWatch = state.repos[repo] ?? { checked_at: null, announced: [], boarded: [], tables: {} }
    if (!state.models || (mine.checked_at !== null && state.checked_at !== null && mine.checked_at >= state.checked_at)) return
    const models = state.models
    const notices: Notice[] = []
    for (const slug of state.found) {
      // 결정한 모델은 알리지도 보드에 더하지도 않는다. 기록에는 넣어 결정 기록이 지워져도 이 저장소에 다시 알리지 않는다
      if (state.decided[slug]) {
        if (!mine.announced.includes(slug)) mine.announced.push(slug)
        if (!mine.boarded.includes(slug)) mine.boarded.push(slug)
        continue
      }
      if (!mine.announced.includes(slug)) {
        mine.announced.push(slug)
        const description = models.find((m) => m.slug === slug)?.description ?? ""
        notices.push({ kind: "MODEL-NEW", text: `${slug} ${description}`.trim() })
      }
      // 보드 쓰기는 성공할 때까지 목록을 읽을 때마다 같은 항목 ID 로 다시 한다. Run 알림은 다시 보내지 않는다
      if (mine.boarded.includes(slug)) continue
      const failed = board(modelItemId(slug), `새 모델 ${slug}`)
      if (typeof failed === "string") notices.push({ kind: "MODEL-BOARD-FAIL", text: `${slug}: ${failed}` })
      else if (failed === null) mine.boarded.push(slug)
    }
    mine.checked_at = now
    // 알림을 보내기 전에 기록한다. 보내다 죽어도 같은 모델을 다시 알리지 않는다
    state = { ...state, repos: { ...state.repos, [repo]: mine } }
    writeWatch(file, state)
    for (const notice of notices) opts.notify(notice)
    const table = tableOf(repo, exec)
    if (!table) return
    // 표는 고치지 않고 알린다. 같은 행과 같은 바꿈은 한 번만, 보드 항목은 새 세대마다 하나다
    const later: Notice[] = []
    for (const stale of staleRows(table, models)) {
      const seen = `stale:${stale.row}:${stale.from}>${stale.to}`
      if (!mine.tables[seen]) {
        mine.tables[seen] = { at: now }
        later.push({ kind: "MODEL-TABLE-STALE", text: `${stale.row} ${stale.from} → ${stale.to}` })
      }
      if (mine.tables[`board:${stale.to}`]) continue
      const failed = board(...tableItem(stale.to))
      if (typeof failed === "string") later.push({ kind: "MODEL-BOARD-FAIL", text: `${stale.to}: ${failed}` })
      else if (failed === null) mine.tables[`board:${stale.to}`] = { at: now }
    }
    writeWatch(file, { ...state, repos: { ...state.repos, [repo]: mine } })
    for (const notice of later) opts.notify(notice)
  }
  withFileLock(
    file,
    () => {
      // 한쪽이 던져도 다른 쪽은 돈다. 둘 다 던지면 두 이유를 함께 낸다
      const failures: string[] = []
      for (const watch of [watchCodex, () => watchClaude(repo, file, now, exec, board, opts)]) {
        try {
          watch()
        } catch (e) {
          failures.push((e as Error).message)
        }
      }
      if (failures.length > 0) throw new Error(failures.join(" / "))
    },
    { waitMs: 5_000, staleMs: 10 * 60_000 },
  )
}
