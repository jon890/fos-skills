// 대화 기록 회수는 임시 폴더와 대역으로 본다. 루프 프로세스와 delete_sessions CLI 는 띄우지 않는다.
import "../../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { ConfigError } from "../../core/config.ts"
import { LockTimeout } from "../../../../../modules/file-lock.ts"
import { processItem } from "../../../../machine-cleanup/scripts/delete_sessions.ts"
import { folderStats, type Orphan } from "../../../../machine-cleanup/scripts/lib/session_survey.ts"
import { classifyOrchWorktree, reclaimOrchSessions, runSessionReclaim, type SessionReclaimIo, type WorktreeProbe } from "./session-reclaim.ts"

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

function harness(over: Partial<SessionReclaimIo>): SessionReclaimIo {
  return {
    keepDays: () => 14,
    lock: (work) => work(),
    projectsDir: () => "/tmp/projects",
    nowSec: () => 1_800_000_000,
    findOrphans: () => [],
    classify: () => "skip",
    processItem,
    log: () => {},
    ...over,
  }
}
