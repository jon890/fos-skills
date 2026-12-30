// 보드 맞추기 테스트가 임시 보드와 GitHub·git 메모리 모델로 board-sync 진입점을 부른다.
//
// 메모리 모델(fixtures/board-github.ts)은 작업 폴더의 state.json(아래 states)에서 PR 번호의 상태를 읽는다. 없는 번호는 조회 실패다.
// 값이 문자열이면 그 상태이고 draft 는 아니다. `{state, isDraft}` 객체면 그 값을 그대로 낸다.
// board-sync 는 보드 저장소(modules/work-board/store.ts)를 프로세스 안에서 불러 항목을 고친다.
// state.editOnce({ board, id, fields, firstLine })가 있으면 메모리 모델이 첫 조회 때 한 번 보드를 고친다. 조회 중 사람이 고친 경우를 재현한다.

import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { gitTop, withGitTop } from "../../../../modules/work-board/path.ts"
import { main } from "../../scripts/board/board-sync.ts"
import { withLocker } from "../../scripts/lib/flock.ts"
import { withBoardGitHub } from "../fixtures/board-github.ts"
import { memoryLock } from "./heavy-slot-world.ts"
import { inProcess } from "./in-process.ts"

export type Json = Record<string, unknown>
type Result = { code: number; stdout: string; stderr: string }

export let tmp: string
export let board: string
export let states: Record<string, unknown>
let memoryGit: MemoryGit
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "board-sync-")))
  board = join(tmp, "board.json")
  states = {}
  memoryGit = new MemoryGit()
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

export async function run(args: string[], opts: { env?: Record<string, string>; command?: (argv: string[]) => number | Promise<number>; locks?: ReturnType<typeof memoryLock> } = {}): Promise<Result> {
  const orca = join(tmp, "orca")
  // git 밖 폴더의 기본 보드는 홈 보드다(modules/work-board/path.ts 의 boardRoot). 저장소가 아닌 임시 폴더를 넘겨도 홈으로 가지 않게
  // 보드 위치만 임시 폴더로 정한다. git init 은 워크트리 목록까지 읽히게 해 worker 줄의 결과를 바꾸므로 쓰지 않는다
  const topOrTmp = (cwd: string) => gitTop(cwd) || tmp
  const command = () => withBoardGitHub(tmp, () => (opts.command ?? main)(args))
  const result = await inProcess(() => withLocker((opts.locks ?? memoryLock()).lock, () => withGitTop(topOrTmp, command)), {
    cwd: tmp,
    // 시각 대기를 푼 단계의 기록이 이 맥의 orch 머신 폴더에 쓰이지 않게 임시 폴더로 정한다
    env: { ORCA: orca, ORCH_MACHINE_DIR: join(tmp, "machine"), ...opts.env },
    runner: ([command, ...argv], call, refuse) => {
      if (command === "git") return memoryGit.run(argv, call)
      if (command === orca && argv[0] === "repo" && argv[1] === "list") {
        const { repos } = JSON.parse(readFileSync(join(tmp, "state.json"), "utf8"))
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { repos: repos ?? [] } }), stderr: "", timedOut: false }
      }
      if (command !== orca || !(argv.includes("worker-show") || argv.includes("worker-list"))) return refuse([command, ...argv])
      const { dispatches, workers } = JSON.parse(readFileSync(join(tmp, "state.json"), "utf8"))
      // worker-list 는 state.json 에 workers 를 둔 테스트만 답한다. 배열이면 그 행이고, 글이면 그 이유로 실패한다
      if (argv.includes("worker-list")) {
        if (workers === undefined) return refuse([command, ...argv])
        const listed = Array.isArray(workers) ? { ok: true, result: { workers } } : { ok: false, error: { code: "runtime_unavailable", message: workers } }
        return { code: listed.ok ? 0 : 1, stdout: JSON.stringify(listed) + "\n", stderr: "", timedOut: false }
      }
      appendFileSync(join(tmp, "orca-calls.log"), argv.join(" ") + "\n")
      const id = argv[argv.indexOf("--dispatch") + 1]
      const status = dispatches?.[id]
      const reply = status === undefined ? { ok: false, error: { code: "dispatch_not_found", message: `Dispatch ${id} was not found.` } } : { ok: true, result: { dispatch: { id, status } } }
      return { code: reply.ok ? 0 : 1, stdout: JSON.stringify(reply) + "\n", stderr: "", timedOut: false }
    },
  })
  assert.deepEqual(result.spawned, [])
  return result
}

export function git(repo: string, ...args: string[]): string {
  const result = memoryGit.run(args, { cwd: repo })
  assert.equal(result.code, 0, result.stderr)
  return result.stdout.trim()
}

export function gitRepo(repo = tmp): void {
  git(repo, "init", "-q", "-b", "main")
  git(repo, "commit", "--allow-empty", "-qm", "init")
}

// 설계 머지의 머지 커밋을 만든다. 보드 맞추기가 그 커밋의 설계 문서에서 PR 나눔 표를 읽는다(lib/board/design-table.ts).
// files 는 { 경로: 글 } 이고, 비우면 설계 문서가 없는 커밋이라 표가 없는 것으로 읽힌다
export function mergeCommit(pr: string, files: Record<string, string> = {}): string {
  if (!existsSync(join(tmp, ".git"))) git(tmp, "init", "-q", "-b", "main")
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, file)), { recursive: true })
    writeFileSync(join(tmp, file), text)
    git(tmp, "add", file)
  }
  git(tmp, "commit", "--allow-empty", "-qm", `merge ${pr}`)
  const oid = git(tmp, "rev-parse", "HEAD")
  states[`merge:${pr}`] = { mergeCommit: { oid } }
  return oid
}

// 보드를 쓰고 동기화한 뒤 종료 코드와 id 별 항목을 낸다
export async function sync(items: Json[], extra: string[] = [], opts: { env?: Record<string, string> } = {}): Promise<{ code: number; board: Record<string, Json>; result: Result }> {
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  writeFileSync(board, JSON.stringify({ items }))
  const result = await run(["--board", board, "--repo", tmp, ...extra], opts)
  return { code: result.code, board: load(), result }
}

export function load(): Record<string, Json> {
  const items = (JSON.parse(readFileSync(board, "utf8")) as { items: Json[] }).items
  return Object.fromEntries(items.map((item) => [String(item.id), item]))
}

// 이 저장소가 띄운 dispatch 를 띄우기 이력에 적는다. 이력에 없는 dispatch 의 줄은 남의 줄이라, 워크트리가 안 보여도 끝내지 않는다
export function launched(...dispatches: string[]): void {
  mkdirSync(join(tmp, ".orch/state"), { recursive: true })
  const rows = dispatches.map((dispatch) => JSON.stringify({ at: "2026-01-01T00:00:00Z", dispatch, worktree: join(tmp, "wt", "x"), spec: join(tmp, "x.md") }) + "\n")
  writeFileSync(join(tmp, ".orch/state/launch-history.jsonl"), rows.join(""))
}

export const step = (text: string, done: boolean): Json => ({ text, done })

export const worker = (role: string, worktree: string, dispatch: string, extra = {}) => ({
  role,
  worktree,
  dispatch,
  branch: "feat/a",
  pr: null,
  at: "2026-01-01",
  status: "working",
  endedAt: null,
  ...extra,
})

// 테스트가 가짜 gh 의 상태를 통째로 바꿀 때 쓴다. 다른 파일에서 불러온 let 에는 대입할 수 없다
export function setStates(value: Record<string, unknown>) {
  states = value
}
