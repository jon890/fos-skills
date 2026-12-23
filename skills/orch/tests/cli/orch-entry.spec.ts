// bin/orch.ts 진입점이 설치 기록에서 번들을 골라 스크립트를 부르는지 본다. 임시 설정 폴더와 가짜 번들만 쓴다.
// 프로세스를 띄우지 않는다. 진입점 main 을 tests/helpers/in-process.ts 의 inProcess 안에서 부르고 둘째, 셋째 인자를 바꿔 넣는다.
//   start  스크립트 자식을 띄우는 자리. 가짜 번들의 스크립트는 fakeStart 가 그 스크립트가 낼 줄(번들 이름, 인자, 받은 신호)을 대신 낸다.
//          가짜가 아닌 스크립트(이 체크아웃의 scripts)는 entry-start.ts 의 startScript 로 main 을 이 프로세스에서 부른다
//   hopTo  다른 진입점으로 넘기는 자리. 넘겨받을 번들의 진입점 사본을 import 해 그 main 을 같은 환경(ORCH_ENTRY_HOP=1)으로 부른다
// 가짜 번들의 scripts/core, scripts/lib 는 이 체크아웃의 폴더를 가리키는 심볼릭 링크다. 사본 진입점이 그 번들의 명령 표를 읽게 한다.
// git 은 tests/helpers/repo-git.ts 의 repoGit(`.git` 폴더 하나로 저장소)이 위치만 답한다.
// 자식에게 신호를 전하는 일, shebang 실행, 닫힌 stdout 파이프는 운영체제가 맡는 동작으로 보고, 종료 코드로 바꾸는 판단(exitCodeOf)과
// 실행 파일의 꼴, EPIPE 를 0 으로 끝내는 처리(lib/stdout-pipe.ts)를 함수와 파일로 본다.

import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { evalNodeBin } from "../../../../modules/testkit/inproc-bin.ts"
import { exitCodeOf, main as orch } from "../../bin/orch.ts"
import type { EntryStart } from "../../bin/orch.ts"
import type { RunOptions, RunResult, Runner } from "../../scripts/lib/proc.ts"
import { resetEntry } from "../fixtures/entry-reset.ts"
import { startScript, throughEntry } from "../helpers/entry-start.ts"
import { inProcess } from "../helpers/in-process.ts"
import { repoGit } from "../helpers/repo-git.ts"

const ENTRY = fileURLToPath(new URL("../../bin/orch.ts", import.meta.url))
const OWN_SCRIPTS = fileURLToPath(new URL("../../scripts", import.meta.url)).replace(/\/$/, "")

type Result = { code: number; stdout: string; stderr: string }
type Entry = { scope: string; installPath: string }
type Main = (argv: string[], start: EntryStart, hopTo: EntryStart) => Promise<number>

let tmp: string

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-entry-")))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// 가짜 스크립트의 꼴. 파일 이름마다 그 스크립트가 내던 줄을 정한다
//   echo   hello: 번들 이름과 받은 인자를 내고 HELLO_EXIT 로 끝난다
//   hop    wait-important, orch-loop: echo 에 받은 ORCH_ENTRY_HOP(hop=)을 덧붙인다
//   signal user-active, worker-ask, heavy-slot: 받은 인자와 짧은 출력 신호(out=)를 낸다
const FAKES: Record<string, "echo" | "hop" | "signal"> = {
  "hello.ts": "echo",
  "sleeper.ts": "echo",
  "wait/wait-important.ts": "hop",
  "loop/orch-loop.ts": "hop",
  "wait/user-active.ts": "signal",
  "worker/worker-ask.ts": "signal",
  "slot/heavy-slot.ts": "signal",
}

// 번들 하나. 진입점 사본을 넣고 core, lib 는 이 체크아웃의 폴더에 링크해 넘겨받은 진입점이 돌게 한다(lib: false 면 이 기능 이전 번들이다).
function bundle(name: string, opts: { base?: string; lib?: boolean } = {}): string {
  const root = join(opts.base ?? join(tmp, "cache"), name)
  const scripts = join(root, "skills", "orch", "scripts")
  mkdirSync(scripts, { recursive: true })
  // 명령 표의 스크립트는 묶음 폴더 아래에 둔다(지금 배치). hello, sleeper 는 표에 없는 이름이라 폴더 바로 아래다
  for (const file of Object.keys(FAKES)) {
    mkdirSync(dirname(join(scripts, file)), { recursive: true })
    writeFileSync(join(scripts, file), `// 가짜 ${FAKES[file]} 스크립트. fakeStart 가 대신 돈다\n`)
  }
  if (opts.lib !== false) {
    mkdirSync(join(root, "skills", "orch", "bin"), { recursive: true })
    copyFileSync(ENTRY, join(root, "skills", "orch", "bin", "orch.ts"))
    for (const dir of ["core", "lib"]) symlinkSync(join(OWN_SCRIPTS, dir), join(scripts, dir))
  }
  return root
}

function install(configDir: string, entries: Entry[]): void {
  mkdirSync(join(configDir, "plugins"), { recursive: true })
  const data = { version: 2, plugins: { "fos-skills@fos-skills": entries, "other@x": [{ scope: "user", installPath: "/no" }] } }
  writeFileSync(join(configDir, "plugins", "installed_plugins.json"), JSON.stringify(data))
}

function env(extra: Record<string, string>): Record<string, string | undefined> {
  // 새 꼴의 문맥 채우기가 진짜 orca 의 run-current 를 읽지 않게 없는 실행 파일을 준다
  const base: Record<string, string | undefined> = { ORCA: join(tmp, "no-orca"), ...extra, HOME: extra.HOME ?? join(tmp, "nohome") }
  for (const key of ["CLAUDE_CONFIG_DIR", "ORCH_SCRIPTS_DIR", "ORCH_CONTEXT", "ORCH_ENTRY_HOP", "ORCH_OUTPUT", "HELLO_EXIT"]) if (!(key in extra)) base[key] = undefined
  return base
}

// 없는 orca 는 실행 파일이 없을 때처럼 127 이다. git 은 위치만 답한다. 나머지는 거절로 spawned 에 남는다
const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult =>
  argv[0] === join(tmp, "no-orca") ? { code: 127, stdout: "", stderr: `spawn ${argv[0]} ENOENT\n`, timedOut: false } : repoGit(refuse)(argv, opts)

// 진입점이 고른 스크립트. 가짜면 그 스크립트가 낼 줄을 내고, 아니면 그 main 을 이 프로세스에서 부른다
const fakeStart: EntryStart = async (file, args, childEnv) => {
  const at = file.indexOf("/skills/orch/scripts/")
  const kind = at < 0 || !file.startsWith(tmp) ? undefined : FAKES[file.slice(at + "/skills/orch/scripts/".length)]
  if (!kind) return startScript(file, args, childEnv)
  const name = basename(file.slice(0, at))
  const line = kind === "signal" ? [args.join(" "), `out=${childEnv.ORCH_OUTPUT ?? ""}`] : kind === "hop" ? [name, args.join(" "), `hop=${childEnv.ORCH_ENTRY_HOP ?? ""}`] : [name, args.join(" ")]
  process.stdout.write(`${line.join(" ")}\n`)
  return kind === "signal" ? 0 : Number(childEnv.HELLO_EXIT ?? 0)
}

// 넘겨받을 진입점(번들의 사본)을 import 해 그 main 을 넘긴 환경으로 부른다
const hopInto: EntryStart = async (entry, args, childEnv) => {
  for (const key of Object.keys(process.env)) if (!(key in childEnv)) delete process.env[key]
  Object.assign(process.env, childEnv)
  resetEntry()
  const module = (await import(pathToFileURL(entry).href)) as { main: Main }
  return module.main(args, fakeStart, hopInto)
}

// 작업 폴더는 git 저장소 밖(임시 폴더)이다. 새 꼴이 이 체크아웃을 문맥 저장소로 읽지 않게 한다.
// entry 를 주면 그 진입점 사본의 main 을 부른다. before 는 main 앞에 작업 폴더에서 할 일이다(작업 폴더 지우기)
async function call(args: string[], extra: Record<string, string> = {}, entry = ENTRY, cwd = tmp, before?: () => void): Promise<Result> {
  const done = await inProcess(
    async () => {
      before?.()
      if (entry === ENTRY) return orch(args, fakeStart, hopInto)
      return ((await import(pathToFileURL(entry).href)) as { main: Main }).main(args, fakeStart, hopInto)
    },
    { env: env(extra), cwd, runner },
  )
  assert.deepEqual(done.spawned, [], "프로세스를 띄우려 했다")
  return { code: done.code, stdout: done.stdout, stderr: done.stderr }
}

describe("번들 고르기", () => {
  test("같은 진입점이 CLAUDE_CONFIG_DIR 마다 그 프로필의 설치본 스크립트를 부른다", async () => {
    const a = join(tmp, "profile-a")
    const b = join(tmp, "profile with space", "home")
    install(a, [{ scope: "user", installPath: bundle("bundle-a") }])
    install(b, [{ scope: "user", installPath: bundle("bundle-b") }])
    const first = await call(["hello", "x", "--y"], { CLAUDE_CONFIG_DIR: a })
    const second = await call(["hello", "x", "--y"], { CLAUDE_CONFIG_DIR: b })
    assert.equal(first.code, 0, first.stderr)
    assert.equal(first.stdout.trim(), "bundle-a x --y")
    assert.equal(second.code, 0, second.stderr)
    assert.equal(second.stdout.trim(), "bundle-b x --y")
  })

  test("설치 기록이 바뀌면 같은 진입점이 새 번들을 부른다", async () => {
    const config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("v1") }])
    assert.equal((await call(["hello"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "v1")
    install(config, [{ scope: "user", installPath: bundle("v2") }])
    assert.equal((await call(["hello"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "v2")
  })

  test("user scope 를 먼저 쓰고 같은 scope 안에서는 기록 순서를 지킨다", async () => {
    const config = join(tmp, "profile")
    install(config, [
      { scope: "project", installPath: bundle("project") },
      { scope: "user", installPath: bundle("user-1") },
      { scope: "user", installPath: bundle("user-2") },
    ])
    assert.equal((await call(["hello"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "user-1")
  })

  test("user 범위 설치본에 skills/orch/scripts 가 없으면 project 범위로 넘어가지 않고 3 이다", async () => {
    const config = join(tmp, "profile")
    install(config, [
      { scope: "user", installPath: join(tmp, "cache", "deleted") },
      { scope: "project", installPath: bundle("alive") },
    ])
    const r = await call(["hello"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 3)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, /user 범위 설치본 .*deleted 에 skills\/orch\/scripts 가 없다/)
    assert.match(r.stderr, /deleted\/skills\/orch\/bin\/orch\.ts/)
  })

  test("project 범위만 있으면 기록 순서로 스크립트가 있는 항목을 쓴다", async () => {
    const config = join(tmp, "profile")
    install(config, [
      { scope: "project", installPath: join(tmp, "cache", "deleted") },
      { scope: "project", installPath: bundle("alive") },
    ])
    const r = await call(["hello"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), "alive")
  })

  test("옛 번들의 진입점으로 불러도 현재 설치본의 진입점이 돌고 STALE-BUNDLE 이 없다", async () => {
    const config = join(tmp, "profile")
    const cacheDir = join(tmp, "plugins", "cache", "fos-skills", "fos-skills")
    install(config, [{ scope: "user", installPath: bundle("current", { base: cacheDir }) }])
    const old = bundle("old", { base: cacheDir })
    const r = await call(["hello", "x"], { CLAUDE_CONFIG_DIR: config }, join(old, "skills", "orch", "bin", "orch.ts"))
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), "current x")
    assert.doesNotMatch(r.stderr, /STALE-BUNDLE/)
  })

  test("저장소 checkout 의 진입점이 설치본으로 넘어가면 stderr 에 설치본 버전과 ORCH_SCRIPTS_DIR 를 알리고 동작은 그대로다", async () => {
    const config = join(tmp, "profile")
    const installed = bundle("installed")
    mkdirSync(join(installed, ".claude-plugin"), { recursive: true })
    writeFileSync(join(installed, ".claude-plugin", "plugin.json"), JSON.stringify({ version: "9.8.7" }))
    install(config, [{ scope: "user", installPath: installed }])
    const checkout = bundle("checkout")
    mkdirSync(join(checkout, ".git"))
    const entry = join(checkout, "skills", "orch", "bin", "orch.ts")
    const r = await call(["hello", "x"], { CLAUDE_CONFIG_DIR: config }, entry)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), "installed x")
    assert.match(r.stderr, /orch: 이 checkout 의 scripts 가 아니라 설치본 9\.8\.7 을 쓴다\. 이 checkout 을 쓰려면 ORCH_SCRIPTS_DIR=\S*checkout\/skills\/orch\/scripts$/m)
    assert.equal(r.stderr.split("\n").filter((line) => line.includes("설치본 9.8.7")).length, 1)
  })

  test("checkout 이 아닌 번들의 진입점이나 ORCH_SCRIPTS_DIR 를 준 호출은 설치본 안내를 내지 않는다", async () => {
    const config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("installed") }])
    const plain = await call(["hello"], { CLAUDE_CONFIG_DIR: config }, join(bundle("copy"), "skills", "orch", "bin", "orch.ts"))
    assert.doesNotMatch(plain.stderr, /이 checkout 의 scripts/)
    const checkout = bundle("checkout")
    mkdirSync(join(checkout, ".git"))
    const forced = await call(["hello"], { CLAUDE_CONFIG_DIR: config, ORCH_SCRIPTS_DIR: join(checkout, "skills", "orch", "scripts") }, join(checkout, "skills", "orch", "bin", "orch.ts"))
    assert.equal(forced.stdout.trim(), "checkout")
    assert.doesNotMatch(forced.stderr, /이 checkout 의 scripts/)
  })

  test("설치본이 이 기능 이전 번들이면 넘기지 않고 갱신을 안내하며 3 이다", async () => {
    const config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("before", { lib: false }) }])
    const r = await call(["hello"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 3)
    assert.match(r.stderr, /새 진입점이 없다.*claude plugin update fos-skills@fos-skills/)
  })

  test("CLAUDE_CONFIG_DIR 가 없으면 ~/.claude 를 쓴다", async () => {
    const home = join(tmp, "h")
    install(join(home, ".claude"), [{ scope: "user", installPath: bundle("home-bundle") }])
    const r = await call(["hello"], { HOME: home })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), "home-bundle")
  })

  test("설치 기록에 쓸 항목이 없으면 이 진입점이 든 번들을 쓰고 알린다", async () => {
    const r = await call(["--path"], { CLAUDE_CONFIG_DIR: join(tmp, "empty") })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), OWN_SCRIPTS)
    assert.match(r.stderr, /설치본을 찾지 못해 이 진입점이 든 번들을 쓴다/)
  })

  test("진입점 파일만 복사한 사본은 실행기 복사를 안내하고 3 이다", async () => {
    const config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("installed") }])
    const vendored = join(tmp, "repo", ".orch", "bin", "orch.ts")
    mkdirSync(dirname(vendored), { recursive: true })
    copyFileSync(ENTRY, vendored)
    const r = await call(["hello", "from-copy"], { CLAUDE_CONFIG_DIR: config }, vendored)
    assert.equal(r.code, 3)
    assert.match(r.stderr, /진입점만 복사해 쓰지 않는다.*bin\/orch/)
  })

  test("ORCH_SCRIPTS_DIR 가 설치 기록보다 앞선다", async () => {
    const config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("installed") }])
    const checkout = bundle("checkout")
    const r = await call(["hello"], { CLAUDE_CONFIG_DIR: config, ORCH_SCRIPTS_DIR: join(checkout, "skills", "orch", "scripts") })
    assert.equal(r.stdout.trim(), "checkout")
    assert.equal((await call(["hello"], { CLAUDE_CONFIG_DIR: config, ORCH_SCRIPTS_DIR: join(tmp, "nope") })).code, 3)
  })

  test("ORCH_SCRIPTS_DIR 의 체크아웃 진입점이 그 체크아웃의 명령 표로 푼다", async () => {
    const config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("installed") }])
    const checkout = bundle("checkout")
    const r = await call(["loop", "start", "--x"], { CLAUDE_CONFIG_DIR: config, ORCH_SCRIPTS_DIR: join(checkout, "skills", "orch", "scripts") })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), "checkout --start --x hop=")
  })
})

describe("실행", () => {
  let config: string
  beforeEach(() => {
    config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("b") }])
  })

  test("NAME 과 NAME.ts 둘 다 받는다", async () => {
    assert.equal((await call(["hello.ts", "z"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "b z")
  })

  test("스크립트의 종료 코드를 그대로 낸다", async () => {
    assert.equal((await call(["hello"], { CLAUDE_CONFIG_DIR: config, HELLO_EXIT: "7" })).code, 7)
  })

  test("자식이 신호로 끝나면 128 + 신호 번호다. 받은 SIGTERM 을 자식에게 전해 끝나면 143 이다", () => {
    assert.equal(exitCodeOf(7, null), 7)
    assert.equal(exitCodeOf(0, null), 0)
    assert.equal(exitCodeOf(null, "SIGTERM"), 143)
    assert.equal(exitCodeOf(null, "SIGKILL"), 137)
  })

  test("shebang 으로 직접 실행되는 파일이고, import 하면 main 을 스스로 부르지 않는다", async () => {
    assert.ok(statSync(ENTRY).mode & 0o111, "실행 권한이 없다")
    assert.equal(readFileSync(ENTRY, "utf8").split("\n")[0], "#!/usr/bin/env -S node --disable-warning=ExperimentalWarning")
    // 이 파일은 위에서 import 했다. 그때 사용법 줄을 내지 않았고, 여기서 다시 읽어도 아무것도 내지 않는다
    const done = await inProcess(async () => {
      await import(`${pathToFileURL(ENTRY).href}?import-only`)
      return 0
    })
    assert.deepEqual([done.code, done.stdout, done.stderr], [0, "", ""])
  })

  test("지워진 작업 폴더에서 시작해도 스크립트가 끝까지 돈다", async () => {
    const gone = join(tmp, "gone")
    mkdirSync(gone)
    const r = await call(["hello", "alive"], { CLAUDE_CONFIG_DIR: config, PWD: gone }, ENTRY, gone, () => rmdirSync(gone))
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), "b alive")
  })

  test("--path NAME 은 스크립트 파일 경로를 내고 실행하지 않는다", async () => {
    const r = await call(["--path", "hello"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), join(tmp, "cache", "b", "skills", "orch", "scripts", "hello.ts"))
  })

  test("--path 는 스크립트 폴더를 낸다", async () => {
    assert.equal((await call(["--path"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), join(tmp, "cache", "b", "skills", "orch", "scripts"))
  })
})

describe("사용법 오류", () => {
  let config: string
  beforeEach(() => {
    config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("b") }])
  })

  test("없는 이름은 쓸 수 있는 이름을 알리고 2 다", async () => {
    const r = await call(["nope"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 2)
    assert.match(r.stderr, /쓸 수 있는 이름: heavy-slot hello orch-loop sleeper user-active wait-important worker-ask$/m)
  })

  test("경로 구분자나 .. 이 든 이름은 거부한다", async () => {
    for (const name of ["../x", "a/b", "..", "-x.ts", ""]) {
      const r = await call([name], { CLAUDE_CONFIG_DIR: config })
      assert.equal(r.code, 2, `${name}: ${r.stderr}`)
    }
  })

  test("인자가 없으면 2, --help 는 0 이다", async () => {
    assert.equal((await call([], { CLAUDE_CONFIG_DIR: config })).code, 2)
    const help = await call(["--help"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(help.code, 0)
    assert.match(help.stdout, /^사용법: orch <묶음> <동작>/)
    assert.match(help.stdout, /orch loop start/)
  })

  test("모르는 옵션과 --path 의 이름 둘은 2 다", async () => {
    assert.equal((await call(["--nope"], { CLAUDE_CONFIG_DIR: config })).code, 2)
    assert.equal((await call(["--path", "a", "b"], { CLAUDE_CONFIG_DIR: config })).code, 2)
  })
})

describe("새 꼴과 옛 꼴", () => {
  let config: string
  beforeEach(() => {
    config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("b") }])
  })

  test("새 꼴이 명령 표의 스크립트를 앞 인자와 함께 부르고 스크립트 자식에 ORCH_ENTRY_HOP 을 넘기지 않는다", async () => {
    const r = await call(["loop", "status", "--repo", "/r"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), "b --status --repo /r hop=")
    assert.doesNotMatch(r.stderr, /새 꼴/)
  })

  test("옛 꼴은 같은 stdout 과 종료 코드를 내고 stderr 에 새 꼴을 한 줄 안내한다", async () => {
    const fresh = await call(["wait", "--ack", "d1", "--run", "R"], { CLAUDE_CONFIG_DIR: config, HELLO_EXIT: "5" })
    const old = await call(["wait-important", "--ack", "d1", "--run", "R"], { CLAUDE_CONFIG_DIR: config, HELLO_EXIT: "5" })
    assert.equal(fresh.code, 2)
    assert.equal(old.code, fresh.code)
    assert.equal(old.stdout, fresh.stdout)
    assert.match(old.stderr, /^RETIRED/m)
    const loop = await call(["orch-loop.ts", "--start"], { CLAUDE_CONFIG_DIR: config })
    assert.match(loop.stderr, /^orch: 새 꼴: orch loop start$/m)
  })

  test("새 꼴은 옛 모드 플래그를 사용법 오류로 거부한다", async () => {
    const r = await call(["loop", "--start"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 2)
    assert.equal(r.stdout, "")
    assert.equal((await call(["wait", "--ack-l", "d"], { CLAUDE_CONFIG_DIR: config })).code, 2)
  })

  test("dispatch 없는 wait ack-lost 는 일반 대기를 시작하지 않고 2 다", async () => {
    const r = await call(["wait", "ack-lost", "--run", "R"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 2)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, /RETIRED/)
    const fine = await call(["wait", "ack-lost", "d1", "--run", "R"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(fine.code, 2, fine.stderr)
    assert.equal(fine.stdout, "")
  })

  test("묶음의 --help 는 동작 목록을 낸다", async () => {
    const r = await call(["loop", "--help"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 0)
    assert.match(r.stdout, /orch loop start/)
    assert.match(r.stdout, /orch loop stalled/)
  })

  test("--path 는 옛 이름을 명령 표로 푼다", async () => {
    const r = await call(["--path", "wait-important"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), join(tmp, "cache", "b", "skills", "orch", "scripts", "wait", "wait-important.ts"))
  })

  test("새 꼴은 작업 폴더 저장소를 채워 넘기고, 짧은 출력에서는 그 문맥 줄을 내지 않는다", async () => {
    const repo = join(tmp, "repo")
    mkdirSync(join(repo, ".git"), { recursive: true })
    const fresh = await call(["loop", "status"], { CLAUDE_CONFIG_DIR: config }, ENTRY, repo)
    assert.equal(fresh.code, 0, fresh.stderr)
    assert.equal(fresh.stdout.trim(), `b --status --repo ${realpathSync(repo)} hop=`)
    assert.doesNotMatch(fresh.stderr, /문맥/)
    const full = await call(["loop", "status", "--full"], { CLAUDE_CONFIG_DIR: config }, ENTRY, repo)
    assert.equal(full.code, 0, full.stderr)
    assert.match(full.stdout, /--status --repo /)
    assert.match(full.stderr, /^orch: 문맥 repo=.*\(작업 폴더\)$/m)
    const old = await call(["orch-loop", "--status"], { CLAUDE_CONFIG_DIR: config }, ENTRY, repo)
    assert.equal(old.stdout.trim(), "b --status hop=")
    assert.doesNotMatch(old.stderr, /문맥/)
  })

  test("짧은 출력도 기본 위치처럼 짐작한 문맥이 있으면 출처 줄을 낸다", async () => {
    const repo = join(tmp, "repo-guessed")
    mkdirSync(join(repo, ".git"), { recursive: true })
    const started = await call(["loop", "start"], { CLAUDE_CONFIG_DIR: config }, ENTRY, repo)
    assert.equal(started.code, 0, started.stderr)
    assert.match(started.stderr, /orch: 문맥 repo=.*\(작업 폴더\).*specs-dir=.*\(기본 위치\)/)
  })

  test("아는 명령의 인자 오류는 그 사용법 줄만 내고, 모르는 동작은 묶음 사용법을 낸다", async () => {
    const missing = await call(["worker", "screen"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /사용법: orch worker screen <터미널>/)
    assert.doesNotMatch(missing.stderr, /orch worker launch/)
    const unknown = await call(["worker", "nope"], { CLAUDE_CONFIG_DIR: config })
    assert.equal(unknown.code, 2)
    assert.match(unknown.stderr, /모르는 동작이다: nope/)
    assert.match(unknown.stderr, /orch worker launch/)
  })

  test("지워진 작업 폴더에서 부른 새 꼴도 PWD 의 남은 윗 폴더로 문맥을 읽고 돈다", async () => {
    const gone = join(tmp, "repo", "wt")
    mkdirSync(join(tmp, "repo", ".git"), { recursive: true })
    mkdirSync(gone)
    const r = await call(["loop", "status"], { CLAUDE_CONFIG_DIR: config, PWD: gone }, ENTRY, gone, () => rmdirSync(gone))
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), `b --status --repo ${realpathSync(join(tmp, "repo"))} hop=`)
  })

  test("줄여 쓴 문맥 인자는 사용법 오류다", async () => {
    assert.equal((await call(["loop", "start", "--re", "x"], { CLAUDE_CONFIG_DIR: config })).code, 2)
  })
})

test("git 저장소 밖에서 부르면 진입점은 repo 를 채우지 않고 스크립트가 --repo 를 요구한다", async () => {
  const r = await call(["loop", "status"], { ORCH_SCRIPTS_DIR: OWN_SCRIPTS })
  assert.equal(r.code, 2)
  assert.match(r.stderr, /--repo/)
  assert.doesNotMatch(r.stderr, /문맥 repo=/)
})

test("읽는 쪽이 stdout 파이프를 닫아 EPIPE 가 나면 오류 스택 없이 0으로 끝나고, 다른 쓰기 오류는 그대로 던진다", async () => {
  // 진입점은 스크립트 자식에 lib/stdout-pipe.ts 를 --import 로 넣는다. 그 처리가 stdout 에 단 오류 처리기를 찾아 직접 부른다.
  // 진짜 stdout 에 오류를 보내면 테스트 실행기의 보고가 끊기므로 stream 은 건드리지 않는다
  await import("../../scripts/lib/stdout-pipe.ts")
  const handler = process.stdout.listeners("error").find((listener) => String(listener).includes("EPIPE")) as ((error: Error) => void) | undefined
  assert.ok(handler, "stdout-pipe.ts 의 오류 처리기를 찾지 못했다")
  const epipe = await inProcess(() => {
    handler(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
    return 1
  })
  assert.deepEqual([epipe.code, epipe.stderr], [0, ""])
  assert.throws(() => handler(Object.assign(new Error("write EIO"), { code: "EIO" })), /EIO/)
})

describe("repo-script.md 의 실행기 경로 한 줄", () => {
  const REPO_SCRIPT = fileURLToPath(new URL("../../templates/repo-script.md", import.meta.url))
  const LAUNCHER = fileURLToPath(new URL("../../../../bin/orch", import.meta.url))

  // 저장소 스크립트가 붙여 쓰는 줄. `ORCH=$(node -e '<코드>') && "$ORCH" <명령>` 꼴이라 앞의 대입에서 코드만 떼어 평가한다.
  // 셸과 node 를 띄우지 않는다. os.homedir() 가 읽는 HOME 은 이 프로세스의 환경이라 inProcess 로도 바꾼다
  async function resolved(config: string): Promise<Result> {
    const m = readFileSync(REPO_SCRIPT, "utf8").match(/ORCH=\$\(node -e '(.*?)'\) && "\$ORCH"/)
    assert.ok(m, "repo-script.md 에서 실행기를 푸는 줄을 찾지 못했다")
    const file = join(tmp, "overlay-line.cjs")
    writeFileSync(file, `#!/usr/bin/env node\n${m[1]}\n`)
    let result: Result = { code: 0, stdout: "", stderr: "" }
    await inProcess(
      () => {
        result = evalNodeBin([file], { env: env({ CLAUDE_CONFIG_DIR: config }), cwd: tmp })
        return 0
      },
      { env: env({ CLAUDE_CONFIG_DIR: config }), cwd: tmp },
    )
    return result
  }

  test("설정 폴더마다 그 설치본의 실행기 경로를 내고, user 설치본에 스크립트가 없으면 3 이다", async () => {
    const a = join(tmp, "profile-a")
    const b = join(tmp, "profile with space", "home")
    const ua = bundle("u-a")
    const ub = bundle("u-b")
    // 한 줄 풀이는 실행기(bin/orch)가 있는 번들만 고른다
    for (const root of [ua, ub]) {
      mkdirSync(join(root, "bin"), { recursive: true })
      copyFileSync(LAUNCHER, join(root, "bin", "orch"))
    }
    install(a, [
      { scope: "project", installPath: bundle("p-old") },
      { scope: "user", installPath: ua },
    ])
    install(b, [{ scope: "user", installPath: ub }])
    assert.equal((await resolved(a)).stdout.trim(), join(ua, "bin", "orch"))
    assert.equal((await resolved(b)).stdout.trim(), join(ub, "bin", "orch"))
    const c = join(tmp, "profile-c")
    install(c, [
      { scope: "user", installPath: join(tmp, "gone") },
      { scope: "project", installPath: ua },
    ])
    assert.equal((await resolved(c)).code, 3)
  })

  test("풀린 실행기가 설치본의 진입점으로 스크립트를 부른다", async () => {
    const config = join(tmp, "profile")
    const root = bundle("real")
    mkdirSync(join(root, "bin"), { recursive: true })
    copyFileSync(LAUNCHER, join(root, "bin", "orch"))
    install(config, [{ scope: "user", installPath: root }])
    const launcher = (await resolved(config)).stdout.trim()
    // 실행기는 고른 진입점에 인자를 그대로 넘긴다(tests/cli/orch-launcher.spec.ts). 그 진입점을 이 프로세스에서 부른다
    const { resolveEntry } = createRequire(import.meta.url)(launcher) as { resolveEntry: () => { entry?: string } }
    let entry: string | undefined
    await inProcess(
      () => {
        entry = resolveEntry().entry
        return 0
      },
      { env: env({ CLAUDE_CONFIG_DIR: config }), cwd: tmp },
    )
    assert.equal(entry, join(root, "skills", "orch", "bin", "orch.ts"))
    const r = await call(["hello", "via-snippet"], { CLAUDE_CONFIG_DIR: config }, entry)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), "real via-snippet")
  })
})

describe("짧은 출력 신호", () => {
  let config: string
  beforeEach(() => {
    config = join(tmp, "profile")
    install(config, [{ scope: "user", installPath: bundle("b") }])
  })

  test("새 꼴과 옛 꼴 모두 ORCH_OUTPUT=short 를 넘기고 --full 이면 떼고 full 을 넘긴다", async () => {
    assert.equal((await call(["worker", "ask", "--terminal", "t"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "--terminal t out=short")
    assert.equal((await call(["worker-ask", "--terminal", "t"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "--terminal t out=short")
    assert.equal((await call(["worker", "ask", "--full", "--terminal", "t"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "--terminal t out=full")
    assert.equal((await call(["worker-ask.ts", "--terminal", "t", "--full"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "--terminal t out=full")
  })

  test("첫 -- 뒤의 --full 은 떼지 않는다", async () => {
    assert.equal((await call(["worker", "ask", "--", "--full"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "-- --full out=short")
  })

  test("감싼 명령에는 신호를 넘기지 않고 --full 도 떼지 않는다", async () => {
    assert.equal((await call(["slot", "heavy", "--full", "--", "x"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "--full -- x out=")
    assert.equal((await call(["heavy-slot", "--full", "--", "x"], { CLAUDE_CONFIG_DIR: config })).stdout.trim(), "--full -- x out=")
  })

  test("부모 환경의 ORCH_OUTPUT 은 --full 호출과 감싼 명령으로 새지 않는다", async () => {
    const extra = { CLAUDE_CONFIG_DIR: config, ORCH_OUTPUT: "short" }
    assert.equal((await call(["worker", "ask", "--full"], extra)).stdout.trim(), "out=full")
    assert.equal((await call(["slot", "heavy", "--", "x"], extra)).stdout.trim(), "-- x out=")
  })

  test("--path 와 --help 는 신호와 상관없이 지금처럼 돈다", async () => {
    assert.match((await call(["--path", "user-active"], { CLAUDE_CONFIG_DIR: config })).stdout, /user-active\.ts$/m)
    assert.match((await call(["--help"], { CLAUDE_CONFIG_DIR: config })).stdout, /--full/)
  })
})

describe("하위 명령의 실행 경로", () => {
  // 이 체크아웃의 진입점이 하위 명령을 어느 스크립트와 인자로 푸는지 본다. 스크립트는 띄우지 않는다
  const started = (r: { started: { script: string; args: string[] }[] }) => r.started.map((s) => [s.script, s.args])

  test("진입점은 orch loop start 와 loop status 를 orch-loop.ts 의 모드 플래그로 넘긴다", async () => {
    const start = await throughEntry((go) => orch(["loop", "start", "--repo", tmp, "--specs-dir", tmp], go), tmp)
    assert.equal(start.code, 0, start.stderr)
    assert.deepEqual(started(start), [["loop/orch-loop.ts", ["--start", "--repo", tmp, "--specs-dir", tmp]]])
    const status = await throughEntry((go) => orch(["loop", "status", "--repo", tmp], go), tmp)
    assert.equal(status.code, 0, status.stderr)
    assert.deepEqual(started(status), [["loop/orch-loop.ts", ["--status", "--repo", tmp]]])
  })

  test("진입점은 orch status 를 orch-status.ts 에 넘긴다", async () => {
    const r = await throughEntry((go) => orch(["status", "--repo", tmp], go), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(started(r), [["status/orch-status.ts", ["--repo", tmp]]])
  })

  test("진입점은 orch worker screen 을 nudge-worker.ts 의 상태 보기로 넘긴다", async () => {
    const r = await throughEntry((go) => orch(["worker", "screen", "term_w"], go), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(started(r), [["worker/nudge-worker.ts", ["--state", "--terminal", "term_w"]]])
  })

  test("진입점은 감싼 명령 orch slot heavy 를 heavy-slot.ts 에 인자 그대로, 짧은 출력 신호 없이 넘긴다", async () => {
    const r = await throughEntry((go) => orch(["slot", "heavy", "--full", "--", "x"], go), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(started(r), [["slot/heavy-slot.ts", ["--full", "--", "x"]]])
    assert.equal(r.started[0].env.ORCH_OUTPUT, undefined)
  })
})
