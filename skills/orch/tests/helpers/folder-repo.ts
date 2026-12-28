// 작업 폴더의 이동을 보는 테스트의 임시 저장소. 메모리 git 을 쓰고, 프로세스와 worker 목록은 손으로 준다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import type { FolderLooks } from "../../scripts/lib/layout/folder-check.ts"
import type { Process } from "../../scripts/lib/layout/move-check.ts"
import { withRun, type RunResult } from "../../scripts/lib/proc.ts"
import { fakePs } from "./fake-ps.ts"

export const BUNDLE = join(import.meta.dirname, "../../../..")
const STARTED = Date.parse("2026-12-24T00:00:00Z")

const refuse = (): RunResult => ({ code: 1, stdout: "", stderr: "", timedOut: false })

export const proc = (pid: number, command: string, more: Partial<Process> = {}): Process => ({ pid, ppid: 1, started: STARTED, command, ...more })
// 이 checkout 의 orch 스크립트를 node 로 띄운 명령줄
export const orch = (script: string, args = "", bundle = BUNDLE): string => `node ${bundle}/skills/orch/${script} ${args}`.trim()

export function folderRepo() {
  const git = new MemoryGit()
  const top = tempDir("folder-repo-")
  const repo = join(top, "repo")
  const put = (rel: string, text = "{}\n"): void => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true })
    writeFileSync(join(repo, rel), text)
  }
  const track = (...files: string[]): void => {
    assert.equal(git.run(["add", "-f", ...files], { cwd: repo }).code, 0)
    assert.equal(git.run(["commit", "-m", "추적 파일"], { cwd: repo }).code, 0)
  }
  mkdirSync(repo, { recursive: true })
  assert.equal(git.run(["init"], { cwd: repo }).code, 0)
  put("a.txt", "코드\n")
  track("a.txt")
  mkdirSync(join(repo, ".git/info"), { recursive: true })
  writeFileSync(join(repo, ".git/info/exclude"), "/.orch/\n")
  put(".orch/board.json", '{"items":[]}')
  put(".orch/state/loop.json")
  put(".orch/specs/a.md", "지시서\n")
  process.env.ORCH_MACHINE_DIR = join(top, "machine")
  delete process.env.ORCH_DIR

  // 색인이 깨져 git 이 추적 목록을 내지 못하는 상황
  const listing = { broken: false }
  const state = { table: [] as Process[] | null, cwds: new Map<number, string>() as Map<number, string> | null, workers: [] as Record<string, unknown>[], asked: 0 }
  const looks: FolderLooks = {
    table: () => state.table,
    cwds: () => state.cwds,
    workers: async () => {
      state.asked++
      return state.workers
    },
  }
  return {
    top,
    repo,
    git,
    put,
    track,
    state,
    looks,
    listing,
    inGit: <T>(body: () => T): T =>
      withRun((argv, opts) => {
        if (argv[0] !== "git") return fakePs(refuse)(argv, opts)
        if (listing.broken && argv.includes("ls-files")) return { code: 128, stdout: "", stderr: "fatal: index file corrupt\n", timedOut: false }
        return git.run(argv.slice(1), opts)
      }, body),
    // 훅이 남긴 세션 표시. folder 를 주지 않으면 이동을 모르는 버전이다
    mark(pid: number, folder?: "self" | "all"): void {
      const dir = join(top, "machine/session-versions")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ marked_at: "2026-12-24T01:00:00.000Z", hook: "0.846.0", orch: "0.846.0", ...(folder ? { folder } : {}) }))
    },
    // 두 작업 폴더의 파일과 내용. 이동이 스스로 쓰는 store-gate 의 파일은 뺀다
    files(): Record<string, string> {
      return Object.fromEntries(
        readdirSync(repo, { withFileTypes: true, recursive: true })
          .filter((entry) => entry.isFile())
          .map((entry) => relative(repo, join(entry.parentPath, entry.name)))
          .filter((path) => /^\.(orch|foreman)/.test(path) && !path.includes("store-gate/"))
          .sort()
          .map((path) => [path, readFileSync(join(repo, path), "utf8")]),
      )
    },
    has: (rel: string): boolean => existsSync(join(repo, rel)),
  }
}

export type FolderRepo = ReturnType<typeof folderRepo>
