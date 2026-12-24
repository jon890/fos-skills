// 느린 틱의 대화 기록 회수. findOrphanSessions 가 준 기록 가운데 orch 워크트리에서 나온 것만 processItem 으로 지운다.
// 워크트리 루트가 남아 있거나, orch 를 쓰지 않거나, 주 checkout 을 확인하지 못하면 승인 경로에 남긴다.
// 보관 일수는 machine.session_keep_days 다. 저장소 설정은 읽지 않는다. false 면 잠금도 목록도 보지 않는다.
// 나이는 조사 시각(초)으로 재고, 지우기 직전에 processItem 이 cwd 와 mtime 을 다시 본다.
// 잠금은 ~/.cache/orch/session-reclaim.lock(ORCH_MACHINE_DIR 이 있으면 그 아래, 형식은 session-reclaim-lock.schema.ts)이다. 못 잡으면 그 틱은 건너뛴다.
// 지운 개수와 바이트가 있을 때만 `SESSION-RECLAIM 지움 N개 M바이트` 를 남긴다. 실패는 `SESSION-RECLAIM-FAIL` 한 줄이고 state.errors 에 넣지 않는다.
// 기록 폴더가 없어 realpath 가 실패하면 로그 없이 돌아간다.

import { realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { ConfigError } from "../../core/config.ts"
import { machineDir } from "../../lib/machine/machine.ts"
import { sessionKeepDays } from "../../lib/machine/machine-config.ts"
import { gitExec } from "../../../../../modules/kit/git-exec.ts"
import { LockTimeout, withFileLock } from "../../../../../modules/file-lock.ts"
import { processItem, type Remover } from "../../../../machine-cleanup/scripts/delete_sessions.ts"
import { claudeProjectsDir, findOrphanSessions, type Orphan } from "../../../../machine-cleanup/scripts/lib/session_survey.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log, oneLine } from "./shared.ts"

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
  findOrphans: (base: string) => Orphan[]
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

// .orch 디렉터리가 있거나 ORCH_DIR 이 주 checkout 안(자기 자신은 아님)이면 orch 저장소다
function usesOrch(root: string, env: NodeJS.ProcessEnv, existsDir: (path: string) => boolean): boolean {
  if (existsDir(join(root, ".orch"))) return true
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
  try {
    io.lock(() => {
      let base: string
      try {
        base = io.projectsDir()
      } catch {
        return
      }
      const surveyedAt = io.nowSec()
      const orphans = io.findOrphans(base)
      reclaimOrchSessions({
        orphans,
        base,
        surveyedAt,
        keepDays,
        classify: io.classify,
        processItem: io.processItem,
        log: io.log,
      })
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

export function reclaimSessions(_ctx: StepContext, _state: StepState): StepResult {
  return runSessionReclaim({
    keepDays: () => sessionKeepDays(),
    lock: (work) => withFileLock(join(machineDir(), "session-reclaim"), work, { waitMs: 0 }),
    projectsDir: () => realpathSync(claudeProjectsDir()),
    nowSec: () => Date.now() / 1000,
    findOrphans: (base) => findOrphanSessions(base),
    classify: (cwd) => classifyOrchWorktree(cwd, process.env, { gitCommon, existsDir }),
    processItem,
    log,
  })
}
