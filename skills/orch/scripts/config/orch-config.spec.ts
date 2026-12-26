// 진입점(bin/orch.ts)의 main 을 함수로 불러 orch config 의 공개 명령 계약을 임시 설정 파일로 본다. 프로세스를 띄우지 않는다.
// 진입점이 고른 config/orch-config.ts 의 main 을 이 프로세스에서 부른다(entry-start.ts 의 startScript). 진입점이 띄우는 참고 파일 생성기도 이 프로세스에서 부른다.
// 저장소 위치를 묻는 git 은 repo-git.ts 가 답한다(`.git` 이 없는 폴더는 git 밖). 루프 확인의 ps 는 실행기가 표로 답한다.
// 운영체제가 맡는 동작은 판단 함수로 본다.
//   동시 set: 두 프로세스의 경쟁 대신, 잠금을 기다리는 사이 다른 쓰기가 끝난 뒤 updateConfig 가 잠금 안에서 파일을 다시 읽어 두 값을 남기는지 본다.
//   잠금 실패: 5초 대기 대신 대기 0 의 updateConfig 로 잠금 거절과 파일 보존을 본다.
//   의존 누락: 설치본을 복사해 zod 없이 띄우는 대신, 검사표 읽기 실패를 loadSchema 에 넣어 설치 안내를 보고, loop status 가 zod 를 정적으로 읽지 않는지 import 를 따라가 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { main as orch } from "../../bin/orch.ts"
import { startScript, throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { withInprocReference } from "../../tests/helpers/reference-inproc.ts"
import { memoryLock } from "../../tests/helpers/heavy-slot-world.ts"
import { linkedWorktree, repoGit } from "../../tests/helpers/repo-git.ts"
import { PUBLIC_REPO } from "../../tests/helpers/cloud-world.ts"
import { memoryOf } from "../../tests/fixtures/github-spec.ts"
import { withProbe } from "../lib/distribution/multi-mac-policy.ts"
import { withLocker } from "../lib/flock.ts"
import { withGitHub } from "../lib/github/port.ts"
import { ConfigError, updateConfig } from "../lib/config.ts"
import { RETRY_MS } from "../lib/config-reference-stamp.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { loadSchema } from "./orch-config.ts"

const SCRIPTS = fileURLToPath(new URL("..", import.meta.url))
let dir: string, repo: string, file: string, env: Record<string, string | undefined>
// ps -o command= -p <pid> 의 답. 루프 생존 확인이 pid 의 명령줄을 묻는다
let psCommand: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "orch-config-")))
  repo = join(dir, "repo")
  mkdirSync(repo)
  file = join(repo, ".orch/config.json")
  psCommand = "node --test orch-config.spec.ts"
  env = {
    ORCH_SCRIPTS_DIR: SCRIPTS,
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
    ORCA: join(dir, "no-orca"),
    ORCH_DIR: undefined,
    ORCH_CONTEXT: undefined,
    ORCH_ENTRY_HOP: undefined,
    ORCH_OUTPUT: undefined,
    GH_HOST: undefined,
  }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

// 참고 파일 생성기가 묻는 ls-files 는 추적하지 않는다(1)로 답한다. 아무것도 커밋하지 않은 저장소와 같다
const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
  if (argv[0] === "ps") return { code: 0, stdout: `${psCommand}\n`, stderr: "", timedOut: false }
  if (argv[0] === "git" && argv.includes("ls-files")) return { code: 1, stdout: "", stderr: "", timedOut: false }
  return repoGit(refuse)(argv, opts)
}

async function run(args: string[], extra: Record<string, string> = {}, cwd = repo) {
  const result = await withInprocReference(() => inProcess(() => orch(["config", ...args], startScript), { cwd, env: { ...env, ...extra }, runner }))
  assert.deepEqual(result.spawned, [], "자식 프로세스를 띄우지 않는다")
  return { status: result.code, stdout: result.stdout, stderr: result.stderr }
}

// 제품 함수를 바로 부를 때도 저장소 위치를 묻는 git 은 같은 실행기가 답한다. 던진 오류는 종료 코드 1 과 stderr 로 돌아온다
async function direct(action: () => void) {
  const result = await inProcess(() => (action(), 0), { cwd: repo, env, runner })
  assert.deepEqual(result.spawned, [], "자식 프로세스를 띄우지 않는다")
  return result
}

function put(value: unknown) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value))
}

function get() {
  return JSON.parse(readFileSync(file, "utf8"))
}

async function ok(args: string[], extra: Record<string, string> = {}, cwd = repo) {
  const result = await run(args, extra, cwd)
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`)
  return result
}

async function refused(args: string[], reason: RegExp, status = 1) {
  const before = existsSync(file) ? readFileSync(file, "utf8") : undefined
  const result = await run(args)
  assert.equal(result.status, status, `${args.join(" ")}\n${result.stderr}`)
  assert.match(result.stderr, reason)
  assert.equal(existsSync(file) ? readFileSync(file, "utf8") : undefined, before)
  return result
}

test("worker 는 조회 도구 이름 목록을 그대로 확인할 수 있다", async () => {
  put({})
  assert.match((await run(["get", "worker.readonly_tools"])).stderr, /설정 파일에 없다/)
  await ok(["set", "worker.readonly_tools", '["service-inspect","logs-read"]', "--json"])
  assert.deepEqual(JSON.parse((await ok(["get", "worker.readonly_tools"])).stdout), ["service-inspect", "logs-read"])
  await refused(["set", "worker.readonly_tools", '["ssh host"]', "--json"], /worker\.readonly_tools/)
})

test("옛 키 worker.prefer_provider 가 남은 설정도 읽히고 unset 으로 지울 수 있다", async () => {
  put({ worker: { prefer_provider: "codex" } })
  assert.equal(JSON.parse((await ok(["get", "worker.prefer_provider"])).stdout), "codex")
  await ok(["unset", "worker.prefer_provider"])
  assert.deepEqual(get(), {})
})

test("heavy.slots 는 양의 안전한 정수만 저장한다", async () => {
  await ok(["set", "heavy.slots", "2", "--json"])
  assert.deepEqual(get(), { heavy: { slots: 2 } })
  for (const value of ["0", "-1", "1.5", '"2"', "null", "9007199254740992"]) {
    await refused(["set", "heavy.slots", value, "--json"], /heavy\.slots/)
  }
})

test("도움말과 사용법 오류, 옵션과 겹치는 경로", async () => {
  assert.match((await ok(["--help"])).stdout, /show.*\n.*get.*\n.*set.*\n.*unset/s)
  for (const args of [
    ["get"],
    ["set", "pipeline.tick_sec"],
    ["unset"],
    ["show", "queue", "finish"],
    ["get", "queue"],
    ["set", "queue", "{}"],
    ["set", "queue.required", "[]", "--typo"],
    ["get", "queue.required", "--json"],
    ["get", ".queue.required"],
    ["unset", "queue", "queue.method"],
    ["set", "queue.method", "merge", "queue.method", "squash"],
  ])
    await refused(args, /사용법/, 2)
  const literal = await refused(["set", "routing.review_author", "--literal"], /사용법/, 2)
  assert.match(literal.stderr, /-- 로 시작하는 값은 -- 뒤에 둔다/)
  assert.match(literal.stderr, /--json 은 -- 앞에 둔다/)
})

test("show 는 읽기만 하고 잘못된 파일도 문제와 함께 보여 준다", async () => {
  assert.equal((await ok(["show"])).stdout, "{}\n")
  assert.equal(existsSync(file), false)
  assert.equal((await ok(["show", "pipeline"])).stdout, "{}\n")
  await refused(["show", "queu"], /모르는 절.*finish.*queue/)
  put({ queue: { method: "squash", typo: 1, before: "echo old" }, pipeline: { tick_sec: -1 }, queu: {} })
  const text = readFileSync(file, "utf8")
  const show = await ok(["show", "queue"])
  assert.deepEqual(JSON.parse(show.stdout), get().queue)
  for (const key of ["queue.typo", "queue.before", "pipeline.tick_sec", "queu"]) assert.ok(show.stderr.includes(key))
  assert.equal(readFileSync(file, "utf8"), text)
  writeFileSync(file, "{")
  await refused(["show"], /읽지 못했다/)
  put(null)
  assert.equal((await ok(["show"])).stdout, "null\n")
  put({ pipeline: null })
  assert.equal((await ok(["show", "pipeline"])).stdout, "null\n")
})

test("get 은 있는 값만 JSON 한 줄로 내고 모르는 이름과 부재를 구분한다", async () => {
  await refused(["get", "pipeline.tick_sec"], /설정 파일에 없다/)
  await refused(["get", "pipeline.tick_secs"], /모르는 키/)
  await refused(["get", "queue.auto_review.prass"], /모르는 키/)
  await ok(["set", "routing.review_author", "bot"])
  assert.equal((await ok(["get", "routing.review_author"])).stdout, '"bot"\n')
  put({ routing: { review_author: "bot" }, queu: {} })
  assert.match((await ok(["get", "routing.review_author"])).stderr, /queu/)
})

test("set 은 문자와 JSON 을 구분하고 배치 변경과 이전 값을 낸다", async () => {
  assert.match((await ok(["set", "routing.review_author", "bot"])).stdout, /CONFIG-SET routing.review_author "bot" \(이전: 없음\)/)
  assert.match((await ok(["set", "routing.review_author", "-bot"])).stdout, /이전: "bot"/)
  await refused(["set", "pipeline.tick_sec", "60"], /--json/)
  await refused(["set", "pipeline.tick_sec", "-1", "--json"], /pipeline.tick_sec/)
  await refused(["set", "queue.required", "[broken", "--json"], /JSON/)
  await ok(["set", "pipeline.tick_sec", "60", "queue.required", '["Tests"]', "--json"])
  assert.deepEqual(get().queue.required, ["Tests"])
  assert.equal(get().pipeline.tick_sec, 60)
  await ok(["set", "hooks.timeouts.after-queue", "30", "--json"])
  assert.equal(get().hooks.timeouts["after-queue"], 30)
  await ok(["set", "finish.deploy_workflow", "deploy.yml", "finish.deploy_branch", "main"])
  assert.equal(get().finish.deploy_branch, "main")
  assert.equal((await ok(["set", "routing.review_author", "--", "--literal"])).status, 0)
  assert.equal(get().routing.review_author, "--literal")
  await ok(["set", "--json", "routing.review_author", "--", '"--json-literal"'])
  assert.equal(get().routing.review_author, "--json-literal")
  assert.ok(readFileSync(file, "utf8").endsWith("\n"))
  assert.deepEqual(Object.keys(get()), ["routing", "pipeline", "queue", "hooks", "finish"])
})

test("피드백 판정 담당을 설정하고 지울 수 있으며 잘못된 이름은 거절한다", async () => {
  const key = "feedback.reviewer"
  await ok(["set", key, "bot:feedback-bot"])
  await refused(["set", key, "bad reviewer"], /feedback\.reviewer/)
  assert.equal((await ok(["get", key])).stdout, '"bot:feedback-bot"\n')
  await ok(["unset", key])
  await refused(["get", key], /설정 파일에 없다/)
})

test("새 오류와 같은 문구의 오류는 거절하고 기존의 다른 오류는 경고한다", async () => {
  put({ pipeline: { tick_sec: -1, digest_sec: -1 }, queue: { typo: 1 }, queu: {} })
  await refused(["set", "pipeline.tick_sec", "-2", "--json"], /pipeline.tick_sec/)
  const result = await ok(["set", "pipeline.tick_sec", "60", "--json"])
  for (const text of ["pipeline.digest_sec", "queue.typo", "queu"]) assert.ok(result.stderr.includes(text))
  await refused(["set", "hooks.timeouts.foo", "30", "--json"], /모르는 키/)
  await refused(["set", "pipeline.tick_sec", "90", "pipeline.digest_sec", "-3", "--json"], /digest_sec/)
  assert.equal(get().pipeline.tick_sec, 60)
  put({ contracts: { merge_command: "merge", paths: ["docs/**"] } })
  await refused(["unset", "contracts.paths"], /둘 다/)
  await ok(["unset", "contracts.merge_command", "contracts.paths"])
  assert.deepEqual(get(), {})
  put({ queue: { typo: 1 }, finish: { deploy_workflow: "one" } })
  await refused(["set", "finish.deploy_workflow", "two"], /둘 다/)
  await ok(["set", "pipeline.tick_sec", "60", "--json"])
  put({ queue: { typo: 1 } })
  await refused(["set", "queue.up_to_date_when", "overlap"], /require_up_to_date/)
  await ok(["unset", "queue.typo"])
  assert.deepEqual(get(), {})
})

test("unset 은 모르는 키도 지우고 빈 객체 정리와 없는 경로 반복을 지원한다", async () => {
  put({ hooks: { timeouts: { "after-queue": 30 } }, queu: { typo: 1 } })
  await ok(["unset", "hooks.timeouts.after-queue"])
  assert.deepEqual(get(), { queu: { typo: 1 } })
  assert.match((await ok(["unset", "queu"])).stdout, /CONFIG-UNSET queu \(이전: \{"typo":1\}\)/)
  const before = statSync(file).mtimeMs
  assert.match((await ok(["unset", "queu"])).stdout, /이전: 없음/)
  assert.equal(statSync(file).mtimeMs, before)
  rmSync(file)
  await ok(["unset", "queu"])
  assert.equal(existsSync(file), false)
})

test("옛 칸을 포함한 삭제와 변경은 막고 조회는 허용한다", async () => {
  put({ queue: { before: "echo old" } })
  for (const args of [
    ["unset", "queue"],
    ["unset", "queue.before"],
    ["set", "queue.before", "echo new"],
  ])
    await refused(args, /doctor migrate-hooks/)
  assert.equal((await ok(["get", "queue.before"])).stdout, '"echo old"\n')
  await ok(["set", "routing.review_author", "bot"])
  assert.equal(get().queue.before, "echo old")
})

test("자유 이름의 객체를 편집해도 프로토타입을 읽거나 바꾸지 않는다", async () => {
  await ok(["set", "migrations.dirs.__proto__", "migrations"])
  assert.deepEqual(Object.keys(get().migrations.dirs), ["__proto__"])
  assert.equal((await ok(["get", "migrations.dirs.__proto__"])).stdout, '"migrations"\n')
  await ok(["unset", "migrations.dirs.__proto__"])
  assert.deepEqual(get(), {})
  await refused(["set", "queue.__proto__", "{}", "--json"], /모르는 키/)
  put({ queue: { required: ["Tests"] } })
  await refused(["set", "queue.required.0", "Other"], /객체|모르는 키/)
})

test("worktree 와 --repo 는 주 checkout 을 쓰고 ORCH_DIR 도 따른다", async () => {
  // 주 checkout 은 `.git` 폴더, 워크트리는 그 .git/worktrees 를 가리키는 `.git` 파일이다(repo-git.ts 의 linkedWorktree)
  mkdirSync(join(repo, ".git"))
  const worktree = join(dir, "worktree")
  linkedWorktree(repo, worktree)
  await ok(["set", "routing.review_author", "bot"], {}, worktree)
  assert.equal(get().routing.review_author, "bot")
  assert.equal(existsSync(join(worktree, ".orch/config.json")), false)
  const elsewhere = join(dir, "elsewhere")
  mkdirSync(elsewhere)
  await ok(["set", "routing.review_author", "other", "--repo", worktree], {}, elsewhere)
  assert.equal(get().routing.review_author, "other")
  const orchDir = join(dir, "custom")
  await ok(["set", "routing.review_author", "custom"], { ORCH_DIR: orchDir })
  assert.equal(JSON.parse(readFileSync(join(orchDir, "config.json"), "utf8")).routing.review_author, "custom")
})

test("--repo 가 없는 폴더나 owner/name 이면 사용법 오류로 멈추고 새 폴더에 설정을 만들지 않는다", async () => {
  mkdirSync(join(repo, ".git"))
  const missing = join(dir, "missing")
  for (const [given, reason] of [
    ["octo/app", /octo\/app 는 GitHub 의 owner\/name 모양이다/],
    [missing, /--repo 가 디렉터리가 아니다/],
  ] as const)
    for (const args of [["set", "queue.method", "squash"], ["unset", "queue.method"], ["get", "queue.method"], ["show"]]) await refused([...args, "--repo", given], reason, 2)
  assert.deepEqual([existsSync(join(repo, "octo")), existsSync(missing)], [false, false])
})

test("이슈를 켠 뒤 기존 항목 목록을 남기지 못하면 저장한 값은 두고 경고하며 재시작 안내까지 낸다", async () => {
  mkdirSync(join(repo, ".git"))
  put({})
  writeFileSync(join(repo, ".orch/board.json"), "{ broken")
  const done = await withLocker(memoryLock().lock, () => ok(["set", "issues.enabled", "true", "--json"]))
  assert.match(done.stdout, /CONFIG-SET issues\.enabled true/)
  assert.match(done.stderr, /기존 기능 항목을 남기지 못했다/)
  assert.deepEqual(get(), { issues: { enabled: true } })
})

test("이슈를 다시 켤 때 보드를 읽지 못하면 예전에 켰을 때의 기존 항목 목록을 남기지 않는다", async () => {
  mkdirSync(join(repo, ".git"))
  put({})
  const board = join(repo, ".orch/board.json")
  const enable = () => withLocker(memoryLock().lock, () => ok(["set", "issues.enabled", "true", "--json"]))
  const baseline = () => JSON.parse(readFileSync(join(repo, ".orch/state/issues.json"), "utf8")).baseline
  writeFileSync(board, '{"items":[]}')
  await enable()
  assert.equal(Object.keys(baseline()).length, 1)
  // 손으로 껐다. 옛 목록이 남으면 그 뒤에 생긴 기능 항목의 이슈를 한꺼번에 만든다
  put({})
  writeFileSync(board, "{ broken")
  await enable()
  assert.deepEqual(baseline(), {})
})

test("동시 set 은 두 값을 모두 남긴다", async () => {
  // 다른 set 이 잠금을 쥔 동안 기다리다, 그 set 이 값을 쓰고 잠금을 놓으면 잠금 안에서 파일을 다시 읽어 그 값 위에 쓴다
  await ok(["set", "routing.review_author", "bot"])
  writeFileSync(`${file}.lock`, "other")
  let waits = 0
  await direct(() =>
    updateConfig(repo, (raw) => ({ ...(raw as object), pipeline: { tick_sec: 60 } }), {
      pause: () => {
        waits++
        writeFileSync(file, JSON.stringify({ ...get(), queue: { method: "merge" } }))
        rmSync(`${file}.lock`)
      },
    }),
  )
  assert.equal(waits, 1, "잠금이 풀릴 때까지 기다렸다")
  assert.deepEqual(get(), { routing: { review_author: "bot" }, queue: { method: "merge" }, pipeline: { tick_sec: 60 } })
  await ok(["set", "finish.run", "run_x"])
  assert.deepEqual(get(), { routing: { review_author: "bot" }, queue: { method: "merge" }, pipeline: { tick_sec: 60 }, finish: { run: "run_x" } })
})

test("잠금 실패와 깨진 JSON 의 set/unset 은 파일 바이트를 보존한다", async () => {
  put({ routing: { review_author: "bot" } })
  // 다른 쓰기가 잠금을 놓지 않으면 기다리다 거절한다. 기다림(기본 5초)은 0 으로 줄여 판단만 본다
  writeFileSync(`${file}.lock`, "other")
  const before = readFileSync(file, "utf8")
  const locked = await direct(() => updateConfig(repo, () => ({ routing: { review_author: "new" } }), { waitMs: 0 }))
  assert.equal(locked.code, 1)
  assert.match(locked.stderr, /잠금/)
  assert.equal(readFileSync(file, "utf8"), before)
  rmSync(`${file}.lock`)
  writeFileSync(file, "{ broken")
  await refused(["set", "routing.review_author", "new"], /읽지 못했다/)
  await refused(["unset", "routing"], /읽지 못했다/)
})

test("살아 있는 루프와 오래된 생존 기록에서만 재시작을 알린다", async () => {
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  const loop = join(repo, ".orch/state/loop.json")
  const state = { pid: process.pid, alive_at: new Date().toISOString(), tick_sec: 30, started_at: new Date().toISOString(), run: "run_test" }
  writeFileSync(loop, JSON.stringify(state))
  assert.match((await ok(["set", "pipeline.tick_sec", "60", "--json"])).stderr, /루프를 다시 띄워야/)
  assert.doesNotMatch((await ok(["set", "pipeline.tick_sec", "60", "--json"])).stderr, /루프를 다시/)
  assert.match((await ok(["set", "finish.run", "run_test"])).stderr, /--run 없이/)
  assert.match((await ok(["set", "finish.specs_dir", "specs"])).stderr, /--run 없이/)
  // board.task 는 루프를 어떻게 띄웠든 다시 띄워야 한다
  const task = (await ok(["set", "board.task", '{"adapter":"url-template","url":"https://example.com/{number}"}', "--json"])).stderr
  assert.match(task, /board\.task: 루프를 다시 띄워야/)
  assert.doesNotMatch(task, /--run 없이/)
  assert.doesNotMatch((await ok(["set", "pipeline.digest_sec", "60", "--json"])).stderr, /다시 띄워야/)
  writeFileSync(loop, JSON.stringify({ ...state, alive_at: "2000-01-01T00:00:00Z" }))
  psCommand = "node orch-loop.ts"
  assert.match((await ok(["set", "pipeline.tick_sec", "70", "--json"])).stderr, /루프를 다시 띄워야/)
  rmSync(loop)
  assert.doesNotMatch((await ok(["set", "pipeline.tick_sec", "90", "--json"])).stderr, /다시 띄워야/)
})

test("검사표 의존 누락은 설치 안내로 거절한다", async () => {
  await assert.rejects(
    loadSchema(() => Promise.reject(new Error("Cannot find package 'zod'"))),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, /의존을 읽지 못했다.*npm ci.*zod/)
      return true
    },
  )
  // 진입점은 loop status 를 루프 스크립트로 풀고, 그 스크립트는 zod 를 정적으로 읽지 않아 의존이 없어도 돈다
  const entry = await throughEntry((start) => orch(["loop", "status", "--repo", repo], start), repo)
  assert.equal(entry.started.length, 1, entry.stderr)
  assert.equal(entry.started[0].script, "loop/orch-loop.ts")
  assert.ok(entry.started[0].args.includes("--status"))
  const readers = staticImports(join(SCRIPTS, entry.started[0].script)).filter(({ names }) => names.includes("zod"))
  assert.deepEqual(readers, [])
})

// file 에서 시작해 정적 import 와 re-export 를 따라간 모듈마다 읽는 패키지 이름. import type 과 import() 는 따라가지 않는다
function staticImports(start: string): { file: string; names: string[] }[] {
  const seen = new Map<string, string[]>()
  const stack = [start]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (seen.has(current)) continue
    const names: string[] = []
    seen.set(current, names)
    const text = readFileSync(current, "utf8")
    for (const match of text.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
      const spec = match[1]
      if (spec.startsWith(".")) stack.push(resolve(dirname(current), spec))
      else if (!spec.startsWith("node:")) names.push(spec)
    }
  }
  return [...seen].map(([file, names]) => ({ file, names }))
}

test("board.task 는 짝 키를 함께 받고 모르는 어댑터를 저장하지 않는다", async () => {
  assert.match((await ok(["set", "board.task.adapter", "dooray", "board.task.web_url", "https://x.dooray.com", "board.task.project", "P"])).stdout, /CONFIG-SET/)
  await refused(["set", "board.task.adapter", "jira"], /board.task/)
})

test("키 하나를 고르면 그 키의 타입과 조건까지 보이고 모르는 키는 거절하며 볼 명령을 알린다", async () => {
  const one = await run(["show", "--all", "queue.required_rules"])
  assert.equal(one.status, 0, one.stderr)
  assert.equal(one.stdout.trim().split("\n").length, 3)
  assert.match(one.stdout, /queue\.required_rules.*when/)
  const unknown = await run(["show", "--all", "queue.nope"])
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /다음: `orch config show --all queue`/)
  const paired = await run(["set", "contracts.paths", "x"])
  assert.equal(paired.status, 1)
  assert.match(paired.stderr, /둘 다 있거나.*\n다음: `orch config show --all contracts\.merge_command`/)
})

test("show --all 은 참고 파일을 쓰지 못하면 진입점이 다시 만들기까지 기다리는 시간을 그대로 알린다", async () => {
  put({})
  // 임시 파일 자리에 폴더가 있으면 쓰지 못한다
  mkdirSync(join(repo, ".orch", `config.reference.jsonc.${process.pid}.tmp`, "막음"), { recursive: true })
  const shown = await run(["show", "--all"])
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stderr, new RegExp(`설정 참고 파일을 갱신하지 못했다: .*\\. ${RETRY_MS / 60_000}분 뒤의 orch 실행에서 다시 시도한다`))
})

test("show --all 은 설정 잠금을 기다리다 그만두면 10분을 기다리라고 하지 않고, 다시 부르면 바로 만든다", async (t) => {
  put({})
  const lock = `${file}.lock`
  writeFileSync(lock, "other")
  // 잠금을 5초 기다리는 대신 시각을 앞으로 돌린다. 잠금이 낡아 보이지 않게 수정 시각도 늦춘다
  let now = Date.now()
  utimesSync(lock, new Date(now + 3600_000), new Date(now + 3600_000))
  const clock = t.mock.method(Date, "now", () => (now += 1000))
  const shown = await run(["show", "--all"])
  clock.mock.restore()
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stderr, /설정 참고 파일을 갱신하지 못했다: 파일 잠금을 .*\. 다음 orch config show --all 이 바로 다시 시도한다/)
  assert.ok(!shown.stderr.includes("분 뒤의"), shown.stderr)
  rmSync(lock)
  assert.equal((await run(["show", "--all"])).stderr, "")
  assert.ok(existsSync(join(repo, ".orch", "config.reference.jsonc")))
})

test("거절 뒤의 다음: 은 모르는 절과 지운 키에도 다시 거절되지 않는 안내를 낸다", async () => {
  assert.match((await run(["set", "foo.bar", "1"])).stderr, /다음: `orch config show --all` 로/)
  assert.match((await run(["get", "finish.complete_cmd"])).stderr, /migrate-hooks/)
})

test("cloud.enabled 는 확인한 공개 저장소에서만 켜지고, 끄는 값은 확인 없이 저장한다", async () => {
  const github = memoryOf({ state: {} })
  const set = (args: string[], remote: string | null, facts?: Record<string, unknown>) => {
    github.state.repo.api = facts
    const probe = () => (remote ? { status: 0, stdout: `${remote}\n` } : { status: 1, stdout: "" })
    return withProbe(probe, () => withGitHub(github, () => run(["set", ...args], { ORCH_MULTI_MAC_POLICY: join(dir, "policy.json") })))
  }
  const here = "https://github.com/octo/app.git"
  const company = { visibility: "private", private: true, owner: { login: "company", type: "Organization" }, default_branch: "main" }
  for (const [remote, facts] of [
    ["https://github.example.com/octo/app.git", PUBLIC_REPO],
    [null, PUBLIC_REPO],
    [here, company],
    [here, undefined],
  ] as const) {
    const refused = await set(["cloud.enabled", "true", "--json"], remote, facts)
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /cloud\.enabled 를 켜지 않았다/)
    assert.equal(existsSync(file), false)
  }
  const calls = github.calls.length
  assert.equal((await set(["cloud.enabled", "false", "--json"], null)).status, 0)
  assert.equal(github.calls.length, calls, "끌 때는 GitHub 를 부르지 않는다")
  const turned = await set(["cloud.enabled", "true", "--json"], here, PUBLIC_REPO)
  assert.equal(turned.status, 0, turned.stderr)
  assert.equal(get().cloud.enabled, true)
})
