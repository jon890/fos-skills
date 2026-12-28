// 리뷰의 준비, 기록, 게시와 워크플로의 권한 경계를 본다. gh 와 git 은 가짜를 넘기고 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { test, type TestContext } from "node:test"
import { parse } from "yaml"
import { reviewCheckName, reviewQuotaHit, reviewQuotaReset } from "../../skills/orch/scripts/core/merge-readiness.ts"
import { REVIEW_MODEL, failureReason, lastMark, main, modelsUsed, needsModel, openThreads, outputsOf, partInputs, skipReason, type Message, type Outside } from "./claude-review.ts"
import type { Thread } from "./review-report.ts"

const ROOT = join(import.meta.dirname, "../..")
const HEAD = "a".repeat(40)
const BASE = "b".repeat(40)
const KEY = "0-1"
const LIMIT = "You've hit your weekly limit · resets 6am (UTC)"
const DIFF = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n 1\n+2\n"

type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> }
type Job = { name: string; if?: string; needs?: string | string[]; permissions: Record<string, string>; steps: Step[]; strategy?: { "fail-fast": boolean }; outputs?: Record<string, string> }
type Workflow = { on: Record<string, { types?: string[] }>; permissions: object; concurrency: { group: string; "cancel-in-progress": string }; jobs: Record<string, Job> }

const source = readFileSync(join(ROOT, ".github/workflows/claude-review.yml"), "utf8")
const workflow = parse(source) as Workflow
const { prepare, run, publish } = workflow.jobs
const TOKEN = "CLAUDE_CODE_OAUTH_TOKEN"

const thread = (over: Partial<Thread> = {}): Thread => ({ id: 1, url: "", path: "a.ts", line: 1, resolved: false, body: "🔴 **P1** 제목", replies: [], ...over })

const node = (id: number, isResolved: boolean, body = "🔴 **P1** 제목", login = "github-actions", __typename = "Bot") => ({
  isResolved,
  path: "a.ts",
  line: 2,
  comments: { nodes: [{ databaseId: id, url: "", body, author: { login, __typename }, authorAssociation: "NONE" }] },
})

const marked = (reviewed: string, key = "0-0", settled: number[] = []) => `<!-- claude-review ${JSON.stringify({ reviewed, ancestor: BASE, key, settled })} -->`

type Scene = { reviews?: string[]; threads?: ReturnType<typeof node>[]; head?: string; fork?: boolean; moved?: boolean; diff?: string; env?: Record<string, string> }

// 하위 명령 하나를 가짜 GitHub 와 git 으로 돈다. posted 는 게시한 리뷰, outputs 는 GITHUB_OUTPUT 의 값이다
function stage(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "claude-review-"))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const result = join(folder, "result")
  mkdirSync(join(folder, "input/1"), { recursive: true })
  writeFileSync(join(folder, "input/1/paths.json"), '["a.ts"]')
  const lines: string[] = []
  t.mock.method(console, "log", (text: string) => lines.push(text))
  const call = (command: string, scene: Scene = {}) => {
    lines.length = 0
    const outputs = join(folder, "outputs")
    writeFileSync(outputs, "")
    const posted: { body: string; event: string; comments: object[] }[] = []
    const outside: Outside = {
      env: { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "7", GITHUB_OUTPUT: outputs, ...scene.env },
      gh(args, input) {
        const route = args.find((arg) => arg.startsWith("repos/"))
        if (args.includes("POST")) {
          posted.push(JSON.parse(input ?? ""))
          return '{"html_url":"https://example.com/review"}'
        }
        if (args[1] === "graphql") return JSON.stringify([{ data: { repository: { pullRequest: { reviewThreads: { nodes: scene.threads ?? [] } } } } }])
        if (route?.includes("/reviews")) return JSON.stringify([(scene.reviews ?? []).map((body) => ({ user: { login: "github-actions[bot]" }, body }))])
        return JSON.stringify({ title: "제목", body: null, head: { sha: scene.head ?? HEAD, repo: { full_name: scene.fork ? "x/r" : "o/r" } }, base: { sha: BASE } })
      },
      git(_cwd, args) {
        if (args[0] === "rev-parse") return `${HEAD}\n`
        if (args[1] === "--is-ancestor" && scene.moved) throw new Error("들어 있지 않다")
        if (args[0] === "merge-base") return `${BASE}\n`
        if (args[0] === "merge-tree") return `${"e".repeat(40)}\n`
        return args[0] === "diff" ? (scene.diff ?? DIFF) : ""
      },
    }
    const code = main([command, command === "prepare" ? join(folder, "input") : result], outside)
    const values = Object.fromEntries([...readFileSync(outputs, "utf8").matchAll(/^(\w+)<<(\S+)\n([\s\S]*?)\n\2$/gm)].map(([, name, , value]) => [name, value]))
    return { code, posted, outputs: values, log: lines.join("\n") }
  }
  // 모델 job 의 마지막 단계. messages 가 없으면 Claude 를 시작하지 못한 것이다
  const record = (over: { messages?: Message[]; result?: object; token?: boolean } = {}) => {
    const file = join(folder, "execution.json")
    if (over.messages) writeFileSync(file, JSON.stringify(over.messages))
    return call("record", {
      env: {
        REVIEW_KEY: KEY,
        REVIEW_PART: "1",
        REVIEW_RESULT: over.result ? JSON.stringify(over.result) : "",
        REVIEW_TOKEN_READY: String(over.token ?? true),
        EXECUTION_FILE: over.messages ? file : "",
      },
    })
  }
  const publishEnv = { REVIEW_PREPARE: "success", REVIEW_JOB: "success", REVIEW_NEEDED: "true", REVIEW_HEAD: HEAD, REVIEW_ANCESTOR: BASE, REVIEW_KEY: KEY, REVIEW_PARTS: '[{"number":1,"threads":[]}]' }
  const post = (scene: Scene = {}) => call("publish", { ...scene, env: { ...publishEnv, ...scene.env } })
  return { call, record, post }
}

const answer = (findings: object[] = [], complete = true) => ({ complete, summary: "리뷰 지침 확인", findings, previous: [] })
const found = (severity: string) => ({ severity, path: "a.ts", line: 2, title: "제목", body: "본문" })
const limited: Message[] = [
  { type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: LIMIT }] } },
  { type: "result", subtype: "success", is_error: true, result: LIMIT },
]

test("지적이 없는 리뷰를 게시하면 체크가 성공한다", (t) => {
  const { record, post } = stage(t)
  assert.equal(record({ result: answer(), messages: [] }).code, 0)
  const { code, posted } = post()
  assert.equal(code, 0)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].event, "COMMENT")
  assert.deepEqual(lastMark([{ user: { login: "github-actions[bot]" }, body: posted[0].body }]), { reviewed: HEAD, ancestor: BASE, key: KEY, settled: [] }, "다음 실행이 이어받을 기록이 남는다")
})

test("P0, P1, P2 지적은 게시한 뒤 체크를 실패로 끝내고, P3 만 있으면 성공으로 끝낸다", (t) => {
  const { record, post } = stage(t)
  for (const [severity, expected] of [
    ["P0", 1],
    ["P1", 1],
    ["P2", 1],
    ["P3", 0],
  ] as const) {
    record({ result: answer([found(severity)]) })
    const { code, posted, outputs } = post()
    assert.equal(code, expected, severity)
    assert.equal(posted[0].comments.length, 1, "지적은 해결할 때까지 머지를 막는 스레드로 단다")
    if (expected === 1) assert.match(outputs.reason, /머지 전에 고칠 지적\(P0, P1, P2\)이 1건/)
  }
})

test("토큰이 없으면 리뷰를 게시하지 않고, 무엇을 할지 적은 글로 체크가 실패한다", (t) => {
  const { record, post } = stage(t)
  assert.equal(record({ token: false }).code, 1)
  const { code, posted, log, outputs } = post({ env: { REVIEW_JOB: "failure" } })
  assert.equal(code, 1)
  assert.equal(posted.length, 0)
  assert.match(log, /^::error title=Claude 리뷰::저장소 secret CLAUDE_CODE_OAUTH_TOKEN 이 없어/m)
  assert.match(outputs.reason, /토큰을 넣고 실패한 job 을 다시 돌린다/)
  assert.equal(reviewQuotaHit(log), false, "토큰이 없는 것을 한도로 읽지 않는다")
})

test("사용 한도에 걸리면 두 job 의 로그에 한도 문구와 초기화 시각이 남아 머지 큐가 한도로 읽는다", (t) => {
  const { record, post } = stage(t)
  const modelJob = record({ messages: limited })
  const publishJob = post({ env: { REVIEW_JOB: "failure" } })
  for (const { code, log } of [modelJob, publishJob]) {
    assert.equal(code, 1)
    assert.equal(reviewQuotaHit(log), true, log)
    assert.equal(reviewQuotaReset(log), "6am (UTC)")
  }
  assert.equal(publishJob.posted.length, 0)
  for (const { name } of [run, publish]) assert.equal(reviewCheckName(name, ["claude-review"]), true, name)
})

test("Claude 를 시작하지 못했거나 결과를 받지 못했거나 준비가 실패해도 체크는 이유와 함께 실패한다", (t) => {
  const { record, post } = stage(t)
  assert.match(post().outputs.reason, /결과를 받지 못했다/)
  record()
  assert.match(post().outputs.reason, /시작하지 못했다/)
  assert.match(post({ env: { REVIEW_PREPARE: "failure" } }).outputs.reason, /준비하지 못했다/)
  record({ result: answer() })
  assert.match(post({ env: { REVIEW_JOB: "failure" } }).outputs.reason, /성공하지 못했다/)
  assert.match(post({ head: BASE }).outputs.reason, /새 커밋이 올라왔다/)
})

test("base 를 바꾸기 전에 준비한 실행을 다시 돌리면, 새로 들어온 변경을 보지 않았으므로 게시하지 않고 실패한다", (t) => {
  const { record, post } = stage(t)
  record({ result: answer() })
  for (const needed of ["true", "false"]) {
    const { code, posted, outputs } = post({ moved: true, env: { REVIEW_NEEDED: needed } })
    assert.deepEqual([code, posted.length], [1, 0])
    assert.match(outputs.reason, /base 가 바뀌어.*실행 전체를 다시 돌린다/)
  }
})

test("끝까지 보지 못한 리뷰는 게시해도 체크가 실패한다", (t) => {
  const { record, post } = stage(t)
  record({ result: answer([], false) })
  const { code, posted } = post()
  assert.deepEqual([code, posted.length], [1, 1])
})

test("게시 job 만 다시 돌리면 같은 리뷰를 또 달지 않고 실행 전체를 다시 돌리라고 알린다", (t) => {
  const { record, post } = stage(t)
  record({ result: answer([found("P1")]) })
  const { code, posted, outputs } = post({ reviews: [marked(HEAD, KEY)] })
  assert.deepEqual([code, posted.length], [1, 0])
  assert.match(outputs.reason, /이미 게시했다.*실행 전체를 다시 돌린다/)
})

test("이미 리뷰한 커밋에서 Draft 와 Ready 를 오가면 모델을 다시 부르지 않고, 앞 지적이 없을 때만 성공한다", (t) => {
  const { call, post } = stage(t)
  const ready = call("prepare", { reviews: [marked(HEAD)], diff: "" })
  assert.equal(ready.code, 0)
  assert.equal(ready.outputs.needed, "false")
  const env = { REVIEW_NEEDED: "false", REVIEW_SKIPPED: ready.outputs.skipped }
  assert.equal(post({ reviews: [marked(HEAD)], env }).code, 0)
  const left = post({ reviews: [marked(HEAD)], threads: [node(9, false)], env })
  assert.equal(left.code, 1, "열린 막는 지적이 있으면 건너뛴 실행도 성공이 아니다")
  assert.equal(post({ reviews: [marked(HEAD, "0-0", [9])], threads: [node(9, false)], env }).code, 0, "고쳐졌다고 확인한 지적은 스레드가 열려 있어도 막지 않는다")
})

test("모델을 부르지 않은 실행을 게시할 때 확인하지 않은 닫힌 막는 지적이 있으면, 성공으로 바꾸지 않고 실행 전체를 다시 돌리라고 알린다", (t) => {
  const { post } = stage(t)
  const env = { REVIEW_NEEDED: "false", REVIEW_SKIPPED: "새로 볼 변경이 없다" }
  const { code, outputs } = post({ reviews: [marked(HEAD)], threads: [node(9, true)], env })
  assert.equal(code, 1)
  assert.match(outputs.reason, /닫혔지만 확인하지 않은 지적이 1건.*실행 전체를 다시 돌린다/)
  assert.equal(post({ reviews: [marked(HEAD, "0-0", [9])], threads: [node(9, true)], env }).code, 0, "확인이 끝난 지적은 막지 않는다")
  assert.equal(post({ reviews: [marked(HEAD)], threads: [node(9, true, "🟡 **P3** 제목")], env }).code, 0, "닫힌 P3 은 막지 않는다")
})

test("같은 커밋이라도 해결로 닫은 막는 지적은 근거가 맞는지 한 번 확인한다", (t) => {
  const { call } = stage(t)
  const scene = { reviews: [marked(HEAD)], diff: "", threads: [node(9, true)] }
  assert.equal(call("prepare", scene).outputs.needed, "true")
  assert.equal(call("prepare", { ...scene, reviews: [marked(HEAD, "0-0", [9])] }).outputs.needed, "false")
})

test("준비 단계는 범위와 입력 폴더를 채운 지시문을 부분마다 넘기고, 포크 PR 은 거절한다", (t) => {
  const { call } = stage(t)
  const { outputs } = call("prepare")
  assert.equal(outputs.needed, "true")
  assert.equal(outputs.head, HEAD)
  assert.equal(outputs.model, REVIEW_MODEL)
  const [part] = JSON.parse(outputs.matrix) as { number: number; label: string; prompt: string }[]
  assert.deepEqual([part.number, part.label], [1, ""])
  assert.match(part.prompt, /범위는 PR 전체이다/)
  assert.doesNotMatch(part.prompt, /\{\{/)
  const fork = call("prepare", { fork: true })
  assert.equal(fork.code, 1)
  assert.match(fork.outputs.reason, /포크 PR/)
})

test("볼 변경이 없어도 확인하지 않은 닫힌 지적이 있으면 모델을 부른다", () => {
  assert.equal(needsModel(0, []), false)
  assert.equal(needsModel(0, [thread()]), false)
  assert.equal(needsModel(0, [thread({ resolved: true })]), true)
  assert.equal(needsModel(1, []), true)
})

test("모델을 부르지 않은 까닭에 생성 파일뿐인 PR 을 리뷰했다고 적지 않는다", () => {
  assert.match(skipReason("incremental", 0), /새로 볼 변경이 없어/)
  assert.match(skipReason("incremental", 1), /새 변경이 생성 파일뿐/)
  assert.match(skipReason("full", 1), /리뷰하지 않는다/)
})

test("지난 리뷰 기록은 우리 봇의 가장 최근 것만 믿는다", () => {
  const by = (login: string, body: string) => ({ user: { login }, body })
  const bot = "github-actions[bot]"
  assert.equal(lastMark([by("someone", marked(HEAD))]), null)
  assert.equal(lastMark([by(bot, marked(HEAD)), by(bot, marked(BASE)), by(bot, "기록 없는 리뷰"), by("someone", marked(HEAD))])?.reviewed, BASE)
})

test("앞 지적은 우리 봇의 스레드만 보고, 저장소에 쓸 수 없는 사람의 답글은 모델에 주지 않는다", () => {
  const replied = node(2, true)
  const reply = (login: string, authorAssociation: string) => ({ databaseId: 90, url: "", body: "글", author: { login, __typename: "User" }, authorAssociation })
  replied.comments.nodes.push(reply("owner", "OWNER"), reply("stranger", "NONE"), reply("github-actions", "NONE"), reply("helper", "CONTRIBUTOR"))
  const threads = openThreads(
    [node(1, true), replied, node(3, false), node(4, false, undefined, "someone", "User"), node(5, false, undefined, "github-actions", "User"), node(6, true, "🟡 **P3** 제목")],
    [1, 3],
  )
  assert.deepEqual(
    threads.map(({ id }) => id),
    [2, 3],
  )
  assert.deepEqual(threads[0].replies, [{ author: "owner", body: "글" }])
})

test("나눈 부분은 자기 파일의 diff 와 지적만 받고 나머지 파일은 이름만 안다", () => {
  const changed = (path: string) => ({ path, hunks: [[{ kind: "+" as const, old: 0, now: 1, text: "가".repeat(100) }]] })
  const threads = [thread(), thread({ id: 2, path: "b.ts" }), thread({ id: 3, path: "없어진.ts" })]
  const parts = partInputs([changed("a.ts"), changed("b.ts"), changed("package-lock.json")], threads, 400)
  assert.deepEqual(
    parts.map((part) => [part.files, part.threads]),
    [
      [["a.ts"], [1, 3]],
      [["b.ts"], [2]],
    ],
  )
  assert.match(parts[1].diff, /^=== b\.ts\n/)
  assert.doesNotMatch(parts[1].diff, /a\.ts/)
  assert.match(parts[1].index, /^- b\.ts: diff\.txt 1~3줄\n- a\.ts: 다른 부분이 본다\n- package-lock\.json: 도구가 만든 파일/)
  assert.equal(partInputs([], []).length, 1, "볼 파일이 없어도 앞 지적을 확인할 부분 하나를 낸다")
})

test("다시 돌린 실행은 앞 준비에서 나온 부분의 결과를 쓰지 않는다", () => {
  const recorded = (key: string, number: number, used: string) => ({ key, number, result: `${key}${number}`, files: [], used, error: "" })
  const { results, used } = outputsOf([recorded("새", 1, "b, a"), recorded("새", 2, "a"), recorded("옛", 3, "c")], "새")
  assert.deepEqual([...results.keys()], [1, 2])
  assert.equal(used, "a, b")
  assert.equal(outputsOf([recorded("", 1, "a")], "").results.size, 0)
})

test("실제로 답한 모델을 적고, 답이 없으면 시작할 때 고른 모델을 적는다", () => {
  const init = { type: "system", subtype: "init", model: "고른 모델" }
  const said = (model: string) => ({ type: "assistant", message: { model } })
  assert.equal(modelsUsed([init, said("답한 모델"), said("<synthetic>"), said("이어 답한 모델"), said("답한 모델")]), "답한 모델, 이어 답한 모델")
  assert.equal(modelsUsed([init]), "고른 모델")
  assert.equal(modelsUsed([]), "읽지 못함")
})

test("답하지 못한 이유는 Claude Code 가 쓴 오류의 첫 줄이고, 모델이 쓴 글은 옮기지 않는다", () => {
  assert.equal(failureReason(limited, true), `Claude 가 답하지 못했다: ${LIMIT}`)
  assert.equal(failureReason(limited.slice(0, 1), true), `Claude 가 답하지 못했다: ${LIMIT}`, "결과 줄 없이 끝나도 읽는다")
  assert.match(failureReason([{ type: "result", subtype: "success", is_error: true, result: "Not logged in\n뒤의 줄" }], true), /: Not logged in$/)
  const said: Message = { type: "assistant", message: { model: REVIEW_MODEL, content: [{ type: "text", text: "모델의 글" }] } }
  assert.equal(failureReason([said, { type: "result", subtype: "success", result: "모델의 글" }], true), "Claude 가 구조화 출력을 내지 않았다(success)")
})

// ---- 워크플로 ----

const ALWAYS_READ = { contents: "read", "pull-requests": "read" }
const stepsOf = (job: Job, uses: string) => job.steps.filter((step) => step.uses?.startsWith(uses))

test("포크의 코드와 비밀값이 만나는 이벤트를 쓰지 않고, Ready 로 바뀌거나 base 가 바뀔 때 돈다", () => {
  assert.deepEqual(Object.keys(workflow.on).toSorted(), ["pull_request", "workflow_dispatch"])
  assert.deepEqual(workflow.on.pull_request.types, ["opened", "reopened", "ready_for_review", "synchronize", "edited"])
})

// 워크플로 표현식 하나를 JavaScript 로 계산한다. 이 파일이 쓰는 연산자는 두 언어에서 뜻이 같다
function evaluate(expression: string, github: object, inputs: object = {}): unknown {
  // oxlint-disable-next-line no-new-func, no-implied-eval
  return new Function("github", "inputs", `return (${expression.replace(/\s+/g, " ")})`)(github, inputs)
}

const pullEvent = (over: { draft?: boolean; state?: string; repo?: string; type?: string; action?: string } = {}) => ({
  event_name: "pull_request",
  repository: "o/r",
  event: {
    action: over.action ?? "synchronize",
    pull_request: { number: 7, state: over.state ?? "open", draft: over.draft ?? false, head: { repo: { full_name: over.repo ?? "o/r" } }, user: { type: over.type ?? "User" } },
  },
})

test("Draft, 닫힌 PR, 포크, 봇의 PR 은 준비 단계부터 건너뛰고 손으로 부른 실행은 돈다", () => {
  const runs = (github: object) => evaluate(prepare.if!, github)
  assert.equal(runs(pullEvent()), true)
  assert.equal(runs(pullEvent({ draft: true })), false)
  assert.equal(runs(pullEvent({ state: "closed", action: "edited" })), false)
  assert.equal(runs(pullEvent({ repo: "fork/r" })), false)
  assert.equal(runs(pullEvent({ type: "Bot" })), false)
  assert.equal(runs({ event_name: "workflow_dispatch", event: {} }), true)
})

test("Draft 실행은 돌던 리뷰와 묶음이 다르고, 새 커밋만 앞 리뷰를 취소하고 Ready 전환은 끝나기를 기다린다", () => {
  const { group, "cancel-in-progress": cancel } = workflow.concurrency
  const inner = (text: string) => text.replace(/^\$\{\{ | \}\}$/g, "")
  const key = (github: object) => group.replace(/\$\{\{ (.+?) \}\}/g, (_, expression: string) => String(evaluate(expression, github)))
  assert.equal(key(pullEvent()), "claude-review-7")
  assert.equal(key(pullEvent({ draft: true })), "claude-review-7-draft")
  assert.equal(evaluate(inner(cancel), pullEvent()), true)
  for (const action of ["ready_for_review", "edited"]) assert.equal(evaluate(inner(cancel), pullEvent({ action })), false, action)
  assert.equal(evaluate(inner(cancel), { event_name: "workflow_dispatch", event: {} }), true)
})

test("워크플로의 기본 권한은 비어 있고, 쓰기 권한은 게시하는 job 에만 있다", () => {
  assert.deepEqual(workflow.permissions, {})
  assert.deepEqual(Object.keys(workflow.jobs), ["prepare", "run", "publish"])
  assert.deepEqual(prepare.permissions, ALWAYS_READ)
  assert.deepEqual(run.permissions, ALWAYS_READ)
  assert.deepEqual(publish.permissions, { contents: "read", "pull-requests": "write", checks: "write" })
})

test("비밀값은 모델을 부르는 단계에만 주고, 다른 단계는 있는지만 받는다", () => {
  const uses = Object.values(workflow.jobs).flatMap((job) =>
    job.steps.flatMap((step) => [...JSON.stringify(step).matchAll(/\$\{\{([^}]*secrets\b[^}]*)\}\}/g)].map(([, expression]) => [step.id ?? step.name, expression.trim()])),
  )
  assert.deepEqual(uses, [
    ["claude", `secrets.${TOKEN}`],
    ["결과나 실패한 이유 기록", `secrets.${TOKEN} != ''`],
  ])
  assert.equal(source.match(/secrets[.[]/g)?.length, uses.length, "단계 밖에서 비밀값을 읽지 않는다")
})

test("모델은 읽기 도구만 갖고, action 은 이 job 의 읽기 토큰만 쓴다", () => {
  const [step] = stepsOf(run, "anthropics/claude-code-action")
  const args = String(step.with?.claude_args)
  assert.match(args, /^--tools Read,Grep,Glob$/m)
  assert.match(args, /^--permission-mode dontAsk$/m)
  assert.match(args, /^--setting-sources user$/m)
  assert.match(args, /^--disallowedTools "Read\(\/\/proc\/\*\*\),Read\(\.\/\.git\/\*\*\)"$/m)
  assert.equal(step.with?.github_token, "${{ github.token }}")
})

test("모든 action 은 커밋 SHA 로 고정하고, 받은 저장소에 토큰을 남기지 않는다", () => {
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps)
  for (const { uses } of steps) if (uses) assert.match(uses, /@[0-9a-f]{40}$/)
  for (const { uses, with: input } of steps) if (uses?.startsWith("actions/checkout@")) assert.equal(input?.["persist-credentials"], false)
})

test("리뷰 도구와 지시문은 기본 브랜치에서 받고, 게시하는 job 은 PR 의 코드를 받지 않는다", () => {
  const main = "${{ github.event.repository.default_branch }}"
  for (const job of [prepare, run]) {
    const tools = stepsOf(job, "actions/checkout").find((step) => step.with?.path === ".claude-review/tools")
    assert.equal(tools?.with?.ref, main)
    for (const { run: command } of job.steps) if (command) assert.match(command, /^node \.claude-review\/tools\/scripts\/pr\/claude-review\.ts (prepare|record) /)
  }
  assert.deepEqual(
    stepsOf(publish, "actions/checkout").map((step) => step.with?.ref),
    [main],
  )
  assert.doesNotMatch(JSON.stringify(publish), /refs\/pull|head_ref/)
})

test("받는 도구와 지시문의 기준 문서, 그 문서가 가리키는 파일이 저장소에 있다", () => {
  for (const job of [prepare, run]) {
    const listed = String(stepsOf(job, "actions/checkout")[1].with?.["sparse-checkout"]).trim().split("\n")
    for (const path of listed) assert.ok(existsSync(join(ROOT, path)), path)
    const prompt = readFileSync(join(ROOT, ".github/prompts/claude-review.md"), "utf8")
    const guide = /`\.claude-review\/tools(\/[^`]+)`/.exec(prompt)?.[1] ?? ""
    assert.ok(listed.includes(guide), guide)
    for (const [, link] of readFileSync(join(ROOT, guide), "utf8").matchAll(/\]\(\.\.(\/[^)#]+)/g)) assert.ok(listed.includes(link), link)
  }
})

test("리뷰 도구가 import 하는 파일을 워크플로가 모두 받고, 의존 설치가 필요한 패키지를 쓰지 않는다", () => {
  const listed = String(stepsOf(run, "actions/checkout")[1].with?.["sparse-checkout"]).trim().split("\n")
  for (const name of ["claude-review", "review-markdown", "review-range", "review-report"]) {
    for (const [, from] of readFileSync(join(import.meta.dirname, `${name}.ts`), "utf8").matchAll(/^import .* from "([^"]+)"$/gm)) {
      if (from.startsWith("node:")) continue
      assert.match(from, /^\.\.?\//, `${name}: ${from}`)
      const path = `/${relative(ROOT, join(import.meta.dirname, from))}`
      assert.ok(
        listed.some((entry) => path === entry || (entry.endsWith("/") && path.startsWith(entry))),
        path,
      )
    }
  }
})

test("앞 job 이 실패해도 게시 job 이 돌아 체크를 실패로 남기고, 건너뛴 준비 뒤에는 함께 건너뛴다", () => {
  assert.equal(publish.name, "claude-review")
  assert.deepEqual(publish.needs, ["prepare", "run"])
  const expression = publish.if!.replace(/^\$\{\{ | \}\}$/g, "")
  const runs = (result: string, needed: string) => new Function("cancelled", "needs", `return ${expression}`)(() => false, { prepare: { result, outputs: { needed } } })
  assert.equal(runs("failure", ""), true)
  assert.equal(runs("success", "true"), true)
  assert.equal(runs("success", "false"), true)
  assert.equal(runs("skipped", ""), false)
  assert.equal(runs("success", ""), false, "기본 브랜치에 도구가 없으면 성공으로 보이지 않게 건너뛴다")
})

test("주간 한도가 풀린 뒤에도 실패한 job 만 다시 돌리도록 입력과 결과를 한 주보다 오래 보관한다", () => {
  const uploads = [prepare, run].flatMap((job) => stepsOf(job, "actions/upload-artifact"))
  assert.equal(uploads.length, 2)
  for (const step of uploads) assert.ok(Number(step.with?.["retention-days"]) > 7)
})

test("수동으로 부른 실행은 머지 큐가 보는 앞 실행의 실패를 대신하도록, 모델 job 과 게시 job 의 체크를 PR HEAD 에 같은 결과로 남긴다", () => {
  const step = publish.steps.at(-1)!
  assert.match(step.if ?? "", /always\(\) && github\.event_name == 'workflow_dispatch'/)
  const names = /for name in ([\w -]+);/.exec(step.run ?? "")?.[1].split(" ")
  assert.deepEqual(names, [run.name, publish.name])
  assert.match(step.run ?? "", /-f name="\$name" -f head_sha="\$HEAD"/)
  assert.match(step.run ?? "", /-f conclusion="\$CONCLUSION"/)
})

test("모델 단계가 실패해도 이유를 기록하고 넘기며, 한 부분의 실패가 다른 부분을 멈추지 않는다", () => {
  const after = run.steps.slice(run.steps.findIndex(({ id }) => id === "claude") + 1)
  assert.equal(after.length, 2)
  for (const step of after) assert.equal(step.if, "${{ !cancelled() }}", step.name)
  assert.equal(run.strategy?.["fail-fast"], false)
})

test("job 이 읽는 준비 단계의 출력을 준비 단계가 모두 낸다", (t) => {
  const { outputs } = stage(t).call("prepare")
  const listed = Object.keys(prepare.outputs ?? {})
  assert.deepEqual(listed.toSorted(), Object.keys(outputs).toSorted())
  for (const [, name] of source.matchAll(/needs\.prepare\.outputs\.(\w+)/g)) assert.ok(listed.includes(name), name)
})
