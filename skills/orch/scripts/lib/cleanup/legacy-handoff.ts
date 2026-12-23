// 옛 <orch>/handoff/ 를 새 자리로 옮기고, 옛 경로를 받은 명령에 새 경로를 알린다(docs/features/orch/orch-folder-roles/spec.md 의 REQ5).
// worker 가 돌려주는 파일은 이제 <orch>/from-workers/ 에 있고 어떤 명령도 옛 폴더를 읽지 않는다.
//
// 옮기기(migrateLegacyHandoff): 정기 정리(cleanup/steps/state.ts)와 orch cleanup handoff 가 Run 과 상관없이 먼저 부른다.
//     - judge 가 지금 규칙(lib/cleanup/folder-retention.ts 의 handoffCandidates)으로 정리할 것이라 고른 항목은 휴지통 <trash>/handoff/<상대 경로> 로,
//       나머지는 <orch>/from-workers/ 의 같은 상대 경로로 파일마다 옮긴다. 파일 이름으로 방향을 가려 나누지 않는다(스펙 DECISION16).
//     - judge 가 null 이면(PR 상태를 읽지 못했다) 휴지통으로 보내지 않고 모두 새 자리로 옮긴다. 아무것도 잃지 않고, 새 자리의 정리가 다음에 판정한다.
//     - 새 자리에 같은 이름이 있으면 확장자 앞에 번호를 넣는다(body.md -> body.2.md). keepPreview 가 옆의 *.md 본문을 그대로 알아보게 하려는 것이다.
//     - 미리 보기(apply 거짓)는 줄만 낸다. 옮긴 뒤 빈 폴더를 지우고, 옛 폴더가 비면 그 폴더도 지운다. 옮기지 못한 파일이 있으면 옛 폴더는 남는다.
//     - 옛 폴더를 모두 옮겨 지운 뒤 state/from-workers-moved 빈 표지를 만든다. 표지가 있는데 옛 폴더가 다시 생겼으면 경고 줄을 먼저 낸다.
// 줄(긴 꼴. 짧은 줄은 cleanup/steps/output.ts 와 handoff-cleanup.ts 의 규칙이 바꾼다):
//     옛 handoff 를 옮길 것 <옛 경로> -> <새 경로>                       짧은 줄 WOULD-MOVE <옛> <새>
//     옛 handoff 옮김 <옛 경로> -> <새 경로>                             짧은 줄 MOVED <옛> <새>
//     옛 handoff 를 휴지통으로 옮길 것 <옛 경로>: <이유>                  짧은 줄 WOULD-REMOVE <옛>
//     옛 handoff 휴지통으로 옮김 <옛 경로> -> <휴지통 경로>: <이유>       짧은 줄 REMOVED <옛>
//     옛 handoff 를 남긴다 <옛 경로>: <이유>                              짧은 줄 KEPT <옛> <이유>
//     경고: 옛 handoff/ 가 다시 생겼다. 옮긴다                           짧은 줄 LEGACY-HANDOFF-REAPPEARED
// 대응 기록 <orch>/state/from-workers-moves.json: { migratedAt, moves: [{ from, to, at, trashed? }] }. from, to 는 절대경로이고 파일마다 한 줄이다.
//     휴지통으로 간 파일은 to 가 휴지통 경로이고 trashed 가 참이다. 쓰기는 이 파일 옆 .lock 을 잡고(modules/file-lock.ts) 한다.
//     pruneMoves 가 to 가 없어진 항목을 지우고, moves 가 비면 파일을 지운다. 두 정리가 --apply 일 때 끝에 부른다.
// 거절(legacyHandoffRefusal): 받은 경로가 옛 폴더 안이면 대응을 찾아 새 경로를 알리는 문구를 돌려준다. 부르는 명령이 stderr 에 내고 2 로 끝난다.

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import type { RetentionCandidate } from "./folder-retention.ts"
import { NAMES, orchDir, pathOf } from "../paths.ts"

export const LEGACY_DIR = "handoff"
export const REAPPEARED = "경고: 옛 handoff/ 가 다시 생겼다. 옮긴다"

export type Move = { from: string; to: string; at: string; trashed?: boolean }
export type Moves = { migratedAt: string; moves: Move[] }

export function legacyDir(repo: string): string {
  return join(orchDir(repo), LEGACY_DIR)
}

export function movesFile(repo: string): string {
  return join(pathOf("state", repo), "from-workers-moves.json")
}

function markerFile(repo: string): string {
  return join(pathOf("state", repo), "from-workers-moved")
}

function kind(path: string): "file" | "dir" | "other" | null {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other"
  } catch {
    return null
  }
}

function within(path: string, dir: string): boolean {
  const rel = relative(dir, path)
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export function readMoves(repo: string): Moves | null {
  let text: string
  try {
    text = readFileSync(movesFile(repo), "utf8")
  } catch {
    return null
  }
  try {
    const data = JSON.parse(text) as Partial<Moves>
    const moves = Array.isArray(data.moves) ? data.moves.filter((m): m is Move => typeof m?.from === "string" && typeof m?.to === "string") : []
    return { migratedAt: typeof data.migratedAt === "string" ? data.migratedAt : "", moves }
  } catch {
    return null
  }
}

function writeMoves(repo: string, data: Moves): void {
  const file = movesFile(repo)
  if (!data.moves.length) {
    rmSync(file, { force: true })
    return
  }
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`)
  renameSync(temporary, file)
}

function withMoves<T>(repo: string, work: () => T): T {
  mkdirSync(pathOf("state", repo), { recursive: true })
  return withFileLock(movesFile(repo), work)
}

// 새 자리에 같은 이름이 있으면 확장자 앞에 번호를 넣는다
function freeTarget(target: string): string {
  if (kind(target) === null) return target
  const ext = extname(target)
  const stem = target.slice(0, target.length - ext.length)
  for (let n = 2; ; n += 1) {
    const next = `${stem}.${n}${ext}`
    if (kind(next) === null) return next
  }
}

function moveOne(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true })
  try {
    renameSync(source, target)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e
    cpSync(source, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
    rmSync(source, { recursive: true })
  }
}

// 폴더 안의 파일(심볼릭 링크 포함, 폴더 제외)을 깊이 순으로 모은다
function filesUnder(path: string): string[] {
  const type = kind(path)
  if (type === null) return []
  if (type !== "dir") return [path]
  return readdirSync(path)
    .sort()
    .flatMap((name) => filesUnder(join(path, name)))
}

// 빈 폴더를 아래에서부터 지운다. 파일이 남은 폴더는 남긴다
function removeEmpty(path: string): void {
  if (kind(path) !== "dir") return
  for (const name of readdirSync(path)) removeEmpty(join(path, name))
  try {
    rmdirSync(path)
  } catch {
    /* 비지 않았다 */
  }
}

export type MigrateOptions = {
  apply: boolean
  // 휴지통 폴더
  trash: string
  log: (line: string) => void
  // 지금 규칙으로 정리할 항목. PR 상태를 읽지 못했으면 null(모두 새 자리로 옮긴다)
  judge: (dir: string) => RetentionCandidate[] | null
  // 이유 문구
  why: (candidate: RetentionCandidate) => string
}

// 옛 폴더를 옮긴다. 옮긴(옮길) 파일 수를 돌려준다
export function migrateLegacyHandoff(repo: string, opts: MigrateOptions): number {
  const legacy = legacyDir(repo)
  if (kind(legacy) !== "dir") return 0
  const { apply, log } = opts
  if (existsSync(markerFile(repo))) log(REAPPEARED)
  const target = pathOf("from-workers", repo)
  const candidates = opts.judge(legacy) ?? []
  const trashed = new Map(candidates.map((c) => [c.path, c]))
  const run = (): number => {
    const data = apply ? (readMoves(repo) ?? { migratedAt: new Date().toISOString(), moves: [] }) : null
    let count = 0
    const record = (move: Move) => {
      if (!data) return
      data.moves.push(move)
      writeMoves(repo, data)
    }
    // 휴지통으로 갈 항목을 먼저 옮긴다. 폴더째 옮기고 대응은 파일마다 남긴다
    for (const candidate of candidates) {
      const why = opts.why(candidate)
      if (!apply) {
        log(`옛 handoff 를 휴지통으로 옮길 것 ${candidate.path}: ${why}`)
        count += 1
        continue
      }
      const files = filesUnder(candidate.path)
      let base = join(opts.trash, LEGACY_DIR, relative(legacy, candidate.path))
      for (let n = 2; kind(base) !== null; n += 1) base = `${join(opts.trash, LEGACY_DIR, relative(legacy, candidate.path))}.${n}`
      try {
        moveOne(candidate.path, base)
      } catch (e) {
        log(`옛 handoff 를 남긴다 ${candidate.path}: ${(e as Error).message}`)
        continue
      }
      const at = new Date().toISOString()
      for (const file of files) record({ from: file, to: join(base, relative(candidate.path, file)), at, trashed: true })
      log(`옛 handoff 휴지통으로 옮김 ${candidate.path} -> ${base}: ${why}`)
      count += 1
    }
    for (const file of filesUnder(legacy)) {
      if ([...trashed.keys()].some((path) => file === path || within(file, path))) continue
      const wanted = join(target, relative(legacy, file))
      if (!apply) {
        log(`옛 handoff 를 옮길 것 ${file} -> ${freeTarget(wanted)}`)
        count += 1
        continue
      }
      const to = freeTarget(wanted)
      try {
        moveOne(file, to)
      } catch (e) {
        log(`옛 handoff 를 남긴다 ${file}: ${(e as Error).message}`)
        continue
      }
      record({ from: file, to, at: new Date().toISOString() })
      log(`옛 handoff 옮김 ${file} -> ${to}`)
      count += 1
    }
    if (apply) {
      removeEmpty(legacy)
      // 옮기지 못한 파일이 남았으면 표지를 쓰지 않는다. 남은 폴더를 다음 정리가 다시 생긴 것으로 잘못 알리지 않게 한다
      if (kind(legacy) === null) writeFileSync(markerFile(repo), "")
    }
    return count
  }
  return apply ? withMoves(repo, run) : run()
}

// to 가 없어진 대응을 지운다. moves 가 비면 파일을 지운다
export function pruneMoves(repo: string): void {
  if (!existsSync(movesFile(repo))) return
  withMoves(repo, () => {
    const data = readMoves(repo)
    if (!data) return
    const left = data.moves.filter((move) => kind(move.to) !== null)
    if (left.length !== data.moves.length) writeMoves(repo, { ...data, moves: left })
  })
}

// 받은 경로가 옛 폴더 안이면 거절 문구, 아니면 null. 부르는 명령은 문구를 stderr 에 내고 2 로 끝난다
export function legacyHandoffRefusal(path: string, repo: string): string | null {
  // 폴더 이름이 없으면 git 을 부르지 않는다
  if (!path.includes(LEGACY_DIR)) return null
  const legacy = legacyDir(repo)
  const full = resolve(path)
  if (!within(full, legacy) && full !== legacy) return null
  // 같은 옛 경로가 다시 생겨 두 번 옮겨졌으면 가장 최근 대응을 안내한다
  const move = readMoves(repo)?.moves.findLast((m) => m.from === full)
  if (move) return move.trashed ? `옛 handoff/ 경로다: ${full}. 휴지통으로 옮겼다: ${move.to}` : `옛 handoff/ 경로다: ${full}. 옮긴 곳: ${move.to}`
  return `옛 handoff/ 는 더 읽지 않는다: ${full}. ${join(orchDir(repo), NAMES["from-workers"])}/ 아래를 쓴다`
}

// 글 안의 절대경로 가운데 옛 폴더 안의 것마다 거절 문구
export function legacyHandoffRefusals(text: string, repo: string): string[] {
  if (!text.includes(`/${LEGACY_DIR}/`)) return []
  const legacy = legacyDir(repo)
  const found = new Set<string>()
  for (const m of text.matchAll(/\/[^\s`'"<>()[\]]+/g)) {
    const token = m[0].replace(/[.,;:]+$/, "")
    if (token.includes(`/${basename(legacy)}/`) && within(resolve(token), legacy)) found.add(token)
  }
  return [...found].map((token) => legacyHandoffRefusal(token, repo)!)
}
