// launch-worker.ts 의 before-launch 와 worker-launched 핸들러, 띄운 뒤의 보드 항목 갱신을 가짜 orca 로 본다. Orca 에는 닿지 않는다.
// before-launch 와 worker-launched 핸들러는 임시 저장소의 .orch/hooks/ 에 둔다.
// launch-worker.spec.ts 에서 나눈 파일이다. 공유 준비와 도우미는 launch-worker-world.ts 에 있다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { readLaunch as readLaunchImpl } from "../lib/launch/launched.ts"
import { CODEX, both, env, hook, gitCommand, launch, lines, makeWorktree, shown, spec, state, tmp, worktree, useLaunchWorld, withWorldGit } from "../../tests/helpers/launch-worker-world.ts"
import type { HookFake } from "../../tests/helpers/queue-world.ts"
import type { Launch } from "../../tests/helpers/launch-worker-world.ts"

useLaunchWorld()

const readLaunch = (...args: Parameters<typeof readLaunchImpl>) => withWorldGit(() => readLaunchImpl(...args))

describe("before-launch 와 worker-launched", () => {
  let proj: string
  let hookWt: string

  // 핸들러를 둘 임시 저장소와, 그 저장소의 워크트리를 만드는 가짜 make-worktree. origin 이 없어 origin/HEAD 도 없다.
  beforeEach(() => {
    proj = join(tmp, "proj")
    hookWt = join(tmp, "hookwt")
    const git = (...args: string[]) => assert.equal(gitCommand(args).code, 0, args.join(" "))
    git("init", "-q", "-b", "main", proj)
    git("-C", proj, "commit", "-q", "--allow-empty", "-m", "init")
    env.MAKE_WORKTREE = join(tmp, "make-hook-worktree.sh")
    makeWorktree(hookWt, ["-C", proj, "worktree", "add", "-q", "-b", "feature/hook", hookWt])
  })

  function handler(event: string, run: HookFake): void {
    const dir = join(proj, ".orch/hooks")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${event}.ts`), "")
    hook(event, run)
  }

  function capture(event: string, code: number): string {
    const file = join(tmp, `${event}.json`)
    handler(event, (input) => {
      writeFileSync(file, input)
      return { code }
    })
    return file
  }

  function launchNew(extra: string[] = [], passthru = ["--agent", "claude", "--model", "claude-sonnet", "--effort", "medium"]): Promise<Launch> {
    return launch(["--repo", proj, "--name", "hook", ...extra, "--", ...passthru])
  }

  // 로그 줄에서 명령 이름만 남긴다. 호출 순서를 본다.
  function order(): string[] {
    return lines("")
      .filter((line) => line)
      .map((line) =>
        line
          .split(" ")
          .slice(0, line.startsWith("orca ") ? 3 : 2)
          .join(" "),
      )
  }

  test("핸들러가 없으면 현재 Run 을 확인한 뒤 정상 순서로 띄우고 0 으로 끝난다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew()
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(order(), [
      "orca account list",
      "orca orchestration worker-list",
      "orca orchestration task-list",
      "orca account list",
      // 워크트리를 만들기 전에 저장소가 Orca 에 등록됐는지 본다
      "orca repo show",
      "orca orchestration run-current",
      "orca orchestration run-list",
      "orca terminal list",
      "make --repo",
      "orca worktree list",
      "orca account list",
      "orca orchestration worker-start",
      "orca orchestration worker-show",
    ])
    assert.doesNotMatch(r.stdout, /HOOK-/)
  })

  test("before-launch 가 10 으로 거부하면 띄우지 않고 워크트리는 남긴다", async () => {
    handler("before-launch", () => ({ code: 10, stdout: "동시 worker 상한을 넘었다\n" }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^HOOK-REJECT before-launch 동시 worker 상한을 넘었다$/m)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    assert.deepEqual(lines("orca worktree list"), [])
    assert.ok(existsSync(hookWt))
    assert.ok(r.stderr.includes(`워크트리는 남아 있다: ${hookWt}`), r.stderr)
  })

  test("before-launch 가 1 로 끝나면 거부처럼 멈춘다", async () => {
    handler("before-launch", () => ({ code: 1 }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^HOOK-FAIL before-launch 1$/m)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("before-launch 가 잡지 않은 예외로 죽어도 거부처럼 멈춘다", async () => {
    handler("before-launch", () => ({ code: 1, stderr: "핸들러가 죽었다\n" }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^HOOK-FAIL before-launch 1$/m)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("before-launch 입력에 워크트리, 지시서, 브랜치, 에이전트, --base 가 든다", async () => {
    const file = capture("before-launch", 0)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew(["--base", "develop", "--run", "run_x"])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(file, "utf8"))
    assert.deepEqual(input.worker, { task: null, dispatch: null, terminal: null, worktree: hookWt, spec })
    assert.equal(input.branch, "feature/hook")
    assert.deepEqual([input.agent, input.model, input.effort], ["claude", "claude-sonnet", "medium"])
    assert.equal(input.base, "develop")
    assert.equal(input.run, "run_x")
    assert.equal(input.repo, proj)
    assert.equal(input.event, "before-launch")
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("--worktree 로 부르면 그 워크트리의 주 checkout 핸들러가 받고 --terminal 이 입력에 든다", async () => {
    gitCommand(["-C", proj, "worktree", "add", "-q", "-b", "feature/old", hookWt])
    const file = capture("before-launch", 0)
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: hookWt }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", hookWt, "--", "--terminal", "term_old"])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(input.repo, proj)
    assert.deepEqual(input.worker, { task: null, dispatch: null, terminal: "term_old", worktree: hookWt, spec })
    assert.equal(input.branch, "feature/old")
    assert.deepEqual([input.agent, input.model, input.effort], [null, null, null])
  })

  test("worker-launched 가 실패해도 0 이고 입력의 dispatch 는 LAUNCHED 의 id 다", async () => {
    const file = capture("worker-launched", 1)
    state({
      next_ids: ["ctx_1"],
      dispatches: { ctx_1: { ...shown("input_accepted"), worker: { agentTerminalHandle: "term_w" } } },
    })
    const r = await launchNew()
    assert.equal(r.code, 0, both(r))
    const launched = r.stdout.indexOf(`LAUNCHED ctx_1 ${hookWt}`)
    const failed = r.stdout.search(/^HOOK-FAIL worker-launched 1$/m)
    assert.ok(launched >= 0 && failed > launched, r.stdout)
    const input = JSON.parse(readFileSync(file, "utf8"))
    assert.deepEqual(input.worker, { task: "task_1", dispatch: "ctx_1", terminal: "term_w", worktree: hookWt, spec })
    assert.equal(input.event, "worker-launched")
    assert.equal(input.branch, "feature/hook")
  })

  test("시작 확인 시간이 넘어도 worker-launched 를 내고 종료 코드 1 을 유지한다", async () => {
    const file = capture("worker-launched", 1)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: { ...shown("worktree_creating"), worker: { agentTerminalHandle: "term_w" } } } })
    const r = await launchNew(["--watch", "1"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STALLED-START ctx_1 /m)
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).worker.terminal, "term_w")
    assert.ok(existsSync(join(proj, ".orch/state/launched-workers/ctx_1.json")))
  })

  // Orca 실패 receipt 의 꼴. 사람 대기면 blockedReason 이 붙는다
  const failedReceipt = (blockedReason: string | null) => ({
    runId: "run_1",
    taskId: "task_9",
    dispatchId: "ctx_9",
    state: "failed",
    stage: "awaiting_agent",
    failedStage: "awaiting_agent",
    ...(blockedReason ? { blockedReason } : {}),
    launch: { terminalHandle: "term_9" },
    effects: [],
    residualResources: [],
  })

  test("첫 화면의 신뢰 대기로 끝난 시작은 사람 대기로 알리고 기록과 worker-launched 를 남긴다", async () => {
    const file = capture("worker-launched", 0)
    state({ start_fail_receipt: failedReceipt("agent-trust-workspace") })
    env.ORCH_OUTPUT = "short"
    const r = await launchNew([], ["--agent", "grok", "--model", "grok-5"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, new RegExp(`^LAUNCH-WAITING-PERSON ctx_9 term_9 ${hookWt} agent-trust-workspace\\. 다음: `, "m"))
    assert.match(r.stdout, /^START-FAIL /m)
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
    assert.match(r.stderr, /사람의 선택을 기다린다/)
    assert.doesNotMatch(r.stderr, /워크트리는 남아 있다/)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).worker.dispatch, "ctx_9")
    assert.equal(readLaunch(proj, "ctx_9")?.task, "task_9")
  })

  test("사람 대기가 아닌 시작 실패도 dispatch 를 기록해 --retry-of 로 같은 Task 를 다시 띄운다", async () => {
    const file = capture("worker-launched", 0)
    state({ start_fail_receipt: failedReceipt(null) })
    const r = await launchNew()
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stdout, /LAUNCH-WAITING-PERSON/)
    // 명령은 하나만 낸다. --worktree 로 다시 띄우면 같은 일의 Task 가 하나 더 생긴다
    const commands = r.stderr.split("\n").filter((line) => /^ {2}node .*launch-worker/.test(line))
    assert.equal(commands.length, 1, r.stderr)
    assert.ok(commands[0].includes(` --repo ${proj} --task task_9 --retry-of ctx_9 -- `), commands[0])
    assert.doesNotMatch(commands[0], /--worktree|--name/)
    assert.equal(existsSync(file), false)
    assert.equal(readLaunch(proj, "ctx_9")?.worktree, hookWt)
    assert.equal(readLaunch(proj, "ctx_9")?.run, "run_1")
    state({ next_ids: ["ctx_10"], dispatches: { ctx_10: shown("input_accepted") } })
    const retry = await launch(["--repo", proj, "--task", "task_9", "--retry-of", "ctx_9", "--", "--agent", "claude", "--model", "claude-sonnet", "--effort", "medium"])
    assert.equal(retry.code, 0, both(retry))
    assert.match(lines("orca orchestration worker-start").at(-1)!, /--task task_9 --retry-of ctx_9 --worktree path:/)
  })

  test("grok worker 는 첫 지시에 저장소 AGENTS.md 를 읽으라는 문장을 받고, 개인 지침 폴더 설정이 없으면 경고한다", async () => {
    writeFileSync(join(proj, "AGENTS.md"), "# 규칙\n")
    gitCommand(["-C", proj, "add", "AGENTS.md"])
    gitCommand(["-C", proj, "commit", "-q", "-m", "agents"])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    env.GROK_HOME = join(tmp, "grok-home")
    const r = await launchNew([], ["--agent", "grok", "--model", "grok-5"])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("orca orchestration worker-start")[0].includes(`일을 시작하기 전에 ${join(hookWt, "AGENTS.md")} 를 읽고 따른다.`))
    assert.match(r.stderr, /^경고: Grok 이 개인 지침 폴더를 읽지 않는다/m)
  })

  test("dispatch 가 없는 시작 실패는 기록을 남기지 않는다", async () => {
    state({ start_fails: true })
    const r = await launchNew()
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stderr, /--retry-of/)
    assert.equal(existsSync(join(proj, ".orch/state/launched-workers")), false)
  })

  test("--base 의 origin/ 은 떼고 핸들러에 넘긴다", async () => {
    const file = capture("before-launch", 0)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew(["--base", "origin/develop"])
    assert.equal(r.code, 0, both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).base, "develop")
  })

  test("worker-launched 를 내다 예외가 나도 LAUNCHED 뒤라 0 이고 이유를 stderr 에 남긴다", async () => {
    // 이벤트 잠금 폴더 자리에 파일이 있어 이벤트 실행기가 잠금을 쓰지 못한다. 설정 오류가 아닌 예외다
    handler("worker-launched", () => ({ code: 0 }))
    mkdirSync(join(proj, ".orch/state"), { recursive: true })
    writeFileSync(join(proj, ".orch/state/hooks"), "")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
    assert.match(r.stderr, /^launch-worker: worker-launched 를 내지 못했다: .+/m)
  })

  test("--base 가 없고 origin/HEAD 도 없으면 base 는 빈 문자열이다", async () => {
    const file = capture("before-launch", 0)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew()
    assert.equal(r.code, 0, both(r))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).base, "")
  })

  test("before-launch 의 설정 파일 오류는 띄우기 전에 2 다", async () => {
    handler("before-launch", () => ({ code: 0 }))
    writeFileSync(join(proj, ".orch/config.json"), JSON.stringify({ hooks: { timeouts: { "before-launch": -1 } } }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew()
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /hooks\.timeouts/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("worker-launched 의 설정 파일 오류는 LAUNCHED 뒤라 종료 코드를 바꾸지 않는다", async () => {
    // 띄운 뒤 2 로 끝나면 코디네이터가 띄우기 실패로 읽고 같은 일을 다시 띄운다
    handler("worker-launched", () => ({ code: 0 }))
    writeFileSync(join(proj, ".orch/config.json"), JSON.stringify({ hooks: { timeouts: { "worker-launched": "x" } } }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launchNew()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
    assert.match(r.stderr, /worker-launched 를 내지 못했다: .*hooks\.timeouts/)
  })
})

test("LAUNCHED 뒤 지시서의 id, 제목과 마일스톤 단계로 항목을 만들고 할 일 줄은 올리지 않으며 기존 단계는 보존한다", async () => {
  const file = join(worktree, ".orch", "board.json")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ items: [] }))
  writeFileSync(spec, "# 자동 갱신\n허락: PR 생성\n보드 항목 id: `board-id`\n\n## 할 일\n1. 구현\n   설명\n2. 검증\n\n## 완료\n1. 다른 절\n")
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  let item = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(item.id, "board-id")
  assert.equal(item.title, "자동 갱신")
  assert.equal(item.worktree, "wt")
  assert.equal(item.status, "doing")
  assert.deepEqual(item.details, [{ text: "1. PR 머지", done: false }])
  assert.equal(item.stages, "merge=1")
  item.details[0].done = true
  writeFileSync(file, JSON.stringify({ items: [item] }))
  state({ next_ids: ["ctx_2"] })
  assert.equal((await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])).code, 0)
  item = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(item.details[0].done, true)
})

for (const mode of ["auto", "absorbed-id", "ask", "none", "no-id", "no-board", "board-fails", "record-fails", "stalled", "unrelated", "other-step"]) {
  test(`단계 띄운 기록은 보드 갱신과 별개로 남긴다: ${mode}`, async () => {
    const init = gitCommand(["init", "-b", "feat/next", worktree])
    assert.equal(init.code, 0, init.stderr)
    writeFileSync(join(worktree, ".git/info/exclude"), "/.omc/\n/.orch/\n")
    const file = join(worktree, ".orch/board.json")
    const step = `2. ${mode === "ask" ? "[ask] " : mode === "none" ? "" : "[auto] "}PR2 (계획: docs/p)`
    if (mode !== "no-board") {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(
        file,
        JSON.stringify({
          items: [
            {
              id: "board-id",
              absorbed: ["old-id"],
              status: "doing",
              details: [
                { text: "1. PR1", done: true },
                { text: step, done: false },
              ],
            },
          ],
        }),
      )
    }
    writeFileSync(
      spec,
      `# 다음 일\n허락: push\n브랜치: feat/next\n${mode === "no-id" ? "" : `보드 항목 id: ${mode === "absorbed-id" ? "old-id" : "board-id"}\n`}${mode === "unrelated" ? "" : `자동 진행 단계: ${mode === "other-step" ? 3 : 2}\n`}\n## 할 일\n1. 구현\n`,
    )
    const record = join(worktree, ".orch/state/step-launches.jsonl")
    if (mode === "record-fails") mkdirSync(record, { recursive: true })
    if (mode === "board-fails") {
      // 다른 프로세스가 보드 잠금을 쥔 채라 쓰기는 모두 잠금 대기로 거절되고 읽기는 된다
      writeFileSync(`${file}.lock`, "other-holder")
      env.BOARD_LOCK_WAIT_MS = "0"
    }
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown(mode === "stalled" ? "worktree_creating" : "input_accepted") } })
    const r = await launch(["--worktree", worktree, "--watch", mode === "stalled" ? "1" : "0", "--", ...CODEX])
    assert.equal(r.code, ["stalled", "no-id"].includes(mode) ? 1 : 0, both(r))
    if (mode === "no-id") {
      assert.match(r.stderr, /보드 항목 id/)
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    }
    if (["auto", "absorbed-id", "board-fails", "stalled"].includes(mode)) {
      const rows = readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      assert.equal(rows.length, 1)
      assert.deepEqual({ ...rows[0], at: undefined }, { at: undefined, item: "board-id", number: 2, step, dispatch: "ctx_1", branch: "feat/next" })
    } else if (mode === "record-fails") {
      assert.match(r.stdout, /^LAUNCHED /m)
      assert.match(r.stderr, /띄운 단계 기록을 남기지 못했다/)
      assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "doing")
    } else assert.equal(existsSync(record), false)
  })
}

test("설정이 보드를 가리키는데 파일이 없으면 LAUNCHED 는 두고 알린다", async () => {
  mkdirSync(join(worktree, ".orch"), { recursive: true })
  writeFileSync(join(worktree, ".orch", "config.json"), JSON.stringify({ finish: { board: ".orch/board.json" } }))
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
  assert.match(r.stderr, /보드를 갱신하지 못했다: 설정 파일에 finish\.board 이 있지만 보드 파일이 없다/)
  assert.equal(existsSync(join(worktree, ".orch", "board.json")), false)
})

test("설정에 보드가 없고 파일도 없으면 알리지 않는다", async () => {
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.doesNotMatch(r.stderr, /보드/)
})

test("지시서가 항목 id 를 적었는데 대상 저장소에 보드가 없으면 LAUNCHED 는 두고 BOARD-MISS 로 알린다", async () => {
  writeFileSync(spec, readFileSync(spec, "utf8") + "보드 항목 id: pg-batch\n")
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
  assert.match(r.stderr, /^BOARD-MISS pg-batch \S+board\.json: /m)
})

test("항목 id 가 없으면 --name 을 쓰고 단계가 없으면 기본 단계를 둔다", async () => {
  env.HOME = tmp
  const file = join(tmp, ".orch", "board.json")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ items: [] }))
  state({ next_ids: ["ctx_1"] })
  const r = await launch(["--repo", tmp, "--name", "example", "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  const item = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(item.id, "example")
  assert.equal(item.details.length, 1)
  assert.equal(item.worktree, "new")
})

test("지시서에 항목 id 가 없으면 같은 워크트리의 끝나지 않은 항목을 이어 쓰고 새 항목을 만들지 않는다", async () => {
  const file = join(worktree, ".orch", "board.json")
  mkdirSync(dirname(file), { recursive: true })
  const first = {
    id: "first",
    title: "처음 일",
    status: "doing",
    worktree: "wt",
    details: [
      { text: "1. 구현", done: true },
      { text: "2. 머지", done: false },
    ],
  }
  writeFileSync(file, JSON.stringify({ items: [{ id: "old", status: "done", worktree: "wt" }, first] }))
  writeFileSync(spec, "# 충돌 풀기\n허락: push\n\n## 할 일\n1. base 합치기\n")
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  const items = JSON.parse(readFileSync(file, "utf8")).items
  assert.deepEqual(
    items.map((i: { id: string }) => i.id),
    ["old", "first"],
  )
  assert.deepEqual(items[1].details, first.details)
  assert.equal(items[1].worktree, "wt")
  assert.equal(items[1].title, "처음 일")
})

test("보드 항목 id 가 가리키는 끝나지 않은 항목은 제목과 단계를 그대로 두고 워크트리와 브랜치만 바꾼다", async () => {
  const file = join(worktree, ".orch", "board.json")
  mkdirSync(dirname(file), { recursive: true })
  const milestone = {
    id: "chart",
    title: "차트 코드별 분리",
    status: "doing",
    worktree: "old-wt",
    details: [
      { text: "1. 구현", done: true },
      { text: "2. 머지", done: false },
    ],
  }
  writeFileSync(file, JSON.stringify({ items: [milestone] }))
  writeFileSync(spec, "# PR #9 를 develop 과 합친다\n허락: push\n보드 항목 id: chart\n\n## 할 일\n1. develop 합치기\n2. push\n")
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
  const items = JSON.parse(readFileSync(file, "utf8")).items
  assert.equal(items.length, 1)
  assert.equal(items[0].title, "차트 코드별 분리")
  assert.equal(items[0].status, "doing")
  assert.equal(items[0].worktree, "wt")
  assert.deepEqual(items[0].details, milestone.details)
})

test("보드 항목 id 뒤에 설명이 붙어도 공백 앞 첫 토큰의 항목을 이어 쓰고 가짜 항목을 만들지 않는다", async () => {
  const file = join(worktree, ".orch", "board.json")
  mkdirSync(dirname(file), { recursive: true })
  const milestone = {
    id: "326-eval-resume",
    title: "평가 이어하기",
    status: "doing",
    worktree: "old-wt",
    details: [
      { text: "1. 구현", done: true },
      { text: "2. 머지", done: false },
    ],
  }
  writeFileSync(file, JSON.stringify({ items: [milestone] }))
  writeFileSync(spec, "# 5단계\n허락: push\n보드 항목 id: 326-eval-resume (이 PR 은 5단계)\n\n## 할 일\n1. 구현\n")
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
  const items = JSON.parse(readFileSync(file, "utf8")).items
  assert.deepEqual(
    items.map((i: { id: string }) => i.id),
    ["326-eval-resume"],
  )
  assert.equal(items[0].worktree, "wt")
  assert.deepEqual(items[0].details, milestone.details)
})

test("보드 항목 id 뒤에 설명이 붙었는데 그 id 가 보드에 없으면 항목을 만들지 않고 알린다", async () => {
  const file = join(worktree, ".orch", "board.json")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ items: [] }))
  writeFileSync(spec, "# 5단계\n허락: push\n보드 항목 id: 327-trace (이 PR 은 5단계)\n\n## 할 일\n1. 구현\n")
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.match(r.stderr, /보드를 갱신하지 못했다: .*327-trace.*보드에 없고 뒤에 설명이 붙어/)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).items, [])
})

test("단계도 진행률도 없는 기존 항목은 단계를 더하지 않고 status 도 그대로 둔다", async () => {
  const file = join(worktree, ".orch", "board.json")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ items: [{ id: "later", title: "나중 일", status: "wait" }] }))
  writeFileSync(spec, "# 다른 제목\n허락: push\n보드 항목 id: later\n\n## 할 일\n1. 구현\n")
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
  const [item] = JSON.parse(readFileSync(file, "utf8")).items
  assert.equal(item.title, "나중 일")
  assert.equal(item.status, "wait")
  assert.equal(item.worktree, "wt")
  assert.equal("details" in item, false, JSON.stringify(item))
})
