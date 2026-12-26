// orch worker pause, unpause: 살아 있는 worker 의 일시 중지 표시를 쓰고 지우는 명령을 가짜 orca 로 본다.
// 메시지는 진짜 send-to-worker 함수가 보내고, 그 Orca 호출은 send-orca-fake 가 받는다. 프로세스를 띄우지 않는다.
// 루프가 표시를 보고 멈추는 일은 loop/orch-loop-stall.spec.ts 와 loop/completion-watch.spec.ts, 상태 출력은 status/orch-status.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { fakeRun } from "../../../../modules/testkit/fake-run.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit } from "../../tests/helpers/repo-git.ts"
import { sendOrcaRun, type FakeDispatch, type SendOrcaRun } from "../../tests/helpers/send-orca-fake.ts"
import { RunDeadline } from "../lib/proc.ts"
import type { RunOptions, Runner } from "../lib/proc.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { ownMark } from "../lib/spec/common-document.ts"
import { main as pauseMain } from "./pause-worker.ts"
import { main as sendMain } from "./send-to-worker.ts"

// 글을 넣는 orca 명령의 응답을 바꾼다. null 이면 send-orca-fake 가 답한다
type Answer = { stdout: string; code?: number; timedOut?: true } | "deadline"
let repo: string, bins: ReturnType<typeof fakeRun>, send: SendOrcaRun, env: Record<string, string | undefined>
let answers: { send?: Answer; show?: Answer } = {}
let shown = false
// 글을 넣는 순간에 남아 있던 표시의 수
let marksAtSend: number[] = []

beforeEach((t) => {
  repo = tempDir("pause-worker-", t)
  bins = fakeRun({ orca: [], gh: [] })
  send = sendOrcaRun()
  env = { ORCH_DIR: join(repo, ".orch"), GIT_CEILING_DIRECTORIES: repo, ORCA: "orca", GH: "gh", ORCH_MACHINE_DIR: join(repo, "machine"), ORCA_TERMINAL_HANDLE: undefined }
  answers = {}
  shown = false
  marksAtSend = []
  worker()
})

function worker(extra: FakeDispatch = {}): void {
  send.set({ dispatches: { d1: { status: "running", run: "R", worktree: repo, handle: "term1", ...extra }, d2: { status: "running", run: "R", worktree: repo, handle: "term2" } } })
}

const orcaRun = (argv: string[], opts: RunOptions, refuse: Runner) => send.runner((args, o) => (args[0] === "orca" || args[0] === "gh" ? bins.run(args, o) : repoGit(refuse)(args, o)))(argv, opts)

function runner(argv: string[], opts: RunOptions, refuse: Runner) {
  if (argv[0] === "orca" && argv[2] === "send") marksAtSend.push(marks().length)
  const show = argv[2] === "worker-show" && send.sent().length === 0 ? answers.show : undefined
  const answer = argv[0] === "orca" && argv[2] === "send" ? answers.send : show
  // 첫 worker-show 는 pause-worker 가 부른다. 시한은 그 뒤 보내기 함수 안의 조회에서 끝난다
  if (show && !shown) {
    shown = true
    return orcaRun(argv, opts, refuse)
  }
  if (answer === "deadline") throw new RunDeadline()
  if (answer) return { code: answer.code ?? 0, stdout: answer.stdout, stderr: "", timedOut: answer.timedOut === true }
  return orcaRun(argv, opts, refuse)
}

async function call(main: (argv: string[]) => Promise<number>, args: string[], cwd = repo) {
  const done = await inProcess(() => main(args), { cwd, env, runner })
  return { code: done.code, stdout: done.stdout.trim(), stderr: done.stderr }
}

const run = (...args: string[]) => call(pauseMain, args)

const refusal = (code: string): Answer => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message: "fake" } }) })
// Orca 가 글을 받았을 수 있는 응답
const UNSURE: [string, Answer][] = [
  ["Orca 시간 초과", { code: 124, stdout: "", timedOut: true }],
  ["보내기를 시작한 뒤의 시한", "deadline"],
  ["delivery_in_progress", refusal("delivery_in_progress")],
  ["agent_session_operation_unknown", refusal("agent_session_operation_unknown")],
  ["깨진 JSON", { stdout: "{" }],
  ["메시지 id 없음", { stdout: JSON.stringify({ ok: true, result: {} }) }],
]
const marked = () => JSON.parse(readFileSync(join(repo, "machine", "worker-pauses", marks()[0]), "utf8")) as { reason: string; repo: string }
const markedReason = () => marked().reason

// 남은 표시. 머신 폴더는 테스트마다 다르다
function marks(): string[] {
  try {
    return readdirSync(join(repo, "machine", "worker-pauses"))
  } catch {
    return []
  }
}

test("일시 중지하면 이유를 worker 에게 알리고, 다른 메시지를 더 보내도 표시가 남는다", async () => {
  const paused = await run("pause", "--dispatch", "d1", "--reason", " 취약점 대응에만\n집중 ")
  assert.equal(paused.code, 0, paused.stdout + paused.stderr)
  assert.equal(paused.stdout, "PAUSED d1 취약점 대응에만 집중")
  const [message] = send.sent()
  assert.deepEqual([message.kind, message.to, message.run], ["send", "dispatch:d1", "R"])
  assert.match(message.body, /^일시 중지한다\. 이유: 취약점 대응에만 집중\n/)
  assert.equal(marks().length, 1)
  const { dispatch, run: owner, repo: marked } = JSON.parse(readFileSync(join(repo, "machine", "worker-pauses", marks()[0]), "utf8"))
  assert.deepEqual([dispatch, owner, marked], ["d1", "R", repo], "표시를 지울 저장소를 적는다")

  const more = await call(sendMain, ["--dispatch", "d1", "--no-reply", "--body", "일시 중지 확인했다"])
  assert.equal(more.code, 0, more.stdout + more.stderr)
  assert.equal(marks().length, 1, "코디네이터의 다음 메시지가 일시 중지를 풀었다")
})

test("일시 중지를 풀면 이어 하라고 알리고 표시를 지운다", async () => {
  await run("pause", "--dispatch", "d1", "--reason", "이유")
  const resumed = await run("unpause", "--dispatch", "d1")
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr)
  assert.equal(resumed.stdout, "UNPAUSED d1")
  assert.match(send.sent()[1].body, /^일시 중지를 푼다\./)
  assert.deepEqual(marks(), [])
})

test("중지 글을 보내는 동안에도 표시가 있어 그 사이에 루프가 worker 를 다시 움직이지 않는다", async () => {
  assert.equal((await run("pause", "--dispatch", "d1", "--reason", "이유")).code, 0)
  assert.equal((await run("unpause", "--dispatch", "d1")).code, 0)
  assert.deepEqual(marksAtSend, [1, 1], "표시 없이 글을 보냈다")
})

test("이유가 없거나 비면 거절하고 worker 에게 아무것도 보내지 않는다", async () => {
  for (const args of [[], ["--reason", ""], ["--reason", " \n "]]) {
    const refused = await run("pause", "--dispatch", "d1", ...args)
    assert.equal(refused.code, 2, JSON.stringify(args))
    assert.match(refused.stderr, /--reason/)
  }
  assert.deepEqual(send.sent(), [])
  assert.deepEqual(marks(), [])
})

test("중지 메시지를 보내지 못하면 표시를 남기지 않고, 이미 멈춰 있었으면 앞 이유로 되돌린다", async () => {
  worker({ sendFail: true })
  const failed = await run("pause", "--dispatch", "d1", "--reason", "새 이유")
  assert.equal(failed.code, 1)
  assert.match(failed.stdout, /^PAUSE-FAIL d1 /)
  assert.deepEqual(marks(), [])

  worker()
  await run("pause", "--dispatch", "d1", "--reason", "앞 이유")
  worker({ sendFail: true })
  assert.equal((await run("pause", "--dispatch", "d1", "--reason", "새 이유")).code, 1)
  const unpause = await run("unpause", "--dispatch", "d1")
  assert.equal(unpause.code, 1)
  assert.match(unpause.stdout, /^UNPAUSE-FAIL d1 /)
  assert.equal(marks().length, 1, "재개를 알리지 못했는데 표시를 지웠다")
})

for (const [label, answer] of UNSURE) {
  test(`중지 글이 갔는지 모르면(${label}) 표시를 남기고 따로 알리며, 푸는 명령이 재개 글을 보낸다`, async () => {
    answers = { send: answer }
    const unsure = await run("pause", "--dispatch", "d1", "--reason", "이유")
    assert.equal(marks().length, 1, `worker 가 글을 받고 기다릴 수 있는데 표시를 지웠다: ${unsure.stdout}`)
    assert.equal(unsure.code, 4, unsure.stdout + unsure.stderr)
    assert.match(unsure.stdout, /^PAUSE-UNSURE d1 .*갔는지 모른다.*화면을 확인/)

    answers = {}
    const resumed = await run("unpause", "--dispatch", "d1")
    assert.equal(resumed.stdout, "UNPAUSED d1")
    assert.match(send.sent().at(-1)!.body, /^일시 중지를 푼다\./)
    assert.deepEqual(marks(), [])
  })

  test(`재개 글이 갔는지 모르면(${label}) 표시를 남기고 따로 알리며, 다시 부르면 풀린다`, async () => {
    await run("pause", "--dispatch", "d1", "--reason", "이유")
    answers = { send: answer }
    const unsure = await run("unpause", "--dispatch", "d1")
    assert.equal(unsure.code, 4, unsure.stdout + unsure.stderr)
    assert.match(unsure.stdout, /^UNPAUSE-UNSURE d1 .*갔는지 모른다.*orch worker unpause --dispatch d1/)
    assert.equal(marks().length, 1)

    answers = {}
    assert.equal((await run("unpause", "--dispatch", "d1")).stdout, "UNPAUSED d1")
    assert.deepEqual(marks(), [])
  })
}

test("이미 멈춘 worker 에게 다시 보낸 중지 글이 갔는지 모르면 새 이유로 남긴다", async () => {
  await run("pause", "--dispatch", "d1", "--reason", "앞 이유")
  answers = { send: refusal("delivery_in_progress") }
  assert.equal((await run("pause", "--dispatch", "d1", "--reason", "새 이유")).code, 4)
  assert.equal(markedReason(), "새 이유")
})

test("보내기 전에 시한이 끝났거나 Orca 가 거절하면 표시를 남기지 않는다", async () => {
  for (const [set, why] of [
    [{ show: "deadline" }, /보내기 전에 시한이 끝났다/],
    [{ send: refusal("runtime_unavailable") }, /runtime_unavailable/],
  ] as const) {
    answers = set
    shown = false
    const failed = await run("pause", "--dispatch", "d1", "--reason", "이유")
    assert.equal(failed.code, 1, failed.stdout + failed.stderr)
    assert.match(failed.stdout, /^PAUSE-FAIL d1 /)
    assert.match(failed.stdout, why)
    assert.deepEqual(marks(), [])
  }
})

test("보내기가 거절되면 stderr 의 상관없는 경고보다 거절 이유를 먼저 보인다", async () => {
  await run("pause", "--dispatch", "d1", "--reason", "rebase 를 멈춘다")
  answers = { send: refusal("runtime_unavailable") }
  // 이유에 rebase 가 있으면 보내기가 stderr 에 경고를 낸다
  const failed = await run("pause", "--dispatch", "d1", "--reason", "rebase 를 멈춘다")
  assert.equal(failed.code, 1, failed.stdout + failed.stderr)
  assert.match(failed.stdout, /^PAUSE-FAIL d1 worker send 가 5 로 끝났다: send-to-worker: orca orchestration send 실패: runtime_unavailable.*WARN: /)
})

test("갔는지 모른다는 줄은 누구의 종료 코드인지와 Orca 가 답한 이유, 그대로 다시 부를 명령을 적는다", async () => {
  const reason = "it's 취약점 대응"
  const pause = `orch worker pause --dispatch d1 --reason 'it'"'"'s 취약점 대응' --not-main '확인 중'`
  const unpause = "orch worker unpause --dispatch d1 --not-main '확인 중'"
  const call = (command: "pause" | "unpause") => run(command, "--dispatch", "d1", ...(command === "pause" ? ["--reason", reason] : []), "--not-main", "확인 중")
  await call("pause")
  for (const command of ["pause", "unpause"] as const) {
    answers = { send: refusal("delivery_in_progress") }
    const unsure = await call(command)
    assert.equal(unsure.code, 4, unsure.stdout + unsure.stderr)
    assert.ok(unsure.stdout.includes("(안에서 부른 worker send 의 결과: 종료 코드 4. 이유: delivery_in_progress: fake)"), unsure.stdout)
    for (const again of command === "pause" ? [pause, unpause] : [unpause]) assert.ok(unsure.stdout.includes(`\`${again}\``), unsure.stdout)
    // Orca 가 답하지 않았으면 이유를 적지 않는다
    answers = { send: { code: 124, stdout: "", timedOut: true } }
    const silent = await call(command)
    assert.ok(silent.stdout.includes("(안에서 부른 worker send 의 결과: 시간 초과)"), silent.stdout)
  }
})

test("끝난 worker 는 일시 중지하지 않고, 남은 표시는 푸는 명령이 지운다", async () => {
  await run("pause", "--dispatch", "d1", "--reason", "이유")
  worker({ status: "completed" })
  const ended = await run("unpause", "--dispatch", "d1")
  assert.equal(ended.code, 3)
  assert.match(ended.stdout, /^UNPAUSE-SKIP d1 끝난 dispatch 다/)
  assert.deepEqual(marks(), [])
  const refused = await run("pause", "--dispatch", "d1", "--reason", "이유")
  assert.equal(refused.code, 3)
  assert.deepEqual(marks(), [])
  assert.equal(send.sent().length, 1, "끝난 worker 에게 메시지를 보냈다")
})

test("일시 중지한 worker 가 끝난 뒤 pause 를 다시 불러도 루프가 완료 보고를 확인할 때까지 표시를 지우지 않는다", async () => {
  await run("pause", "--dispatch", "d1", "--reason", "앞 이유")
  for (const status of ["completed", "failed"]) {
    worker({ status })
    const again = await run("pause", "--dispatch", "d1", "--reason", "새 이유")
    assert.equal(again.code, 3, again.stdout + again.stderr)
    assert.match(again.stdout, /^PAUSE-SKIP d1 끝난 dispatch 다/)
    assert.equal(marks().length, 1, "표시를 지우면 루프가 일찍 온 완료 보고를 되돌려 멈춘 일이 다시 움직인다")
    assert.equal(markedReason(), "앞 이유")
  }
  assert.equal(send.sent().length, 1, "끝난 worker 에게 메시지를 보냈다")
})

for (const status of ["pending", "dispatched"])
  test(`아직 뜨는 중인 worker(${status})도 끝난 것으로 보지 않고 멈추고 푼다`, async () => {
    worker({ status })
    assert.equal((await run("pause", "--dispatch", "d1", "--reason", "이유")).stdout, "PAUSED d1 이유")
    assert.equal(marks().length, 1)
    assert.equal((await run("unpause", "--dispatch", "d1")).stdout, "UNPAUSED d1")
  })

test("실패로 끝난 worker 는 일시 중지했다고 하지 않는다", async () => {
  worker({ status: "failed" })
  const refused = await run("pause", "--dispatch", "d1", "--reason", "이유")
  assert.equal(refused.code, 3, refused.stdout + refused.stderr)
  assert.match(refused.stdout, /^PAUSE-SKIP d1 끝난 dispatch 다\(failed\)/)
  assert.deepEqual([send.sent(), marks()], [[], []])
})

test("일시 중지하지 않은 worker 를 풀려고 하면 worker 를 건드리지 않고 알린다", async () => {
  const skipped = await run("unpause", "--dispatch", "d1")
  assert.equal(skipped.code, 3)
  assert.equal(skipped.stdout, "UNPAUSE-SKIP d1 일시 중지 표시가 없다")
  assert.deepEqual(send.sent(), [])
})

test("worker 를 조회하지 못하면 끝난 것으로 보지 않고 남은 일시 중지 표시를 지키며 알린다", async () => {
  await run("pause", "--dispatch", "d1", "--reason", "앞 이유")
  bins.setRules("orca", [{ args: ["worker-show"], code: 1, stdout: JSON.stringify({ ok: false, error: { code: "runtime_unavailable", message: "fake" } }) }])
  worker({ show: false })
  for (const [command, ...reason] of [["unpause"], ["pause", "--reason", "새 이유"]]) {
    const failed = await run(command, "--dispatch", "d1", ...reason)
    assert.equal(failed.code, 1, failed.stdout + failed.stderr)
    assert.match(failed.stdout, new RegExp(`^${command.toUpperCase()}-FAIL d1 .*runtime_unavailable`))
    assert.equal(markedReason(), "앞 이유")
  }
  assert.equal(send.sent().length, 1)
})

test("모르는 명령, dispatch 없는 호출, 이유를 붙인 풀기는 사용법 오류고 worker 와 표시를 건드리지 않는다", async () => {
  await run("pause", "--dispatch", "d1", "--reason", "앞 이유")
  for (const args of [
    ["stop", "--dispatch", "d1", "--reason", "이유"],
    ["pause", "--reason", "이유"],
    ["unpause", "--dispatch", "d1", "--reason", "이유"],
  ]) {
    const refused = await run(...args)
    assert.equal(refused.code, 2, refused.stdout + refused.stderr)
    assert.equal(markedReason(), "앞 이유")
  }
  assert.equal((await run("pause", "--help")).code, 0)
  assert.equal(send.sent().length, 1)
})

test("메인을 우회하는 이유가 비었으면 worker 에게 보내지 않고 표시도 남기지 않는다", async () => {
  const refused = await run("pause", "--dispatch", "d1", "--reason", "이유", "--not-main", " ")
  assert.equal(refused.code, 1, refused.stdout + refused.stderr)
  assert.match(refused.stdout, /^PAUSE-FAIL d1 worker send 가 2 로 끝났다/)
  assert.deepEqual([send.sent(), marks()], [[], []])
})

test("일시 중지 표시에는 띄운 기록이 있으면 부른 저장소를, 없으면 worker 워크트리의 저장소를 적는다", async () => {
  const other = join(repo, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  worker({ worktree: other })
  assert.equal((await run("pause", "--dispatch", "d1", "--reason", "이유")).code, 0)
  assert.equal(marked().repo, other)
  process.env.ORCH_DIR = env.ORCH_DIR
  try {
    recordLaunch(repo, { dispatch: "d1", terminal: "term1", worktree: other, run: "R", spec: null })
  } finally {
    delete process.env.ORCH_DIR
  }
  assert.equal((await run("pause", "--dispatch", "d1", "--reason", "이유")).code, 0)
  assert.equal(marked().repo, repo)
})

test("worker 워크트리가 지워지고 띄운 기록도 없으면 부른 저장소를 표시의 주인으로 적지 않는다", async () => {
  worker({ worktree: join(repo, "gone") })
  assert.equal((await run("pause", "--dispatch", "d1", "--reason", "이유")).code, 0)
  assert.equal(marked().repo, "")
})

test("워크트리에서 멈춰도 표시에는 루프가 맡는 주 checkout 을 적는다", async () => {
  mkdirSync(join(repo, ".git"))
  const linked = join(repo, "worktrees", "w1")
  linkedWorktree(repo, linked)
  await inProcess(
    () => {
      recordLaunch(repo, { dispatch: "d1", terminal: "term1", worktree: linked, run: "R", spec: null })
      return 0
    },
    { cwd: repo, env, runner },
  )
  const paused = await call(pauseMain, ["pause", "--dispatch", "d1", "--reason", "이유"], linked)
  assert.equal(paused.code, 0, paused.stdout + paused.stderr)
  assert.equal(marked().repo, repo)
})

test("멈춘 worker 가 끝난 뒤 후속 지시로 이어진 새 dispatch 는 일시 중지를 물려받지 않는다", async () => {
  await run("pause", "--dispatch", "d1", "--reason", "이유")
  worker({ status: "completed", receipt: { delivery: "follow_up", dispatchId: "d2", taskId: "task2" } })
  const spec = join(repo, "spec-x.md")
  writeFileSync(join(repo, "spec-common.md"), `${ownMark()}\n`)
  writeFileSync(spec, "# 작업\n\n브랜치: `feat/x`\n허락: PR 생성까지 허락했다.\nworker 선택: `claude` `claude-sonnet-5-5` effort `high`. 행: impl-planned. 이유: 이어 간다.\n")
  const followed = await call(sendMain, ["--dispatch", "d1", "--spec", spec])
  assert.equal(followed.code, 0, followed.stdout + followed.stderr)
  const skipped = await run("unpause", "--dispatch", "d2")
  assert.equal(skipped.stdout, "UNPAUSE-SKIP d2 일시 중지 표시가 없다")
})

test("orch worker pause 와 unpause 는 이 스크립트로 풀린다", async () => {
  const paused = await throughEntry((start) => orch(["worker", "pause", "--dispatch", "d1", "--reason", "이유"], start), repo)
  const unpaused = await throughEntry((start) => orch(["worker", "unpause", "--dispatch", "d1"], start), repo)
  assert.deepEqual(
    [...paused.started, ...unpaused.started].map((s) => [s.script, s.args]),
    [
      ["worker/pause-worker.ts", ["pause", "--dispatch", "d1", "--reason", "이유"]],
      ["worker/pause-worker.ts", ["unpause", "--dispatch", "d1"]],
    ],
  )
})
