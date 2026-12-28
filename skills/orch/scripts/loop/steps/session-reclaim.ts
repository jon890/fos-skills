// 느린 틱의 대화 기록 회수. findOrphanSessions 가 준 기록 가운데 orch 워크트리에서 나온 것만 processItem 으로 지운다.
// 워크트리 루트가 남아 있거나, orch 를 쓰지 않거나, 주 checkout 을 확인하지 못하면 승인 경로에 남긴다.
// 보관 일수는 machine.session_keep_days 다. 저장소 설정은 읽지 않는다. false 면 잠금도 목록도 보지 않는다.
// 판단 조건(기록 폴더의 실제 경로와 ORCH_DIR)마다 머신에서 하루 한 번만 돈다. 끝낸 시각을 ~/.cache/orch/session-reclaim.json(형식은 session-reclaim.schema.ts)에 조건별로 적고, 조건이 같은 루프끼리 함께 본다.
// ORCH_DIR 이 다르면 지울 수 있는 저장소가 다르다. 시각 하나를 함께 쓰면 한 루프가 남긴 표시 때문에 다른 저장소의 기록이 계속 남는다.
// 도중에 실패하거나, 잠금을 못 잡거나, 기록 폴더가 없던 틱은 적지 않아 다음 틱이 다시 한다. 보관 일수가 바뀌면 하루를 기다리지 않는다.
// 폴더 하나를 지우지 못한 것은 끝까지 돈 것이다. 그 폴더는 다음 날 다시 지운다. 틱마다 다시 하면 못 지우는 폴더 하나 때문에 늘 전체를 훑는다.
// 보관 기간 안에 바뀐 파일이 있는 폴더는 기록을 읽지 않고 넘긴다.
// 나이는 조사 시각(초)으로 재고, 지우기 직전에 processItem 이 cwd 와 mtime 을 다시 본다.
// 잠금은 ~/.cache/orch/session-reclaim.lock(ORCH_MACHINE_DIR 이 있으면 그 아래, 형식은 session-reclaim-lock.schema.ts)이다. 못 잡으면 그 틱은 건너뛴다.
// 지운 개수와 바이트가 있을 때만 `SESSION-RECLAIM 지움 N개 M바이트` 를 남긴다. 실패는 `SESSION-RECLAIM-FAIL` 한 줄이고 state.errors 에 넣지 않는다.
// 기록 폴더가 없어 realpath 가 실패하면 로그 없이 돌아간다.

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { ConfigError } from "../../core/config.ts"
import { machineDir } from "../../lib/machine/machine.ts"
import { sessionKeepDays } from "../../lib/machine/machine-config.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { gitExec } from "../../../../../modules/kit/git-exec.ts"
import { LockTimeout, withFileLock } from "../../../../../modules/file-lock.ts"
import { processItem, type Remover } from "../../../../machine-cleanup/scripts/delete_sessions.ts"
import { claudeProjectsDir, findOrphanSessions, type Orphan } from "../../../../machine-cleanup/scripts/lib/session_survey.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { parseSessionReclaim, type ReclaimRun, type ReclaimRuns, type SessionReclaim } from "./session-reclaim.schema.ts"
import { log, oneLine } from "./shared.ts"
import { folderState, usesWorkFolder } from "../../lib/folder-place.ts"
import { NEW_FOLDER, OLD_FOLDER } from "../../lib/work-folder.ts"

const DAY_SEC = 86_400

export type WorktreeProbe = {
  gitCommon(dir: string): string | null
  existsDir(path: string): boolean
}

type Classify = (cwd: string) => "delete" | "skip"

type ReclaimDeps = {
  orphans: Orphan[]
  base: string
  surveyedAt: number
  keepDays: number | false
  classify: Classify
  processItem: typeof processItem
  log: (line: string) => void
  remove?: Remover
}

export type SessionReclaimIo = {
  keepDays: () => number | false
  lock: <T>(work: () => T) => T
  projectsDir: () => string
  nowSec: () => number
  // 이 루프의 판단 조건을 나타내는 키(reclaimScope)
  scope: (base: string) => string
  readRuns: () => ReclaimRuns
  writeRuns: (runs: ReclaimRuns) => void
  // newestBefore(초) 이후에 바뀐 파일이 있는 폴더는 빼고 찾는다
  findOrphans: (base: string, newestBefore: number) => Orphan[]
  classify: Classify
  processItem: typeof processItem
  log: (line: string) => void
}

function expandUser(value: string): string {
  if (value === "~") return homedir()
  return value.startsWith("~/") ? join(homedir(), value.slice(2)) : value
}

// 사라진 cwd 의 부모부터 올라 첫 존재 조상. 루트까지 없으면 null
function existingAncestor(start: string, existsDir: (path: string) => boolean): string | null {
  let dir = start
  while (!existsDir(dir)) {
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return dir
}

// 작업 폴더가 있거나 ORCH_DIR 이 주 checkout 안(자기 자신은 아님)이면 orch 저장소다
function usesOrch(root: string, env: NodeJS.ProcessEnv, existsDir: (path: string) => boolean): boolean {
  const [old, fresh] = [existsDir(join(root, OLD_FOLDER)), existsDir(join(root, NEW_FOLDER))]
  // 폴더를 정하지 못하면 지우지 않는다
  if ((old || fresh) && folderState(root).kind !== "use") return false
  // 새 이름은 다른 도구의 폴더일 수 있다
  if (old || (fresh && usesWorkFolder(root))) return true
  const configured = env.ORCH_DIR
  if (!configured) return false
  const expanded = expandUser(configured)
  const abs = isAbsolute(expanded) ? expanded : resolve(root, expanded)
  const rel = relative(root, abs)
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  return true
}

export function classifyOrchWorktree(cwd: string, env: NodeJS.ProcessEnv, probe: WorktreeProbe): "delete" | "skip" {
  const dir = existingAncestor(dirname(cwd), probe.existsDir)
  if (!dir) return "skip"
  const common = probe.gitCommon(dir)
  if (!common || !common.endsWith("/.git")) return "skip"
  const main = dirname(common)
  const rel = relative(main, cwd)
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return "skip"
  const parts = rel.split(sep)
  if (parts[0] !== "worktrees" || parts[1] !== basename(main) || !parts[2]) return "skip"
  const worktree = join(main, "worktrees", basename(main), parts[2])
  if (probe.existsDir(worktree)) return "skip"
  if (!usesOrch(main, env, probe.existsDir)) return "skip"
  return "delete"
}

export function reclaimOrchSessions(deps: ReclaimDeps): { deleted: number; bytes: number; failures: number } {
  if (deps.keepDays === false) return { deleted: 0, bytes: 0, failures: 0 }
  let deleted = 0
  let bytes = 0
  let failures = 0
  for (const item of deps.orphans) {
    if (deps.classify(item.cwd) !== "delete") continue
    const outcome = deps.remove ? deps.processItem(item, deps.base, deps.keepDays, true, deps.surveyedAt, deps.remove) : deps.processItem(item, deps.base, deps.keepDays, true, deps.surveyedAt)
    if (outcome.status === "삭제") {
      deleted += 1
      bytes += outcome.size_bytes
    } else if (outcome.status === "실패") {
      failures += 1
      deps.log(`SESSION-RECLAIM-FAIL ${outcome.path} ${outcome.detail}`)
    }
  }
  if (deleted > 0) deps.log(`SESSION-RECLAIM 지움 ${deleted}개 ${bytes}바이트`)
  return { deleted, bytes, failures }
}

// 끝낸 시각을 나눠 적는 키. 루프마다 달라 지울 대상을 바꾸는 값을 모두 넣는다. classifyOrchWorktree 가 보는 환경 변수를 더하면 여기에도 더한다
export function reclaimScope(base: string, env: NodeJS.ProcessEnv): string {
  return JSON.stringify([base, env.ORCH_DIR || null])
}

// 끝낸 지 하루가 지나지 않았는가. 시각이 지금보다 뒤면 시계가 바뀐 것이라 믿지 않는다
function withinDay(run: ReclaimRun, nowSec: number): boolean {
  const age = nowSec - run.finished_at / 1000
  return age >= 0 && age < DAY_SEC
}

export function runSessionReclaim(io: SessionReclaimIo): StepResult {
  let keepDays: number | false
  try {
    keepDays = io.keepDays()
  } catch (error) {
    if (error instanceof ConfigError) {
      io.log(`SESSION-RECLAIM-SKIP config ${oneLine(error)}`)
      return {}
    }
    throw error
  }
  if (keepDays === false) return {}
  const days = keepDays
  let base: string
  try {
    base = io.projectsDir()
  } catch {
    return {}
  }
  const scope = io.scope(base)
  // 하루 안에 같은 조건과 같은 보관 일수로 끝낸 회수가 있는가
  const doneToday = (): boolean => {
    const runs = io.readRuns()
    const last = Object.hasOwn(runs, scope) ? runs[scope] : null
    return last !== null && last.keep_days === days && withinDay(last, io.nowSec())
  }
  if (doneToday()) return {}
  try {
    io.lock(() => {
      // 앞의 확인과 잠금 사이에 다른 루프가 끝냈을 수 있다
      if (doneToday()) return
      const surveyedAt = io.nowSec()
      const orphans = io.findOrphans(base, surveyedAt - days * DAY_SEC)
      reclaimOrchSessions({
        orphans,
        base,
        surveyedAt,
        keepDays: days,
        classify: io.classify,
        processItem: io.processItem,
        log: io.log,
      })
      try {
        const now = io.nowSec()
        // 하루가 지난 기록은 없는 것과 같다. 쓸 때 빼서 맵이 늘지 않게 한다
        const runs = Object.fromEntries(Object.entries(io.readRuns()).filter(([, run]) => withinDay(run, now)))
        io.writeRuns({ ...runs, [scope]: { finished_at: Math.round(now * 1000), keep_days: days } })
      } catch (error) {
        // 회수는 끝났다. 시각이 없으면 다음 틱이 한 번 더 훑는다
        io.log(`SESSION-RECLAIM-FAIL write ${oneLine(error)}`)
      }
    })
  } catch (error) {
    if (error instanceof LockTimeout) {
      io.log("SESSION-RECLAIM-SKIP lock")
      return {}
    }
    io.log(`SESSION-RECLAIM-SKIP ${oneLine(error)}`)
  }
  return {}
}

function existsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function gitCommon(dir: string): string | null {
  // 틱 테스트는 gitExec 만 허용한다. 실패하면 그 기록은 지우지 않는다.
  const done = gitExec(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dir })
  if (done.code !== 0) return null
  return done.stdout.trim() || null
}

function readRuns(file: string): ReclaimRuns {
  try {
    return parseSessionReclaim(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return {}
  }
}

export function reclaimSessions(_ctx: StepContext, _state: StepState): StepResult {
  const file = join(machineDir(), "session-reclaim.json")
  return runSessionReclaim({
    keepDays: () => sessionKeepDays(),
    lock: (work) => withFileLock(join(machineDir(), "session-reclaim"), work, { waitMs: 0 }),
    projectsDir: () => realpathSync(claudeProjectsDir()),
    nowSec: () => Date.now() / 1000,
    scope: (base) => reclaimScope(base, process.env),
    readRuns: () => readRuns(file),
    writeRuns: (runs) => {
      writeFileAtomic(file, JSON.stringify({ runs } satisfies SessionReclaim))
    },
    findOrphans: (base, newestBefore) => {
      // findOrphanSessions 는 읽지 못한 기록 폴더를 빈 목록으로 돌려준다. 훑지 못한 것을 돈 것으로 적지 않게 먼저 던진다
      readdirSync(base)
      return findOrphanSessions(base, undefined, newestBefore)
    },
    classify: (cwd) => classifyOrchWorktree(cwd, process.env, { gitCommon, existsDir }),
    processItem,
    log,
  })
}
