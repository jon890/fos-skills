// 대화 기록 회수는 임시 폴더와 대역으로 본다. 루프 프로세스와 delete_sessions CLI 는 띄우지 않는다.
import "../../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { ConfigError } from "../../core/config.ts"
import { LockTimeout } from "../../../../../modules/file-lock.ts"
import { processItem } from "../../../../machine-cleanup/scripts/delete_sessions.ts"
import { findOrphanSessions, folderStats, type Orphan } from "../../../../machine-cleanup/scripts/lib/session_survey.ts"
import { withRun } from "../../lib/proc.ts"
import type { StepContext, StepState } from "./context.ts"
import { classifyOrchWorktree, reclaimOrchSessions, reclaimScope, reclaimSessions, runSessionReclaim, type SessionReclaimIo, type WorktreeProbe } from "./session-reclaim.ts"
import { parseSessionReclaim, type ReclaimRuns } from "./session-reclaim.schema.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "session-reclaim-"))
  roots.push(root)
  return root
}

function existsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function layout(root: string) {
  const main = join(root, "repo")
  mkdirSync(join(main, ".orch"), { recursive: true })
  const cwd = join(main, "worktrees", "repo", "gone")
  const projects = join(root, "projects")
  mkdirSync(projects)
  return { main, cwd, projects }
}

function probe(main: string, git: string | null = join(main, ".git")): WorktreeProbe & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    gitCommon(dir) {
      calls.push(dir)
      return dir === main ? git : null
    },
    existsDir,
  }
}

function writeSession(projects: string, name: string, cwd: string, seconds: number): Orphan {
  const path = join(projects, name)
  mkdirSync(path)
  const file = join(path, "a.jsonl")
  writeFileSync(file, `${JSON.stringify({ cwd })}\n`)
  const when = new Date(seconds * 1000)
  utimesSync(file, when, when)
  const [size, newest] = folderStats(path)
  assert.notEqual(newest, null)
  return { path, cwd, newest_mtime: newest as number, size_bytes: size }
}

test("워크트리 루트가 없고 보관 기간이 지난 orch 기록만 지우고 개수와 바이트를 로그에 남긴다", () => {
  const root = tempRoot()
  const { main, cwd, projects } = layout(root)
  const item = writeSession(projects, "old", cwd, 1_700_000_000)
  const surveyedAt = item.newest_mtime + 15 * 86400
  const lines: string[] = []
  const seen: string[] = []
  const result = reclaimOrchSessions({
    orphans: [item],
    base: projects,
    surveyedAt,
    keepDays: 14,
    classify: (path) => classifyOrchWorktree(path, {}, probe(main)),
    processItem: (...args) => {
      seen.push(args[0].path)
      return processItem(...args)
    },
    log: (line) => lines.push(line),
  })
  assert.equal(result.deleted, 1)
  assert.equal(existsDir(item.path), false)
  assert.deepEqual(lines, [`SESSION-RECLAIM 지움 1개 ${item.size_bytes}바이트`])
  assert.deepEqual(seen, [item.path])
})

test("폴더 하나를 지우지 못해도 다음 기록을 지우고 실패 로그만 남긴다", () => {
  const root = tempRoot()
  const { cwd, projects } = layout(root)
  const first = writeSession(projects, "bad", cwd, 1_700_000_000)
  const second = writeSession(projects, "good", cwd, 1_700_000_000)
  const surveyedAt = first.newest_mtime + 15 * 86400
  const lines: string[] = []
  const result = reclaimOrchSessions({
    orphans: [first, second],
    base: projects,
    surveyedAt,
    keepDays: 14,
    classify: () => "delete",
    processItem,
    remove: (path) => {
      if (path === first.path) throw new Error("지울 수 없음")
      rmSync(path, { recursive: true })
    },
    log: (line) => lines.push(line),
  })
  assert.equal(result.deleted, 1)
  assert.equal(result.failures, 1)
  assert.equal(result.bytes, second.size_bytes)
  assert.equal(existsDir(first.path), true)
  assert.equal(existsDir(second.path), false)
  assert.match(lines[0], new RegExp(`SESSION-RECLAIM-FAIL ${first.path}`))
  assert.equal(lines[1], `SESSION-RECLAIM 지움 1개 ${second.size_bytes}바이트`)
})

test("보관 기간 안이면 유지하고 합계 로그를 내지 않는다", () => {
  const root = tempRoot()
  const { cwd, projects } = layout(root)
  const item = writeSession(projects, "new", cwd, 1_700_000_000)
  const lines: string[] = []
  const result = reclaimOrchSessions({
    orphans: [item],
    base: projects,
    surveyedAt: item.newest_mtime,
    keepDays: 14,
    classify: () => "delete",
    processItem,
    log: (line) => lines.push(line),
  })
  assert.equal(result.deleted, 0)
  assert.deepEqual(lines, [])
  assert.equal(existsDir(item.path), true)
})

test("조사 뒤 cwd 가 다시 생기면 기록을 유지한다", () => {
  const root = tempRoot()
  const { cwd, projects } = layout(root)
  const item = writeSession(projects, "back", cwd, 1_700_000_000)
  const lines: string[] = []
  const result = reclaimOrchSessions({
    orphans: [item],
    base: projects,
    surveyedAt: item.newest_mtime + 15 * 86400,
    keepDays: 14,
    classify: (path) => {
      mkdirSync(path, { recursive: true })
      return "delete"
    },
    processItem,
    log: (line) => lines.push(line),
  })
  assert.equal(result.deleted, 0)
  assert.deepEqual(lines, [])
  assert.equal(existsDir(item.path), true)
})

test("조사 뒤 기록 파일의 수정 시각이 바뀌면 기록을 유지한다", () => {
  const root = tempRoot()
  const { cwd, projects } = layout(root)
  const item = writeSession(projects, "touched", cwd, 1_700_000_000)
  writeFileSync(join(item.path, "a.jsonl"), `${JSON.stringify({ cwd })}\n다시\n`)
  const lines: string[] = []
  const result = reclaimOrchSessions({
    orphans: [item],
    base: projects,
    surveyedAt: item.newest_mtime + 15 * 86400,
    keepDays: 14,
    classify: () => "delete",
    processItem,
    log: (line) => lines.push(line),
  })
  assert.equal(result.deleted, 0)
  assert.deepEqual(lines, [])
  assert.equal(existsDir(item.path), true)
})

test("worktrees 밖이거나 git 을 확인하지 못하거나 워크트리 루트가 남으면 지우지 않는다", () => {
  const root = tempRoot()
  const { main, cwd, projects } = layout(root)
  const outside = join(main, "src", "gone")
  const calls: string[] = []
  assert.equal(classifyOrchWorktree(outside, {}, probe(main)), "skip")
  assert.equal(classifyOrchWorktree(cwd, {}, probe(main, null)), "skip")
  const nested = join(main, "nested", "missing")
  const once = probe(main, null)
  once.gitCommon = (dir) => {
    calls.push(dir)
    return null
  }
  once.existsDir = (path) => path === join(main, "nested") || path === main
  assert.equal(classifyOrchWorktree(nested, {}, once), "skip")
  assert.deepEqual(calls, [join(main, "nested")])
  mkdirSync(cwd, { recursive: true })
  assert.equal(classifyOrchWorktree(cwd, {}, probe(main)), "skip")
  const seen: string[] = []
  reclaimOrchSessions({
    orphans: [writeSession(projects, "stay", outside, 1_700_000_000)],
    base: projects,
    surveyedAt: 1_700_000_000 + 15 * 86400,
    keepDays: 14,
    classify: (path) => classifyOrchWorktree(path, {}, probe(main)),
    processItem: (...args) => {
      seen.push(args[0].path)
      return processItem(...args)
    },
    log: () => {},
  })
  assert.deepEqual(seen, [])
})

test("orch 표시가 없거나 ORCH_DIR 이 주 checkout 자신이면 지우지 않는다", () => {
  const root = tempRoot()
  const { main, cwd } = layout(root)
  rmSync(join(main, ".orch"), { recursive: true })
  assert.equal(classifyOrchWorktree(cwd, {}, probe(main)), "skip")
  assert.equal(classifyOrchWorktree(cwd, { ORCH_DIR: main }, probe(main)), "skip")
  assert.equal(classifyOrchWorktree(cwd, { ORCH_DIR: join(main, "custom") }, probe(main)), "delete")
})

// 어느 폴더에서 물어도 주 checkout 의 git 이라고 답한다. 경로와 폴더를 보는 조건만 가른다
const found = (main: string, over: Partial<WorktreeProbe> = {}): WorktreeProbe => ({ gitCommon: () => join(main, ".git"), existsDir, ...over })

test("orch 가 만든 워크트리 자리의 사라진 폴더만 지우고, 워크트리가 남았거나 자리가 다르면 지우지 않는다", () => {
  const root = tempRoot()
  const { main, cwd } = layout(root)
  assert.equal(classifyOrchWorktree(cwd, {}, found(main)), "delete")
  mkdirSync(join(main, "worktrees", "repo", "live"), { recursive: true })
  for (const kept of [
    join(main, "worktrees", "repo", "live", "gone"),
    join(main, "src", "repo", "gone"),
    join(main, "worktrees", "other", "gone"),
    join(main, "worktrees", "repo"),
    join(root, "worktrees", "repo", "gone"),
  ]) {
    assert.equal(classifyOrchWorktree(kept, {}, found(main)), "skip", kept)
  }
  assert.equal(classifyOrchWorktree(cwd, {}, found(main, { gitCommon: () => join(main, "repo.git") })), "skip", "주 checkout 의 .git 폴더가 아니다")
})

test("작업 폴더를 정하지 못한 저장소의 대화 기록은 지우지 않고, 정한 뒤에 지운다", () => {
  const { main, cwd } = layout(tempRoot())
  const put = (rel: string) => {
    mkdirSync(join(main, rel, ".."), { recursive: true })
    writeFileSync(join(main, rel), "{}")
  }
  put(".orch/store-gate/folder-move.json")
  assert.equal(classifyOrchWorktree(cwd, {}, found(main)), "skip", "이름을 바꾸는 중이다")
  assert.equal(classifyOrchWorktree(cwd, { ORCH_DIR: ".orch" }, found(main)), "skip", "ORCH_DIR 로 적어도 같다")
  rmSync(join(main, ".orch/store-gate"), { recursive: true })
  assert.equal(classifyOrchWorktree(cwd, {}, found(main)), "delete")
  put(".foreman/store-gate/root.json")
  put(".orch/state/loop.json")
  withRun(
    () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
    () => assert.equal(classifyOrchWorktree(cwd, {}, found(main)), "skip", "옮긴 뒤 .orch 에 상태가 다시 생겼다"),
  )
  rmSync(join(main, ".orch"), { recursive: true })
  assert.equal(classifyOrchWorktree(cwd, {}, found(main)), "delete", "옮긴 저장소다")
})

test("남은 상위 폴더가 하나도 없으면 지우지 않는다", () => {
  const { main, cwd } = layout(tempRoot())
  assert.equal(classifyOrchWorktree(cwd, { ORCH_DIR: join(main, "state") }, found(main, { existsDir: () => false })), "skip")
})

test("ORCH_DIR 은 홈과 상대 경로를 푼 자리가 주 checkout 안일 때만 orch 저장소로 본다", () => {
  const root = tempRoot()
  const { main, cwd } = layout(root)
  rmSync(join(main, ".orch"), { recursive: true })
  const saved = process.env.HOME
  process.env.HOME = join(root, "home")
  try {
    assert.equal(classifyOrchWorktree(cwd, { ORCH_DIR: "state" }, found(main)), "delete")
    for (const outside of ["~", "~/state", root, join(root, "state")]) assert.equal(classifyOrchWorktree(cwd, { ORCH_DIR: outside }, found(main)), "skip", outside)
  } finally {
    if (saved === undefined) delete process.env.HOME
    else process.env.HOME = saved
  }
})

test("목록에 없는 기록 폴더는 지우지 않고 디스크에 남긴다", () => {
  const root = tempRoot()
  const { cwd, projects } = layout(root)
  const listed = writeSession(projects, "listed", cwd, 1_700_000_000)
  const extra = writeSession(projects, "extra", cwd, 1_700_000_000)
  const seen: string[] = []
  reclaimOrchSessions({
    orphans: [listed],
    base: projects,
    surveyedAt: listed.newest_mtime + 15 * 86400,
    keepDays: 14,
    classify: () => "delete",
    processItem: (...args) => {
      seen.push(args[0].path)
      return processItem(...args)
    },
    log: () => {},
  })
  assert.deepEqual(seen, [listed.path])
  assert.equal(existsDir(extra.path), true)
})

test("보관을 끄면 잠금과 목록 조회와 삭제를 하지 않는다", () => {
  let locked = false
  let listed = false
  let removed = false
  const io = harness({
    keepDays: () => false,
    lock: (work) => {
      locked = true
      return work()
    },
    findOrphans: () => {
      listed = true
      return []
    },
    processItem: (...args) => {
      removed = true
      return processItem(...args)
    },
  })
  runSessionReclaim(io)
  assert.equal(locked, false)
  assert.equal(listed, false)
  assert.equal(removed, false)
  const direct = reclaimOrchSessions({
    orphans: [{ path: "/tmp/nope", cwd: "/tmp/gone", newest_mtime: 0, size_bytes: 3 }],
    base: "/tmp/projects",
    surveyedAt: 20 * 86400,
    keepDays: false,
    classify: () => "delete",
    processItem: () => {
      removed = true
      return { path: "/tmp/nope", status: "삭제", detail: "", size_bytes: 3 }
    },
    log: () => {},
  })
  assert.deepEqual(direct, { deleted: 0, bytes: 0, failures: 0 })
  assert.equal(removed, false)
})

test("설정이 없으면 보관 일수 14로 삭제 함수를 부른다", () => {
  const item = { path: "/tmp/one", cwd: "/tmp/gone", newest_mtime: 0, size_bytes: 4 }
  const args: unknown[] = []
  runSessionReclaim(
    harness({
      keepDays: () => 14,
      findOrphans: () => [item],
      classify: () => "delete",
      processItem: (...received) => {
        args.push(...received)
        return { path: item.path, status: "유지", detail: "", size_bytes: 4 }
      },
    }),
  )
  assert.equal(args[2], 14)
  assert.equal(args.length, 5)
})

test("머신 설정 절이 틀리면 지우지 않고 설정 건너뜀을 남긴다", () => {
  const lines: string[] = []
  let removed = false
  runSessionReclaim(
    harness({
      keepDays: () => {
        throw new ConfigError("machine.session_keep_days: 양의 정수이거나 false 여야 한다")
      },
      processItem: (...args) => {
        removed = true
        return processItem(...args)
      },
      log: (line) => lines.push(line),
    }),
  )
  assert.equal(removed, false)
  assert.match(lines[0], /SESSION-RECLAIM-SKIP config/)
})

test("보관 일수를 읽다 난 설정 아닌 오류는 삼키지 않는다", () => {
  const io = harness({
    keepDays: () => {
      throw new TypeError("읽기 실패")
    },
  })
  assert.throws(() => runSessionReclaim(io), TypeError)
})

test("잠금을 못 잡으면 지우지 않고 잠금 건너뜀을 남긴다", () => {
  const lines: string[] = []
  let removed = false
  runSessionReclaim(
    harness({
      lock: () => {
        throw new LockTimeout("busy")
      },
      processItem: () => {
        removed = true
        return { path: "/tmp/one", status: "삭제", detail: "", size_bytes: 1 }
      },
      log: (line) => lines.push(line),
    }),
  )
  assert.equal(removed, false)
  assert.deepEqual(lines, ["SESSION-RECLAIM-SKIP lock"])
})

test("기록 폴더가 없으면 로그 없이 돌아간다", () => {
  const lines: string[] = []
  let removed = false
  runSessionReclaim(
    harness({
      projectsDir: () => {
        throw new Error("없는 폴더")
      },
      processItem: () => {
        removed = true
        return { path: "/tmp/one", status: "삭제", detail: "", size_bytes: 1 }
      },
      log: (line) => lines.push(line),
    }),
  )
  assert.equal(removed, false)
  assert.deepEqual(lines, [])
})

test("대화 기록 단계 소스에 캐시와 휴지통과 볼륨 삭제 호출이 없다", () => {
  const source = readFileSync(fileURLToPath(new URL("./session-reclaim.ts", import.meta.url)), "utf8")
  for (const text of ["builder-prune", "delete_trash", "npm cache", "docker volume"]) assert.equal(source.includes(text), false, text)
})

const SCOPE = reclaimScope("/tmp/projects", {})

// 여러 저장소의 루프가 함께 보는 마지막 회수 기록과 시계의 대역
function machine(over: Partial<SessionReclaimIo> = {}) {
  const seen = { now: 1_800_000_000, scans: 0, saved: {} as ReclaimRuns, lines: [] as string[] }
  const io = harness({
    nowSec: () => seen.now,
    readRuns: () => seen.saved,
    writeRuns: (runs) => {
      seen.saved = runs
    },
    findOrphans: () => {
      seen.scans += 1
      return []
    },
    log: (line) => seen.lines.push(line),
    ...over,
  })
  return { seen, tick: () => runSessionReclaim(io) }
}

test("여러 루프가 틱을 돌아도 기록 폴더는 하루에 한 번만 훑는다", () => {
  const { seen, tick } = machine()
  tick()
  tick()
  seen.now += 86_400 - 1
  tick()
  assert.equal(seen.scans, 1)
  seen.now += 1
  tick()
  assert.equal(seen.scans, 2)
})

test("오늘 이미 돌았으면 잠금을 잡지 않는다", () => {
  let locked = false
  const { tick } = machine({
    readRuns: () => ({ [SCOPE]: { finished_at: 1_800_000_000_000, keep_days: 14 } }),
    lock: (work) => {
      locked = true
      return work()
    },
  })
  tick()
  assert.equal(locked, false)
})

test("잠금을 기다리는 사이 다른 루프가 끝냈으면 다시 훑지 않는다", () => {
  const { seen, tick } = machine({
    lock: (work) => {
      seen.saved = { [SCOPE]: { finished_at: seen.now * 1000, keep_days: 14 } }
      return work()
    },
  })
  tick()
  assert.equal(seen.scans, 0)
})

test("도중에 실패하면 돈 것으로 치지 않고 다음 틱에 다시 훑는다", () => {
  let scans = 0
  const { seen, tick } = machine({
    findOrphans: () => {
      scans += 1
      if (scans === 1) throw new Error("읽기 실패")
      return []
    },
  })
  tick()
  assert.deepEqual(seen.saved, {})
  assert.deepEqual(seen.lines, ["SESSION-RECLAIM-SKIP 읽기 실패"])
  tick()
  assert.equal(scans, 2)
  assert.deepEqual(seen.saved, { [SCOPE]: { finished_at: seen.now * 1000, keep_days: 14 } })
})

test("잠금을 못 잡았거나 기록 폴더가 없으면 돈 것으로 치지 않는다", () => {
  const locked = machine({
    lock: () => {
      throw new LockTimeout("busy")
    },
  })
  locked.tick()
  assert.deepEqual(locked.seen.saved, {})
  const missing = machine({
    projectsDir: () => {
      throw new Error("없는 폴더")
    },
  })
  missing.tick()
  assert.deepEqual(missing.seen.saved, {})
})

test("보관 일수를 바꾸면 하루를 기다리지 않고 새 기간으로 훑는다", () => {
  let days = 14
  const { seen, tick } = machine({ keepDays: () => days })
  tick()
  days = 7
  tick()
  tick()
  assert.equal(seen.scans, 2)
  assert.equal(seen.saved[SCOPE]?.keep_days, 7)
})

test("마지막 회수 시각이 지금보다 뒤면 돈 적이 없는 것으로 본다", () => {
  const { seen, tick } = machine()
  seen.saved = { [SCOPE]: { finished_at: (seen.now + 60) * 1000, keep_days: 14 } }
  tick()
  assert.equal(seen.scans, 1)
})

test("시각을 쓰지 못하면 로그만 남긴다", () => {
  const { seen, tick } = machine({
    writeRuns: () => {
      throw new Error("디스크가 가득 찼다")
    },
  })
  tick()
  assert.deepEqual(seen.lines, ["SESSION-RECLAIM-FAIL write 디스크가 가득 찼다"])
})

test("보관 기간이 지났을 수 있는 폴더만 찾도록 기준 시각을 넘긴다", () => {
  const cutoffs: number[] = []
  const { seen, tick } = machine({
    findOrphans: (_base, before) => {
      cutoffs.push(before)
      return []
    },
  })
  tick()
  assert.deepEqual(cutoffs, [seen.now - 14 * 86_400])
})

// 기록 폴더와 환경 변수가 다를 수 있는 루프 하나의 실제 판정. 시각 기록은 같은 머신의 루프끼리 나눠 쓴다
function loop(shared: { now: number; saved: ReclaimRuns }, projects: string, env: NodeJS.ProcessEnv) {
  const counts = { scans: 0 }
  const tick = () =>
    runSessionReclaim(
      harness({
        nowSec: () => shared.now,
        projectsDir: () => projects,
        scope: (base) => reclaimScope(base, env),
        readRuns: () => shared.saved,
        writeRuns: (runs) => {
          shared.saved = runs
        },
        findOrphans: (base, before) => {
          counts.scans += 1
          return findOrphanSessions(base, undefined, before)
        },
        classify: (cwd) => classifyOrchWorktree(cwd, env, { gitCommon: (dir) => join(dir, ".git"), existsDir }),
      }),
    )
  return { counts, tick }
}

test("ORCH_DIR 이 다른 두 루프는 같은 날 각자 자기 저장소의 기록을 회수하고 다시 훑지 않는다", () => {
  const root = tempRoot()
  const projects = join(root, "projects")
  const [a, b] = [join(root, "a"), join(root, "b")]
  for (const dir of [projects, join(a, ".orch"), b]) mkdirSync(dir, { recursive: true })
  const itemA = writeSession(projects, "in-a", join(a, "worktrees", "a", "gone"), 1_700_000_000)
  const itemB = writeSession(projects, "in-b", join(b, "worktrees", "b", "gone"), 1_700_000_000)
  const shared = { now: 1_700_000_000 + 30 * 86_400, saved: {} as ReclaimRuns }
  const loopA = loop(shared, projects, {})
  const loopB = loop(shared, projects, { ORCH_DIR: join(b, "state-b") })
  loopA.tick()
  assert.equal(existsDir(itemA.path), false)
  assert.equal(existsDir(itemB.path), true)
  loopB.tick()
  assert.equal(existsDir(itemB.path), false)
  for (const one of [loopA, loopB, loopA, loopB]) one.tick()
  assert.deepEqual([loopA.counts.scans, loopB.counts.scans], [1, 1])
})

test("기록 폴더가 다른 두 루프는 같은 날 각자 자기 폴더를 회수하고 다시 훑지 않는다", () => {
  const root = tempRoot()
  const { cwd, projects } = layout(root)
  const other = join(root, "other", "projects")
  mkdirSync(other, { recursive: true })
  const items = [projects, other].map((base) => writeSession(base, "old", cwd, 1_700_000_000))
  const shared = { now: 1_700_000_000 + 30 * 86_400, saved: {} as ReclaimRuns }
  const loops = [loop(shared, projects, {}), loop(shared, other, {})]
  for (const one of [...loops, ...loops]) one.tick()
  assert.deepEqual(
    items.map((item) => existsDir(item.path)),
    [false, false],
  )
  assert.deepEqual(
    loops.map((one) => one.counts.scans),
    [1, 1],
  )
})

test("조건이 같은 두 루프는 하루에 한 번만 훑는다", () => {
  const { projects } = layout(tempRoot())
  const shared = { now: 1_800_000_000, saved: {} as ReclaimRuns }
  const loops = [loop(shared, projects, {}), loop(shared, projects, { ORCH_DIR: "" })]
  for (const one of [...loops, ...loops]) one.tick()
  assert.deepEqual(
    loops.map((one) => one.counts.scans),
    [1, 0],
  )
})

test("쓸 때 하루가 지났거나 지금보다 뒤인 다른 조건의 기록은 빼고 하루 안의 것은 남긴다", () => {
  const { seen, tick } = machine()
  const at = (ago: number) => ({ finished_at: (seen.now - ago) * 1000, keep_days: 14 })
  seen.saved = { old: at(86_400), future: at(-60), recent: at(60) }
  tick()
  assert.deepEqual(seen.saved, { recent: at(60), [SCOPE]: at(0) })
})

test("읽지 못하는 회수 기록은 돈 적이 없는 것이고, 틀린 항목만 뺀다", () => {
  for (const value of [null, [], "x", {}, { runs: [] }, { finished_at: 1, keep_days: 14 }]) assert.deepEqual(parseSessionReclaim(value), {})
  const good = { finished_at: 1, keep_days: 14 }
  assert.deepEqual(parseSessionReclaim({ runs: { good, a: null, b: { finished_at: "1", keep_days: 14 }, c: { finished_at: 1 }, d: { finished_at: Number.NaN, keep_days: 14 } } }), { good })
})

test("루프 단계는 머신 폴더의 시각을 조건별로 읽고 쓰며, 깨진 기록과 읽지 못한 기록 폴더에서는 다시 돈다", () => {
  const root = tempRoot()
  const file = join(root, "machine", "session-reclaim.json")
  const projects = join(root, "claude", "projects")
  const tick = () => reclaimSessions({} as StepContext, {} as StepState)
  const saved = () => Object.keys(parseSessionReclaim(JSON.parse(readFileSync(file, "utf8"))))
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude")
  try {
    mkdirSync(join(root, "claude"))
    writeFileSync(projects, "폴더가 아니다")
    tick()
    assert.equal(existsSync(file), false)
    rmSync(projects)
    mkdirSync(projects)
    tick()
    const first = readFileSync(file, "utf8")
    assert.equal(saved().length, 1)
    tick()
    assert.equal(readFileSync(file, "utf8"), first)
    writeFileSync(file, "{")
    tick()
    assert.equal(saved().length, 1)
    process.env.ORCH_DIR = join(root, "state")
    tick()
    assert.equal(saved().length, 2)
    process.env.CLAUDE_CONFIG_DIR = join(root, "other")
    mkdirSync(join(root, "other", "projects"), { recursive: true })
    tick()
    assert.equal(saved().length, 3)
  } finally {
    delete process.env.ORCH_MACHINE_DIR
    delete process.env.CLAUDE_CONFIG_DIR
    delete process.env.ORCH_DIR
  }
})

function harness(over: Partial<SessionReclaimIo>): SessionReclaimIo {
  return {
    keepDays: () => 14,
    lock: (work) => work(),
    projectsDir: () => "/tmp/projects",
    nowSec: () => 1_800_000_000,
    scope: (base) => reclaimScope(base, {}),
    readRuns: () => ({}),
    writeRuns: () => {},
    findOrphans: () => [],
    classify: () => "skip",
    processItem,
    log: () => {},
    ...over,
  }
}
