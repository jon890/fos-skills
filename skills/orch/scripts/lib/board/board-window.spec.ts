// 이 세션의 /board 창이 보는 보드와 명령이 쓰는 보드를 비교하는 알림을 본다.
// 저장소는 `.git` 폴더 하나이고 git 은 repoGit 가짜가 답한다(프로세스를 띄우지 않는다)
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { launchBoardNotice, otherBoardNotice, windowBoard } from "./board-window.ts"
import { withRun, type Runner } from "../proc.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"

const refuse: Runner = (argv) => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

const answer = repoGit(refuse)

const faked = <T>(action: () => T): T =>
  withGitExec(
    (args, opts) => answer(["git", ...args], { cwd: opts.cwd }),
    () => withRun(answer, action),
  )

const shown = () => faked(() => windowBoard())
const written = (repo: string) => faked(() => otherBoardNotice(repo, board(repo)))
const launched = (repo: string, text: string) => faked(() => launchBoardNotice(repo, text))

const KEYS = ["ORCH_SESSION_ROOT", "ORCH_SESSION_ROOT_ID", "CLAUDE_CODE_SESSION_ID", "ORCH_SESSION_CWD", "ORCH_DIR", "HOME"] as const
let root: string, home: string, main: string, other: string
let saved: Record<string, string | undefined>
const board = (repo: string) => join(repo, ".orch/board.json")

function save(repo: string) {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(board(repo), JSON.stringify({ items: [] }))
}

function config(repo: string, text: string) {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/config.json"), text)
}

// 이 세션을 그 폴더에서 띄웠다
function startedIn(dir: string) {
  process.env.ORCH_SESSION_ROOT = dir
  process.env.ORCH_SESSION_ROOT_ID = "s1"
  process.env.CLAUDE_CODE_SESSION_ID = "s1"
}

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
  for (const key of KEYS) delete process.env[key]
  root = realpathSync(mkdtempSync(join(tmpdir(), "board-window-")))
  home = join(root, "home")
  main = join(root, "main")
  other = join(root, "other")
  mkdirSync(home)
  for (const repo of [main, other]) mkdirSync(join(repo, ".git"), { recursive: true })
  process.env.HOME = home
})
afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(root, { recursive: true, force: true })
})

test("git 밖 홈에서 띄운 세션이 저장소 보드에 쓰면 창이 보는 홈 보드와 맞추는 설정 명령을 알린다", () => {
  startedIn(home)
  const notice = String(written(main))
  assert.ok(notice.startsWith(`BOARD-OTHER ${board(main)}: `), notice)
  assert.ok(notice.includes(`orch config set finish.board ${board(home)} --repo ${main}`), notice)
})

test("창이 보는 보드에 쓰면 알리지 않는다: 같은 저장소, 그 워크트리, finish.board 를 같은 파일로 맞춘 저장소", () => {
  startedIn(main)
  assert.equal(written(main), null)
  const worktree = join(root, "wt")
  linkedWorktree(main, worktree)
  startedIn(worktree)
  assert.equal(written(main), null)
  save(main)
  config(other, JSON.stringify({ finish: { board: board(main) } }))
  assert.equal(launched(other, "# 일\n\n보드 항목 id: a\n"), null)
})

test("띄운 폴더를 모르면 창이 보는 보드를 짐작하지 않는다: 변수 없음, 물려받은 값, 지워진 폴더, 깨진 설정", () => {
  process.env.ORCH_SESSION_CWD = other
  assert.equal(shown(), null)
  startedIn(other)
  assert.equal(shown(), board(other))
  process.env.CLAUDE_CODE_SESSION_ID = "child"
  assert.equal(shown(), null)
  startedIn(join(root, "gone"))
  assert.equal(shown(), null)
  config(other, "{broken")
  startedIn(other)
  assert.equal(shown(), null)
})

test("대상 저장소에 보드가 없으면 지시서의 항목 id 로 BOARD-MISS 를 알리고, 창을 모르면 보드 경로를 짐작하지 않는다", () => {
  const text = "# 일\n\n보드 항목 id: pg-batch\n"
  const unknown = String(launched(other, text))
  assert.ok(unknown.startsWith(`BOARD-MISS pg-batch ${board(other)}: `), unknown)
  assert.match(unknown, /<코디네이터 보드 파일>/)
  save(main)
  startedIn(main)
  const known = String(launched(other, text))
  assert.ok(known.includes(`orch config set finish.board ${board(main)} --repo ${other}`), known)
  assert.match(String(launched(other, "# 일\n")), /^BOARD-MISS - /)
})

test("보드를 쓰지 않는 저장소의 띄우기와 보드 항목 없음을 적은 지시서는 알리지 않는다", () => {
  startedIn(other)
  assert.equal(launched(other, "# 일\n"), null)
  save(main)
  startedIn(main)
  assert.equal(launched(other, "# 일\n\n보드 항목 없음: 조사만 한다\n"), null)
})

test("대상 저장소의 보드에 붙었지만 창이 다른 보드를 보면 BOARD-OTHER 를 알린다", () => {
  save(main)
  save(other)
  startedIn(main)
  assert.match(String(launched(other, "# 일\n\n보드 항목 id: a\n")), /^BOARD-OTHER /)
})
