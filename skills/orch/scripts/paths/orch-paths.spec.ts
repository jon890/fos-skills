// orch_paths.ts 명령과 옛 구조 검사, 그리고 .omc 가 없는 저장소에서 띄우기 준비 단계가 도는지 본다.
//
// 경로 규칙 자체(orchDir, pathOf, ensure, makeParent, boardPath, legacyPaths)의 사례는 paths.spec.ts 가 다룬다.
// 여기서는 셸이 부르는 명령과, 옛 구조에서 멈추거나 알리기만 하는 명령의 진입점을 본다.
// 프로세스를 띄우지 않는다. 각 명령의 main 을 in-process.ts 의 inProcess 로 부르고, git 은 modules/testkit/git-memory.ts 의
// 메모리 가짜(MemoryGit)가 답한다(lib/proc.ts 의 run 과 modules/kit/git-exec.ts 둘 다). 작업 파일은 디스크의 실제 파일이다.
// 가짜 orca 는 실행기가 빈 목록 JSON 으로 답한다. 띄우기 준비는 실제 터미널 없이 되는 부분(지시서 검사, 첫 지시 줄, 워크트리 만들기)이다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { main as specLine } from "../spec/spec-line.ts"
import { fixedRecommend, main as lintMain } from "../spec/spec-lint.ts"
import { main as makeWorktree } from "../worker/make-worktree.ts"
import { moveState, readHold } from "../lib/state-move.ts"
import { main as orchPaths } from "./orch_paths.ts"

let tmp: string
let repo: string
let g: MemoryGit

// 추천 1등 계산(routing recommend 를 자식 프로세스로 돌린다)은 이 테스트의 범위가 아니라 없음으로 둔다
const specLint = (argv: string[]) => lintMain(argv, fixedRecommend(null))

type Result = { code: number; stdout: string; stderr: string }
type Main = (argv: string[]) => number | Promise<number>

// 메모리 git 을 부르고 성공했는지 본다
function git(...args: string[]): string {
  const done = g.run(args, { cwd: tmp })
  assert.equal(done.code, 0, `git ${args.join(" ")} 실패: ${done.stdout}${done.stderr}`)
  return done.stdout.trim()
}

// 명령의 main 을 이 프로세스에서 부른다. git 은 메모리 가짜, orca 는 opts.orca 가 답하고 다른 명령은 거절한다
async function cmd(main: Main, args: string[], opts: { cwd?: string; orca?: (argv: string[]) => RunResult } = {}): Promise<Result> {
  const runner = (argv: string[], runOpts: RunOptions, refuse: Runner): RunResult => {
    // 메모리 git 에 없는 브랜치 이름 검사는 이 테스트가 쓰는 꼴(feat/a)만 실제 git 처럼 이름을 돌려준다
    if (basename(argv[0]) === "git" && argv[1] === "check-ref-format" && argv[2] === "--branch" && /^[a-z0-9][a-z0-9/-]*$/.test(argv[3] ?? "")) {
      return { code: 0, stdout: `${argv[3]}\n`, stderr: "", timedOut: false }
    }
    if (basename(argv[0]) === "git") return g.run(argv.slice(1), { cwd: runOpts.cwd })
    if (opts.orca && argv[0] === "fake-orca") return opts.orca(argv)
    return refuse(argv, runOpts)
  }
  const env = { ORCH_DIR: undefined, ORCA: opts.orca ? "fake-orca" : undefined }
  const done = await inProcess(() => withGitExec(g.exec, () => main(args)), { cwd: opts.cwd ?? tmp, env, runner })
  return { code: done.code, stdout: done.stdout, stderr: done.stderr }
}

function write(rel: string, body: string): string {
  const file = join(repo, rel)
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, body)
  return file
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-paths-")))
  repo = join(tmp, "repo")
  g = new MemoryGit()
  git("init", "-q", "-b", "main", repo)
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "init")
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe("orch_paths.ts", () => {
  test("이름의 경로 한 줄을 내고 --ensure 는 폴더를 만든다", async () => {
    let r = await cmd(orchPaths, ["--repo", repo, "specs"])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `${join(repo, ".orch/specs")}\n`)
    r = await cmd(orchPaths, ["--repo", repo, "--ensure", "bin"])
    assert.equal(r.code, 0, r.stderr)
    assert.ok(statSync(r.stdout.trim()).isDirectory())
    assert.equal(git("-C", repo, "status", "--porcelain"), "")
  })

  test("root, board, hooks 도 받는다", async () => {
    assert.equal((await cmd(orchPaths, ["--repo", repo, "root"])).stdout, `${join(repo, ".orch")}\n`)
    assert.equal((await cmd(orchPaths, ["--repo", repo, "board"])).stdout, `${join(repo, ".orch/board.json")}\n`)
    assert.equal((await cmd(orchPaths, ["--repo", repo, "hooks"])).stdout, `${join(repo, ".orch/hooks")}\n`)
  })

  test("state/<옛 이름> 은 두 배치에서 그 상태 파일의 지금 경로를 낸다", async () => {
    const at = async (name: string) => (await cmd(orchPaths, ["--repo", repo, name])).stdout
    assert.equal(await at("state/loop.log"), `${join(repo, ".orch/state/loop.log")}\n`)
    assert.equal(await at("state/gh/logs"), `${join(repo, ".orch/state/gh/logs")}\n`)
    assert.equal(existsSync(join(repo, ".orch")), false, "경로만 물었는데 폴더가 생겼다")
    mkdirSync(join(repo, ".orch/store"), { recursive: true })
    writeFileSync(join(repo, ".orch/state"), "표지")
    assert.equal(await at("state/loop.log"), `${join(repo, ".orch/store/loop/loop.log")}\n`)
    assert.equal(await at("state/gh/logs"), `${join(repo, ".orch/store/gh/logs")}\n`)
    const made = await cmd(orchPaths, ["--repo", repo, "--ensure", "state/requests"])
    assert.equal(made.stdout, `${join(repo, ".orch/store/board/requests")}\n`)
    assert.ok(statSync(made.stdout.trim()).isDirectory())
  })

  test("없어진 state, heavy-slot, hooks-state 와 표에 없는 상태 이름은 다음 할 일을 알리고 2 로 끝난다", async () => {
    for (const name of ["state", "heavy-slot", "hooks-state"]) {
      const r = await cmd(orchPaths, ["--repo", repo, name])
      assert.equal(r.code, 2, name)
      assert.match(r.stderr, /orch paths state\/loop\.log/)
    }
    const unknown = await cmd(orchPaths, ["--repo", repo, "state/no-such.json"])
    assert.equal(unknown.code, 2)
    assert.match(unknown.stderr, /표에 없는 이름/)
  })

  test("--ensure root 는 루트를 만들고 git 이 무시하게 한다", async () => {
    const r = await cmd(orchPaths, ["--repo", repo, "--ensure", "root"])
    assert.equal(r.code, 0, r.stderr)
    assert.ok(statSync(join(repo, ".orch")).isDirectory())
    assert.equal(git("-C", repo, "status", "--porcelain"), "")
  })

  test("--ensure 는 없거나 폴더가 아닌 --repo 자리에 폴더를 만들지 않고 2 로 끝난다", async () => {
    const typo = join(tmp, "없는 저장소")
    const file = join(tmp, "파일")
    writeFileSync(file, "")
    const before = readdirSync(tmp).sort()
    for (const path of [typo, file, ""])
      for (const name of ["specs", "root", "state/loop.log"]) {
        const r = await cmd(orchPaths, ["--repo", path, "--ensure", name])
        assert.deepEqual([r.code, r.stdout], [2, ""], `${path} ${name}`)
        assert.match(r.stderr, /--repo/)
      }
    assert.deepEqual(readdirSync(tmp).sort(), before)
    // git 저장소가 아닌 폴더는 전처럼 받는다
    const plain = join(tmp, "plain")
    mkdirSync(plain)
    assert.equal((await cmd(orchPaths, ["--repo", plain, "--ensure", "specs"])).code, 0)
    assert.ok(existsSync(join(plain, ".orch/specs")))
  })

  test("--ensure 는 번호가 붙은 로그 이름으로 폴더를 만들지 않는다", async () => {
    const r = await cmd(orchPaths, ["--repo", repo, "--ensure", "state/loop.log.1"])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(existsSync(r.stdout.trim()), false)
    assert.ok(existsSync(dirname(r.stdout.trim())))
  })

  test("모르는 이름과 이름이 없는 호출은 사용법 오류(2)다", async () => {
    for (const args of [
      ["--repo", repo, "nope"],
      ["--repo", repo],
    ]) {
      const r = await cmd(orchPaths, args)
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`)
      assert.equal(r.stdout, "")
    }
  })
})

describe("옛 구조", () => {
  test("옛 구조가 없으면 check 는 0 이다", async () => {
    const r = await cmd(orchPaths, ["--repo", repo, "check"])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr, "")
  })
})

describe(".omc 가 없는 저장소의 띄우기 준비", () => {
  let spec: string

  beforeEach(async () => {
    const origin = join(tmp, "origin.git")
    git("init", "-q", "--bare", "-b", "main", origin)
    write("src/app.py", "def run():\n    pass\n")
    git("-C", repo, "add", "-A")
    git("-C", repo, "commit", "-q", "-m", "app")
    git("-C", repo, "remote", "add", "origin", origin)
    git("-C", repo, "push", "-q", "-u", "origin", "main")
    const overlay = (await cmd(orchPaths, ["--repo", repo, "--ensure", "overlay"])).stdout.trim()
    writeFileSync(overlay, "# 오버레이\n\n- 검증: `src/app.py` 를 고친 뒤 테스트를 돌린다\n")
    spec = join((await cmd(orchPaths, ["--repo", repo, "--ensure", "specs"])).stdout.trim(), "spec-feat-a.md")
    writeFileSync(
      spec,
      "# 일\n\n브랜치: `feat/a`\n허락: push 를 허락했다.\nworker 선택: `claude` `m` effort `기본`. 행: impl-planned. 이유: 테스트. 후보 밖: 경로 검사에 쓰는 가짜 모델.\n\n## 담당\n\n- `src/app.py` 의 `run()`\n\n## 할 일\n\n루프 없이: 테스트 지시서다\n",
    )
  })

  test("지시서 검사, 첫 지시 줄, 워크트리 만들기가 .omc 없이 돈다", async () => {
    let r = await cmd(specLint, ["--repo", repo, "--check-overlay", spec])
    assert.equal(r.code, 0, r.stdout + r.stderr)

    r = await cmd(specLine, [spec, "--require-permission"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(r.stdout.includes(spec), r.stdout)
    assert.ok(r.stdout.includes("push 를 허락했다"), r.stdout)

    r = await cmd(makeWorktree, ["--repo", repo, "--spec", spec, "--name", "feat-a"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const wt = r.stdout.trim().split("\n").at(-1) as string
    assert.equal(git("-C", wt, "branch", "--show-current"), "feat/a")
    assert.equal((await cmd(orchPaths, ["--repo", wt, "root"])).stdout, `${join(repo, ".orch")}\n`)
    assert.equal(existsSync(join(repo, ".omc")), false)
    assert.equal(git("-C", repo, "status", "--porcelain"), "")
  })
})

describe("orch paths layout", () => {
  // 옮기기와 되돌리기는 이 프로세스의 시작 시각을 ps 로 묻는다
  const layout = (...args: string[]) =>
    inProcess(() => orchPaths(["layout", ...args, "--repo", repo]), {
      cwd: repo,
      runner: (argv, opts, refuse) => {
        if (basename(argv[0]) === "git") return g.run(argv.slice(1), { cwd: opts.cwd })
        if (basename(argv[0]) !== "ps") return refuse(argv, opts)
        const row = argv.includes("pid=,ppid=,lstart=,command=") ? `${process.pid} 1 Thu Dec 24 00:00:00 2026 node test` : "Thu Dec 24 00:00:00 2026 node test"
        return { code: 0, stdout: `${row}\n`, stderr: "", timedOut: false }
      },
    })
  const root = () => join(repo, ".orch")
  const move = () => {
    mkdirSync(join(root(), "state"), { recursive: true })
    writeFileSync(join(root(), "state/launch-history.jsonl"), "{}\n")
    assert.equal(moveState(root(), { to: "new", trash: join(tmp, "trash") }).kind, "done")
  }

  test("상태가 없으면 폴더를 만들지 않고 없다고 답한다", async () => {
    const done = await layout()
    assert.deepEqual([done.code, done.stdout, existsSync(root())], [0, `LAYOUT none(상태 파일 없음) ${root()}\n`, false])
  })

  test("옮긴 저장소의 배치와 마지막 결과를 보이고, 되돌린 뒤에는 자동 옮기기가 꺼졌다고 알리며, 다시 켤 수 있다", async () => {
    move()
    assert.match((await layout()).stdout, /^LAYOUT new\(store\/\) .*\nLAYOUT-LAST .*기록 1줄/)
    const reverted = await layout("revert")
    assert.equal(reverted.code, 0, reverted.stdout + reverted.stderr)
    assert.match(reverted.stdout, /^LAYOUT-REVERTED .*옛 위치/)
    assert.equal(statSync(join(root(), "state")).isDirectory(), true)
    assert.match((await layout()).stdout, /^LAYOUT old\(state\/\) [\s\S]*LAYOUT-HOLD .*layout enable/)
    assert.match((await layout("revert")).stdout, /^LAYOUT-OLD /)
    assert.match((await layout("enable")).stdout, /^LAYOUT-ENABLED .*조건이 맞을 때/)
    assert.doesNotMatch((await layout()).stdout, /LAYOUT-HOLD/)
  })

  test("아직 옮기지 않은 저장소에서 되돌리기를 부르면 자동 옮기기를 끄고 껐다고 알린다", async () => {
    mkdirSync(join(root(), "state"), { recursive: true })
    const done = await layout("revert")
    assert.deepEqual([done.code, readHold(root()) !== null], [0, true], done.stdout)
    assert.match(done.stdout, /^LAYOUT-OLD .*자동 옮기기를 껐다/)
    assert.match((await layout()).stdout, /LAYOUT-HOLD/)
  })

  test("다른 프로세스가 옮기는 중이면 자동 옮기기를 껐다고 하지 않고 종료 코드 3 을 낸다", async () => {
    mkdirSync(join(root(), "state"), { recursive: true })
    mkdirSync(join(root(), "store-gate/mover.lock"), { recursive: true })
    writeFileSync(join(root(), "store-gate/mover.lock/owner"), `${process.ppid} other`)
    const done = await layout("revert")
    assert.deepEqual([done.code, readHold(root())], [3, null], done.stdout)
    assert.match(done.stdout, /^LAYOUT-KEPT .*끄지 못했다/)
  })

  test("ORCH_DIR 저장소의 상주 루프가 돌면 기본 .orch 도 되돌리지 않는다", async () => {
    move()
    const own = join(tmp, "own")
    mkdirSync(join(own, "state"), { recursive: true })
    writeFileSync(join(own, "state/loop.json"), "{}")
    assert.equal(moveState(own, { to: "new", trash: join(tmp, "trash") }).kind, "done")
    writeFileSync(join(own, "store/loop/loop.lock"), String(process.ppid))
    const done = await inProcess(() => orchPaths(["layout", "revert", "--repo", repo]), {
      cwd: repo,
      env: { ORCH_DIR: own },
      runner: (argv, opts, refuse) => {
        if (basename(argv[0]) === "git") return g.run(argv.slice(1), { cwd: opts.cwd })
        return basename(argv[0]) === "ps" ? { code: 0, stdout: `${process.ppid} 1 Thu Dec 24 00:00:00 2026 node /x/orch-loop.ts\n`, stderr: "", timedOut: false } : refuse(argv, opts)
      },
    })
    assert.equal(done.code, 3, done.stdout + done.stderr)
    assert.equal(done.stdout.match(/^LAYOUT-KEPT .*상주 루프가 돈다/gm)?.length, 2, done.stdout)
    assert.deepEqual([existsSync(join(own, "store")), existsSync(join(root(), "store"))], [true, true])
  })

  test("마무리가 돌면 되돌리지 않고 멈출 것과 종료 코드 3 을 낸다", async () => {
    move()
    mkdirSync(join(root(), "queue"), { recursive: true })
    writeFileSync(join(root(), "queue/finish-7.pid"), String(process.pid))
    const done = await layout("revert")
    assert.equal(done.code, 3)
    assert.match(done.stdout, /^LAYOUT-KEPT .*PR 7 의 마무리가 돈다/)
    assert.equal(existsSync(join(root(), "store")), true)
  })

  test("설정이 깨져 되돌릴 수 없으면 옮기지 않고 이유 한 줄과 2 로 끝난다", async () => {
    move()
    writeFileSync(join(root(), "config.json"), "{깨짐")
    const done = await layout("revert")
    assert.equal(done.code, 2, done.stdout)
    assert.match(done.stderr, /^orch_paths: .*config\.json.*\n$/)
    assert.equal(existsSync(join(root(), "store")), true)
  })

  test("모르는 동작은 사용법과 2 로 끝난다", async () => {
    assert.equal((await layout("undo")).code, 2)
  })
})
