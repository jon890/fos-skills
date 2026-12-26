// orch-doctor.ts 를 임시 설치 캐시와 git 메모리 가짜, 가짜 orca 와 ps 로 본다. Orca 와 원격 저장소에는 닿지 않는다.
// 프로세스를 띄우지 않는다(사용자 결정 2026-12-14). doctor 의 main 은 tests/helpers/in-process.ts 의 inProcess 로 이 프로세스에서 부르고,
// git 은 modules/testkit/git-memory.ts 의 MemoryGit, 가짜 orca 와 ps 는 inproc-bin.ts 의 평가, 저장소 핸들러는 withHookExec 의 함수가 답한다.
// 그 밖의 명령을 부르면 inProcess 가 거절로 남겨 테스트가 실패한다.
// 마켓플레이스 clone 은 실제처럼 커밋 하나뿐인 shallow clone 으로 만든다.
// 핸들러와 설정은 작업 디렉터리(임시 폴더)의 .orch/ 에 둔다.

import assert from "node:assert/strict"
import { render as renderFeedback } from "../lib/records/feedback.ts"
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { once } from "node:events"
import { createServer } from "node:net"
import { basename, delimiter, dirname, isAbsolute, join } from "node:path"
import { after, afterEach, before, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { evalNodeBin, isNodeBin } from "../../../../modules/testkit/inproc-bin.ts"
import { cleanupDoctorTemp } from "../../tests/fixtures/doctor-temp-cleanup.ts"
import { BOT_SETTING } from "../../tests/fixtures/codex-review.ts"
import { FAKE_CODEX_HOOKS_BODY } from "../../tests/fixtures/fake-codex-hooks.ts"
import { memoryCalls, withMemorySpec, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import type { MemoryCall } from "../../tests/fixtures/github-spec.ts"
import { asMac, byEnvironment, world as handoffWorld } from "../../tests/helpers/handoff-world.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { hookRequest, serverMessages } from "../lib/accounts/codex-hook-trust.ts"
import { withHookExec, type HookExec } from "../lib/coordinator/events.ts"
import { withProbe, type Probe } from "../lib/distribution/multi-mac-policy.ts"
import type { PrFacts } from "../lib/github/port.ts"
import { spawnFailure, type RunOptions, type RunResult, type Runner } from "../lib/proc.ts"
import { sshCommandFor } from "../lib/launch/ssh-agent.ts"
import { main as installCli } from "./install-cli.ts"
import { main, peerDeviceLines, remoteLines, reportError } from "./orch-doctor.ts"
import { splitNext } from "../lib/help/next.ts"
import { shSplit } from "../lib/py.ts"

const LAUNCHER = fileURLToPath(new URL("../../../../bin/orch", import.meta.url))
// 안내 줄의 앞 낱말. beforeEach 가 표지 있는 실행기를 PATH 에 두므로 orch 다(lib/commands.ts 의 orchWord)
const WORD = "orch"

const TZ = process.env.TZ
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
}

// 질문 조회에 답하는 가짜 orca. 질문 하나를 FAKE_AGE 초 전에 만든 것으로 낸다. 시각은 불린 때 정한다.
// doctor 가 조회를 마친 뒤에 시각을 재므로 테스트가 느려도 나이가 경계를 넘지 않는다.
// FAKE_FAIL 이 있으면 실패로 끝난다. run-current 는 FAKE_RUN_CURRENT 를 따른다. 확장자가 없어 타입 문법 없이 쓴다.
// FAKE_SLEEP(초)은 질문 조회가 그만큼 걸린다는 뜻이고, 호출의 시간 한도보다 길면 runner 가 시간 초과로 답한다.
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const print = (value) => fs.writeSync(1, JSON.stringify(value) + '\\n')
if (process.env.FAKE_FAIL) {
  fs.writeSync(2, 'orca offline\\n')
  process.exit(1)
}
if (argv[0] === 'repo' && argv[1] === 'list') {
  print({ ok: true, result: { repos: process.env.FAKE_REPOS ? JSON.parse(process.env.FAKE_REPOS) : [] } })
} else if (argv.includes('worker-list')) {
  // FAKE_WORKERS 파일의 행을 낸다. 없으면 빈 목록이다
  const rows = process.env.FAKE_WORKERS ? JSON.parse(fs.readFileSync(process.env.FAKE_WORKERS, 'utf8')) : []
  print({ ok: true, result: { workers: rows, scope: { source: 'flag' }, page: { nextCursor: null } } })
} else if (argv.includes('worker-show')) {
  print({ ok: true, result: { dispatch: { completedAt: process.env.FAKE_COMPLETED_AT ?? null } } })
} else if (argv[0] === 'terminal' && argv[1] === 'read') {
  // FAKE_SCREENS 파일의 handle 별 화면 줄을 낸다. 없는 handle 은 읽지 못한다
  const screens = process.env.FAKE_SCREENS ? JSON.parse(fs.readFileSync(process.env.FAKE_SCREENS, 'utf8')) : {}
  const lines = screens[argv[argv.indexOf('--terminal') + 1]]
  if (!lines) process.exit(1)
  print({ ok: true, result: { terminal: { tail: lines } } })
} else if (argv.includes('run-current')) {
  // FAKE_RUN_CURRENT 가 있으면 그 Run 에 묶인 세션이고, - 면 어떤 Run 에도 묶이지 않은 세션이다
  const current = process.env.FAKE_RUN_CURRENT ?? 'r'
  print({ ok: true, result: { run: current === '-' ? null : { id: current } } })
} else if (argv.includes('check')) {
  const created = new Date(Date.now() - Number(process.env.FAKE_AGE || '0') * 1000).toISOString()
  const question = { id: 'q1', type: 'question', run_id: 'r', to_handle: 'run:r', from_handle: 'dispatch:d', thread_id: 'q1', body: '질문', created_at: created }
  const ready = process.env.FAKE_READY ? JSON.parse(process.env.FAKE_READY) : null
  print({ ok: true, result: { messages: argv.some((a) => a.split(',').includes('status')) ? (ready ? [ready] : []) : [question] } })
} else {
  print({ ok: true, result: { messages: [] } })
}
`

let binDir: string
let tmp: string
let env: NodeJS.ProcessEnv
// 테스트마다 beforeEach 가 새로 둔다
let mem = new MemoryGit()
// 저장소 핸들러 파일 경로에서 그 핸들러가 할 일로. 핸들러 파일을 쓰는 테스트가 함께 등록한다
const hooks = new Map<string, (input: string, env: NodeJS.ProcessEnv) => number>()
// `ps -o command= -p <pid>`(루프 프로세스 확인)에 답할 pid 별 명령줄. 없는 pid 는 ps 가 실패한다
const commands = new Map<number, string>()

function git(...args: string[]): string {
  const done = mem.run(args, { env: GIT_ENV })
  assert.equal(done.code, 0, `git ${args.join(" ")}: ${done.stderr}`)
  return done.stdout.trim()
}

// PATH 에서 명령을 찾는다. 절대 경로면 그대로다
function which(name: string, pathList: string | undefined): string | null {
  if (isAbsolute(name)) return existsSync(name) ? name : null
  for (const dir of (pathList ?? "").split(delimiter)) if (dir && existsSync(join(dir, name))) return join(dir, name)
  return null
}

// doctor 가 부르는 명령. git 은 메모리 가짜, node 로 쓴 가짜 실행 파일(orca, ps, ssh-add)은 평가한다. 나머지는 거절한다
const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
  const callEnv: Record<string, string | undefined> = { ...process.env, ...opts.env }
  if (argv[0] === "git") return mem.run(argv.slice(1), { cwd: opts.cwd, env: callEnv, input: opts.input })
  if (argv[0] === "ps" && argv.includes("-p")) {
    const command = commands.get(Number(argv[argv.indexOf("-p") + 1]))
    return command === undefined ? { code: 1, stdout: "", stderr: "", timedOut: false } : { code: 0, stdout: `${command}\n`, stderr: "", timedOut: false }
  }
  if (callEnv.FAKE_CUT && argv.includes("-axo")) throw new Error("doctor 를 끊는다")
  const trust = argv.findIndex((arg) => arg.endsWith("/lib/accounts/codex-hook-trust.ts"))
  if (trust >= 0) return hookTrustChild(argv.slice(trust + 1), opts, callEnv)
  // gh 는 이 기계에 있어도 없는 것으로 답한다. 포트를 거치는 GitHub 조회는 메모리 모델(GITHUB_MEMORY)이 답한다
  if (argv[0] === "gh") return spawnFailure(argv, Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }), "", "")
  const bin = which(argv[0], callEnv.PATH)
  if (!bin || !isNodeBin(bin)) return refuse(argv, opts)
  if (callEnv.FAKE_SLEEP && argv.includes("check") && opts.timeoutMs !== undefined && opts.timeoutMs < Number(callEnv.FAKE_SLEEP) * 1000) return { code: 124, stdout: "", stderr: "", timedOut: true }
  return evalNodeBin([bin, ...argv.slice(1)], { cwd: opts.cwd, env: callEnv, input: opts.input })
}

// codex-hook-trust.ts 의 자식 쪽(app-server 에 요청 하나를 보내고 id 2 응답 한 줄을 낸다)을 가짜 codex 의 평가로 대신한다
function hookTrustChild(args: string[], opts: RunOptions, callEnv: Record<string, string | undefined>): RunResult {
  const codex = which(callEnv.CODEX_BIN || "codex", callEnv.PATH)
  if (!codex || !isNodeBin(codex)) return { code: 1, stdout: "", stderr: `codex app-server 를 띄우지 못했다: ${callEnv.CODEX_BIN}\n`, timedOut: false }
  const input = serverMessages(hookRequest(args))
    .map((message) => `${JSON.stringify(message)}\n`)
    .join("")
  const done = evalNodeBin([codex, "app-server"], { cwd: opts.cwd, env: callEnv, input })
  const line = done.stdout.split("\n").find((text) => {
    try {
      return JSON.parse(text)?.id === 2
    } catch {
      return false
    }
  })
  if (line) return { code: 0, stdout: `${line}\n`, stderr: "", timedOut: false }
  return { code: 1, stdout: "", stderr: `codex app-server 가 답하기 전에 종료 코드 ${done.code} 로 끝났다\n`, timedOut: false }
}

// 여러 맥 정책(lib/distribution/multi-mac-policy.ts)이 직접 묻는 명령. git 만 메모리 가짜가 답하고 나머지(ssh -G)는 찾지 못한다
const probe: Probe = (command, args, opts) => {
  if (command !== "git") return { status: 127, stdout: "" }
  const done = mem.run(args, { cwd: opts.cwd })
  return { status: done.code, stdout: done.stdout }
}

const hookInProcess: HookExec = async (argv, opts) => {
  const file = argv[argv.length - 1]
  const fake = hooks.get(file)
  if (!fake) throw new Error(`doctor 테스트가 모르는 핸들러: ${argv.join(" ")}`)
  return { code: fake(opts.input, opts.env), stdout: "", stderr: "" }
}

// GitHub 를 prs 의 메모리 모델이 답하게 하는 doctor 환경과 그 포트 호출(fixtures/github-spec.ts 의 withMemorySpec)
function memoryEnv(prs: Record<string, PrFacts>): { env: NodeJS.ProcessEnv; calls: () => MemoryCall[] } {
  const spec = join(tmp, "github-memory.json")
  const calls = join(tmp, "github-memory-calls")
  writeMemorySpec(spec, { state: { prs } })
  return { env: { GITHUB_MEMORY: spec, GITHUB_MEMORY_CALLS: calls }, calls: () => memoryCalls(calls) }
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

// doctor 의 main 을 이 프로세스에서 부른다. 환경은 실제 자식처럼 callEnv 만 남기고, main 이 던진 오류는 진입점처럼 reportError 로 바꾼다
async function doctorRaw(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const callEnv: Record<string, string | undefined> = { ...env, ORCH_FEEDBACK_TRASH: join(tmp, "feedback-trash"), ...opts.env }
  for (const key of Object.keys(process.env)) if (!(key in callEnv)) callEnv[key] = undefined
  const done = await inProcess(
    () =>
      withHookExec(hookInProcess, () =>
        withProbe(probe, () =>
          withMemorySpec(process.env, () => main(args)).catch((error: unknown) => {
            process.exitCode = undefined
            reportError(error)
            return Number(process.exitCode ?? 1)
          }),
        ),
      ),
    { env: callEnv, cwd: opts.cwd ?? tmp, runner },
  )
  assert.deepEqual(done.spawned, [], `doctor 가 테스트 밖 명령을 띄우려 했다\n${done.stderr}`)
  return { code: done.code, stdout: done.stdout, stderr: done.stderr }
}

// stdout 은 `다음:` 안내를 뗀 앞부분이다. 판정 낱말과 자리가 전과 같은지 본다. 안내까지 볼 때는 doctorRaw 를 쓴다
async function doctor(args: string[], opts: Parameters<typeof doctorRaw>[1] = {}): ReturnType<typeof doctorRaw> {
  const got = await doctorRaw(args, opts)
  return {
    ...got,
    stdout: got.stdout
      .split("\n")
      .map((line) => splitNext(line).head)
      .join("\n"),
  }
}

before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), "orch-doctor-bin-")))
  linkBin(binDir, "orca", FAKE_ORCA.replace(/^#![^\n]*\n/, ""))
  linkBin(join(binDir, "ssh-env"), "ssh-add", "process.exit(0)")
  // ps 는 FAKE_PS 파일의 내용을 낸다
  linkBin(binDir, "ps", "const fs = require('node:fs'); try { fs.writeSync(1, fs.readFileSync(process.env.FAKE_PS)) } catch { process.exit(1) }")
})
after(() => rmSync(binDir, { recursive: true, force: true }))

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-doctor-")))
  mem = new MemoryGit()
  hooks.clear()
  commands.clear()
  env = {
    ...process.env,
    // 가짜 orca 의 #! 줄이 이 테스트의 node 를 쓰게 한다. 안내 줄의 앞 낱말과 CLI 판정이 PATH 와 HOME 에 따라 바뀌므로
    // 사용자 PATH 를 물려받지 않고, HOME 에는 최신 ~/.local/bin/orch 를 깔아 둔 PATH 를 준다
    SSH_AUTH_SOCK: "/test-agent.sock",
    PATH: [join(binDir, "ssh-env"), dirname(process.execPath), join(tmp, "home", ".local", "bin"), "/usr/bin", "/bin"].join(delimiter),
    HOME: join(tmp, "home"),
    ORCH_WORKER_SHELL: "/bin/zsh",
    // CLI 판정이 보는 worker 셸의 PATH 도 같은 값으로 고정한다(이 기계의 셸 설정에 기대지 않는다)
    ORCH_WORKER_PATH: [dirname(process.execPath), join(tmp, "home", ".local", "bin"), "/usr/bin", "/bin"].join(delimiter),
    ORCA: join(binDir, "orca"),
    PS: join(binDir, "ps"),
    // 이 머신의 설치 기록을 읽지 않게 없는 설정 폴더로 고정한다. 설치 기록 판정은 그 폴더에 가짜를 만들어 본다
    CLAUDE_CONFIG_DIR: join(tmp, "no-config"),
    // 이 머신의 Orca 프로필을 읽지 않게 없는 데이터 폴더로 고정한다
    ORCA_USER_DATA_PATH: join(tmp, "no-orca"),
  }
  delete env.ORCH_DIR
  mkdirSync(join(tmp, "home", ".local", "bin"), { recursive: true })
  copyFileSync(LAUNCHER, join(tmp, "home", ".local", "bin", "orch"))
})
afterEach(() => cleanupDoctorTemp(tmp))

test("doctor 는 지금 쓰는 옛 보드만 이전하라고 알린다", async () => {
  git("init", "-q", tmp)
  const old = join(tmp, ".omc/board.json")
  write(old, '{"items":[]}')
  const args = ["--skip-version", "--skip-questions", "--repo", tmp]
  const preview = await doctor(args)
  assert.ok(preview.stdout.includes(`OLD-BOARD ${old}:`), preview.stdout + preview.stderr)
  assert.ok(preview.stdout.includes(`${join(tmp, ".orch/board.json")} 로 직접 옮기고`), preview.stdout)
  const fresh = join(tmp, ".orch/board.json")
  write(fresh, '{"items":[]}')
  assert.doesNotMatch((await doctor(args)).stdout, /OLD-BOARD/)
  write(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { board: ".omc/board.json" } }))
  assert.ok((await doctor(args)).stdout.includes(`OLD-BOARD ${old}:`))
})

const oldBoardLine = async () => {
  const { stdout } = await doctor(["--skip-version", "--skip-questions", "--repo", tmp])
  return stdout.split("\n").find((line) => line.startsWith("OLD-BOARD ")) ?? ""
}

test("finish.board 가 옛 경로인데 보드가 이미 새 자리에 있으면 설정 값만 고치라고 한다", async () => {
  git("init", "-q", tmp)
  const fresh = join(tmp, ".orch/board.json")
  write(fresh, '{"items":[]}')
  write(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { board: ".omc/board.json" } }))
  const line = await oldBoardLine()
  assert.match(line, /`[^`]*config set finish\.board [^`]*`/, "명령만 그대로 복사할 수 있다")
  assert.ok(line.includes(`config set finish.board ${fresh}`), line)
  assert.doesNotMatch(line, /직접 옮기/)
})

test("finish.board 가 옛 경로이고 보드가 두 자리에 다 있으면 덮어쓰지 말고 비교하라고 한다", async () => {
  git("init", "-q", tmp)
  write(join(tmp, ".omc/board.json"), '{"items":[]}')
  write(join(tmp, ".orch/board.json"), '{"items":[]}')
  write(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { board: ".omc/board.json" } }))
  const line = await oldBoardLine()
  assert.match(line, /덮어쓰지 말고 두 파일을 비교/)
  assert.ok(line.includes(`지금 쓰는 보드는 옛 파일 ${join(tmp, ".omc/board.json")}`), line)
  assert.match(line, /같은 항목도 내용이 다르면 비교/)
  assert.match(line, /`[^`]*config set finish\.board [^`]*`/, "명령만 그대로 복사할 수 있다")
  assert.doesNotMatch(line, /직접 옮기/)
})

test("finish.board 가 옛 경로이고 옛 자리에만 보드가 있으면 옮기라고 한다", async () => {
  git("init", "-q", tmp)
  write(join(tmp, ".omc/board.json"), '{"items":[]}')
  write(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { board: ".omc/board.json" } }))
  assert.ok((await oldBoardLine()).includes(`${join(tmp, ".orch/board.json")} 로 직접 옮기고`))
})

test("finish.board 가 옛 경로인데 보드가 어느 자리에도 없으면 옮기라고 하지 않는다", async () => {
  git("init", "-q", tmp)
  write(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { board: ".omc/board.json" } }))
  const line = await oldBoardLine()
  assert.match(line.split(" 다음: ")[0], /`[^`]*config unset finish\.board[^`]*`/)
  assert.doesNotMatch(line, /직접 옮기|config set/)
})

test("doctor 는 설정이 가리키는 보드 파일이 없으면 알린다", async () => {
  git("init", "-q", tmp)
  const args = ["--skip-version", "--skip-questions", "--repo", tmp]
  write(join(tmp, ".orch/board.json"), '{"items":[]}')
  write(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { board: ".orch/board.json" }, cleanup: { board: ".omc/board.json" } }))
  const missing = await doctor(args)
  assert.ok(missing.stdout.includes(`MISSING-BOARD cleanup.board ${join(tmp, ".omc/board.json")}:`), missing.stdout + missing.stderr)
  assert.doesNotMatch(missing.stdout, /MISSING-BOARD finish\.board/)
})

// 후보를 찾지 못한 기능 폴더 줄에 붙는 할 일
const featureNext = (id: string) => `. 다음: 폴더를 옮겼으면 orch board set ${id} --repo ${tmp} --feature <새 폴더>, 없앴으면 orch board set ${id} --repo ${tmp} --feature '' 를 부른다`

describe("없는 기능 폴더", () => {
  const args = () => ["--skip-version", "--skip-questions", "--repo", tmp]
  const featureLines = (stdout: string) => stdout.split("\n").filter((line) => line.startsWith("BOARD-FEATURE-MISSING") || line.startsWith("  후보:"))

  test("없는 feature 경로를 알리고 후보가 하나면 실행할 명령을, 여럿이면 고르는 방법을 보인다", async () => {
    git("init", "-q", tmp)
    write(join(tmp, "docs/features/area/shared-trajectory/.keep"), "")
    write(join(tmp, "docs/features/kept/.keep"), "")
    write(join(tmp, "docs/features/other/kept/.keep"), "")
    write(join(tmp, "docs/features/more/dup/.keep"), "")
    write(join(tmp, "docs/features/old/dup/.keep"), "")
    write(join(tmp, "docs/features/other/dup/.keep"), "")
    write(join(tmp, "docs/features/not-dir"), "file")
    const absolute = join(tmp, "abs-live")
    write(join(absolute, ".keep"), "")
    write(join(tmp, "docs/features/abs-live/.keep"), "")
    write(
      join(tmp, ".orch/board.json"),
      JSON.stringify({
        items: [
          { id: "moved", status: "doing", feature: "docs/features/agent/shared-trajectory" },
          { id: "here", status: "doing", feature: "docs/features/kept" },
          { id: "none", status: "doing", feature: "docs/features/missing-feature" },
          { id: "many", status: "wait", feature: "docs/features/missing/dup" },
          { id: "empty", status: "doing", feature: "   " },
          { id: "bad id", status: "doing", feature: "docs/features/missing-feature" },
          { id: "space", status: "doing", feature: "docs/features/a b" },
          { id: "finished", status: "done", feature: "docs/features/missing-feature" },
          { id: "waiting", status: "wait", feature: "docs/features/gone" },
          { id: "fileitem", status: "doing", feature: "docs/features/not-dir" },
          { id: "abslive", status: "doing", feature: absolute },
        ],
      }),
    )
    const got = await doctorRaw(args())
    assert.equal(got.code, 0, got.stdout + got.stderr)
    assert.deepEqual(featureLines(got.stdout), [
      `BOARD-FEATURE-MISSING moved docs/features/agent/shared-trajectory. 다음: orch board set moved --repo ${tmp} --feature docs/features/area/shared-trajectory`,
      "BOARD-FEATURE-MISSING none docs/features/missing-feature" + featureNext("none"),
      `BOARD-FEATURE-MISSING many docs/features/missing/dup. 다음: 후보 가운데 하나를 골라 orch board set many --repo ${tmp} --feature <폴더> 를 부른다`,
      "  후보: docs/features/more/dup",
      "  후보: docs/features/old/dup",
      "  후보: docs/features/other/dup",
      "BOARD-FEATURE-MISSING waiting docs/features/gone" + featureNext("waiting"),
      "BOARD-FEATURE-MISSING fileitem docs/features/not-dir" + featureNext("fileitem"),
    ])
    const brief = await doctorRaw(args(), { env: { ORCH_OUTPUT: "short" } })
    assert.equal(brief.code, 0, brief.stdout + brief.stderr)
    assert.deepEqual(featureLines(brief.stdout), featureLines(got.stdout))
  })

  test("PATH 에 orch 실행기가 없어도 기능 후보를 고치는 명령은 진입점 경로를 안내한다", async () => {
    git("init", "-q", tmp)
    write(join(tmp, "docs/features/moved/.keep"), "")
    write(join(tmp, ".orch/board.json"), JSON.stringify({ items: [{ id: "x", status: "doing", feature: "docs/features/gone/moved" }] }))
    rmSync(join(tmp, "home", ".local", "bin", "orch"))
    const got = await doctorRaw(args())
    assert.equal(got.code, 0, got.stdout + got.stderr)
    assert.match(featureLines(got.stdout).join("\n"), /다음: .+\/skills\/orch\/bin\/orch\.ts'? board set x --repo .+ --feature docs\/features\/moved/)
  })

  test("feature-repo checkout 이 없으면 후보가 없고 있으면 그 checkout 만 본다", async () => {
    git("init", "-q", tmp)
    const other = join(tmp, "other")
    write(join(tmp, "docs/features/main-only/shared-trajectory/.keep"), "")
    write(join(other, "docs/features/area/shared-trajectory/.keep"), "")
    const board = (items: unknown[]) => write(join(tmp, ".orch/board.json"), JSON.stringify({ items }))
    board([{ id: "gone", status: "doing", feature: "docs/features/missing/shared-trajectory", "feature-repo": join(tmp, "missing-checkout") }])
    const missing = await doctorRaw(args())
    assert.equal(missing.code, 0, missing.stdout + missing.stderr)
    assert.deepEqual(featureLines(missing.stdout), [
      "BOARD-FEATURE-MISSING gone docs/features/missing/shared-trajectory" + ". 다음: feature-repo 의 체크아웃이 이 컴퓨터에 없다. 그 경로를 확인하고 연결은 지우지 않는다",
    ])
    board([{ id: "other", status: "doing", feature: "docs/features/missing/shared-trajectory", "feature-repo": other }])
    const found = await doctorRaw(args())
    assert.equal(found.code, 0, found.stdout + found.stderr)
    assert.deepEqual(featureLines(found.stdout), [
      `BOARD-FEATURE-MISSING other docs/features/missing/shared-trajectory. 다음: orch board set other --repo ${tmp} --feature docs/features/area/shared-trajectory`,
    ])
  })

  test("기능 저장소 밖으로 이어진 후보는 빼고 공백이 든 실제 후보는 셸에서 실행할 수 있게 감싼다", async () => {
    git("init", "-q", tmp)
    const other = join(tmp, "feature-repo")
    write(join(other, "docs/features/area with space/feature/.keep"), "")
    write(join(tmp, "outside/feature/.keep"), "")
    symlinkSync(join(tmp, "outside"), join(other, "docs/features/outside"))
    write(join(tmp, ".orch/board.json"), JSON.stringify({ items: [{ id: "moved", status: "doing", feature: "docs/features/missing/feature", "feature-repo": other }] }))
    const got = await doctorRaw(args())
    assert.equal(got.code, 0, got.stdout + got.stderr)
    assert.deepEqual(featureLines(got.stdout), [
      `BOARD-FEATURE-MISSING moved docs/features/missing/feature. 다음: orch board set moved --repo ${tmp} --feature 'docs/features/area with space/feature'`,
    ])
  })

  test("기능 폴더 안의 링크가 위로 돌아가거나 저장소 밖을 가리켜도 실제 폴더 하나만 후보로 권한다", async () => {
    git("init", "-q", tmp)
    write(join(tmp, "docs/features/area/moved/.keep"), "")
    symlinkSync("..", join(tmp, "docs/features/area/loop"))
    write(join(tmp, "outside/.keep"), "")
    mkdirSync(join(tmp, "docs/features/team"), { recursive: true })
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "orch-doctor-outside-")))
    try {
      symlinkSync(outside, join(tmp, "docs/features/team/moved"))
      write(join(tmp, ".orch/board.json"), JSON.stringify({ items: [{ id: "x", status: "doing", feature: "docs/features/gone/moved" }] }))
      assert.deepEqual(featureLines((await doctorRaw(args())).stdout), [`BOARD-FEATURE-MISSING x docs/features/gone/moved. 다음: orch board set x --repo ${tmp} --feature docs/features/area/moved`])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test("깨진 보드와 git 밖 홈 보드는 보지 않고 finish.board 값에 따라 보는 보드가 달라진다", async () => {
    const home = join(tmp, "home", ".orch/board.json")
    write(home, JSON.stringify({ items: [{ id: "home", status: "doing", feature: "docs/features/nope" }] }))
    const outside = await doctor(args())
    assert.equal(outside.code, 0, outside.stdout + outside.stderr)
    assert.deepEqual(featureLines(outside.stdout), [])

    git("init", "-q", tmp)
    write(join(tmp, ".orch/board.json"), "{")
    const broken = await doctor(args())
    assert.equal(broken.code, 0, broken.stdout + broken.stderr)
    assert.deepEqual(featureLines(broken.stdout), [])

    const missing = { id: "default-item", status: "doing", feature: "docs/features/nope" }
    write(join(tmp, ".orch/board.json"), JSON.stringify({ items: [missing] }))
    write(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { board: "" } }))
    const empty = await doctor(args())
    assert.equal(empty.code, 0, empty.stdout + empty.stderr)
    assert.deepEqual(featureLines(empty.stdout), ["BOARD-FEATURE-MISSING default-item docs/features/nope"])

    write(join(tmp, "side.json"), JSON.stringify({ items: [{ id: "side-item", status: "doing", feature: "docs/features/side-missing" }] }))
    write(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { board: "side.json" } }))
    const side = await doctor(args())
    assert.equal(side.code, 0, side.stdout + side.stderr)
    assert.deepEqual(featureLines(side.stdout), ["BOARD-FEATURE-MISSING side-item docs/features/side-missing"])

    write(join(tmp, ".orch/config.json"), JSON.stringify({ finish: { board: 1 } }))
    const number = await doctor(args())
    assert.equal(number.code, 1, number.stdout + number.stderr)
    assert.match(number.stdout, /INVALID-CONFIG/)
    assert.deepEqual(featureLines(number.stdout), [])

    write(join(tmp, ".orch/config.json"), "{}")
    // 옛 형식 보드는 feature 검사 대신 고칠 것을 알린다
    write(join(tmp, ".orch/board.json"), JSON.stringify({ items: { mapped: { id: "mapped", status: "doing", feature: "docs/features/nope" } } }))
    const map = await doctor(args())
    assert.equal(map.code, 0, map.stdout + map.stderr)
    assert.deepEqual(featureLines(map.stdout), [])
    assert.match(map.stdout, /^BOARD-OLD-FORMAT .*board\.json\n  옛 보드 형식이다: items 가 id 로 묶은 객체다/m)
  })
})

describe("설치본 판정", () => {
  let origin: string
  let dev: string
  let clone: string
  let skill: string
  let installed: string

  function commit(message: string): string {
    git("-C", dev, "add", "-A")
    git("-C", dev, "commit", "-q", "-m", message)
    git("-C", dev, "push", "-q", "origin", "main")
    return git("-C", dev, "rev-parse", "HEAD")
  }

  function updateMarketplace(): void {
    git("-C", clone, "fetch", "-q", "--depth", "1", "origin", "main")
    git("-C", clone, "reset", "-q", "--hard", "FETCH_HEAD")
  }

  async function run(...args: string[]) {
    return await doctor(["--skip-questions", "--skill-dir", skill, ...args])
  }

  function installVersion(record: unknown = [{ installPath: join(tmp, "plugins", "cache", "mkt", "plug", "3.23.0"), gitCommitSha: installed }]): void {
    const installPath = join(tmp, "plugins", "cache", "mkt", "plug", "3.23.0")
    skill = join(installPath, "skills", "orch")
    cpSync(join(dev, "orch"), skill, { recursive: true })
    if (record !== null) {
      write(join(tmp, "no-config", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "plug@mkt": record } }))
    }
  }

  beforeEach(() => {
    dev = join(tmp, "dev")
    origin = join(tmp, "origin.git")
    git("init", "-q", "--bare", "-b", "main", origin)
    git("init", "-q", "-b", "main", dev)
    git("-C", dev, "remote", "add", "origin", origin)
    // 이력이 둘 이상이어야 커밋 하나만 받은 clone 이 shallow 가 된다
    git("-C", dev, "commit", "-q", "--allow-empty", "-m", "init")
    write(join(dev, ".gitignore"), "__pycache__/\n")
    write(join(dev, "orch", "SKILL.md"), '```bash\npython3 "$SKILL_DIR/scripts/a.py"\n```\n')
    write(join(dev, "orch", "scripts", "a.py"), "")
    write(join(dev, "other", "SKILL.md"), "# other\n")
    installed = commit("doctor fixture")
    clone = join(tmp, "plugins", "marketplaces", "mkt")
    git("clone", "-q", "--depth", "1", `file://${origin}`, clone)
    write(join(tmp, "plugins", "known_marketplaces.json"), JSON.stringify({ mkt: { installLocation: clone } }))
    // 설치 캐시는 설치한 커밋의 복사본이다. 실행하면서 생긴 __pycache__ 가 섞여도 같은 내용으로 본다
    skill = join(tmp, "plugins", "cache", "mkt", "plug", installed.slice(0, 12), "orch")
    cpSync(join(dev, "orch"), skill, { recursive: true })
    write(join(skill, "scripts", "__pycache__", "a.cpython-313.pyc"), "x")
  })

  // 낡은 fos-skills 설치본을 만든다. 상주 루프의 갱신 대상이 되는 설치 캐시 꼴과 설치 기록이다
  function staleFosSkills(): { env: NodeJS.ProcessEnv; stateDir: string } {
    const config = join(tmp, "no-config")
    const bundle = join(config, "plugins", "cache", "fos-skills", "fos-skills", "3.23.0")
    skill = join(bundle, "skills", "orch")
    cpSync(join(dev, "orch"), skill, { recursive: true })
    write(
      join(config, "plugins", "installed_plugins.json"),
      JSON.stringify({ plugins: { "fos-skills@fos-skills": [{ scope: "user", version: "3.23.0", installPath: bundle, gitCommitSha: installed }] } }),
    )
    write(join(config, "plugins", "known_marketplaces.json"), JSON.stringify({ "fos-skills": { installLocation: clone } }))
    write(join(dev, "orch", "scripts", "spec-line.ts"), "")
    commit("orch 변경")
    updateMarketplace()
    const stateDir = join(tmp, "update-state")
    return { env: { ORCH_PLUGIN_UPDATE_HOME: config, ORCA_CLAUDE_PROFILES: join(tmp, "no-profiles"), ORCH_PLUGIN_UPDATE_STATE_DIR: stateDir }, stateDir }
  }

  function updateReport(stateDir: string, fields: Record<string, unknown> = {}): void {
    write(join(stateDir, "plugin-auto-update.json"), JSON.stringify({ version: "3.23.0", checkedAt: Date.now(), loopPid: process.pid, results: [], ...fields }))
  }

  // 갱신 기록을 쓴 pid 의 명령줄. ps 가 이 줄을 낸다
  function writerCommand(command: string): NodeJS.ProcessEnv {
    const file = join(tmp, "writer-ps.txt")
    write(file, `Thu Dec 24 09:00:00 2026 ${command}\n`)
    return { FAKE_PS: file }
  }

  function residentLoop(): void {
    const now = new Date().toISOString()
    write(join(tmp, ".orch", "state", "loop.json"), JSON.stringify({ pid: process.pid, run: "r", repo: tmp, tick_sec: 300, started_at: now, alive_at: now, ticks: 0, errors: {} }))
  }

  const stale = (env: NodeJS.ProcessEnv) => doctorRaw(["--skip-questions", "--skill-dir", skill], { env })

  function assertAutoUpdate(r: { code: number | null; stdout: string; stderr: string }): void {
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^STALE [0-9a-f]{12} [0-9a-f]{12} 자동갱신\. 다음: 사용자에게 알리지 않는다\. 상주 루프가 자동으로 갱신한다/m)
    assert.doesNotMatch(r.stdout, /claude plugin|사용자에게 보인다/)
  }

  function assertTellUser(r: { code: number | null; stdout: string; stderr: string }): void {
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^STALE [0-9a-f]{12} [0-9a-f]{12}\. 다음: 아래 갱신 명령을 사용자에게 보인다/m)
    assert.doesNotMatch(r.stdout, /자동갱신/)
    assert.match(r.stdout, /^ {2}claude plugin update fos-skills@fos-skills$/m)
  }

  test("다른 저장소의 상주 루프가 방금 갱신을 확인한 fos-skills 설치본이 낡으면 갱신 명령 없이 통과한다", async () => {
    const f = staleFosSkills()
    updateReport(f.stateDir)
    assertAutoUpdate(await stale({ ...f.env, ...writerCommand("node /x/orch-loop.ts --foreground --repo /r") }))
  })

  test("갱신 확인 기록이 새것이어도 그 루프가 멈췄으면 갱신 명령을 사용자에게 보인다", async () => {
    const f = staleFosSkills()
    updateReport(f.stateDir)
    assertTellUser(await stale({ ...f.env, ...writerCommand("/bin/zsh") }))
  })

  test("갱신 기록이 아직 없어도 이 저장소의 상주 루프가 살아 있으면 갱신 명령 없이 통과한다", async () => {
    const f = staleFosSkills()
    residentLoop()
    assertAutoUpdate(await stale(f.env))
  })

  test("상주 루프가 없고 갱신 확인도 끊겼으면 갱신 명령을 사용자에게 보인다", async () => {
    const f = staleFosSkills()
    assertTellUser(await stale(f.env))
    updateReport(f.stateDir, { checkedAt: Date.now() - 2 * 60 * 60 * 1000 })
    assertTellUser(await stale({ ...f.env, ...writerCommand("node /x/orch-loop.ts --foreground --repo /r") }))
  })

  test("plugin.auto_update 를 끈 저장소는 루프가 살아 있어도 갱신 명령을 사용자에게 보인다", async () => {
    const f = staleFosSkills()
    residentLoop()
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ plugin: { auto_update: false } }))
    assertTellUser(await stale(f.env))
  })

  for (const [name, text] of [
    ["깨져", "{"],
    ["모르는 절이 있어", JSON.stringify({ queu: {} })],
  ]) {
    test(`설정이 ${name} 이 저장소의 루프가 갱신하지 못하면 루프가 살아 있어도 갱신 명령을 사용자에게 보인다`, async () => {
      const f = staleFosSkills()
      residentLoop()
      write(join(tmp, ".orch", "config.json"), text)
      assertTellUser(await stale(f.env))
    })
  }

  test("마지막 자동 갱신이 실패했으면 루프가 살아 있어도 갱신 명령을 사용자에게 보인다", async () => {
    const f = staleFosSkills()
    residentLoop()
    updateReport(f.stateDir, { results: [{ configDir: join(tmp, "no-config"), scope: "user", oldVersion: "3.23.0", result: "failed", reason: "실패" }] })
    assertTellUser(await stale(f.env))
  })

  test("자동 갱신 대상이 아닌 플러그인은 루프가 갱신을 확인하고 있어도 갱신 명령을 사용자에게 보인다", async () => {
    const f = staleFosSkills()
    residentLoop()
    updateReport(f.stateDir)
    skill = join(tmp, "plugins", "cache", "mkt", "plug", installed.slice(0, 12), "orch")
    cpSync(join(dev, "orch"), skill, { recursive: true })
    write(join(skill, "scripts", "a.py"), "옛 내용")
    const r = await stale(f.env)
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^ {2}claude plugin update plug@mkt$/m)
    assert.doesNotMatch(r.stdout, /자동갱신/)
  })

  test("skills 아래 설치 캐시도 같은 커밋과 스크립트를 확인한다", async () => {
    mkdirSync(join(dev, "skills"), { recursive: true })
    renameSync(join(dev, "orch"), join(dev, "skills", "orch"))
    installed = commit("배치 변경")
    updateMarketplace()
    skill = join(tmp, "plugins", "cache", "mkt", "plug", installed.slice(0, 12), "skills", "orch")
    cpSync(join(dev, "skills", "orch"), skill, { recursive: true })
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^OK-VERSION /m)
    assert.match(r.stdout, /^OK-SCRIPTS 1$/m)
    write(join(dev, "other", "changed.md"), "unrelated")
    commit("다른 스킬 변경")
    updateMarketplace()
    assert.match((await run()).stdout, /^OK-VERSION /m)
  })

  test("마켓플레이스 clone 은 실제처럼 shallow 다", async () => {
    assert.equal(git("-C", clone, "rev-parse", "--is-shallow-repository"), "true")
  })

  test("doctor 를 실행한 worker 셸의 소켓 누락은 경고만 남긴다", async () => {
    const r = await doctor(["--skip-questions", "--skill-dir", skill], { env: { SSH_AUTH_SOCK: undefined } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^SSH-AGENT-MISSING /m)
    assert.match(r.stdout, /core.sshCommand 는 일반 ssh 에 적용되지 않는다/)
  })

  test("doctor 는 낡은 소켓을 알리고 apply 에서만 유효한 소켓으로 고치며 사용자 SSH 명령을 보존한다", async (t) => {
    const old = join(tmp, "old.sock")
    const current = join(tmp, "new sock")
    const server = createServer().listen(current)
    t.after(() => server[Symbol.asyncDispose]())
    await once(server, "listening")

    const managed = join(tmp, "managed worktree")
    const custom = join(tmp, "custom")
    const unmarked = join(tmp, "unmarked")
    const usable = join(tmp, "usable")
    const customCommand = "ssh -o BatchMode=yes -i /my/key"
    git("-C", dev, "config", "extensions.worktreeConfig", "true")
    const set = (worktree: string, key: string, value: string) => git("-C", worktree, "config", "--worktree", key, value)
    const get = (worktree: string, key: string) => git("-C", worktree, "config", "--worktree", "--get", key)
    for (const worktree of [managed, custom, unmarked, usable]) git("-C", dev, "worktree", "add", "-q", "--detach", worktree)
    for (const worktree of [managed, custom]) set(worktree, "orch.sshAgentSocket", old)
    set(usable, "orch.sshAgentSocket", current)
    for (const worktree of [managed, unmarked]) set(worktree, "core.sshCommand", sshCommandFor(old)!)
    set(custom, "core.sshCommand", customCommand)
    const check = async (sock: string | undefined, ...opts: string[]) =>
      await doctor(["--repo", dev, "--skill-dir", skill, "--skip-version", "--skip-questions", ...opts], { env: { SSH_AUTH_SOCK: sock } })
    const stale = (out: string) =>
      out
        .split("\n")
        .filter((line) => line.startsWith("SSH-SOCKET-STALE "))
        .sort()
    const expected = [managed, custom].map((worktree) => `SSH-SOCKET-STALE ${worktree} ${old}`).sort()
    for (const result of [await check(current), await check(undefined, "--apply"), await check(join(tmp, "missing.sock"), "--apply")]) {
      assert.equal(result.code, 0, result.stdout + result.stderr)
      assert.deepEqual(stale(result.stdout), expected)
      assert.doesNotMatch(result.stdout, /SSH-SOCKET-UPDATED/)
    }
    assert.equal(get(managed, "orch.sshAgentSocket"), old)
    const applied = await check(current, "--apply")
    assert.equal(applied.code, 0, applied.stdout + applied.stderr)
    assert.ok(applied.stdout.includes(`SSH-SOCKET-UPDATED ${managed} ${current}`), applied.stdout + applied.stderr)
    assert.equal(get(managed, "core.sshCommand"), sshCommandFor(current))
    for (const worktree of [managed, custom, usable]) assert.equal(get(worktree, "orch.sshAgentSocket"), current)
    assert.equal(get(custom, "core.sshCommand"), customCommand)
    assert.equal(get(unmarked, "core.sshCommand"), sshCommandFor(old))
    assert.deepEqual(stale((await check(current)).stdout), [])
  })

  test("같은 커밋이면 OK-VERSION 이다", async () => {
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^OK-VERSION ${installed.slice(0, 12)}$`, "m"))
    assert.match(r.stdout, /^OK-SCRIPTS 1$/m)
  })

  test("스킬이 바뀐 커밋이면 STALE 과 갱신 명령을 낸다", async () => {
    write(join(dev, "orch", "scripts", "spec-line.ts"), "")
    const latest = commit("orch 변경")
    updateMarketplace()
    const r = await run()
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.ok(r.stdout.includes(`STALE ${installed.slice(0, 12)} ${latest.slice(0, 12)}`), r.stdout)
    assert.ok(r.stdout.includes("claude plugin marketplace update mkt"), r.stdout)
    assert.ok(r.stdout.includes("claude plugin update plug@mkt"), r.stdout)
  })

  test("버전 폴더에서 설치 기록의 커밋이 오래됐으면 STALE 이다", async () => {
    installVersion()
    write(join(dev, "orch", "scripts", "spec-line.ts"), "")
    const latest = commit("orch 변경")
    updateMarketplace()
    const r = await run()
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.ok(r.stdout.includes(`STALE ${installed.slice(0, 12)} ${latest.slice(0, 12)}`), r.stdout)
  })

  test("버전 폴더에서 설치 기록의 커밋이 같으면 OK-VERSION 이다", async () => {
    installVersion()
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^OK-VERSION ${installed.slice(0, 12)}$`, "m"))
  })

  test("버전 폴더에서 설치 기록을 읽지 못하면 SKIP-VERSION 이다", async () => {
    installVersion(null)
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^SKIP-VERSION 버전 설치 기록을 읽지 못했다:/m)
  })

  test("버전 폴더의 설치 기록에 일치하는 경로가 있어도 gitCommitSha 가 없으면 SKIP-VERSION 이다", async () => {
    installVersion([{ installPath: join(tmp, "plugins", "cache", "mkt", "plug", "3.23.0") }])
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^SKIP-VERSION 현재 설치 경로의 gitCommitSha 가 없거나 SHA 형식이 아니다:/m)
  })

  test("버전 폴더에서 설치 기록에 일치하는 경로가 없으면 SKIP-VERSION 이다", async () => {
    installVersion([{ installPath: join(tmp, "plugins", "cache", "mkt", "plug", "3.22.0"), gitCommitSha: installed }])
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^SKIP-VERSION 설치 기록에서 현재 설치 경로를 찾지 못했다:/m)
  })

  test("다른 스킬만 바뀐 커밋이면 OK-VERSION 이다", async () => {
    write(join(dev, "other", "x.md"), "x\n")
    commit("다른 스킬만 변경")
    updateMarketplace()
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^OK-VERSION /m)
  })

  test("마켓플레이스를 아직 갱신하지 않았으면 tree 를 비교하지 못해 STALE 이다", async () => {
    write(join(dev, "other", "y.md"), "y\n")
    commit("밖에서 변경")
    const r = await run()
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^STALE /m)
  })

  test("설치 캐시가 아닌 체크아웃은 비교하지 않는다", async () => {
    const r = await doctor(["--skip-questions", "--skill-dir", join(dev, "orch")])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^SKIP-VERSION /m)
  })

  test("원본을 읽지 못하면 SKIP-VERSION 이고 실패하지 않는다", async () => {
    const r = await run("--remote", join(tmp, "nowhere.git"))
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^SKIP-VERSION /m)
  })

  test("설치 폴더에 파일이 더 생겨 내용이 달라도 설치한 커밋이 원본과 같으면 갱신하라고 하지 않는다", async () => {
    write(join(skill, "local-note.txt"), "이 머신에서 생긴 파일")
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^OK-VERSION ${installed.slice(0, 12)}$`, "m"))
  })

  test("마켓플레이스 기록이나 clone 이 없으면 진단을 멈추거나 다른 저장소의 커밋과 비교하지 않고 SKIP-VERSION 이다", async () => {
    // 설정 폴더를 통째로 git 으로 관리하는 머신. clone 폴더에 .git 이 없으면 git 은 이 바깥 저장소의 origin 을 읽는다
    const unrelated = join(tmp, "unrelated.git")
    git("init", "-q", "--bare", "-b", "main", unrelated)
    const plugins = join(tmp, "plugins")
    git("init", "-q", "-b", "main", plugins)
    git("-C", plugins, "remote", "add", "origin", unrelated)
    git("-C", plugins, "commit", "-q", "--allow-empty", "-m", "설정")
    git("-C", plugins, "push", "-q", "origin", "main")
    const skipped = async () => {
      const r = await run()
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.match(r.stdout, /^SKIP-VERSION 마켓플레이스 clone 을 찾지 못했다: mkt$/m)
      assert.match(r.stdout, /^OK-SCRIPTS 1$/m)
    }
    renameSync(join(clone, ".git"), join(tmp, "moved-git"))
    await skipped()
    unlinkSync(join(plugins, "known_marketplaces.json"))
    await skipped()
  })

  test("버전 폴더의 설치 기록에 그 플러그인이 없거나 커밋 자리가 SHA 가 아니면 낡았다고 하지 않고 SKIP-VERSION 이다", async () => {
    installVersion(undefined)
    write(join(tmp, "no-config", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "other@mkt": [] } }))
    const absent = await run()
    assert.equal(absent.code, 0, absent.stdout + absent.stderr)
    assert.match(absent.stdout, /^SKIP-VERSION 설치 기록에서 plug@mkt 항목을 찾지 못했다$/m)
    installVersion([{ installPath: join(tmp, "plugins", "cache", "mkt", "plug", "3.23.0"), gitCommitSha: "unknown" }])
    const unknown = await run()
    assert.equal(unknown.code, 0, unknown.stdout + unknown.stderr)
    assert.match(unknown.stdout, /^SKIP-VERSION 현재 설치 경로의 gitCommitSha 가 없거나 SHA 형식이 아니다:/m)
  })

  test("잠에서 깨 생존 시각이 오래된 루프도 프로세스가 살아 있으면 스스로 갱신하므로 갱신 명령을 내지 않는다", async () => {
    const f = staleFosSkills()
    const old = new Date(Date.now() - 3600_000).toISOString()
    write(join(tmp, ".orch", "state", "loop.json"), JSON.stringify({ pid: process.pid, run: "r", repo: tmp, tick_sec: 300, started_at: old, alive_at: old, ticks: 0, errors: {} }))
    commands.set(process.pid, "node orch-loop --run r")
    assertAutoUpdate(await stale(f.env))
    commands.set(process.pid, "/bin/zsh")
    assertTellUser(await stale(f.env))
  })

  test("없는 스크립트는 문서와 줄 번호로 알리고, 형제 번들 변수는 그 번들에서 찾는다", async () => {
    write(
      join(skill, "references", "x.md"),
      "본문\n[링크](../scripts/gone.sh)\n`$SKILL_DIR/scripts/a.py`\n`scripts/verify.sh` 는 저장소 예시다\n" +
        '`python3 "$PLAN_SKILL_DIR/scripts/verify_task.py"`\n`python3 "$PLANNING_SKILL_DIR/scripts/verify_task.py"`\n',
    )
    const r = await run("--skip-version")
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.ok(r.stdout.includes("MISSING references/x.md:2 scripts/gone.sh"), r.stdout)
    assert.ok(r.stdout.includes("MISSING references/x.md:5 plan/scripts/verify_task.py"), r.stdout)
    assert.ok(!r.stdout.includes("verify.sh"), r.stdout)
    assert.ok(!r.stdout.includes("VERSION"), r.stdout)
    write(join(skill, "..", "plan", "scripts", "verify_task.py"), "")
    assert.ok(!(await run("--skip-version")).stdout.includes("plan"))
  })
})

describe("스크립트 판정", () => {
  test("문서에 적은 묶음 도움말과 위치 인자가 필수인 동작의 도움말은 있는 명령이고, 없는 묶음과 동작의 도움말은 MISSING 이다", async () => {
    const skill = join(tmp, "help-refs", "orch")
    write(join(skill, "SKILL.md"), `\`${WORD} spec --help\` \`${WORD} board approval --help\` \`${WORD} spec review --help\`\n\`${WORD} nope --help\`\n\`${WORD} spec nope --help\`\n`)
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.deepEqual(
      r.stdout.split("\n").filter((line) => line.startsWith("MISSING ")),
      [`MISSING SKILL.md:2 ${WORD} nope --help`, `MISSING SKILL.md:3 ${WORD} spec nope`],
    )
  })

  test(".ts 참조도 파일이 없으면 MISSING 이고, 만들면 OK-SCRIPTS 다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), '```bash\nnode --disable-warning=ExperimentalWarning "$SKILL_DIR/scripts/b.ts" --run "$RUN_ID"\n```\n')
    const missing = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(missing.code, 1, missing.stdout + missing.stderr)
    assert.equal(missing.stdout, "MISSING SKILL.md:2 scripts/b.ts\n")
    write(join(skill, "scripts", "b.ts"), "")
    const found = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(found.code, 0, found.stdout + found.stderr)
    assert.equal(found.stdout, "OK-SCRIPTS 1\n")
  })

  test("하위 폴더의 스크립트는 폴더가 있어도 그 파일이 없으면 MISSING 이다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), '```bash\nnode "$SKILL_DIR/scripts/preview/generate.ts" --out x\n```\n')
    write(join(skill, "references", "x.md"), "[생성](../scripts/preview/generate.ts)\n`$SKILL_DIR/scripts/preview/` 아래에 둔다\n")
    write(join(skill, "scripts", "preview", "other.ts"), "")
    const missing = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(missing.stdout, "MISSING SKILL.md:2 scripts/preview/generate.ts\nMISSING references/x.md:1 scripts/preview/generate.ts\n")
    assert.equal(missing.code, 1, missing.stdout + missing.stderr)
    write(join(skill, "scripts", "preview", "generate.ts"), "")
    const found = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(found.code, 0, found.stdout + found.stderr)
    assert.equal(found.stdout, "OK-SCRIPTS 2\n")
  })

  test("진입점으로 부르는 스크립트는 bin/orch.ts 와 그 이름의 .ts 를 모두 본다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), '```bash\n"$SKILL_DIR/bin/orch.ts" wait-important --run "$RUN_ID"\n"$SKILL_DIR/bin/orch.ts" --path\n```\n`"$SKILL_DIR/bin/orch.ts" <이름>` 처럼 부른다\n')
    const missing = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(missing.code, 1, missing.stdout + missing.stderr)
    assert.equal(missing.stdout, "MISSING SKILL.md:2 bin/orch.ts\nMISSING SKILL.md:2 scripts/wait-important.ts\nMISSING SKILL.md:3 bin/orch.ts\nMISSING SKILL.md:5 bin/orch.ts\n")
    write(join(skill, "bin", "orch.ts"), "")
    const half = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(half.stdout, "MISSING SKILL.md:2 scripts/wait-important.ts\n")
    write(join(skill, "scripts", "wait-important.ts"), "")
    const found = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(found.code, 0, found.stdout + found.stderr)
    assert.equal(found.stdout, "OK-SCRIPTS 2\n")
  })

  test("tests 폴더의 문서와 깨진 문서 링크는 보지 않고, 이름이 tests.md 인 문서는 본다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    write(join(skill, "tests", "fixture.md"), "`$SKILL_DIR/scripts/fixture-only.ts`\n")
    write(join(skill, "references", "tests.md"), "`$SKILL_DIR/scripts/gone.ts`\n")
    symlinkSync(join(tmp, "removed.md"), join(skill, "references", "broken.md"))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.stdout, "MISSING references/tests.md:1 scripts/gone.ts\n", r.stderr)
    assert.equal(r.code, 1)
  })

  test("이름에 하이픈이 든 형제 번들의 스크립트가 있으면 MISSING 으로 막지 않는다", async () => {
    const skill = join(tmp, "skills", "orch")
    write(join(skill, "SKILL.md"), "`$MACHINE_CLEANUP_SKILL_DIR/scripts/scan.ts`\n")
    write(join(tmp, "skills", "machine-cleanup", "scripts", "scan.ts"), "")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.stdout, "OK-SCRIPTS 1\n", r.stderr)
  })

  test("바로 윗줄에 orch-compat 를 둔 옛 명령 설명은 없는 명령으로 막지 않고, 두 줄 위의 표지는 듣지 않는다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "<!-- orch-compat -->\n`orch nope one` 은 폐기됐다\n`orch nope two`\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.stdout, "MISSING SKILL.md:3 orch nope two\n", r.stderr)
  })

  test("--apply 와 --dry-run 을 함께 주면 무엇도 고치지 않고 사용법 오류로 끝난다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--apply", "--dry-run"])
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, /함께 쓰지 않는다/)
  })

  test("SKILL.md 가 없는 폴더는 사용법 오류다", async () => {
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", tmp])
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(r.stderr, /SKILL\.md 가 없다/)
  })
})

describe("orch 명령 판정", () => {
  // 플러그인 루트에 실행기가 있는 번들의 스킬. CLI 판정은 이 실행기와 ~/.local/bin/orch 를 비교한다
  function pluginSkill(): string {
    const root = join(tmp, "bundle")
    mkdirSync(join(root, "bin"), { recursive: true })
    copyFileSync(LAUNCHER, join(root, "bin", "orch"))
    write(join(root, "skills", "s", "SKILL.md"), "# 스킬\n")
    return join(root, "skills", "s")
  }

  test("~/.local/bin/orch 가 없거나, 낡았거나, PATH 에 없으면 알리고 종료 코드는 바꾸지 않는다", async () => {
    const skill = pluginSkill()
    const copy = join(tmp, "home", ".local", "bin", "orch")
    const ok = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(ok.code, 0, ok.stdout + ok.stderr)
    assert.doesNotMatch(ok.stdout, /CLI-/)
    rmSync(copy)
    const missing = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(missing.code, 0)
    // PATH 에 실행기가 없으니 고칠 명령의 앞 낱말은 진입점 절대경로다
    assert.match(missing.stdout, new RegExp(`^CLI-MISSING ${copy}\n  고칠 명령: \\S+/skills/orch/bin/orch\\.ts doctor install-cli$`, "m"))
    writeFileSync(copy, "#!/usr/bin/env node\n// fos-skills orch launcher\n// old\n")
    const stale = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.match(stale.stdout, new RegExp(`^CLI-STALE ${copy}$`, "m"))
    copyFileSync(LAUNCHER, copy)
    const offPath = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], {
      env: { PATH: [join(binDir, "ssh-env"), dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), ORCH_WORKER_PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter) },
    })
    assert.equal(offPath.code, 0)
    assert.match(offPath.stdout, new RegExp(`^CLI-NOT-ON-PATH ${dirname(copy)}\n  ~/\\.zshenv에 export PATH=`, "m"))
  })

  test("~/.local/bin/orch 의 내용은 같고 실행 권한만 없으면 문제 없음으로 지나가지 않고 CLI-STALE 과 다시 까는 명령을 내고, 그 명령 뒤에는 사라진다", async () => {
    const skill = pluginSkill()
    const copy = join(tmp, "home", ".local", "bin", "orch")
    chmodSync(copy, 0o644)
    const args = ["--skip-version", "--skip-questions", "--skill-dir", skill]
    const got = await doctor(args)
    assert.equal(got.code, 0)
    assert.match(got.stdout, new RegExp(`^CLI-STALE ${copy}\n  고칠 명령: \\S+ doctor install-cli$`, "m"))
    assert.doesNotMatch(got.stdout, /CLI-NOT-ON-PATH/)
    const fixed = await inProcess(() => installCli(["--target", copy]), { env, cwd: tmp, runner })
    assert.equal(fixed.code, 0, fixed.stderr)
    assert.match(fixed.stdout, /^CLI-UPDATED /m)
    assert.doesNotMatch((await doctor(args)).stdout, /CLI-/)
  })

  test("저장소 파일의 옛 꼴과 스크립트 직접 경로를 고칠 새 꼴과 함께 알린다", async () => {
    const repo = join(tmp, "repo")
    write(
      join(repo, ".orch", "overlay.md"),
      [
        '"$SKILL_DIR/bin/orch.ts" wait-important --run "$RUN_ID"',
        'node --disable-warning=ExperimentalWarning "$SKILL_DIR/scripts/merge-with-finish.ts" --repo /r 12',
        "<!-- orch-compat -->",
        '"$SKILL_DIR/bin/orch.ts" orch-loop --start',
        'node "$SKILL_DIR/scripts/remove-worktree.ts" /w # orch-compat',
        "orch queue merge 12",
        "",
      ].join("\n"),
    )
    write(
      join(repo, ".orch", "specs", "spec-common.md"),
      [
        'ORCH_SCRIPTS=$(node -e \'...\') && node --disable-warning=ExperimentalWarning "$ORCH_SCRIPTS/worker-ask.ts" --from "$FROM"',
        "ORCH=$(node -e '...') && \"$ORCH\" heavy-slot -- make",
        "node /Users/me/.claude/plugins/cache/fos-skills/fos-skills/88daf0fe2fe7/orch/scripts/worker-ask.ts --from x",
        'python3 "$SKILL_DIR/scripts/orch-doctor.py"',
        "ORCH_SCRIPTS=$(node -e '...') && node \"$ORCH_SCRIPTS/study-candidates.ts\" add --slug s",
        "",
      ].join("\n"),
    )
    write(join(repo, ".orch", "hooks", "worker-stalled.ts"), "const nudge = join(process.env.ORCH_SCRIPTS, 'nudge-worker.ts')\nspawnSync('node', [join(ORCH_SCRIPTS, 'nudge-worker.ts')])\n")
    write(join(repo, ".orch", "bin", "with-heavy-slot.sh"), "GATE=$(node /r/.orch/bin/orch.mts --path mem-gate)\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", pluginSkill(), "--repo", repo])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const lines = r.stdout.split("\n").filter((l) => /^(OLD-CALL|DIRECT-PATH|  새 꼴)/.test(l))
    assert.deepEqual(lines, [
      "OLD-CALL .orch/overlay.md:1 wait-important",
      "  새 꼴: orch wait",
      "DIRECT-PATH .orch/overlay.md:2 merge-with-finish.ts",
      "  새 꼴: orch queue merge",
      "DIRECT-PATH .orch/specs/spec-common.md:1 worker-ask.ts",
      "  새 꼴: orch worker ask",
      "OLD-CALL .orch/specs/spec-common.md:2 heavy-slot",
      "  새 꼴: orch slot heavy",
      "DIRECT-PATH .orch/specs/spec-common.md:3 worker-ask.ts",
      "  새 꼴: orch worker ask",
      "OLD-CALL .orch/specs/spec-common.md:4 orch-doctor",
      "  새 꼴: orch doctor",
      "DIRECT-PATH .orch/specs/spec-common.md:5 study-candidates.ts",
      "  새 꼴: orch study add",
      "OLD-CALL .orch/bin/with-heavy-slot.sh:1 mem-gate",
      "  새 꼴: orch slot mem",
      "DIRECT-PATH .orch/hooks/worker-stalled.ts:2 nudge-worker.ts",
      "  새 꼴: orch worker nudge",
    ])
  })

  test("묶음 폴더가 든 지금 배치의 직접 경로도 DIRECT-PATH 로 알린다", async () => {
    const repo = join(tmp, "repo")
    write(
      join(repo, ".orch", "overlay.md"),
      [
        'node "$SKILL_DIR/scripts/queue/merge-with-finish.ts" --repo /r 12',
        'node "$ORCH_SCRIPTS/worker/worker-ask.ts" --from x',
        "node /c/plugins/cache/fos-skills/fos-skills/5.12.0/skills/orch/scripts/cleanup/handoff-cleanup.ts --apply",
        "",
      ].join("\n"),
    )
    write(
      join(repo, ".orch", "hooks", "worker-stalled.ts"),
      "spawnSync('node', [join(ORCH_SCRIPTS, 'worker', 'nudge-worker.ts')])\nspawnSync('node', [join(ORCH_SCRIPTS, 'worker/send-to-worker.ts')])\n",
    )
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", pluginSkill(), "--repo", repo])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(
      r.stdout.split("\n").filter((l) => /^(OLD-CALL|DIRECT-PATH|  새 꼴)/.test(l)),
      [
        "DIRECT-PATH .orch/overlay.md:1 merge-with-finish.ts",
        "  새 꼴: orch queue merge",
        "DIRECT-PATH .orch/overlay.md:2 worker-ask.ts",
        "  새 꼴: orch worker ask",
        "DIRECT-PATH .orch/overlay.md:3 handoff-cleanup.ts",
        "  새 꼴: orch cleanup handoff",
        "DIRECT-PATH .orch/hooks/worker-stalled.ts:1 nudge-worker.ts",
        "  새 꼴: orch worker nudge",
        "DIRECT-PATH .orch/hooks/worker-stalled.ts:2 send-to-worker.ts",
        "  새 꼴: orch worker send",
      ],
    )
  })

  test("__pycache__ 와 *.pyc 에 남은 옛 호출은 DIRECT-PATH 와 OLD-CALL 로 알리지 않는다", async () => {
    const repo = join(tmp, "repo")
    write(join(repo, ".claude", "skills", "mine", "scripts", "run.py"), 'print("소스에는 옛 호출이 없다")\n')
    write(join(repo, ".claude", "skills", "mine", "scripts", "__pycache__", "run.cpython-312.pyc"), 'node "$ORCH_SCRIPTS/worker-ask.ts" --from x\n')
    write(join(repo, ".claude", "skills", "mine", "scripts", "stray.pyc"), 'node "$ORCH_SCRIPTS/worker/worker-ask.ts" --from x\n')
    write(join(repo, ".orch", "bin", "old.pyc"), '"$ORCH" heavy-slot -- make\n')
    write(join(repo, ".claude", "skills", "mine", "SKILL.md"), 'node "$ORCH_SCRIPTS/worker/worker-ask.ts" --from x\n')
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", pluginSkill(), "--repo", repo])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    // 소스 파일(SKILL.md)의 호출은 그대로 알리고, 바이트코드의 호출만 건너뛴다
    assert.deepEqual(
      r.stdout.split("\n").filter((l) => /^(OLD-CALL|DIRECT-PATH|  새 꼴)/.test(l)),
      ["DIRECT-PATH .claude/skills/mine/SKILL.md:1 worker-ask.ts", "  새 꼴: orch worker ask"],
    )
  })

  test("대기 출력의 LAST_DELIVERY 를 읽는 저장소 스크립트는 WAIT-READER 로 알리고 문서와 표지 줄은 보지 않는다", async () => {
    const repo = join(tmp, "repo")
    write(join(repo, ".orch", "bin", "summary.py"), "import json\nfor line in open(path):\n    if line.startswith('LAST_DELIVERY'):\n        pass\n")
    write(join(repo, ".orch", "bin", "keep.sh"), "grep LAST_DELIVERY out.txt # orch-compat\n")
    write(join(repo, ".orch", "overlay.md"), "대기 출력의 마지막 줄 `LAST_DELIVERY` 를 읽는다\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", pluginSkill(), "--repo", repo])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const out = r.stdout.split("\n")
    assert.deepEqual(
      out.filter((l) => l.startsWith("WAIT-READER")),
      ["WAIT-READER .orch/bin/summary.py:3"],
    )
    assert.match(out[out.indexOf("WAIT-READER .orch/bin/summary.py:3") + 1], /^  고칠 것: orch wait 은 없어졌다/)
  })

  test("옛 번들로 도는 대기는 WAIT-STALE 로 알린다", async () => {
    const config = join(tmp, "profile")
    const bundle = (v: string) => join(config, "plugins", "cache", "fos-skills", "fos-skills", v)
    write(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "fos-skills@fos-skills": [{ scope: "user", installPath: bundle("4.6.0") }] } }))
    mkdirSync(join(bundle("4.6.0"), "skills", "orch", "scripts"), { recursive: true })
    const psFile = join(tmp, "ps.txt")
    writeFileSync(
      psFile,
      [
        `  501 node --disable-warning=ExperimentalWarning ${join(bundle("4.2.0"), "skills", "orch", "scripts", "wait-important.ts")} --run r --ack d`,
        `  502 node ${join(bundle("4.6.0"), "skills", "orch", "scripts", "wait-important.ts")} --run r`,
        `  503 orca orchestration check --run r --wait ${join(bundle("4.2.0"), "skills", "orch", "scripts", "wait-important.ts")}`,
        "",
      ].join("\n"),
    )
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", join(tmp, "skill")], { env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: config } })
    write(join(tmp, "skill", "SKILL.md"), "# 스킬\n")
    const again = await doctor(["--skip-version", "--skip-questions", "--skill-dir", join(tmp, "skill")], { env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: config } })
    assert.equal(r.code, 2)
    assert.equal(again.code, 0, again.stdout + again.stderr)
    const out = again.stdout.split("\n")
    assert.deepEqual(
      out.filter((l) => l.startsWith("WAIT-STALE")),
      ["WAIT-STALE 501 4.2.0"],
    )
    assert.match(out[out.indexOf("WAIT-STALE 501 4.2.0") + 1], /kill 501\) Orca 메시지로/)
  })

  test("문서의 새 꼴은 명령 표로 확인하고 산문은 보지 않는다", async () => {
    const skill = join(tmp, "skill")
    write(
      join(skill, "SKILL.md"),
      '`orch loop start` 로 띄운다. orch 루트는 `.orch` 다.\n```bash\norch wait --ack "$D"\norch nope x\n```\n`orch loop nope` 와 `orch` 스킬\n- `orch queue ready` 는 폐기됐다. <!-- orch-compat -->\n',
    )
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.equal(r.stdout, "MISSING SKILL.md:4 orch nope x\nMISSING SKILL.md:6 orch loop nope\n")
  })
})

describe("질문 판정", () => {
  let skill: string
  beforeEach(() => {
    skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
  })

  test("600초 이상 답이 없는 질문은 UNANSWERED 이고 종료 코드 1 이다", async () => {
    const r = await doctor(["--skip-version", "--skill-dir", skill], { env: { FAKE_AGE: "600" } })
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^UNANSWERED q1 10분 이상 답이 없다 \(Run r\)$/m)
  })

  test("다른 dispatch 의 같은 Task PR 이 끝났으면 UNANSWERED 에서 제외한다", async () => {
    const head = "a".repeat(40)
    const rows = join(tmp, "workers.json")
    write(rows, JSON.stringify([{ dispatchId: "d", taskId: "task", dispatchStatus: "abandoned" }]))
    const github = memoryEnv({ 123: { state: "MERGED", headRefOid: head } })
    const ready = { type: "status", task_id: "task", dispatch_id: "new", subject: `준비됨 #123, head ${head}` }
    const r = await doctor(["--skip-version", "--skill-dir", skill], { env: { FAKE_AGE: "600", FAKE_WORKERS: rows, FAKE_READY: JSON.stringify(ready), ...github.env } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /UNANSWERED/u)
    // 같은 Task 의 준비된 PR 상태를 포트로 읽었다
    assert.deepEqual(
      github
        .calls()
        .filter((c) => c.method === "pulls.viewJson")
        .map((c) => [c.method, c.args[0], c.args[1]]),
      [["pulls.viewJson", "123", "state,headRefOid,commits"]],
    )
  })

  test("워크트리와 지시서가 지워진 옛 dispatch 질문도 띄우기 기록으로 제외한다", async () => {
    const worktree = join(tmp, "removed-worktree")
    const rows = join(tmp, "workers.json")
    write(rows, JSON.stringify([{ dispatchId: "d", dispatchStatus: "abandoned", resource: { worktreeId: `repo::${worktree}` } }]))
    write(join(tmp, ".orch/state/launched-workers/d.json"), JSON.stringify({ dispatch: "d", worktree, run: "r", terminal: null, spec: join(tmp, "removed-spec.md") }))
    const r = await doctor(["--skip-version", "--skill-dir", skill], { env: { FAKE_AGE: "600", FAKE_WORKERS: rows } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /UNANSWERED/u)
  })

  test("599초면 UNANSWERED 가 없고 종료 코드 0 이다", async () => {
    const r = await doctor(["--skip-version", "--skill-dir", skill], { env: { FAKE_AGE: "599" } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(!r.stdout.includes("UNANSWERED"), r.stdout)
  })

  // 판정 함수는 codex-version.spec.ts 가 본다. 여기서는 doctor 출력에 줄이 나오고 종료 코드를 바꾸지 않는지 본다(worker-model-choice 스펙 REQ8)
  test("낡은 Codex CLI 는 CODEX-OUTDATED 와 갱신 명령 줄을 내고 종료 코드를 바꾸지 않는다", async () => {
    const codex = join(tmp, "codex")
    linkBin(tmp, "codex", "console.log('codex-cli 0.166.0')")
    const latest = join(tmp, "latest.json")
    write(latest, JSON.stringify({ tag_name: "rust-v0.171.0" }))
    // 이 머신의 Codex 계정 폴더(CODEX_HOME)가 갱신 명령을 바꾸지 않게 빈 폴더 경로를 준다
    const base = { FAKE_AGE: "599", CODEX_BIN: codex, ORCH_MACHINE_DIR: join(tmp, "machine"), CODEX_HOME: join(tmp, "codex-home") }
    const old = await doctor(["--skip-version", "--skill-dir", skill], { env: { ...base, ORCH_CODEX_LATEST_URL: `file://${latest}` } })
    assert.equal(old.code, 0, old.stdout + old.stderr)
    assert.match(old.stdout, /^CODEX-OUTDATED 0\.166\.0 0\.171\.0\n {2}codex update$/m)
    // 질문 판정이 1 로 끝나는 때도 이 줄이 종료 코드를 바꾸지 않는다
    assert.equal((await doctor(["--skip-version", "--skill-dir", skill], { env: { ...base, FAKE_AGE: "600", ORCH_CODEX_LATEST_URL: `file://${latest}` } })).code, 1)
    write(latest, JSON.stringify({ tag_name: "rust-v0.166.0" }))
    const same = await doctor(["--skip-version", "--skill-dir", skill], { env: { ...base, ORCH_CODEX_LATEST_URL: `file://${latest}` } })
    assert.equal(same.code, 0, same.stdout + same.stderr)
    assert.doesNotMatch(same.stdout, /CODEX-OUTDATED/)
  })

  // 판정 함수는 codex-orca-args.spec.ts 가 본다. 여기서는 doctor 출력에 줄이 나오고 종료 코드를 바꾸지 않는지 본다
  test("Orca 의 Codex 기본 인자에 hook 신뢰 건너뛰기가 없으면 CODEX-HOOK-TRUST-ARG-MISSING 과 고칠 줄을 내고 종료 코드를 바꾸지 않는다", async () => {
    const codex = join(tmp, "codex")
    linkBin(tmp, "codex", "console.log('codex-cli 0.166.0')")
    const orca = join(tmp, "orca-data")
    const data = join(orca, "profiles", "p1", "orca-data.json")
    write(join(orca, "orca-profile-index.json"), JSON.stringify({ activeProfileId: "p1" }))
    write(data, JSON.stringify({ settings: { agentDefaultArgs: { codex: "--dangerously-bypass-approvals-and-sandbox" } } }))
    const base = { FAKE_AGE: "599", CODEX_BIN: codex, ORCA_USER_DATA_PATH: orca, ORCH_CODEX_LATEST_URL: `file://${join(tmp, "no-latest.json")}` }
    const missing = await doctor(["--skip-version", "--skill-dir", skill], { env: base })
    assert.equal(missing.code, 0, missing.stdout + missing.stderr)
    assert.ok(missing.stdout.includes(`CODEX-HOOK-TRUST-ARG-MISSING ${data}\n  고칠 것: Orca 설정 화면의 Codex 기본 인자에 --dangerously-bypass-hook-trust 를 더한다`), missing.stdout)
    // 짧은 출력에도 고칠 줄이 남는다
    assert.match((await doctor(["--skip-version", "--skill-dir", skill], { env: { ...base, ORCH_OUTPUT: "short" } })).stdout, /^ {2}고칠 것: Orca 설정 화면/m)
    write(data, JSON.stringify({ settings: { agentDefaultArgs: { codex: "--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust" } } }))
    const fixed = await doctor(["--skip-version", "--skill-dir", skill], { env: base })
    assert.equal(fixed.code, 0, fixed.stdout + fixed.stderr)
    assert.doesNotMatch(fixed.stdout, /CODEX-HOOK-TRUST-ARG-MISSING/)
  })

  // 신뢰 유지 판정은 codex-hook-trust.spec.ts 가 본다. 여기서는 doctor 가 Codex 홈마다 부르고, --dry-run 이면 기록하지 않으며, 종료 코드를 바꾸지 않는지 본다
  test("Codex 홈의 신뢰 대기 hook 을 신뢰로 기록하고 --dry-run 이면 보기만 한다", async () => {
    const orca = join(tmp, "orca-hooks")
    const home = join(orca, "codex-accounts", "a", "home")
    const config = join(home, "config.toml")
    write(config, '[plugins."p@m"]\nenabled = true\n')
    const hooks = join(tmp, "fake-hooks.json")
    const key = "p@m:hooks/hooks.json:stop:0:0"
    write(hooks, JSON.stringify([{ key, source: "plugin", pluginId: "p@m", command: "p", enabled: true, trustStatus: "modified", currentHash: "sha256:c/sha256:abcdef0123456789" }]))
    const base = {
      FAKE_AGE: "599",
      CODEX_BIN: linkBin(tmp, "codex", FAKE_CODEX_HOOKS_BODY),
      FAKE_CODEX_HOOKS: hooks,
      ORCA_USER_DATA_PATH: orca,
      ORCH_CODEX_LATEST_URL: `file://${join(tmp, "no-latest.json")}`,
    }
    const dry = await doctor(["--skip-version", "--skill-dir", skill, "--dry-run"], { env: base })
    assert.equal(dry.code, 0, dry.stdout + dry.stderr)
    assert.ok(dry.stdout.includes(`HOOK-WOULD-TRUST ${home} ${key} abcdef012345`), dry.stdout)
    assert.doesNotMatch(readFileSync(config, "utf8"), /hooks\.state/)
    const done = await doctor(["--skip-version", "--skill-dir", skill], { env: base })
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.ok(done.stdout.includes(`HOOK-TRUSTED ${home} ${key} abcdef012345`), done.stdout)
    assert.match(readFileSync(config, "utf8"), /trusted_content_hash = "sha256:abcdef0123456789"/)
    // 다 맞춘 뒤에는 줄을 내지 않는다
    assert.doesNotMatch((await doctor(["--skip-version", "--skill-dir", skill], { env: base })).stdout, /HOOK-/)
  })

  test("질문 조회가 실패하면 SKIP-QUESTIONS 이고 종료 코드 0 이다", async () => {
    const r = await doctor(["--skip-version", "--skill-dir", skill], { env: { FAKE_FAIL: "1" } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^SKIP-QUESTIONS .*orca offline/m)
  })
})

describe("저장소 판정", () => {
  let skill: string
  beforeEach(() => {
    skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
  })

  test("옛 nudge 핸들러와 남은 대기 pid 를 알려 자동 종료하지 않는다", async () => {
    write(join(tmp, ".orch", "hooks", "worker-stalled.ts"), "const args = ['worker', 'nudge']")
    const ps = join(tmp, "ps.txt")
    write(ps, "900000123 node /old/wait-important.ts --run r\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: { FAKE_PS: ps } })
    assert.match(r.stdout, /NUDGE-HANDLER .*worker-stalled.ts/)
    assert.match(r.stdout, /WAITER-LEFT 900000123/)
  })

  test("한 단계에 오래 머문 머지 큐를 QUEUE-STUCK 과 멈추는 명령으로 알리고 종료 코드를 바꾸지 않는다", async () => {
    const since = new Date(Date.now() - 100 * 60_000).toISOString()
    write(join(tmp, ".orch", "state", "queue-turn", "4242.json"), JSON.stringify({ pid: 4242, prs: [961], pr: 961, phase: "체크 대기", since, held: [] }))
    // 도는 큐가 아닌 pid 의 기록은 보지 않는다
    write(join(tmp, ".orch", "state", "queue-turn", "77.json"), JSON.stringify({ pid: 77, prs: [5], pr: 5, phase: "머지", since, held: [] }))
    const ps = join(tmp, "ps.txt")
    write(ps, "4242 1 01:40:00 node /x/merge_queue.ts --repo /x\n4300 4242 01:30:00 git fetch origin\n77 1 01:00 node other.ts\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_PS: ps } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^QUEUE-STUCK pid 4242 #961 체크 대기 100분째 그대로다$/m)
    assert.match(r.stdout, /^  \S*orch\S* queue stop --repo \S+ --pid 4242$/m)
    assert.doesNotMatch(r.stdout, /pid 77/)
  })

  test("옛 문서의 다시 시도 핸들러는 코어 기본과 같다고 알린다", async () => {
    write(join(tmp, ".orch", "hooks", "worker-stalled.ts"), "const file = join(process.env.ORCH_DIR, 'state', 'stall-retries.json')")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.match(r.stdout, /STALL-RETRY-HANDLER .*worker-stalled\.ts/)
  })

  test("hooks 가 폴더가 아니어도 나머지 진단을 내고 그 경로를 알린다", async () => {
    write(join(tmp, ".orch", "hooks"), "")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^OK-SCRIPTS 0$/m)
    assert.match(r.stdout, new RegExp(`^UNKNOWN-HOOK ${join(tmp, ".orch", "hooks")}\n  고칠 것: 읽지 못했다\\(ENOTDIR`, "m"))
  })

  test("이벤트 이름이 아닌 핸들러 파일은 UNKNOWN-HOOK 이고 종료 코드 0 이다", async () => {
    write(join(tmp, ".orch", "hooks", "befor-merge.ts"), "")
    write(join(tmp, ".orch", "hooks", "before-merge.ts"), "")
    write(join(tmp, ".orch", "hooks", "lib", "helper.ts"), "")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, `OK-SCRIPTS 0\nUNKNOWN-HOOK ${join(tmp, ".orch", "hooks", "befor-merge.ts")}\n`)
  })

  test("삭제한 설정 칸은 INVALID-CONFIG 이고 종료 코드 1 이다", async () => {
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ queue: { before: "make check" } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /INVALID-CONFIG .*queue.before.* doctor migrate-hooks --repo /)
    assert.doesNotMatch(r.stdout, /DEPRECATED/)
  })

  test("queue.auto_review 의 옛 문구 판정 키는 키마다 LEGACY-REVIEW-KEY 로 알리고 종료 코드는 0 이다", async () => {
    const review = { pass: "통과", block: "보류", require: ["verdict-seen", "thread-resolved"], review_checks: ["claude-review"] }
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_merge: true, auto_review: review } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /INVALID-CONFIG/)
    assert.deepEqual(
      r.stdout
        .split("\n")
        .filter((line) => line.startsWith("LEGACY-REVIEW-KEY"))
        .map((line) => line.split(" ")[1]),
      ["queue.auto_review.block", "queue.auto_review.pass", "queue.auto_review.require"],
    )
    assert.match(r.stdout, /config unset queue\.auto_review\.pass/)
  })

  test("리뷰 체크만 적은 설정은 경고가 없다", async () => {
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_merge: true, auto_review: { review_checks: ["claude-review"] } } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, "OK-SCRIPTS 0\n")
  })

  const reviewYaml = "name: review\njobs:\n  claude-review:\n    runs-on: x\n    steps:\n      - uses: anthropics/claude-code-action@v1\n"

  function trackWorkflow(name: string, body: string): void {
    git("-C", tmp, "init", "-q")
    const rel = `.github/workflows/${name}`
    write(join(tmp, rel), body)
    git("-C", tmp, "add", rel)
  }

  function reviewCiLines(stdout: string): string[] {
    return stdout.split("\n").filter((line) => line.startsWith("REVIEW-CI-UNSET"))
  }

  test("리뷰 워크플로가 있는데 queue.auto_review 가 비어 있으면 REVIEW-CI-UNSET 한 줄과 고칠 명령을 내고 종료 코드는 0 이다", async () => {
    trackWorkflow("claude-review.yml", reviewYaml)
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(reviewCiLines(r.stdout), [
      `REVIEW-CI-UNSET .github/workflows/claude-review.yml 리뷰 워크플로가 있는데 queue.auto_review 가 비어 있어 리뷰 봇이 없는 저장소로 본다. 먼저 채운다. 고칠 명령: ${WORD} init 또는 ${WORD} config set queue.auto_review --json '{"review_checks":["claude-review"]}'`,
    ])
  })

  test("같은 리뷰 워크플로에 review_checks 가 있으면 REVIEW-CI-UNSET 을 내지 않는다", async () => {
    trackWorkflow("claude-review.yml", reviewYaml)
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"] } } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(reviewCiLines(r.stdout), [])
  })

  test("리뷰가 아닌 워크플로만 있으면 REVIEW-CI-UNSET 을 내지 않는다", async () => {
    trackWorkflow("ci.yml", "name: ci\njobs:\n  test:\n    runs-on: x\n    steps:\n      - run: echo ok\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(reviewCiLines(r.stdout), [])
  })

  test("믿는 봇만 있어도 리뷰 워크플로가 있으면 REVIEW-CI-UNSET 을 내지 않는다", async () => {
    trackWorkflow("claude-review.yml", reviewYaml)
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(reviewCiLines(r.stdout), [])
  })

  test("리뷰 워크플로에 체크 이름이 없으면 고칠 명령은 orch init 만 보여 준다", async () => {
    trackWorkflow("pr-review.yml", "name: ci\non: push\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(reviewCiLines(r.stdout), [
      `REVIEW-CI-UNSET .github/workflows/pr-review.yml 리뷰 워크플로가 있는데 queue.auto_review 가 비어 있어 리뷰 봇이 없는 저장소로 본다. 먼저 채운다. 고칠 명령: ${WORD} init`,
    ])
  })

  function noCiLines(stdout: string): string[] {
    return stdout.split("\n").filter((line) => line.startsWith("NO-CI-REPO"))
  }

  function trackFile(rel: string, body: string): void {
    git("-C", tmp, "init", "-q")
    write(join(tmp, rel), body)
    git("-C", tmp, "add", rel)
  }

  test("추적하는 워크플로가 없고 allow_no_checks 가 꺼져 있으면 NO-CI-REPO 한 줄과 고칠 명령, 로컬 검증 안내를 내고 종료 코드는 0 이다", async () => {
    trackFile("README.md", "# x\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const lines = noCiLines(r.stdout)
    assert.equal(lines.length, 1, r.stdout)
    assert.match(lines[0], new RegExp(`고칠 명령: ${WORD} config set queue\\.allow_no_checks true --json\\.`))
    assert.match(lines[0], /완료 기준과 worker 검증은 로컬 검증/)
  })

  test("추적하는 워크플로가 하나라도 있으면 NO-CI-REPO 를 내지 않는다", async () => {
    trackWorkflow("ci.yml", "name: ci\njobs:\n  test:\n    runs-on: x\n    steps:\n      - run: echo ok\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(noCiLines(r.stdout), [])
  })

  test("allow_no_checks 를 켠 저장소는 NO-CI-REPO 를 내지 않는다", async () => {
    trackFile("README.md", "# x\n")
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ queue: { allow_no_checks: true } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(noCiLines(r.stdout), [])
  })

  test("queue.required 로 외부 CI 의 체크 이름을 둔 저장소는 NO-CI-REPO 를 내지 않는다", async () => {
    trackFile("README.md", "# x\n")
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ queue: { required: ["jenkins/build"] } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(noCiLines(r.stdout), [])
  })

  test("추적하는 파일이 없는 저장소(첫 커밋 전)는 NO-CI-REPO 를 판정하지 않는다", async () => {
    git("-C", tmp, "init", "-q")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(noCiLines(r.stdout), [])
  })

  test("지운 inbox 절이 남아 있으면 INVALID-CONFIG 로 config unset inbox 를 안내하고 종료 코드 1 이다", async () => {
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ inbox: { enabled: false } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^INVALID-CONFIG inbox 알림함 스킬을 지워 읽는 곳이 없는 절이다\. orch config unset inbox 로 지운다$/m)
  })

  test("옛 알림 필터 파일(config/notification.json)은 더 알리지 않는다", async () => {
    write(join(tmp, ".orch", "config", "notification.json"), "{}")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, "OK-SCRIPTS 0\n")
  })

  test("설정 파일이 깨졌으면 INVALID-CONFIG config.json 이고 종료 코드 1 이다", async () => {
    write(join(tmp, ".orch", "config.json"), "{")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^INVALID-CONFIG config\.json .+$/m)
    assert.match(r.stdout, /^OK-SCRIPTS 0$/m)
  })

  test("설정 파일이 없는 곳을 가리키는 링크면 INVALID-CONFIG 이고 종료 코드 1 이다", async () => {
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    symlinkSync(join(tmp, "removed-worktree", "config.json"), join(tmp, ".orch", "config.json"))
    const machine = join(tmp, "machine.json")
    symlinkSync(join(tmp, "removed-worktree", "machine.json"), machine)
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { ORCH_MACHINE_CONFIG: machine } })
    assert.match(r.stdout, /^INVALID-CONFIG config\.json .+$/m)
    assert.ok(r.stdout.includes(`INVALID-CONFIG ${machine} `), r.stdout)
    assert.equal(r.code, 1, r.stdout + r.stderr)
  })

  test("설정이 깨져 adr.dirs 를 읽지 못했으면 설정이 없다고 알리지 않는다", async () => {
    write(join(tmp, "docs", "adr", "001-x.md"), "# x\n")
    write(join(tmp, ".orch", "config.json"), '{"adr":{"dirs":{"docs":"docs/adr"}},}')
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.match(r.stdout, /^INVALID-CONFIG config\.json /m)
    assert.doesNotMatch(r.stdout, /ADR-RESERVE-MISSING/)
  })

  const broken: [string, unknown, string][] = [
    ["틀린 값", { pipeline: { tick_sec: "60" } }, "pipeline.tick_sec"],
    ["오타 키", { pipeline: { tick_secs: 60 } }, "pipeline.tick_secs"],
    ["모르는 절", { queu: {} }, "queu"],
    ["짝 규칙 위반", { contracts: { merge_command: "make" } }, "contracts.merge_command"],
  ]
  for (const [name, config, path] of broken) {
    test(`설정의 ${name} 은 그 경로의 INVALID-CONFIG 이고 종료 코드 1 이다`, async () => {
      write(join(tmp, ".orch", "config.json"), JSON.stringify(config))
      const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
      assert.equal(r.code, 1, r.stdout + r.stderr)
      const lines = r.stdout.split("\n").filter((line) => line.startsWith("INVALID-CONFIG "))
      assert.equal(lines.length, 1, r.stdout)
      assert.ok(lines[0].startsWith(`INVALID-CONFIG ${path} `), lines[0])
      assert.ok(lines[0].length > `INVALID-CONFIG ${path} `.length, "이유가 있다")
    })
  }

  test("문제가 없는 설정에는 INVALID-CONFIG 줄이 없다", async () => {
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ pipeline: { tick_sec: 60 }, queue: { method: "squash" }, hooks: { timeouts: { "after-queue": 900 } } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, "OK-SCRIPTS 0\n")
  })

  test("통합 테스트 모듈에 해당 규칙과 맞는 추적 파일이 없으면 경고만 낸다", async () => {
    const rule = { paths: "modules/<모듈>/src/main/**", command: "make test-<모듈>" }
    write(
      join(tmp, ".orch", "config.json"),
      JSON.stringify({ queue: { integration_tests: [rule, { ...rule, modules: ["api", "apii", "web"] }, { ...rule, paths: "modules/<모듈>/src/test/**", modules: ["web"] }] } }),
    )
    git("-C", tmp, "init", "-q")
    write(join(tmp, "modules/api/src/main/Main.java"), "")
    write(join(tmp, "modules/web/src/test/Test.java"), "")
    git("-C", tmp, "add", "modules")
    write(join(tmp, "modules/web/src/main/index.ts"), "")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(
      r.stdout.split("\n").filter((line) => line.startsWith("INTEGRATION-MODULE-NOT-FOUND")),
      ["INTEGRATION-MODULE-NOT-FOUND queue.integration_tests[1].modules apii", "INTEGRATION-MODULE-NOT-FOUND queue.integration_tests[1].modules web"],
    )
  })

  test("설정이 없는 저장소에는 INVALID-CONFIG 줄이 없다", async () => {
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /INVALID-CONFIG/)
  })

  test("plan 오버레이가 ADR 색인을 만들면 예약 설정과 고칠 명령을 알리되 진행을 막지 않는다", async () => {
    write(join(tmp, ".claude", "plan-overlay.md"), "| 값 | 값 |\n| --- | --- |\n| ADR 색인 생성 | 한다 |\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^ADR-RESERVE-MISSING /m)
    assert.match(r.stdout, /config set adr\.dirs '\{"docs":"docs\/adr"\}' --json/)
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ adr: { dirs: { docs: "docs/adr" } } }))
    assert.doesNotMatch((await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])).stdout, /ADR-RESERVE-MISSING/)
  })

  test("번호 붙은 ADR 파일을 발견하고, 일반 문서와 색인 파일만 있으면 알리지 않는다", async () => {
    write(join(tmp, "docs", "adr", "INDEX.md"), "# ADR\n")
    write(join(tmp, "docs", "adr", "notes.md"), "# notes\n")
    assert.doesNotMatch((await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])).stdout, /ADR-RESERVE-MISSING/)
    write(join(tmp, "docs", "adr", "023-version.md"), "# ADR\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout.split("ADR-RESERVE-MISSING").length - 1, 1)
  })

  test("ADR 예약 안내에는 오버레이 폴더와 저장소의 모듈 docs/adr 을 모두 넣고, 없는 glob 과 심볼릭 링크는 빼며 진행을 막지 않는다", async () => {
    write(join(tmp, ".claude", "plan-overlay.md"), "| 값 | 값 |\n| --- | --- |\n| ADR 색인 생성 | 한다 |\n| ADR 폴더 | `docs/adr` `modules/*/docs/adr` `missing/*/docs/adr` |\n")
    write(join(tmp, "docs/adr/001-root.md"), "# ADR\n")
    write(join(tmp, "modules/admin-api/docs/adr/002-mod.md"), "# ADR\n")
    write(join(tmp, "modules/sensor-api/docs/adr/INDEX.md"), "# 색인\n")
    write(join(tmp, "node_modules/secret/docs/adr/009-skip.md"), "# ADR\n")
    mkdirSync(join(tmp, "modules"), { recursive: true })
    symlinkSync(join(tmp, "node_modules/secret"), join(tmp, "modules", "linked"))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const found = r.stdout.match(/config set adr\.dirs '(\{.*\})' --json/)
    assert.ok(found, r.stdout)
    assert.deepEqual(JSON.parse(found[1]), {
      docs: "docs/adr",
      "admin-api": "modules/admin-api/docs/adr",
      "sensor-api": "modules/sensor-api/docs/adr",
    })
  })

  test("ADR 폴더 이름에 작은따옴표가 있어도 고칠 명령을 셸에 그대로 붙일 수 있다", async () => {
    write(join(tmp, "it's", "docs", "adr", "001-a.md"), "# ADR\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    const command = /^  고칠 명령: (.* config set adr\.dirs .*)$/m.exec(r.stdout)?.[1]
    assert.ok(command, r.stdout)
    const words = shSplit(command)
    assert.deepEqual(JSON.parse(words[words.indexOf("adr.dirs") + 1]), { "it's": "it's/docs/adr" })
  })

  test("모듈 폴더의 번호 붙은 ADR 만 있으면 그 폴더만 권하고, 색인 파일만 있으면 알리지 않는다", async () => {
    write(join(tmp, "modules/api/docs/adr/INDEX.md"), "# 색인\n")
    assert.doesNotMatch((await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])).stdout, /ADR-RESERVE-MISSING/)
    write(join(tmp, "modules/api/docs/adr/003-only.md"), "# ADR\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const found = r.stdout.match(/config set adr\.dirs '(\{.*\})' --json/)
    assert.ok(found, r.stdout)
    assert.deepEqual(JSON.parse(found[1]), { api: "modules/api/docs/adr" })
    assert.equal(r.stdout.split("ADR-RESERVE-MISSING").length - 1, 1)
  })

  test("같은 폴더 이름이 겹쳐도 이미 쓴 키를 덮지 않고 찾은 docs/adr 를 모두 권한다", async () => {
    write(join(tmp, "apps/foo/docs/adr/001-a.md"), "# ADR\n")
    write(join(tmp, "packages/foo/docs/adr/002-b.md"), "# ADR\n")
    write(join(tmp, "services/foo-2/docs/adr/003-c.md"), "# ADR\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const found = r.stdout.match(/config set adr\.dirs '(\{.*\})' --json/)
    assert.ok(found, r.stdout)
    assert.deepEqual(JSON.parse(found[1]), {
      foo: "apps/foo/docs/adr",
      "foo-2": "packages/foo/docs/adr",
      "foo-2-2": "services/foo-2/docs/adr",
    })
  })

  test("검사표를 불러오지 못하면 CLI-DEPS-MISSING 을 내고 설정 검사만 건너뛰며 다른 줄은 지금처럼 나온다", async () => {
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ pipeline: { tick_sec: "60" } }))
    write(join(tmp, ".orch", "hooks", "befor-merge.ts"), "")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { ORCH_CONFIG_SCHEMA: join(tmp, "no-such-schema.ts") } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^CLI-DEPS-MISSING 의존을 읽지 못했다\(.+\)\. 플러그인을 다시 설치하거나 플러그인 폴더에서 npm ci 를 돈다$/m)
    assert.doesNotMatch(r.stdout, /INVALID-CONFIG/)
    assert.match(r.stdout, /^OK-SCRIPTS 0$/m)
    assert.match(r.stdout, /^UNKNOWN-HOOK .*befor-merge\.ts$/m)
  })

  test("옛 보류 검사 설정이 남으면 삭제 명령을 알리고 성공한다", async () => {
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ queue: { hold_check: "merge-hold" } }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { ORCH_OUTPUT: "short" } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^HOLD-CHECK-RETIRED queue\.hold_check .*config unset queue\.hold_check$/m)
  })

  test("옛 draft CI 키와 핸들러 및 오버레이 줄의 위치를 경고하고 성공한다", async () => {
    write(
      join(tmp, ".orch", "config.json"),
      JSON.stringify({
        queue: { skipped_is_missing: false },
        pipeline: { ready_slots: 0 },
        hooks: { timeouts: { "before-ready": 15, "pr-ready": null } },
      }),
    )
    write(join(tmp, ".orch", "hooks", "before-ready.ts"), "")
    write(join(tmp, ".orch", "hooks", "pr-ready.ts"), "")
    write(join(tmp, ".orch", "overlay.md"), "# 오버레이\n`orch queue ready 1`\n`gh pr create --draft`\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { ORCH_OUTPUT: "short" } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const warnings = r.stdout
      .split("\n")
      .filter((line) => line.startsWith("DRAFT-CI-RETIRED "))
      .sort()
    assert.deepEqual(
      warnings,
      [
        ".orch/overlay.md:2",
        join(tmp, ".orch", "hooks", "before-ready.ts"),
        join(tmp, ".orch", "hooks", "pr-ready.ts"),
        "hooks.timeouts.before-ready",
        "hooks.timeouts.pr-ready",
        "pipeline.ready_slots",
        "queue.skipped_is_missing",
      ]
        .map((where) => `DRAFT-CI-RETIRED ${where}`)
        .sort(),
    )
    assert.doesNotMatch(r.stdout, /INVALID-CONFIG|UNKNOWN-HOOK/)
    assert.doesNotMatch(r.stdout, /overlay\.md:3/)
  })

  test("공통 지시서 사본에 남은 은퇴 문구를 줄 번호와 고칠 것으로 알리고 성공한다", async () => {
    write(
      join(tmp, ".orch", "specs", "spec-common.md"),
      [
        "## 공통 규칙",
        '  command -v orch >/dev/null || orch() { _o="$(node -e \'...\')" || return 3; node "$_o" "$@"; }',
        "- `orch queue ready 1` 은 쓰지 않는다.",
        "- PR 은 `gh pr create --draft` 로 연다.",
        "3. PR 본문은 `$TMPDIR/pr-body-<워크트리 이름>.md` 에 쓴다.",
        "3. PR 본문은 `orch paths tmp` 로 만든 폴더에 쓴다. `$TMPDIR` 바로 아래에 두지 않는다.",
        "- PR 은 처음부터 Ready 로 연다(`gh pr create`, `--draft` 를 쓰지 않는다).",
        "- 리뷰 본문은 `$TMPDIR` 에 쓴다.",
        "- PR 본문은 handoff 에 모은다. `orch worker ask` 는 세션 임시 폴더 경로(`$TMPDIR` 값)가 있으면 보내지 않는다.",
        "- `orch worker ask` 로 묻는다. orch 루트() { 는 산문이다",
      ].join("\n") + "\n",
    )
    write(join(tmp, ".orch", "overlay.md"), "- PR 본문은 /tmp/pr-body.md 에 쓴다\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { ORCH_OUTPUT: "short" } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const rows = r.stdout.split("\n")
    const found = rows.flatMap((line, i) => (/^(DRAFT-CI-RETIRED|RETIRED-TEXT) /.test(line) ? [line, rows[i + 1]] : []))
    assert.deepEqual(found, [
      "RETIRED-TEXT .orch/overlay.md:1 tmpdir-pr-body",
      "  고칠 것: PR 본문은 `orch paths tmp` 로 만든 고유 임시 폴더에 쓴다. 틀의 handoff-path 와 「끝내기」 3 을 옮긴다",
      "RETIRED-TEXT .orch/specs/spec-common.md:2 orch-function",
      "  고칠 것: 이 줄을 지운다. orch 는 PATH 의 실행기로 부른다(orch doctor 의 CLI-* 줄을 본다)",
      "DRAFT-CI-RETIRED .orch/specs/spec-common.md:3",
      "  고칠 것: 이 줄을 지운다. 보류가 없으면 Ready 로 연다. 준비됨은 orch worker report --ready <PR 번호> --verification <needed 또는 not-needed> 로 알린다",
      "RETIRED-TEXT .orch/specs/spec-common.md:5 tmpdir-pr-body",
      "  고칠 것: PR 본문은 `orch paths tmp` 로 만든 고유 임시 폴더에 쓴다. 틀의 handoff-path 와 「끝내기」 3 을 옮긴다",
    ])
  })

  test("준비됨을 status 로 보내라는 옛 문구는 알리고 지금 보고 문장은 알리지 않는다", async () => {
    write(
      join(tmp, ".orch", "specs", "spec-common.md"),
      [
        "# 사본",
        "중간 진행(PR 생성, 준비됨)은 status 메시지로 보낸다.",
        "머지 준비는 「준비됨」 status 로 알린다.",
        "`준비됨 #<PR 번호>, head <40자리 SHA>` 를 status 로 보낸다.",
        "push 할 때마다 「준비됨 status」를 다시 보낸다.",
        "status 로 보내지 않는다. Orca 가 진행 메모로만 남긴다.",
        "준비됨은 status 메시지로 보내지 않는다.",
        "PR 생성 같은 중간 진행은 status 메시지로 보내고, 준비됨은 orch worker report --ready <PR 번호> 로 보낸다.",
        "orch worker report --ready <PR 번호> 로 준비됨 #<PR 번호>, head <40자리 SHA> 를 보낸다.",
        "고른 안과 이유를 status 메시지 한 줄과 PR 본문 「결정」 절에 남긴다.",
        "경로를 status 로 보낸다.",
      ].join("\n") + "\n",
    )
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { ORCH_OUTPUT: "short" } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const rows = r.stdout.split("\n").filter((line) => line.startsWith("RETIRED-TEXT "))
    assert.deepEqual(rows, [
      "RETIRED-TEXT .orch/specs/spec-common.md:2 ready-via-status",
      "RETIRED-TEXT .orch/specs/spec-common.md:3 ready-via-status",
      "RETIRED-TEXT .orch/specs/spec-common.md:4 ready-via-status",
      "RETIRED-TEXT .orch/specs/spec-common.md:5 ready-via-status",
    ])
    assert.equal(r.stdout.split("  고칠 것: 준비됨은 status 로 보내지 않는다. orch worker report --ready <PR 번호> --verification <needed 또는 not-needed> 로 보낸다").length - 1, 4)
  })

  test("지금 틀의 공통 지시서 사본에는 은퇴 문구 경고를 내지 않는다", async () => {
    write(join(tmp, ".orch", "specs", "spec-common.md"), readFileSync(fileURLToPath(new URL("../../templates/spec-common.md", import.meta.url)), "utf8"))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { ORCH_OUTPUT: "short" } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /^(?:DRAFT-CI-RETIRED|RETIRED-TEXT|HANDOFF-RETIRED) /m)
  })

  test("공통 지시서 사본과 오버레이가 worker 반환 자리로 옛 handoff/ 를 적으면 줄마다 HANDOFF-RETIRED 와 정리 명령 안내를 낸다", async () => {
    write(
      join(tmp, ".orch", "specs", "spec-common.md"),
      [
        "## 공통 규칙",
        "- 코디네이터가 읽을 파일만 `orch paths root` 아래 `handoff/` 에 둔다.",
        "- 반환 파일은 `from-workers/pending/<워크트리 이름>/` 에 둔다.",
        "- 두 맥 인계는 orch board-handoff/ 와 `.omc/handoffs/` 와 상관없다.",
      ].join("\n") + "\n",
    )
    write(join(tmp, ".orch", "overlay.md"), "- 게시가 막히면 `.orch/handoff/pending/<워크트리 이름>/` 에 둔다\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { ORCH_OUTPUT: "short" } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const rows = r.stdout.split("\n")
    const found = rows.flatMap((line, i) => (line.startsWith("HANDOFF-RETIRED ") ? [line, rows[i + 1]] : []))
    const fix = "  고칠 것: worker 가 돌려주는 파일 자리는 from-workers/ 다. 공통 지시서는 orch spec common-migrate 로 정리하고, 오버레이의 옛 줄은 from-workers/ 로 고친다"
    assert.deepEqual(found, ["HANDOFF-RETIRED .orch/overlay.md:1", fix, "HANDOFF-RETIRED .orch/specs/spec-common.md:2", fix])
  })

  test("대상이 없는 옛 메모는 다른 저장소 doctor 가 할 일로 세지 않는다", async () => {
    const dir = join(tmp, ".orch", "feedback")
    write(join(dir, "wt-a.md"), "후보\n")
    write(join(dir, "wt-b.md"), "후보\n")
    // README 와 다시 본 뒤 옮긴 파일, .md 가 아닌 파일은 세지 않는다
    write(join(dir, "README.md"), "안내\n")
    write(join(dir, "reviewed", "wt-old.md"), "판정함\n")
    write(join(dir, "notes.txt"), "x\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, "OK-SCRIPTS 0\n")
    assert.equal(r.stderr.split("\n").filter((line) => line.includes("옛 개선 후보 메모")).length, 1)
    assert.match(r.stderr, /메모 2개는 feedback migrate/)
  })

  test("대상이 없는 옛 코디네이터 메모도 core 판정 대상으로 남긴다", async () => {
    const dir = join(tmp, ".orch", "feedback")
    write(join(dir, "coordinator-20261101.md"), "## 후보\n")
    write(join(dir, "wt-a.md"), "후보\n")
    write(join(tmp, ".orch", "skill-feedback", "wt-b.md"), "후보\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, "OK-SCRIPTS 0\n")
  })

  test("후보와 남은 옛 보류를 따로 세고 채택과 기각은 세지 않으며, 담당을 두면 전처럼 합쳐 센다", async () => {
    const dir = join(tmp, ".orch", "feedback")
    for (const [slug, status] of Object.entries({ a: "후보", b: "보류(근거 확인)", c: "채택 #123", d: "기각(해결됨)" })) {
      write(
        join(dir, `${slug}.md`),
        renderFeedback("문제가 생겼다", {
          스킬: "orch (SKILL.md)",
          대상: "이 저장소",
          상황: "실행 중",
          문제: "반복 실패",
          "바라는 기능": "검사",
          근거: "log:1",
          판단: "기준별 근거",
          상태: status,
        }),
      )
    }
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `OK-SCRIPTS 0\nFEEDBACK-OPEN 1 ${dir}\nFEEDBACK-HELD 1 ${dir}\nFEEDBACK-NOTICE 문제가 생겼다: 기각(해결됨)\n`)
    assert.equal(existsSync(join(dir, "d.md")), false)
    assert.equal(existsSync(join(tmp, "feedback-trash", basename(tmp), "d.md")), true)
    assert.equal((await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])).stdout, `OK-SCRIPTS 0\nFEEDBACK-OPEN 1 ${dir}\nFEEDBACK-HELD 1 ${dir}\n`)

    write(join(tmp, ".orch", "config.json"), JSON.stringify({ feedback: { reviewer: "bot:feedback-bot" } }))
    const delegated = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(delegated.code, 0, delegated.stderr)
    assert.equal(delegated.stdout, "OK-SCRIPTS 0\nFEEDBACK-OPEN-DELEGATED 2 reviewer=bot:feedback-bot\n")

    write(join(tmp, ".orch", "config.json"), JSON.stringify({ feedback: { reviewer: "bad reviewer" } }))
    const invalid = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(invalid.code, 1)
    assert.match(invalid.stdout, /^INVALID-CONFIG feedback\.reviewer /m)
    assert.match(invalid.stdout, /^FEEDBACK-OPEN 1 /m)
    assert.doesNotMatch(invalid.stdout, /FEEDBACK-OPEN-DELEGATED/)
  })

  test("core 몫이어도 남은 보류는 파일이 있는 저장소의 doctor 가 후보나 기각으로 정하라고 알리고 파일을 바꾸지 않는다", async () => {
    const core = join(tmp, "fos-skills"),
      other = join(tmp, "sample")
    write(join(core, ".orch", "feedback", ".keep"), "")
    const file = join(other, ".orch", "feedback", "held.md")
    const text = renderFeedback("held", {
      스킬: "orch (SKILL.md)",
      대상: "core 스킬",
      상황: "실행 중",
      문제: "반복 실패",
      "바라는 기능": "검사",
      근거: "log:1",
      판단: "기준별 근거",
      상태: "보류(재발을 기다린다)",
    })
    write(file, text)
    const repos = [
      { path: core, displayName: "fos-skills" },
      { path: other, displayName: "sample" },
    ]
    const at = (repo: string) => doctorRaw(["--skip-version", "--skip-questions", "--skill-dir", skill, "--repo", repo], { env: { FAKE_REPOS: JSON.stringify(repos) } })
    const own = await at(other)
    assert.equal(own.code, 0, own.stderr)
    assert.match(own.stdout, /^FEEDBACK-HELD 1 .*\n?.*orch feedback add --help.*후보.*기각\(이유\)/m)
    assert.doesNotMatch(own.stdout, /FEEDBACK-OPEN/)
    assert.doesNotMatch((await at(core)).stdout, /FEEDBACK-/)
    // 담당을 둔 저장소는 전처럼 core 몫을 알리지 않으므로 fos-skills 가 센다
    write(join(other, ".orch", "config.json"), JSON.stringify({ feedback: { reviewer: "bot:feedback-bot" } }))
    assert.doesNotMatch((await at(other)).stdout, /FEEDBACK-/)
    assert.match((await at(core)).stdout, new RegExp(`^FEEDBACK-OPEN 1 ${core}`, "m"))
    assert.equal(readFileSync(file, "utf8"), text)
  })

  test("fos-skills doctor는 등록된 다른 저장소의 core 후보도 센다", async () => {
    const core = join(tmp, "fos-skills"),
      other = join(tmp, "sample")
    for (const repo of [core, other]) write(join(repo, ".orch", "feedback", ".keep"), "")
    for (const [repo, slug, target] of [
      [core, "own", "이 저장소"],
      [other, "core", "core 스킬"],
      [other, "local", "이 저장소"],
    ]) {
      write(
        join(repo, ".orch", "feedback", `${slug}.md`),
        renderFeedback(slug, {
          스킬: "orch (SKILL.md)",
          대상: target,
          상황: "실행 중",
          문제: "반복 실패",
          "바라는 기능": "검사",
          근거: "log:1",
          판단: "기준별 근거",
          상태: "후보",
        }),
      )
    }
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--repo", core], {
      env: {
        FAKE_REPOS: JSON.stringify([
          { path: core, displayName: "fos-skills" },
          { path: other, displayName: "sample" },
        ]),
      },
    })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, new RegExp(`FEEDBACK-OPEN 2 ${core}`))
  })

  test("fos-skills doctor는 다른 저장소와 그 하위 폴더가 함께 등록돼도 core 후보와 옛 메모를 한 번만 센다", async () => {
    const core = join(tmp, "fos-skills"),
      other = join(tmp, "sample"),
      sub = join(other, "packages", "web")
    write(join(core, ".orch", "feedback", ".keep"), "")
    write(join(other, ".orch", "feedback", "old.md"), "옛 메모\n")
    mkdirSync(sub, { recursive: true })
    assert.equal(mem.run(["init", "-q", "-b", "main"], { cwd: other }).code, 0)
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--repo", core], {
      env: {
        FAKE_REPOS: JSON.stringify([
          { path: core, displayName: "fos-skills" },
          { path: sub, displayName: "sample-web" },
          { path: other, displayName: "sample" },
        ]),
      },
    })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, new RegExp(`FEEDBACK-OPEN 1 ${core}`))
  })

  test("fos-skills doctor는 다른 저장소의 옛 메모도 센다", async () => {
    const core = join(tmp, "fos-skills"),
      other = join(tmp, "sample")
    write(join(core, ".orch", "feedback", ".keep"), "")
    write(join(other, ".orch", "feedback", "old.md"), "옛 메모\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--repo", core], {
      env: {
        FAKE_REPOS: JSON.stringify([
          { path: core, displayName: "fos-skills" },
          { path: other, displayName: "sample" },
        ]),
      },
    })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, new RegExp(`FEEDBACK-OPEN 1 ${core}`))
  })

  test("판정을 위임해도 core 반영됨과 저장소 몫 중복 기각은 doctor가 각각 한 번 보이고 정리한다", async () => {
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ feedback: { reviewer: "bot:feedback-bot" } }))
    const dir = join(tmp, ".orch", "feedback")
    for (const [slug, target, status] of [
      ["core", "core 스킬", "반영됨 #123 (1.2.3)"],
      ["duplicate", "이 저장소", "기각(중복: 대표)"],
    ]) {
      write(
        join(dir, `${slug}.md`),
        renderFeedback(slug, {
          스킬: "orch (SKILL.md)",
          대상: target,
          상황: "실행 중",
          문제: "반복 실패",
          "바라는 기능": "검사",
          근거: "log:1",
          판단: "기준별 근거",
          상태: status,
        }),
      )
    }
    const args = ["--skip-version", "--skip-questions", "--skill-dir", skill]
    const first = await doctor(args)
    assert.equal(first.code, 0, first.stderr)
    assert.match(first.stdout, /FEEDBACK-NOTICE core: 반영됨 #123 \(1\.2\.3\)/)
    assert.match(first.stdout, /FEEDBACK-NOTICE duplicate: 기각\(중복: 대표\)/)
    assert.equal(existsSync(join(tmp, "feedback-trash", basename(tmp), "core.md")), true)
    assert.equal(existsSync(join(tmp, "feedback-trash", basename(tmp), "duplicate.md")), true)
    assert.doesNotMatch((await doctor(args)).stdout, /FEEDBACK-NOTICE/)
  })

  test("전송 표시가 남은 후보는 doctor가 메시지를 반복하지 않고 정리한다", async () => {
    const dir = join(tmp, ".orch", "feedback")
    write(
      join(dir, "sent.md"),
      renderFeedback("sent", {
        스킬: "orch (SKILL.md)",
        대상: "core 스킬",
        상황: "실행 중",
        문제: "반복 실패",
        "바라는 기능": "검사",
        근거: "log:1",
        판단: "기준별 근거",
        상태: "반영됨 #123 (1.2.3)",
      }),
    )
    write(join(dir, "sent.md.sent"), "전송 표시\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stderr)
    assert.doesNotMatch(r.stdout, /FEEDBACK-NOTICE/)
    assert.equal(existsSync(join(tmp, "feedback-trash", basename(tmp), "sent.md")), true)
    assert.equal(existsSync(join(dir, "sent.md.sent")), false)
  })

  test("저장소 몫 후보는 그 저장소 PR 머지 뒤 doctor가 한 번 보이고 정리한다", async () => {
    const dir = join(tmp, ".orch", "feedback")
    write(
      join(dir, "accepted.md"),
      renderFeedback("저장소 설정 고침", {
        스킬: "orch (SKILL.md)",
        대상: "이 저장소",
        상황: "실행 중",
        문제: "반복 실패",
        "바라는 기능": "검사",
        근거: "log:1",
        판단: "기준별 근거",
        상태: "채택 #123",
      }),
    )
    const github = memoryEnv({ 123: { state: "MERGED", mergeCommit: { oid: "test" } } })
    const args = ["--skip-version", "--skip-questions", "--skill-dir", skill]
    const r = await doctor(args, { env: github.env })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /FEEDBACK-NOTICE 저장소 설정 고침: 저장소 PR #123 머지됨/)
    assert.equal(existsSync(join(dir, "accepted.md")), false)
    assert.equal(existsSync(join(tmp, "feedback-trash", basename(tmp), "accepted.md")), true)
    assert.doesNotMatch((await doctor(args, { env: github.env })).stdout, /FEEDBACK-NOTICE/)
    // 첫 doctor 만 PR 결과를 읽고, 후보를 치운 두 번째 doctor 는 다시 읽지 않는다
    assert.deepEqual(
      github
        .calls()
        .filter((c) => c.method === "pulls.viewJson")
        .map((c) => [c.method, c.args[0], c.args[1]]),
      [["pulls.viewJson", "123", "state,mergeCommit"]],
    )
  })

  describe("개선 후보 알림과 휴지통의 순서", () => {
    const run = (more: string[] = [], opts: Parameters<typeof doctor>[1] = {}) => doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, ...more], opts)
    const text = (status: string) =>
      renderFeedback("고친 문제", {
        스킬: "orch (SKILL.md)",
        대상: "이 저장소",
        상황: "실행 중",
        문제: "반복 실패",
        "바라는 기능": "검사",
        근거: "log:1",
        판단: "기준별 근거",
        상태: status,
      })
    let file: string
    let trashed: string

    beforeEach(() => {
      file = join(tmp, ".orch", "feedback", "done.md")
      trashed = join(tmp, "feedback-trash", basename(tmp), "done.md")
      write(file, text("기각(해결됨)"))
    })

    test("알림을 내기 전에 doctor 가 끊기면 후보가 남아 다음 doctor 가 알린다", async () => {
      // 개선 후보를 본 뒤의 단계(번들 판정의 ps)에서 끝난다
      const cut = await run([], { env: { FAKE_CUT: "1" } })
      assert.equal(cut.code, 1, cut.stdout)
      assert.match(cut.stderr, /doctor 를 끊는다/)
      assert.doesNotMatch(cut.stdout, /FEEDBACK-NOTICE/)
      assert.equal(existsSync(file), true)
      assert.match((await run()).stdout, /^FEEDBACK-NOTICE 고친 문제: 기각\(해결됨\)$/m)
      assert.equal(existsSync(file), false)
      assert.equal(existsSync(trashed), true)
    })

    test("--dry-run 은 알리기만 하고 옮기지 않는다", async () => {
      write(`${file}.sent`, "")
      write(join(dirname(file), "second.md"), text("기각(해결됨)"))
      assert.match((await run(["--dry-run"])).stdout, /^FEEDBACK-NOTICE 고친 문제: 기각\(해결됨\)$/m)
      assert.equal(existsSync(file), true)
      assert.equal(existsSync(`${file}.sent`), true)
      assert.equal(existsSync(join(tmp, "feedback-trash")), false)
    })

    test("옮기지 못하면 알림 뒤에 그 파일을 알린다", async () => {
      write(join(tmp, "feedback-trash"), "폴더가 아니다")
      const r = await run()
      assert.equal(r.code, 0, r.stderr)
      assert.match(r.stdout, /^FEEDBACK-NOTICE 고친 문제[^]*^FEEDBACK-TRASH-FAIL \S+done\.md /m)
      assert.equal(existsSync(file), true)
    })

    test("알리는 사이에 후보의 판정이 바뀌었으면 옮기지 않는다", async () => {
      // 개선 후보를 본 뒤의 단계(worker-list 의 형식 확인)에서 다른 세션이 후보로 되돌린다
      const reopened = join(tmp, "reopened.md")
      write(reopened, text("후보"))
      const reopen = `if (process.argv.includes('worker-list')) require('node:fs').copyFileSync(${JSON.stringify(reopened)}, ${JSON.stringify(file)})\n`
      linkBin(join(tmp, "reopen-bin"), "orca", reopen + FAKE_ORCA.replace(/^#![^\n]*\n/, ""))
      const r = await run([], { env: { ORCA: join(tmp, "reopen-bin", "orca") } })
      assert.match(r.stdout, /^FEEDBACK-NOTICE 고친 문제: 기각\(해결됨\)$/m)
      assert.equal(readFileSync(file, "utf8"), text("후보"))
      assert.equal(existsSync(trashed), false)
      assert.equal(r.code, 0, r.stderr)
    })
  })

  test("개선 후보의 깨진 링크는 건너뛰고 doctor 가 나머지 검사를 계속한다", async () => {
    const dir = join(tmp, ".orch", "feedback")
    write(join(dir, "old.md"), "옛 메모\n")
    symlinkSync(join(tmp, "missing.md"), join(dir, "broken.md"))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, "OK-SCRIPTS 0\n")
  })

  test("열린 후보가 없거나 폴더가 없으면 FEEDBACK-OPEN 을 내지 않는다", async () => {
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.stdout, "OK-SCRIPTS 0\n")
    write(join(tmp, ".orch", "feedback", "reviewed", "wt-old.md"), "판정함\n")
    assert.equal((await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])).stdout, "OK-SCRIPTS 0\n")
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ feedback: { reviewer: "bot:feedback-bot" } }))
    assert.equal((await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])).stdout, "OK-SCRIPTS 0\n")
  })

  test("공부 후보 파일 가운데 후보와 리뷰함만 세어 STUDY-OPEN 으로 내고 종료 코드는 0 이다", async () => {
    const dir = join(tmp, ".orch", "study")
    const statuses = { a: "후보", b: "리뷰함: 다시 나온다", c: "뺌: 하루 끝에 뺌", d: "글 씀: study/d.md", e: "모름" }
    for (const [slug, status] of Object.entries(statuses)) write(join(dir, `${slug}.md`), `---\n주제: ${slug}\n상태: ${status}\n적은 날: 2026-11-02\n---\n\n메모\n`)
    write(join(dir, "README.md"), "# 안내\n")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, `OK-SCRIPTS 0\nSTUDY-OPEN 2 ${dir}\n`)
  })

  test("열린 공부 후보가 없거나 폴더가 없으면 STUDY-OPEN 을 내지 않고, 머리 없는 파일과 옛 표 파일은 세지 않고 stderr 에 알린다", async () => {
    assert.equal((await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])).stdout, "OK-SCRIPTS 0\n")
    const dir = join(tmp, ".orch", "study")
    write(join(dir, "a.md"), "---\n주제: a\n상태: 뺌: 이유\n---\n")
    assert.equal((await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])).stdout, "OK-SCRIPTS 0\n")
    write(join(dir, "broken.md"), "# 머리가 없다\n")
    // ai-analysis 의 .orch/study/candidates.md 를 2026-11-01 에 복사한 것이다. 원본은 고치지 않는다
    write(join(dir, "candidates.md"), readFileSync(fileURLToPath(new URL("../../tests/fixtures/study/candidates.md", import.meta.url)), "utf8"))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, "OK-SCRIPTS 0\n")
    assert.match(r.stderr, /옛 공부 후보 표 파일이 남아 있다. \S+ study migrate 로 옮긴다: .*candidates\.md/)
    assert.match(r.stderr, /공부 후보 파일의 머리를 읽지 못했다: .*broken\.md/)
  })

  // 이 저장소(tmp)를 본다. 아래 테스트는 줄의 앞 낱말로 고른다
  const look = (opts: Parameters<typeof doctor>[1] = {}, ...more: string[]) => doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, ...more], opts)
  const linesOf = (stdout: string, word: string) => stdout.split("\n").filter((line) => line.startsWith(`${word} `))
  const configure = (config: unknown) => write(join(tmp, ".orch", "config.json"), JSON.stringify(config))

  test("설정이 깨져 읽지 못했으면 보드, 리뷰, CI 설정이 비었다고 보고 고치라고 하지 않는다", async () => {
    write(join(tmp, ".omc", "board.json"), '{"items":[]}')
    trackFile("README.md", "# x\n")
    write(join(tmp, ".orch", "config.json"), '{"queue":{"allow_no_checks":true},}')
    const broken = await look()
    assert.equal(broken.code, 1, broken.stdout + broken.stderr)
    assert.match(broken.stdout, /^INVALID-CONFIG config\.json /m)
    assert.doesNotMatch(broken.stdout, /OLD-BOARD|NO-CI-REPO/)
    // 같은 저장소의 설정을 읽을 수 있으면 두 경고가 나온다
    configure({})
    const read = (await look()).stdout
    assert.match(read, /^OLD-BOARD /m)
    assert.match(read, /^NO-CI-REPO /m)
    trackWorkflow("claude-review.yml", reviewYaml)
    write(join(tmp, ".orch", "config.json"), '{"queue":{"auto_review":{"review_checks":["claude-review"]}},}')
    assert.deepEqual(reviewCiLines((await look()).stdout), [])
    configure({})
    assert.equal(reviewCiLines((await look()).stdout).length, 1)
  })

  test("hooks.timeouts 가 null 이어도 진단이 끊기지 않고 INVALID-CONFIG 로 알린다", async () => {
    configure({ hooks: { timeouts: null } })
    const r = await look()
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^INVALID-CONFIG hooks\.timeouts /m)
  })

  test("finish.board 가 옛 위치가 아닌 보드를 가리키면 옮기라고 하지 않고, 빈 값이면 없는 보드로 알리지 않는다", async () => {
    git("init", "-q", tmp)
    write(join(tmp, "team.json"), '{"items":[]}')
    configure({ finish: { board: "team.json" } })
    assert.doesNotMatch((await look()).stdout, /OLD-BOARD|MISSING-BOARD/)
    configure({ finish: { board: "" }, cleanup: { board: "" } })
    assert.doesNotMatch((await look()).stdout, /MISSING-BOARD/)
  })

  test("워크플로 파일이 .yaml 이어도 CI 가 없는 저장소로 보지 않고 리뷰 워크플로를 찾는다", async () => {
    trackWorkflow("claude-review.yaml", reviewYaml)
    const r = await look()
    assert.deepEqual(noCiLines(r.stdout), [])
    assert.match(reviewCiLines(r.stdout).join("\n"), /^REVIEW-CI-UNSET \.github\/workflows\/claude-review\.yaml /)
  })

  test("추적하던 워크플로를 작업 폴더에서 지웠어도 진단이 끊기지 않는다", async () => {
    trackWorkflow("ci.yml", reviewYaml)
    unlinkSync(join(tmp, ".github", "workflows", "ci.yml"))
    const r = await look()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, "OK-SCRIPTS 0\n")
  })

  test("리뷰 워크플로 둘의 체크 이름이 같으면 고칠 명령에 한 번만 넣는다", async () => {
    trackWorkflow("claude-review.yml", reviewYaml)
    trackWorkflow("claude-review-manual.yml", reviewYaml)
    const [line, ...rest] = reviewCiLines((await look()).stdout)
    assert.deepEqual(rest, [])
    assert.ok(line.endsWith(`'{"review_checks":["claude-review"]}'`), line)
  })

  test("allow_no_checks 를 false 로 적은 저장소도 CI 가 없으면 NO-CI-REPO 를 낸다", async () => {
    trackFile("README.md", "# x\n")
    configure({ queue: { allow_no_checks: false } })
    assert.equal(noCiLines((await look()).stdout).length, 1)
  })

  test("git 이 추적 파일을 답하지 못하면 통합 테스트 모듈이 모두 없다고 알리지 않는다", async () => {
    configure({ queue: { integration_tests: [{ paths: "modules/<모듈>/src/main/**", command: "make test-<모듈>", modules: ["api"] }] } })
    write(join(tmp, "modules/api/src/main/Main.java"), "")
    const outside = await look()
    assert.equal(outside.code, 0, outside.stdout + outside.stderr)
    assert.doesNotMatch(outside.stdout, /INTEGRATION-MODULE-NOT-FOUND/)
    // 같은 폴더가 git 저장소이고 추적하지 않았으면 알린다
    git("-C", tmp, "init", "-q")
    assert.equal(linesOf((await look()).stdout, "INTEGRATION-MODULE-NOT-FOUND").length, 1)
  })

  test("원격 별칭을 풀지 못했거나 이름의 대소문자만 다르게 돌아오면 별칭이 없다고 알린다", () => {
    const missing = (host: string, hostname: string | null) =>
      remoteLines(
        tmp,
        { remote: { host, commands: ["run-tests"] } },
        () => hostname,
        () => [],
      ).some((line) => line.startsWith(`REMOTE-ALIAS-MISSING ${host}:`))
    assert.equal(missing("Build-Box", null), true)
    // ssh -G 는 설정에 없는 별칭을 소문자로 바꿔 hostname 으로 낸다
    assert.equal(missing("Build-Box", "build-box"), true)
    assert.equal(missing("Build-Box", "192.0.2.10"), false)
  })

  test("색인을 만들지 않는다고 적은 오버레이와 점 폴더 안의 ADR 만으로는 예약 설정을 권하지 않는다", async () => {
    write(join(tmp, ".claude", "plan-overlay.md"), "| ADR 색인 생성 | 하지 않는다 |\n")
    write(join(tmp, ".worktree-copy", "docs", "adr", "001-copy.md"), "# ADR\n")
    assert.doesNotMatch((await look()).stdout, /ADR-RESERVE-MISSING/)
  })

  test("오버레이의 ADR 폴더가 저장소 밖을 가리키면 고칠 명령에서 빼고, 백틱 없이 적은 폴더는 넣는다", async () => {
    const dirs = async (cell: string) => {
      write(join(tmp, ".claude", "plan-overlay.md"), `| ADR 색인 생성 | 한다 |\n| ADR 폴더 | ${cell} |\n`)
      const { stdout } = await look()
      return JSON.parse(/config set adr\.dirs '(\{.*\})' --json/.exec(stdout)?.[1] ?? "null")
    }
    assert.deepEqual(await dirs("`../other/docs/adr` `docs/decisions`"), { decisions: "docs/decisions" })
    assert.deepEqual(await dirs("docs/decisions"), { decisions: "docs/decisions" })
  })

  test("사람 없는 인스턴스에 비공개 낱말 목록이 없으면 되돌림을 하지 않는다고 알리고, 있으면 알리지 않는다", async () => {
    const machine = join(tmp, "machine.json")
    const words = join(tmp, "words.txt")
    write(machine, JSON.stringify({ machine: { unattended: true } }))
    const env = { ORCH_MACHINE_CONFIG: machine, ORCH_PRIVATE_WORDS: words }
    const missing = await look({ env })
    assert.equal(missing.code, 0, missing.stdout + missing.stderr)
    assert.match(missing.stdout, /^UNATTENDED 이 머신은/m)
    assert.deepEqual(linesOf(missing.stdout, "UNATTENDED-NO-WORDS"), [`UNATTENDED-NO-WORDS ${words}`])
    write(words, "sample-word\n")
    const listed = await look({ env })
    assert.match(listed.stdout, /^UNATTENDED 이 머신은/m)
    assert.deepEqual(linesOf(listed.stdout, "UNATTENDED-NO-WORDS"), [])
  })

  test("받은편지함을 읽지 못해도 진단이 끊기지 않고, 등록하지 않은 장치의 인계가 아닌 메시지는 상대로 알리지 않는다", async () => {
    const w = handoffWorld()
    byEnvironment(w)
    const lines = (extra: NodeJS.ProcessEnv = {}) => asMac(w, w.b, () => peerDeviceLines(w.b.repo, "run_b"), extra)
    const message = (subject: string, device: string) => ({ id: `m-${device}`, to: "mac-b", from_handle: `term_x on ${device}`, subject, body: "", sequence: 1 })
    writeFileSync(w.box, JSON.stringify({ next: 3, messages: [message("점심 먹자", "FRIEND-DEVICE"), message("[orch 인계] x", "NEW-DEVICE")] }))
    assert.deepEqual(
      (await lines()).filter((line) => line.startsWith("PEER-")),
      ["PEER-DEVICE-UNKNOWN NEW-DEVICE"],
    )
    w.orca.set(w.b.env.ORCA!, () => ({ code: 1, stdout: "", stderr: "orca offline\n", timedOut: false }))
    assert.deepEqual(await lines(), [])
  })

  test("설정을 거부해 루프가 돌지 못하는 저장소에서는 루프가 지침 조각의 갱신 PR 을 연다고 하지 않는다", async () => {
    git("init", "-q", tmp)
    write(join(tmp, "AGENTS.md"), "<!-- orch-fragment: code-review begin -->\n<!-- orch-fragment: code-review end -->\n")
    git("-C", tmp, "add", "AGENTS.md")
    const fix = async (config: unknown) => {
      configure(config)
      const out = (await look()).stdout.split("\n")
      return out[out.findIndex((line) => line.startsWith("FRAGMENT-STALE ")) + 1]
    }
    assert.match(await fix({ pipeline: { fragment_prs: true } }), /상주 루프가 갱신 PR 을 연다/)
    const refused = await fix({ pipeline: { fragment_prs: true }, queu: {} })
    assert.match(refused, /fragments sync --repo/)
    assert.doesNotMatch(refused, /루프/)
  })

  test("다른 핸들러가 stall-retries.json 을 읽는다고 지워도 된다고 하지 않는다", async () => {
    write(join(tmp, ".orch", "hooks", "before-merge.ts"), "readFileSync('state/stall-retries.json')")
    assert.doesNotMatch((await look()).stdout, /STALL-RETRY-HANDLER/)
  })

  test("저장소 스킬이 설치한 node_modules 안의 옛 호출은 고치라고 하지 않는다", async () => {
    write(join(tmp, ".claude", "skills", "mine", "node_modules", "dep", "index.js"), 'node "$ORCH_SCRIPTS/worker/worker-ask.ts"\n')
    assert.equal((await look()).stdout, "OK-SCRIPTS 0\n")
  })

  test("머지 단계에 멈춘 큐는 PR 이 이미 머지됐을 때만 90분을 채우지 않고 알린다", async () => {
    const since = new Date(Date.now() - 60 * 60_000).toISOString()
    write(join(tmp, ".orch", "state", "queue-turn", "4242.json"), JSON.stringify({ pid: 4242, prs: [961], pr: 961, phase: "머지", since, held: [] }))
    const ps = join(tmp, "ps.txt")
    write(ps, "4242 1 01:00:00 node /x/merge_queue.ts --repo /x\n")
    const stuck = async (state: string) => linesOf((await look({ env: { FAKE_PS: ps, ...memoryEnv({ 961: { state } }).env } })).stdout, "QUEUE-STUCK")
    assert.deepEqual(await stuck("MERGED"), ["QUEUE-STUCK pid 4242 #961 머지 60분째 그대로다(PR 은 이미 MERGED)"])
    assert.deepEqual(await stuck("OPEN"), [])
  })

  describe("개선 후보를 세고 치우는 범위", () => {
    const candidate = (target: string, status: string) =>
      renderFeedback("후보 하나", {
        스킬: "orch (SKILL.md)",
        대상: target,
        상황: "실행 중",
        문제: "반복 실패",
        "바라는 기능": "검사",
        근거: "log:1",
        판단: "기준별 근거",
        상태: status,
      })

    test("core 몫의 중복 기각과 채택은 이 저장소의 같은 번호 PR 이 머지됐어도 알리거나 치우지 않는다", async () => {
      const dir = join(tmp, ".orch", "feedback")
      write(join(dir, "duplicate.md"), candidate("core 스킬", "기각(중복: other)"))
      write(join(dir, "accepted.md"), candidate("core 스킬", "채택 #123"))
      const r = await look({ env: memoryEnv({ 123: { state: "MERGED", mergeCommit: { oid: "test" } } }).env })
      assert.equal(r.stdout, "OK-SCRIPTS 0\n", r.stderr)
      for (const name of ["duplicate.md", "accepted.md"]) assert.equal(existsSync(join(dir, name)), true, name)
    })

    test("fos-skills 자신이 등록 목록에 있어도 자기 후보를 두 번 세지 않고, 목록을 읽지 못하면 자기 것만 센다", async () => {
      const core = join(tmp, "fos-skills")
      write(join(core, ".orch", "feedback", "own.md"), candidate("core 스킬", "후보"))
      const open = async (env: NodeJS.ProcessEnv) => {
        const r = await look({ env }, "--repo", core)
        assert.equal(r.code, 0, r.stdout + r.stderr)
        assert.deepEqual(
          linesOf(r.stdout, "FEEDBACK-OPEN").map((line) => line.split(" ")[1]),
          ["1"],
        )
        return r.stderr
      }
      await open({ FAKE_REPOS: JSON.stringify([{ path: core, displayName: "fos-skills" }]) })
      assert.match(await open({ FAKE_FAIL: "1" }), /전체 저장소의 개선 후보를 세지 못했다/)
    })

    test("알리는 사이에 다른 doctor 가 후보를 이미 치웠으면 옮기지 못했다고 알리지 않는다", async () => {
      const file = join(tmp, ".orch", "feedback", "done.md")
      write(file, candidate("이 저장소", "기각(해결됨)"))
      // 개선 후보를 본 뒤의 단계(worker-list 의 형식 확인)에서 다른 doctor 가 옮긴다
      const taken = join(tmp, "taken.md")
      const take = `const fs0 = require('node:fs'); if (process.argv.includes('worker-list') && fs0.existsSync(${JSON.stringify(file)})) fs0.renameSync(${JSON.stringify(file)}, ${JSON.stringify(taken)})\n`
      linkBin(join(tmp, "take-bin"), "orca", take + FAKE_ORCA.replace(/^#![^\n]*\n/, ""))
      const r = await look({ env: { ORCA: join(tmp, "take-bin", "orca") } })
      assert.equal(existsSync(taken), true)
      assert.equal(r.stdout, "OK-SCRIPTS 0\nFEEDBACK-NOTICE 후보 하나: 기각(해결됨)\n", r.stderr)
    })
  })

  test("--repo 로 준 저장소를 본다", async () => {
    const other = join(tmp, "other")
    write(join(other, ".orch", "hooks", "tik.ts"), "")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--repo", other])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, `OK-SCRIPTS 0\nUNKNOWN-HOOK ${join(other, ".orch", "hooks", "tik.ts")}\n`)
  })

  test("--repo 가 없는 폴더면 문제 없음으로 끝내지 않고 사용법 오류다", async () => {
    const typo = join(tmp, "no-such-repo")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--repo", typo])
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.equal(r.stdout, "")
    assert.ok(r.stderr.includes(typo), r.stderr)
  })

  test("작업 폴더가 아닌 저장소를 보면 고칠 명령이 그 저장소를 가리킨다", async () => {
    const other = join(tmp, "other repo")
    git("init", "-q", other)
    write(join(other, "docs", "adr", "001-x.md"), "# x\n")
    write(join(other, ".github", "workflows", "claude-review.yml"), "on: pull_request\njobs:\n  claude-review:\n    steps:\n      - uses: anthropics/claude-code-action@v1\n")
    git("-C", other, "add", "-A")
    git("-C", other, "commit", "-q", "-m", "x")
    write(join(other, ".orch", "night-log", "2026-12-01.md"), "깨진 기록\n")
    write(join(other, ".orch", "study", "candidates.md"), "| 후보 |\n")
    const fixes = async (config: unknown) => {
      write(join(other, ".orch", "config.json"), JSON.stringify(config))
      const args = ["--skip-version", "--skip-questions", "--skill-dir", skill, "--repo", other]
      const text = (r: { stdout: string; stderr: string }) => `${r.stdout}${r.stderr}`.split("\n").filter((line) => /orch (?:config (?:set|unset)|init|study migrate)\b/.test(line))
      const away = text(await doctor(args))
      // 그 저장소에서 부르면 진입점이 작업 폴더로 채우므로 전과 같은 명령이다
      for (const line of text(await doctor(args, { cwd: other }))) assert.ok(!line.includes("--repo"), line)
      for (const line of away) for (const part of line.split(/ 또는 /)) assert.ok(part.includes(`--repo '${other}'`), part)
      return away.length
    }
    // 보류 검사, 리뷰 CI, ADR, 옛 공부 후보 표
    assert.equal(await fixes({ queue: { hold_check: "merge-hold" } }), 4)
    // 지운 절, 옛 리뷰 키, ADR, 옛 공부 후보 표
    assert.equal(await fixes({ inbox: {}, queue: { auto_review: { pass: ["x"], trusted_bots: ["b"] } } }), 4)
    git("-C", other, "rm", "-q", "-r", ".github")
    git("-C", other, "commit", "-q", "-m", "y")
    // CI 없음, ADR, 옛 공부 후보 표
    assert.equal(await fixes({}), 3)
  })
})

describe("session-resume", () => {
  let skill: string
  let received: string
  let psFile: string
  beforeEach(() => {
    skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    received = join(tmp, "received.json")
    psFile = join(tmp, "ps.txt")
    writeFileSync(
      psFile,
      [
        "  900000111 node --disable-warning=ExperimentalWarning /x/orch/scripts/wait-important.ts --run r --ack d1",
        "  900000222 /bin/zsh -c node --disable-warning=ExperimentalWarning /x/orch/scripts/wait-important.ts --run r",
        "  900000333 node --disable-warning=ExperimentalWarning /x/orch/scripts/wait-important.ts --run r2",
        "  900000444 node --disable-warning=ExperimentalWarning /x/orch/scripts/watch-questions.ts --run r",
        "  900000555 orca orchestration check --run r --wait",
        "  900000666 /usr/bin/env node /tmp/wait-important-bin-x/orca orchestration check --run r --wait --json",
        "  900000777 /bin/bash -c node --disable-warning=ExperimentalWarning /x/orch/scripts/watch-questions.ts --run r",
        "",
      ].join("\n"),
    )
  })

  // session-resume 핸들러. record 는 받은 입력을 RECEIVED 에 쓰고, fail 은 종료 코드 3 으로 끝나고, called 는 불린 표시만 쓴다
  function handler(kind: "record" | "fail" | "called"): void {
    const file = join(tmp, ".orch", "hooks", "session-resume.ts")
    write(file, "// 이 테스트에서는 withHookExec 의 함수가 대신 답한다\n")
    hooks.set(file, (input, hookEnv) => {
      if (kind === "fail") return 3
      writeFileSync(hookEnv.RECEIVED as string, kind === "record" ? input : "called")
      return 0
    })
  }

  test("--run 이면 핸들러가 대기 pid, 미답변 질문 id, 루프 상태를 받는다", async () => {
    handler("record")
    const r = await doctor(["--skip-version", "--skill-dir", skill, "--run", "r"], { env: { FAKE_AGE: "30", FAKE_PS: psFile, RECEIVED: received } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const input = JSON.parse(readFileSync(received, "utf8"))
    assert.equal(input.event, "session-resume")
    assert.equal(input.run, "r")
    assert.equal(input.repo, tmp)
    assert.equal(input.base, "")
    // 대기(900000111)와 질문 감시(900000444)만 센다. 다른 Run(900000333), 셸(900000222, 900000777), 자식 await check(900000555, 900000666)는 뺀다
    assert.deepEqual(input.waiters, [900_000_111, 900_000_444])
    assert.deepEqual(input.unanswered, ["q1"])
    assert.equal(input.loop_alive, false)
  })

  test("--skip-questions 면 unanswered 는 빈 목록이다", async () => {
    handler("record")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: { FAKE_PS: psFile, RECEIVED: received } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(JSON.parse(readFileSync(received, "utf8")).unanswered, [])
  })

  test("핸들러가 실패하면 HOOK-FAIL 줄만 남기고 종료 코드를 바꾸지 않는다", async () => {
    handler("fail")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: { FAKE_PS: psFile } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^HOOK-FAIL session-resume 3$/m)
  })

  test("질문 조회가 시간 초과면 SKIP-QUESTIONS 이고 종료 코드는 0 이다", { timeout: 120_000 }, async () => {
    // 질문 조회는 orca 호출마다 시간 제한이 있다(운영 30초, lib/coordinator/questions.ts). 테스트는 0.1초로 줄이고 가짜 orca 는 그보다 오래 잔다
    const r = await doctor(["--skip-version", "--skill-dir", skill, "--run", "r"], { env: { FAKE_SLEEP: "0.5", FAKE_PS: psFile, ORCH_QUESTIONS_TIMEOUT_SEC: "0.1" } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^SKIP-QUESTIONS .+/m)
    assert.doesNotMatch(r.stdout, /^UNANSWERED /m)
  })

  function loopJson(pid: number, aliveAt: string, fields: Record<string, unknown> = {}): void {
    write(
      join(tmp, ".orch", "state", "loop.json"),
      JSON.stringify({ pid, run: "r", repo: tmp, tick_sec: 300, started_at: aliveAt, alive_at: aliveAt, last_tick: null, ticks: 0, errors: {}, ...fields }),
    )
  }

  test("죽은 pid 의 loop.json 이면 LOOP-DEAD 와 다시 띄울 명령을 내고 loop_alive 는 false 다", async () => {
    handler("record")
    // 이 머신에 없는 pid 다(pid 상한보다 크다)
    const ended = { stdout: String(2 ** 30) }
    loopJson(Number(ended.stdout), new Date().toISOString())
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: { FAKE_PS: psFile, RECEIVED: received } })
    // 종료 코드는 바꾸지 않는다
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const out = r.stdout.split("\n")
    const at = out.indexOf(`LOOP-DEAD ${tmp} pid ${ended.stdout} 종료`)
    assert.ok(at >= 0, r.stdout)
    assert.equal(out[at + 1], `  ${WORD} loop start --repo ${tmp} --run r`)
    assert.equal(JSON.parse(readFileSync(received, "utf8")).loop_alive, false)
  })

  test("살아 있는 loop.json 이면 loop_alive 는 true 이고 LOOP-DEAD 를 내지 않는다", async () => {
    handler("record")
    loopJson(process.pid, new Date().toISOString(), { runs: ["r"] })
    write(join(tmp, ".orch", "state", "loop-runs", "r.json"), JSON.stringify({ run: "r", specs_dir: null, registered_at: "2026-01-01T00:00:00Z" }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: { FAKE_PS: psFile, RECEIVED: received } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /LOOP-DEAD/)
    assert.equal(JSON.parse(readFileSync(received, "utf8")).loop_alive, true)
  })

  test("살아 있는 루프의 loop.json 에 runs 가 없어도 등록 파일로 이 Run 의 미등록을 판정한다", async () => {
    handler("record")
    loopJson(process.pid, new Date().toISOString())
    for (const registered of [false, true]) {
      if (registered) write(join(tmp, ".orch", "state", "loop-runs", "r.json"), JSON.stringify({ run: "r", specs_dir: null, registered_at: "2026-01-01T00:00:00Z" }))
      const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: { FAKE_PS: psFile, RECEIVED: received } })
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.equal(r.stdout.split("\n").includes(`LOOP-DEAD ${tmp} run r 미등록`), !registered, r.stdout)
      assert.equal(JSON.parse(readFileSync(received, "utf8")).loop_alive, registered)
    }
  })

  test("살아 있는 루프에 이 Run 이 없으면 미등록 LOOP-DEAD 와 다시 등록할 명령을 내고 loop_alive 는 false 다", async () => {
    handler("record")
    loopJson(process.pid, new Date().toISOString(), { run: "other", runs: ["other"] })
    write(join(tmp, ".orch", "state", "loop-runs", "other.json"), JSON.stringify({ run: "other", specs_dir: null, registered_at: "2026-01-01T00:00:00Z" }))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: { FAKE_PS: psFile, RECEIVED: received } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const out = r.stdout.split("\n")
    const at = out.indexOf(`LOOP-DEAD ${tmp} run r 미등록`)
    assert.ok(at >= 0, r.stdout)
    assert.equal(out[at + 1], `  ${WORD} loop start --repo ${tmp} --run r`)
    assert.equal(JSON.parse(readFileSync(received, "utf8")).loop_alive, false)
    write(join(tmp, ".orch", "state", "loop-runs", "r.json"), JSON.stringify({ run: "r", specs_dir: null, registered_at: "2026-01-02T00:00:00Z" }))
    const joined = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: { FAKE_PS: psFile, RECEIVED: received } })
    assert.doesNotMatch(joined.stdout, /LOOP-DEAD/)
    assert.equal(JSON.parse(readFileSync(received, "utf8")).loop_alive, true)
  })

  test("루프 pid 가 살아 있고 alive_at 이 오래됐어도 다시 보기 전에 새로 써지면 LOOP-DEAD 를 내지 않고 loop_alive 는 true 다", async () => {
    handler("record")
    // 살아 있는 pid(이 테스트 프로세스)의 명령줄을 orch-loop 로 답한다
    commands.set(process.pid, `node orch-loop --run r`)
    write(join(tmp, ".orch", "state", "loop-runs", "r.json"), JSON.stringify({ run: "r", specs_dir: null, registered_at: "2026-01-01T00:00:00Z" }))
    loopJson(process.pid, new Date(Date.now() - 3600_000).toISOString())
    // 생존 타이머 간격 0.2초에 여유 0.3초를 기다린 뒤 다시 본다. 그 전인 0.1초에 alive_at 을 새로 쓴다
    const pending = doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], {
      env: { FAKE_PS: psFile, RECEIVED: received, ORCH_LOOP_ALIVE_SEC: "0.2", ORCH_LOOP_RECHECK_MARGIN_SEC: "0.3" },
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    loopJson(process.pid, new Date().toISOString())
    const r = await pending
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /LOOP-DEAD/)
    assert.equal(JSON.parse(readFileSync(received, "utf8")).loop_alive, true)
  })

  test("설정이 틀려 session-resume 을 내지 못해도 이미 낸 진단의 종료 코드를 바꾸지 않는다", async () => {
    handler("called")
    write(join(tmp, ".orch", "config.json"), JSON.stringify({ hooks: { timeouts: { "session-resume": "길게" } } }))
    // 의존을 불러오지 못한 머신에서는 설정 문제를 INVALID-CONFIG 로 내지 못하므로 종료 코드가 0 이다
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], {
      env: { FAKE_PS: psFile, RECEIVED: received, ORCH_CONFIG_SCHEMA: join(tmp, "no-such-schema.ts") },
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^CLI-DEPS-MISSING /m)
    assert.match(r.stderr, /session-resume 을 내지 못했다/)
    assert.ok(!existsSync(received), "핸들러가 불렸다")
  })

  test("--run 이 없으면 이벤트를 내지 않는다", async () => {
    handler("called")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_PS: psFile, RECEIVED: received } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(!existsSync(received), "핸들러가 불렸다")
  })
})

describe("worker 판정", () => {
  let skill: string
  beforeEach(() => {
    skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
  })

  function workers(rows: unknown[], screens: Record<string, string[]>): NodeJS.ProcessEnv {
    const rowsFile = join(tmp, "workers.json")
    const screensFile = join(tmp, "screens.json")
    writeFileSync(rowsFile, JSON.stringify(rows))
    writeFileSync(screensFile, JSON.stringify(screens))
    return { FAKE_WORKERS: rowsFile, FAKE_SCREENS: screensFile, FAKE_PS: join(tmp, "none") }
  }

  const takeover = (dispatch: string, handle: string) => ({
    dispatchId: dispatch,
    dispatchStatus: "dispatched",
    workerState: "ready",
    agentTerminalHandle: handle,
    resource: { terminalHandle: handle, ownershipState: "user_owned", retainedReason: "user_takeover" },
  })

  test("user_takeover 로 표시된 살아 있는 worker 를 화면으로 판정해 WORKER-STATE 로 낸다", async () => {
    const env = workers(
      [
        takeover("ctx_busy", "term_busy"),
        takeover("ctx_idle", "term_idle"),
        { dispatchId: "ctx_owned", dispatchStatus: "dispatched", workerState: "ready", resource: { ownershipState: "owned" } },
        { dispatchId: "ctx_done", dispatchStatus: "completed", workerState: "succeeded", resource: { ownershipState: "user_owned" } },
      ],
      { term_busy: ["✳ Thinking… (2s · esc to interrupt)"], term_idle: ["⏺ 끝.", "❯ "] },
    )
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^WORKER-STATE ctx_busy working user_takeover 표시지만 화면이 작업 중이다\(ctx_busy, term_busy\)$/m)
    assert.match(r.stdout, /^WORKER-STATE ctx_idle taken_over 사용자가 넘겨받은 터미널\(ctx_idle user_takeover, 화면 term_idle idle\)$/m)
    assert.doesNotMatch(r.stdout, /ctx_owned|ctx_done/)
  })

  test("실패했거나 끊겼거나 사용자가 넘겨받은 worker 가 있을 때만 이어받는 명령을 낸다", async () => {
    const adopt = async (row: unknown, screens: Record<string, string[]> = {}) => {
      const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: workers([row], screens) })
      return new RegExp(`^  이어받기: ${WORD} worker adopt --repo ${tmp}$`, "m").test(r.stdout)
    }
    const owned = (dispatchStatus: string, workerState: string) => ({ dispatchId: "ctx", dispatchStatus, workerState, resource: { ownershipState: "owned" } })
    assert.equal(await adopt(owned("dispatched", "working")), false, "일하는 worker")
    assert.equal(await adopt(takeover("ctx", "term"), { term: ["✳ Thinking… (2s · esc to interrupt)"] }), false, "넘겨받음 표시지만 일하는 worker")
    assert.equal(await adopt(owned("failed", "succeeded")), true, "실패한 dispatch")
    assert.equal(await adopt(owned("dispatched", "abandoned")), true, "끊긴 worker")
    assert.equal(await adopt(takeover("ctx", "term"), { term: ["⏺ 끝.", "❯ "] }), true, "사용자가 넘겨받은 worker")
  })

  test("--run 이 없으면 판정하지 않는다", async () => {
    const env = workers([takeover("ctx_busy", "term_busy")], {})
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env })
    assert.doesNotMatch(r.stdout, /WORKER-STATE|SKIP-WORKERS/)
  })

  test("worker-list 를 읽지 못하면 SKIP-WORKERS 이고 종료 코드 0 이다", async () => {
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--run", "r"], { env: { FAKE_FAIL: "1", FAKE_PS: join(tmp, "none") } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^SKIP-WORKERS .*worker-list/m)
  })
})

describe("남긴 끊긴 worker 와 주인 없이 남은 것의 판정", () => {
  let repo: string
  let skill: string
  beforeEach(() => {
    skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    const origin = join(tmp, "origin")
    repo = join(tmp, "repo")
    git("init", "-q", "-b", "main", origin)
    write(join(origin, "a.txt"), "a")
    git("-C", origin, "add", "-A")
    git("-C", origin, "commit", "-q", "-m", "init")
    git("clone", "-q", origin, repo)
  })

  function tree(name: string): string {
    const path = join(tmp, "wts", name)
    git("-C", repo, "worktree", "add", "-q", "-b", name, path, "origin/main")
    write(join(path, `${name}.txt`), name)
    git("-C", path, "add", "-A")
    git("-C", path, "commit", "-q", "-m", name)
    return path
  }
  // Orca 가 끊긴 것으로 닫고 반납한 dispatch 행. 하루가 넘은 시각이다
  const lost = (path: string, dispatch: string, detail = "terminal_missing") => ({
    dispatchId: dispatch,
    taskId: `task_${dispatch}`,
    runId: "run_x",
    dispatchStatus: "failed",
    workerState: "abandoned",
    agentTerminalHandle: null,
    resource: { worktreeId: `x::${path}`, ownershipState: "released", releaseState: "released", releaseCompletedAt: "2026-11-20 07:07:47" },
    projection: { stage: { detail } },
  })
  const pr = (path: string, state: string) => ({ state, headRefName: basename(path), headRefOid: git("-C", path, "rev-parse", "HEAD"), baseRefName: "main" })
  async function held(rows: unknown[], prs: Record<string, PrFacts> = {}, extra: NodeJS.ProcessEnv = {}): Promise<string> {
    const file = join(tmp, "workers.json")
    write(file, JSON.stringify(rows))
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill, "--repo", repo], { env: { FAKE_WORKERS: file, FAKE_PS: join(tmp, "none"), ...memoryEnv(prs).env, ...extra } })
    return r.stdout + r.stderr
  }

  test("반납 시각이 없어 worker-show 의 끝난 시각을 쓸 때 시간대가 없는 값은 UTC 로 읽는다", async () => {
    const path = tree("shown")
    const row = lost(path, "ctx_shown")
    const { releaseCompletedAt: _, ...resource } = row.resource
    const stamp = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z")
    // 한국 시간대(UTC+9)에서 지역 시각으로 읽으면 20시간 전이 29시간 전이 된다
    process.env.TZ = "Asia/Seoul"
    try {
      const recent = stamp(20)
      const old = stamp(30)
      const at = (value: string) => ({ FAKE_COMPLETED_AT: value.replace("T", " ").replace("Z", ""), TZ: "Asia/Seoul" })
      assert.doesNotMatch(await held([{ ...row, resource }], {}, at(recent)), /KEPT-LOST/)
      assert.match(await held([{ ...row, resource }], {}, at(old)), new RegExp(`^KEPT-LOST \\S+ ctx_shown ${old}$`, "m"))
      assert.match(await held([{ ...row, resource }], {}, { FAKE_COMPLETED_AT: old, TZ: "Asia/Seoul" }), new RegExp(`^KEPT-LOST \\S+ ctx_shown ${old}$`, "m"))
    } finally {
      if (TZ === undefined) delete process.env.TZ
      else process.env.TZ = TZ
    }
  })

  test("브랜치 없는 리뷰와 검증 워크트리도 KEPT-LOST 로 알린다", async () => {
    const path = join(tmp, "wts", "review-1")
    git("-C", repo, "worktree", "add", "-q", "--detach", path, "origin/main")
    const out = await held([lost(path, "ctx_review")])
    assert.match(out, new RegExp(`^KEPT-LOST ${path} ctx_review 2026-11-20T07:07:47Z$`, "m"))
    assert.ok(out.includes(`--remove-kept ${path} --apply`), out)
  })

  test("PR 이 머지된 process_exited 는 정리가 지우므로 알리지 않고, terminal_missing 은 그대로 알린다", async () => {
    const exited = tree("exited")
    const missing = tree("missing")
    const out = await held([lost(exited, "ctx_exited", "process_exited"), lost(missing, "ctx_missing")], { 1: pr(exited, "MERGED"), 2: pr(missing, "MERGED") })
    assert.doesNotMatch(out, /ctx_exited/)
    assert.match(out, /^KEPT-LOST \S+ ctx_missing /m)
  })

  test("PR 이 없는 process_exited 는 알린다", async () => {
    assert.match(await held([lost(tree("exited"), "ctx_exited", "process_exited")]), /^KEPT-LOST \S+ ctx_exited /m)
  })

  test("PR 이 열려 있으면 거절될 정리 명령 대신 이어 가는 명령을 권한다", async () => {
    const path = tree("open")
    const out = await held([lost(path, "ctx_open")], { 7: pr(path, "OPEN") })
    assert.match(out, /^KEPT-LOST \S+ ctx_open /m)
    assert.match(out, /^ {2}고칠 명령: orch worker resume --dispatch ctx_open/m)
    assert.match(out, /PR #7 이 열려 있어/)
    assert.doesNotMatch(out, /고칠 명령: orch cleanup sweep/)
  })

  test("끊긴 시각을 알 수 없는 워크트리는 하루가 넘었다고 보지 않아 지우라고 하지 않는다", async () => {
    const row = lost(tree("undated"), "ctx_undated")
    const { releaseCompletedAt: _, ...resource } = row.resource
    assert.doesNotMatch(await held([{ ...row, resource }]), /KEPT-LOST/)
  })

  test("머지된 옛 dispatch 뒤에 다른 Run 이 방금 끊긴 워크트리는 하루가 지나기 전에 지우라고 하지 않는다", async () => {
    const path = tree("reused")
    const recent = lost(path, "ctx_recent")
    const rows = (at: string) => [lost(path, "ctx_old", "process_exited"), { ...recent, runId: "run_y", resource: { ...recent.resource, releaseCompletedAt: at } }]
    const prs = { 1: pr(path, "MERGED") }
    assert.doesNotMatch(await held(rows(new Date(Date.now() - 3_600_000).toISOString()), prs), /KEPT-LOST/)
    assert.match(await held(rows("2026-11-21 07:07:47"), prs), /^KEPT-LOST \S+ ctx_recent /m)
  })

  // 다른 저장소의 루프는 폴더가 사라진 등록을 `branch:` 키로 적고 사라진 경로를 함께 둔다
  const orphan = (key: string, path: string | null, fields: Record<string, unknown> = {}) =>
    write(
      join(repo, ".orch", "state", "orphans.json"),
      JSON.stringify({
        entries: {
          [key]: {
            branch: "vanished",
            path,
            tip: "a",
            ahead: 1,
            dirty: null,
            lastCommitAt: null,
            kept: [],
            lost: [],
            verdict: "notify",
            reasons: ["base 에 없는 커밋이 있다"],
            first_seen: "2026-01-01T00:00:00Z",
            checked_at: "2026-01-02T00:00:00Z",
            fingerprint: "x",
            ...fields,
          },
        },
      }),
    )

  test("폴더가 사라진 워크트리도 브랜치 이름으로 ORPHAN-KEPT 를 내고 등록을 먼저 지우게 한다", async () => {
    const path = join(tmp, "wts", "vanished")
    orphan("branch:vanished", path)
    const out = await held([])
    assert.match(out, /^ORPHAN-KEPT branch:vanished 2026-01-01T00:00:00Z$/m)
    assert.ok(out.includes(`git -C ${repo} worktree remove ${path} && orch cleanup discard vanished --repo ${repo}`), out)
    assert.match(out, /git worktree repair/)
    assert.doesNotMatch(out, /cleanup keep/)
  })

  test("끊긴 worker 로 이미 알린 워크트리를 주인 없는 것으로 다시 알려 다른 명령을 권하지 않는다", async () => {
    const path = tree("both")
    orphan(path, path)
    assert.match(await held([]), /^ORPHAN-KEPT /m)
    const out = await held([lost(path, "ctx_both")])
    assert.match(out, /^KEPT-LOST \S+ ctx_both /m)
    assert.doesNotMatch(out, /ORPHAN-KEPT/)
  })

  test("주인을 확인하지 못해 두는 것은 하루가 넘어도 버리라고 하지 않는다", async () => {
    const path = tree("kept")
    orphan(path, path, { verdict: "keep", reasons: ["터미널 목록 조회 실패"] })
    assert.doesNotMatch(await held([]), /ORPHAN-KEPT/)
  })

  test("주인 없는 대상의 기록이 깨졌으면 남은 것이 없다고 지나가지 않고 확인하지 못했다고 알린다", async () => {
    write(join(repo, ".orch", "state", "orphans.json"), "{")
    assert.match(await held([]), /^ORPHAN-KEPT 확인 불가: \S/m)
  })

  test("남김 표시했거나 폴더가 사라진 임시 워크트리는 버리라고 하지 않는다", async () => {
    const path = tree("temp")
    const old = "2026-01-01T00:00:00Z"
    const temp = { run: null, reason: null, left: [], rest: 0, why: "work", unowned_since: old }
    orphan(path, path, { branch: "", temp })
    assert.match(await held([]), new RegExp(`^ORPHAN-KEPT ${path} ${old}$`, "m"))
    // 메모리 git 에는 worktree lock 이 없어 목록의 그 워크트리에 잠금 줄을 넣는다
    const answer = mem.run.bind(mem)
    mem.run = (args, ...rest) => {
      const done = answer(args, ...rest)
      return args.includes("worktree") && args.includes("--porcelain") ? { ...done, stdout: done.stdout.replace(`worktree ${path}\n`, `$&locked 남김\n`) } : done
    }
    assert.doesNotMatch(await held([]), /ORPHAN-KEPT/)
    const gone = join(tmp, "wts", "gone")
    orphan(gone, gone, { branch: "", temp })
    assert.doesNotMatch(await held([]), /ORPHAN-KEPT/)
  })

  test("경로로 적힌 기록의 폴더가 사라졌으면 다음 판정이 고칠 때까지 내지 않는다", async () => {
    const path = join(tmp, "wts", "vanished")
    orphan(path, path)
    assert.doesNotMatch(await held([]), /ORPHAN-KEPT/)
  })
})

describe("Orca 형식 판정", () => {
  const full = {
    dispatchId: "ctx_1",
    taskId: "task_1",
    dispatchStatus: "dispatched",
    workerState: "ready",
    agentTerminalHandle: null,
    resource: { worktreeId: "w::/x", ownershipState: "orchestration_owned" },
  }
  async function run(rows: unknown[]) {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    const rowsFile = join(tmp, "workers.json")
    writeFileSync(rowsFile, JSON.stringify(rows))
    return await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_WORKERS: rowsFile, FAKE_PS: join(tmp, "none") } })
  }

  test("worker-list 행에 orch 가 읽는 키가 빠지면 ORCA-SHAPE 와 안내를 내고 종료 코드는 0 이다", async () => {
    const { workerState: _, resource: __, ...rest } = full
    const r = await run([{ ...rest, resource: { ownershipState: "user_owned" } }])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const out = r.stdout.split("\n")
    const at = out.indexOf("ORCA-SHAPE worker-list workerState,resource.worktreeId")
    assert.ok(at >= 0, r.stdout)
    assert.match(out[at + 1], /^ {2}안내: Orca 출력 형식이 바뀌어/)
  })

  test("키가 모두 있거나(null 값 포함) 행이 없거나 orca 가 실패하면 내지 않는다", async () => {
    assert.doesNotMatch((await run([full])).stdout, /ORCA-SHAPE/)
    assert.doesNotMatch((await run([])).stdout, /ORCA-SHAPE/)
    const skill = join(tmp, "skill")
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_FAIL: "1", FAKE_PS: join(tmp, "none") } })
    assert.doesNotMatch(r.stdout, /ORCA-SHAPE/)
  })
})

describe("루프 번들 판정", () => {
  test("설치되지 않은 번들로 도는 루프만 LOOP-STALE 로 알리고, 그 Run 에 묶인 세션에는 다시 띄울 명령을 낸다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    // 프로필 경로에 빈칸이 있다(macOS 의 Application Support)
    const plugins = join(tmp, "Application Support", "plugins")
    const bundle = (sha: string) => join(plugins, "cache", "fos-skills", "fos-skills", sha)
    write(
      join(plugins, "installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "fos-skills@fos-skills": [
            { scope: "project", installPath: bundle("ccccccc3") },
            { scope: "user", installPath: bundle("bbbbbbb2") },
          ],
        },
      }),
    )
    // 현재 설치본은 lib/install-record.ts 의 규칙으로 고르므로 스크립트 폴더가 있어야 한다
    mkdirSync(join(bundle("bbbbbbb2"), "skills", "orch", "scripts"), { recursive: true })
    const repo = join(tmp, "my repo")
    write(join(repo, ".orch", "state", "loop.json"), JSON.stringify({ pid: 111, run: "r0", bound_run: "r1", runs: ["r0", "r1"] }))
    const loopOf = (sha: string) => join(bundle(sha), "orch", "scripts", "orch-loop.ts")
    const psFile = join(tmp, "ps.txt")
    writeFileSync(
      psFile,
      [
        `  111 /usr/bin/node --disable-warning=ExperimentalWarning ${loopOf("aaaaaaa1")} --repo ${repo} --run r1 --foreground`,
        // 같은 루프의 틱 자식은 따로 세지 않는다
        `  112 /usr/bin/node --disable-warning=ExperimentalWarning ${loopOf("aaaaaaa1")} --repo ${repo} --run r1 --tick --tick-number 3`,
        // 지금 세션의 설치본(user 범위)
        `  222 /usr/bin/node --disable-warning=ExperimentalWarning ${loopOf("bbbbbbb2")} --repo /r/b --run r2 --foreground`,
        // project 범위 행만 있는 번들은 지금 세션이 싣는 번들이 아니다
        `  333 /usr/bin/node --disable-warning=ExperimentalWarning ${loopOf("ccccccc3")} --repo /r/c --run r3 --foreground`,
        // 저장소 체크아웃에서 띄운 개발 중인 루프
        "  444 /usr/bin/node --disable-warning=ExperimentalWarning /Users/me/fos-skills/skills/orch/scripts/orch-loop.ts --repo /r/d --foreground",
        "",
      ].join("\n"),
    )
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: dirname(plugins), FAKE_RUN_CURRENT: "r1" } })
    // 경고라 종료 코드는 바꾸지 않는다
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const out = r.stdout.split("\n")
    assert.deepEqual(
      out.filter((line) => line.startsWith("LOOP-STALE")),
      [`LOOP-STALE ${repo} 111 aaaaaaa1`, "LOOP-STALE /r/c 333 ccccccc3"],
    )
    const at = out.indexOf(`LOOP-STALE ${repo} 111 aaaaaaa1`)
    assert.match(out[at + 1], /^ {2}안내: 이 루프는 설치되지 않은 번들\(aaaaaaa1\)로 돈다\. 아래 두 명령은 그 루프의 Run\(r1\) 코디네이터 세션에서 돌린다/)
    assert.equal(out[at + 2], `  ${WORD} loop stop --repo '${repo}' --all`)
    assert.equal(out[at + 3], `  ${WORD} loop start --repo '${repo}' --run r1`)
    // 짧은 출력은 판정 줄과 고칠 명령 줄만 남기고 안내 줄을 뺀다
    const brief = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], {
      env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: dirname(plugins), ORCH_OUTPUT: "short", FAKE_RUN_CURRENT: "r1" },
    })
    assert.equal(brief.code, 0, brief.stdout + brief.stderr)
    const lines = brief.stdout.split("\n").filter(Boolean)
    const head = lines.indexOf(`LOOP-STALE ${repo} 111 aaaaaaa1`)
    assert.deepEqual(lines.slice(head, head + 3), [`LOOP-STALE ${repo} 111 aaaaaaa1`, `  ${WORD} loop stop --repo '${repo}' --all`, `  ${WORD} loop start --repo '${repo}' --run r1`])
    assert.ok(
      lines.every((l) => /^[A-Z]/.test(l) || (/^ {2}\S/.test(l) && !l.startsWith("  안내:"))),
      brief.stdout,
    )
    // 등록이 없는 옛 루프는 request send 가 메인을 찾지 못하므로 loop.json 의 Run 에 바로 보내는 명령을 낸다
    const legacy = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], {
      env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: dirname(plugins), ORCH_OUTPUT: "short", FAKE_RUN_CURRENT: "r9" },
    })
    const legacyLines = legacy.stdout.split("\n").filter(Boolean)
    assert.match(legacyLines[legacyLines.indexOf(`LOOP-STALE ${repo} 111 aaaaaaa1`) + 1], /^ {2}orca orchestration send --to '?run:r1'? --type status /, legacy.stdout)
    // 등록된 Run 이 있으면 그 Run 들과 대조한다. 다른 Run 에 묶인 세션과 묶이지 않은 세션에는 명령 대신 알리는 한 줄을 낸다
    write(join(repo, ".orch", "state", "loop-runs", "r1.json"), JSON.stringify({ run: "r1", registered_at: "2026-11-27T00:00:00Z" }))
    for (const current of ["r9", "-"]) {
      const other = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], {
        env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: dirname(plugins), ORCH_OUTPUT: "short", FAKE_RUN_CURRENT: current },
      })
      assert.equal(other.code, 0, other.stdout + other.stderr)
      const got = other.stdout.split("\n").filter(Boolean)
      const from = got.indexOf(`LOOP-STALE ${repo} 111 aaaaaaa1`)
      // Run 없는 세션은 request send 를 부르지 못하므로 그 Run 에 바로 보낸다
      if (current === "-") assert.match(got[from + 1], /^ {2}orca orchestration send --to '?run:r1'? --type status /, other.stdout)
      else assert.match(got[from + 1], new RegExp(`^ {2}${WORD} request send --to '${repo}' --title `), other.stdout)
      assert.doesNotMatch(other.stdout, /loop stop --repo '.*my repo' --all/, other.stdout)
    }
  })

  test("묶음 폴더 배치(scripts/loop/, scripts/wait/)로 도는 옛 번들의 루프와 대기도 같은 규칙으로 본다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    const config = join(tmp, "profile")
    const bundle = (v: string) => join(config, "plugins", "cache", "fos-skills", "fos-skills", v)
    write(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "fos-skills@fos-skills": [{ scope: "user", installPath: bundle("5.13.0") }] } }))
    mkdirSync(join(bundle("5.13.0"), "skills", "orch", "scripts", "loop"), { recursive: true })
    const at = (v: string, ...rest: string[]) => join(bundle(v), "skills", "orch", "scripts", ...rest)
    const psFile = join(tmp, "ps.txt")
    writeFileSync(
      psFile,
      [
        `  111 node --disable-warning=ExperimentalWarning ${at("5.12.0", "loop", "orch-loop.ts")} --repo /r/a --run r1 --foreground`,
        `  222 node --disable-warning=ExperimentalWarning ${at("5.13.0", "loop", "orch-loop.ts")} --repo /r/b --run r2 --foreground`,
        `  333 node --disable-warning=ExperimentalWarning ${at("5.12.0", "wait", "wait-important.ts")} --run r1`,
        `  444 node --disable-warning=ExperimentalWarning ${at("5.13.0", "wait", "wait-important.ts")} --run r2`,
        "",
      ].join("\n"),
    )
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: config } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const out = r.stdout.split("\n")
    assert.deepEqual(
      out.filter((l) => l.startsWith("LOOP-STALE")),
      ["LOOP-STALE /r/a 111 5.12.0"],
    )
    assert.deepEqual(
      out.filter((l) => l.startsWith("WAIT-STALE")),
      ["WAIT-STALE 333 5.12.0"],
    )
  })

  test("버전 이름의 캐시 폴더도 보고, 다른 프로필의 같은 버전 폴더는 같은 번들로 본다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    const config = join(tmp, "profile", "home")
    const bundle = (root: string, version: string) => join(root, "plugins", "cache", "fos-skills", "fos-skills", version)
    write(
      join(config, "plugins", "installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "fos-skills@fos-skills": [
            { scope: "user", installPath: bundle(config, "0.21.0") },
            { scope: "project", installPath: bundle(join(tmp, "old"), "20.10.1") },
          ],
        },
      }),
    )
    mkdirSync(join(bundle(config, "0.21.0"), "skills", "orch", "scripts"), { recursive: true })
    mkdirSync(bundle(join(tmp, "old"), "20.10.1"), { recursive: true })
    const loopOf = (root: string, version: string) => join(bundle(root, version), "orch", "scripts", "orch-loop.ts")
    const psFile = join(tmp, "ps.txt")
    writeFileSync(
      psFile,
      [
        `  111 node ${loopOf(join(tmp, "old"), "20.10.1")} --repo /r/a --run r1 --foreground`,
        `  222 node ${loopOf(join(tmp, "other-profile"), "0.21.0")} --repo /r/b --run r2 --foreground`,
        `  333 node ${loopOf(config, "0.21.0")} --repo /r/c --run r3 --foreground`,
        "",
      ].join("\n"),
    )
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: config } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(
      r.stdout.split("\n").filter((line) => line.startsWith("LOOP-STALE")),
      ["LOOP-STALE /r/a 111 20.10.1"],
    )
    assert.ok(r.stdout.includes(`${WORD} loop stop --repo /r/a --all`), r.stdout)
  })

  test("루프에 다른 Run 도 등록돼 있으면 이 세션의 Run 이 들어 있어도 루프를 멈추라고 하지 않는다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    const config = join(tmp, "profile")
    const bundle = (v: string) => join(config, "plugins", "cache", "fos-skills", "fos-skills", v)
    write(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "fos-skills@fos-skills": [{ scope: "user", installPath: bundle("5.13.0") }] } }))
    const repo = join(tmp, "shared")
    const register = (run: string) => write(join(repo, ".orch", "state", "loop-runs", `${run}.json`), JSON.stringify({ run, registered_at: "2026-11-27T00:00:00Z" }))
    const psFile = join(tmp, "ps.txt")
    write(psFile, `  111 node ${join(bundle("5.12.0"), "skills", "orch", "scripts", "loop", "orch-loop.ts")} --repo ${repo} --run r1 --foreground\n`)
    const output = async () => (await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: config, FAKE_RUN_CURRENT: "r1" } })).stdout
    register("r1")
    assert.match(await output(), /loop stop --repo \S+ --all$/m)
    register("r2")
    const shared = await output()
    assert.match(shared, /^LOOP-STALE /m)
    assert.doesNotMatch(shared, /loop stop --repo \S+ --all$/m)
    assert.match(shared, /이 루프는 Run r1, r2 의 것이라 이 세션에서 멈추거나 띄우지 않는다/)
  })

  test("지금 프로필에 user 범위 행이 없으면 판정하지 않는다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    const config = join(tmp, "home")
    const plugins = join(config, "plugins")
    write(join(plugins, "installed_plugins.json"), JSON.stringify({ plugins: { "fos-skills@mkt": [{ scope: "project", installPath: join(plugins, "cache", "mkt", "fos-skills", "bbbbbbb2") }] } }))
    const psFile = join(tmp, "ps.txt")
    writeFileSync(psFile, `  111 node ${join(plugins, "cache", "mkt", "fos-skills", "aaaaaaa1", "orch", "scripts", "orch-loop.ts")} --repo /r/a --foreground\n`)
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_PS: psFile, CLAUDE_CONFIG_DIR: config } })
    assert.doesNotMatch(r.stdout, /LOOP-STALE/)
  })

  test("installed_plugins.json 을 읽지 못하면 판정하지 않는다", async () => {
    const skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    const psFile = join(tmp, "ps.txt")
    writeFileSync(psFile, `  111 node ${join(tmp, "plugins", "cache", "mkt", "fos-skills", "aaaaaaa1", "orch", "scripts", "orch-loop.ts")} --repo /r/a --foreground\n`)
    const r = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { FAKE_PS: psFile } })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /LOOP-STALE/)
  })
})

describe("설치 기록 판정", () => {
  let skill: string
  let config: string
  beforeEach(() => {
    skill = join(tmp, "skill")
    write(join(skill, "SKILL.md"), "# 스킬\n")
    config = join(tmp, "config", "home")
  })

  const record = (plugins: Record<string, unknown>) => write(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins }))
  const run = async () => await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { CLAUDE_CONFIG_DIR: config } })

  test("installPath 가 없는 플러그인은 PLUGIN-PATH-MISSING 으로 알리고, 현재 설정 폴더의 같은 경로와 고치는 방법을 안내한다. 파일은 고치지 않는다", async () => {
    const old = join(tmp, "config", "old-profile", "plugins", "cache", "fos-skills", "fos-skills", "abc1234")
    const moved = join(config, "plugins", "cache", "fos-skills", "fos-skills", "abc1234")
    mkdirSync(moved, { recursive: true })
    const present = join(config, "plugins", "cache", "other", "ok", "1")
    mkdirSync(present, { recursive: true })
    record({
      "fos-skills@fos-skills": [{ scope: "user", installPath: old }],
      "ok@other": [{ scope: "user", installPath: present }],
      "gone@mkt": [{ scope: "project", installPath: join(tmp, "nowhere", "plugins", "cache", "gone", "x") }],
    })
    const before = readFileSync(join(config, "plugins", "installed_plugins.json"), "utf8")
    const r = await run()
    // 경고라 종료 코드는 바꾸지 않는다
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const out = r.stdout.split("\n")
    assert.deepEqual(
      out.filter((line) => line.startsWith("PLUGIN-PATH-MISSING")),
      [`PLUGIN-PATH-MISSING fos-skills@fos-skills user ${old}`, `PLUGIN-PATH-MISSING gone@mkt project ${join(tmp, "nowhere", "plugins", "cache", "gone", "x")}`],
    )
    const at = out.indexOf(`PLUGIN-PATH-MISSING fos-skills@fos-skills user ${old}`)
    assert.equal(out[at + 1], `  현재 설정 폴더에 같은 경로가 있다: ${moved}`)
    assert.match(r.stdout, /^ {2}고치기: .*installed_plugins\.json 을 백업한 뒤/m)
    assert.match(r.stdout, /^ {2}반영: \/reload-plugins$/m)
    assert.doesNotMatch(r.stdout, /PLUGIN-PATH-MISSING ok@other/)
    assert.equal(readFileSync(join(config, "plugins", "installed_plugins.json"), "utf8"), before)
  })

  test("모든 installPath 가 있으면 아무것도 내지 않는다", async () => {
    const present = join(config, "plugins", "cache", "fos-skills", "fos-skills", "abc1234")
    mkdirSync(present, { recursive: true })
    record({ "fos-skills@fos-skills": [{ scope: "user", installPath: present }] })
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /PLUGIN-PATH-MISSING|반영:/)
  })

  test("기록이 없거나 깨졌으면 판정하지 않는다", async () => {
    assert.doesNotMatch((await run()).stdout, /PLUGIN-PATH-MISSING/)
    write(join(config, "plugins", "installed_plugins.json"), "{깨짐")
    const r = await run()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /PLUGIN-PATH-MISSING/)
  })

  test("CLAUDE_CONFIG_DIR 가 없으면 ~/.claude 를 본다", async () => {
    const home = join(tmp, "home")
    record({})
    write(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "a@b": [{ scope: "user", installPath: join(tmp, "x", "plugins", "y") }] } }))
    const done = await doctor(["--skip-version", "--skip-questions", "--skill-dir", skill], { env: { HOME: home, CLAUDE_CONFIG_DIR: undefined } })
    assert.match(done.stdout, /^PLUGIN-PATH-MISSING a@b user /m)
  })
})
