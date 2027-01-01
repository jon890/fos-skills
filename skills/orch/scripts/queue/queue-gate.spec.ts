// `orch queue gate`(queue/gate.ts)가 머지 큐와 같은 조건을 같은 이유로 판정하는지 본다.
// 가짜 git 은 merge-queue.spec.ts 와 같은 본문을 쓴다(tests/fixtures/queue-fake-git.ts). GitHub 는 메모리 모델이 답한다.
// 두 실행기는 테스트 프로세스 안에서 부른다(tests/helpers/queue-world.ts). 자식 프로세스를 띄우지 않는다.

import { splitNext } from "../lib/help/next.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { withReviewSource } from "../lib/pr/fallback-review.ts"
import { evidence, trust } from "../../tests/fixtures/fallback-review.ts"
import { declinedAnswer, readAcceptedHeads } from "../lib/pr/merge-readiness.ts"
import { gateLines } from "./gate.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { callIn, gateIn, queueIn } from "../../tests/helpers/queue-world.ts"
import type { Bins, Done } from "../../tests/helpers/queue-world.ts"
import { statefulRun, withFakeState } from "../../tests/fixtures/merge-queue-run.ts"
import { main as mergeQueueMain } from "./merge_queue.ts"
import { main as reviewRequest } from "./review-request.ts"
import { BOT, BOT_SETTING, REVIEWED_AT, receipt } from "../../tests/fixtures/codex-review.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"

const HEAD = "a".repeat(40)

type Json = Record<string, unknown>
type Ctx = { tmp: string; env: NodeJS.ProcessEnv; bins: Bins; writeState: (state: Json) => void }

const FAKE_ORCA = `const fs = require('node:fs')
const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
const command = process.argv[3]
const result = command === 'run-current' ? {run:null}
  : command === 'run-list' ? {runs:[{id:'run_decision',coordinator_handle:'term_coordinator'}]}
  : command === 'list' ? {terminals:[{handle:'term_coordinator',agentIdentity:'codex'}]}
  : command === 'run-show' ? {run:{id:'run_decision',coordinator_handle:'term_coordinator'}}
  : command === 'inbox' ? {messages:state.orcaMessages || []}
  : command === 'worker-list' ? {workers:state.orcaWorkers || [],scope:{source:'all'},page:{}}
  : {message:{id:'notice'}}
console.log(JSON.stringify({ok:true,result}))
`

function setup(t: TestContext): Ctx {
  const tmp = mkdtempSync(join(tmpdir(), "queue-gate-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const stateFile = join(tmp, "state.json")
  const sweep = join(tmp, "sweep.py")
  writeFileSync(sweep, "import sys\n")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA: "orca",
    NOTICE_LOG: join(tmp, "notices.jsonl"),
    FAKE_STATE: stateFile,
    FAKE_LOG: join(tmp, "log.txt"),
    FAKE_GH_CALLS: join(tmp, "gh-calls.txt"),
    FAKE_PORT_CALLS: join(tmp, "port-calls.txt"),
    FAKE_REMOTE_HEAD: HEAD,
    MERGE_QUEUE_FAKE_GIT: "1",
    MERGE_QUEUE_SLEEP_SCALE: "0",
    CLEANUP_SWEEP: sweep,
    // 머신 정책은 HOME 이 아니라 OS 사용자 홈에서 읽어, 이 값이 없으면 실제 ~/.config/orch/peer-boundary.json 의 장치 이름이 낱말 검사에 끼어든다
    ORCH_MULTI_MAC_POLICY: join(tmp, "peer-boundary.json"),
  }
  delete env.GH
  delete env.ORCH_DIR
  // 기능 PR 로 읽히는 지시서. 기능 PR 이어도 본문의 완료 근거 블록은 보지 않는다
  mkdirSync(join(tmp, ".orch", "specs"), { recursive: true })
  writeFileSync(join(tmp, ".orch", "specs", "feature.md"), "브랜치: `feat`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n")
  return { tmp, env, bins: { git: FAKE_GIT, orca: FAKE_ORCA }, writeState: (state) => writeFileSync(stateFile, JSON.stringify(state)) }
}

// 가짜 상태 파일에는 REST 답의 칸이 없다. PR 커밋 목록만 이 테스트가 답한다. undefined 면 조회 실패다
function answerCommits(t: TestContext, rows: () => unknown): void {
  type Answer = (method: string, args: unknown[], call: unknown, host: string, value: () => unknown) => unknown
  const model = MemoryGitHub.prototype as unknown as { answer: Answer }
  const answer = model.answer
  t.mock.method(model, "answer", function (this: unknown, method: string, args: unknown[], call: unknown, host: string, value: () => unknown) {
    const commits = method === "repos.rest" && String(args[1]).endsWith("/pulls/1/commits?per_page=100")
    return answer.call(this, method, args, call, host, commits ? rows : value)
  })
}

// PR 본문은 자유 형식이다. 머지 전 검사는 이 글로 판정하지 않는다
const BODY = `## 검증
- 인수 검증 통과: REQ1 실행 기록
- 문서 대조: 설계 대조
- 독립 리뷰: 리뷰 결과 링크
- 후속 검증: 없음

검증 결과는 자유 형식으로 적는다`

function pr(over: Json = {}): Json {
  return {
    state: "OPEN",
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
    mergeable: "MERGEABLE",
    url: "https://git.example.com/owner/repo/pull/1",
    headRefName: "feat",
    baseRefName: "main",
    headRefOid: HEAD,
    isCrossRepository: false,
    body: BODY,
    ...over,
  }
}

const publicationUrl = "https://git.example.com/owner/repo/actions/runs/12/job/33"

function publication(output = "리뷰를 게시했다: https://git.example.com/owner/repo/pull/1#pullrequestreview-123") {
  const name = "claude-review"
  const job = { name, head_sha: HEAD, conclusion: "success", status: "completed", run_attempt: 1 }
  return {
    _runs: { "12": { ...job, path: ".github/workflows/claude-review.yml", head_sha: HEAD, event: "pull_request" } },
    _jobs: { "33": { ...job, run_id: 12 } },
    _check_runs: { "33": { ...job, details_url: publicationUrl, app: { slug: "github-actions" }, output: { summary: null } } },
    _job_logs: {
      "33": `##[group]Run node scripts/pr/claude-review.ts publish .claude-review/result
  PR_NUMBER: 1
  REVIEW_HEAD: ${HEAD}
##[endgroup]
${output}
Post job cleanup.`,
    },
  }
}

const FAILED = [{ status: "COMPLETED", conclusion: "FAILURE" }]

// 머지 전 검사를 메모리 모델로 돌린다. 가짜 gh 실행 파일은 한 번도 불리지 않아야 한다
async function gate(c: Ctx, state: Json, threads: number | string, extra: string[] = []): Promise<Done> {
  c.writeState(state)
  const r = await gateIn(["--repo", c.tmp, "--threads-cmd", `echo ${threads}`, ...extra, "1"], c.env, c.bins)
  assert.equal(readIf(c.env.FAKE_GH_CALLS!), "", `머지 전 검사가 gh 실행 파일을 띄웠다:\n${both(r)}`)
  return r
}

function readIf(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : ""
}

function methods(c: Ctx): string[] {
  return portCalls(c).map((call) => call.method)
}

// 메모리 모델이 받은 호출. 메서드 이름과 인자를 차례대로 준다
function portCalls(c: Ctx): { method: string; args: unknown[] }[] {
  return readIf(c.env.FAKE_PORT_CALLS!)
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [method, args] = line.split("\t")
      return { method, args: JSON.parse(args) as unknown[] }
    })
}

function queue(c: Ctx, state: Json, threads: number | string, extra: string[] = []): Promise<Done> {
  c.writeState(state)
  return queueIn(["--repo", c.tmp, "--threads-cmd", `echo ${threads}`, "--no-sweep", "--stop-on-hold", ...extra, "1"], c.env, c.bins)
}

function both(r: Done): string {
  return `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
}

// 로그에서 머지 호출만 고른다. git 줄의 merge-base 와, 경로 끝이 pr 인 임시 디렉터리 인자는 머지가 아니다
function mergedLines(log: string): string[] {
  return log.split("\n").filter((line) => {
    const tokens = line.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0 || tokens[0] === "git") return false
    return tokens[0] === "pulls.merge" || (tokens[0] === "pr" && tokens[1] === "merge") || (tokens[0] === "gh" && tokens[1] === "pr" && tokens[2] === "merge")
  })
}

// 판정 줄 다음의 이유 줄을 `; ` 로 이은 것
function gateReason(r: Done): string {
  return r.stdout
    .split("\n")
    .slice(1)
    .filter((line) => line.startsWith("  "))
    .map((line) => splitNext(line.trim()).head)
    .join("; ")
}

// 큐가 낸 첫 STOP 이나 CONFLICT 줄의 이유
function queueReason(r: Done): string {
  const line = r.stdout.split("\n").find((l) => /^(STOP|CONFLICT) 1 /.test(l))
  assert.ok(line, `STOP 이나 CONFLICT 줄이 없다:\n${both(r)}`)
  return splitNext(line).head.replace(/^(STOP|CONFLICT) 1 /, "")
}

describe("orch queue gate", () => {
  test("통과하면 GATE-OK 한 줄과 종료 코드 0 이다", async (t) => {
    const c = setup(t)
    const r = await gate(c, { "1": pr() }, 0)
    assert.equal(r.code, 0, both(r))
    assert.equal(
      r.stdout
        .trim()
        .split("\n")
        .filter((line) => line.startsWith("GATE-"))
        .join("\n"),
      "GATE-OK 1",
    )
  })

  test("제거된 --skipped-is-missing 플래그를 거절한다", async (t) => {
    const c = setup(t)
    const r = await gate(c, { "1": pr() }, 0, ["--skipped-is-missing"])
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /모르는 옵션: --skipped-is-missing/)
  })

  test("Ready PR 의 지시서, 본문, 보드에 옛 보류 줄이 있어도 머지한다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "specs", "spec-hold.md"), "브랜치: `feat`\n머지 보류: 지시서 이유\n")
    const board = join(c.tmp, "board.json")
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ finish: { board } }))
    writeFileSync(board, JSON.stringify({ items: [{ id: "job", status: "doing", pr: "#1", next: ["머지 보류: 보드 이유"] }] }))
    const state = { "1": pr({ body: `${BODY}\n- 머지 보류: 본문 이유\n` }) }
    const g = await gate(c, state, 0)
    assert.equal(g.code, 0, both(g))
    assert.match(g.stdout, /^GATE-OK 1$/m)
    assert.doesNotMatch(g.stdout, /^HOLD /m)
    const q = await queue(c, state, 0)
    assert.equal(q.code, 0, both(q))
    assert.match(readFileSync(c.env.FAKE_LOG!, "utf8"), /pulls\.merge/)
  })

  test("지시서 폴더를 읽을 수 없어도 Ready PR 의 머지 판단을 계속한다", async (t) => {
    const c = setup(t)
    const specs = join(c.tmp, "unreadable-specs")
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ finish: { specs_dir: specs } }))
    writeFileSync(specs, "")
    const state = { "1": pr() }
    const g = await gate(c, state, 0)
    assert.equal(g.code, 0, both(g))
    assert.match(g.stdout, /^GATE-OK 1$/m)
    assert.doesNotMatch(g.stdout, /^HOLD /m)
    const q = await queue(c, state, 0)
    assert.equal(q.code, 0, both(q))
  })

  test("Draft 는 머지 전 검사를 통과하고 머지 큐는 체크를 읽기 전에 보류한다", async (t) => {
    const c = setup(t)
    const state = { "1": pr({ isDraft: true }) }
    const g = await gate(c, state, 0)
    assert.equal(g.code, 0, both(g))
    assert.match(g.stdout, /^GATE-OK 1$/m)
    assert.match(g.stdout, /^HOLD draft PR 이다\. Ready 로 바꾸기 전에는 머지하지 않는다$/m)
    const log = c.env.FAKE_LOG!
    writeFileSync(log, "")
    const q = await queue(c, state, 0)
    assert.equal(q.code, 1, both(q))
    assert.match(q.stdout, /^GATE-HOLD draft PR 이다\. Ready 로 바꾸기 전에는 머지하지 않는다$/m)
    assert.equal(queueReason(q), "draft PR 이다. Ready 로 바꾸기 전에는 머지하지 않는다")
    assert.doesNotMatch(readFileSync(log, "utf8"), /statusCheckRollup|(^|\n)pr update-branch|(^|\n)pulls\.updateBranch/)
    assert.deepEqual(mergedLines(readFileSync(log, "utf8")), [])
  })

  test("정수가 아닌 스레드 출력은 머지 전 검사와 큐에서 조회 실패다", async (t) => {
    const c = setup(t)
    const state = { "1": pr() }
    const g = await gate(c, state, "unknown")
    assert.equal(g.code, 1, both(g))
    assert.equal(gateReason(g), "스레드 조회 실패")
    const q = await queue(c, state, "unknown")
    assert.equal(q.code, 1, both(q))
    assert.equal(queueReason(q), "스레드 조회 실패")
  })

  test("Draft 상태에서도 CI 와 미해결 스레드 이유를 모두 내고 실패한다", async (t) => {
    const c = setup(t)
    const r = await gate(c, { "1": pr({ isDraft: true, statusCheckRollup: FAILED }) }, 2)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^GATE-FAIL 1$/m)
    assert.match(r.stdout, /실패한 체크 1 개/)
    assert.match(r.stdout, /미해결 리뷰 스레드 2 개/)
    assert.match(r.stdout, /^HOLD draft PR/m)
  })

  describe("묶기를 켠 저장소의 Draft", () => {
    const passedLint = { name: "Lint", status: "COMPLETED", conclusion: "SUCCESS" }
    const skippedTests = { name: "Tests", status: "COMPLETED", conclusion: "SKIPPED" }
    const failedLint = { ...passedLint, conclusion: "FAILURE" }
    const setBatch = (c: Ctx, enabled: boolean) =>
      writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { block_skipped_required: true, required: ["Tests"], batch: { enabled, risky_paths: ["src/auth/**"] } } }))

    for (const [name, rollup, hold] of [
      ["체크가 없으면", [], /^HOLD Draft 에 필수 체크가 나타나지 않았다\(Tests\)/m],
      ["필수 체크가 나타나지 않으면", [passedLint], /^HOLD Draft 에 필수 체크가 나타나지 않았다\(Tests\)/m],
      ["필수 체크를 건너뛰었으면", [skippedTests, passedLint], /^HOLD Draft 에서 필수 체크를 건너뛰었다\(Tests\)/m],
    ] as [string, Json[], RegExp][]) {
      for (const wait of [[], ["--wait", "--missing-timeout", "1"]]) {
        test(`${name} HOLD 로 알리고 통과한다${wait.length > 0 ? "(--wait)" : ""}. 묶기를 끄면 막는다`, async (t) => {
          const c = setup(t)
          const state = { "1": pr({ isDraft: true, statusCheckRollup: rollup }) }
          setBatch(c, true)
          const on = await gate(c, state, 0, wait)
          assert.equal(on.code, 0, both(on))
          assert.match(on.stdout, /^GATE-OK 1$/m)
          assert.match(on.stdout, hold)
          setBatch(c, false)
          const off = await gate(c, state, 0, wait)
          assert.equal(off.code, 1, both(off))
          assert.doesNotMatch(off.stdout, /^HOLD Draft 에/m)
        })
      }
    }

    test("실패한 체크는 건너뛴 필수 체크와 함께 있어도 막는다", async (t) => {
      const c = setup(t)
      setBatch(c, true)
      const state = { "1": pr({ isDraft: true, statusCheckRollup: [skippedTests, failedLint] }) }
      for (const wait of [[], ["--wait"]]) {
        const r = await gate(c, state, 0, wait)
        assert.equal(r.code, 1, both(r))
        assert.match(r.stdout, /^ {2}실패한 체크 1 개: Lint\(FAILURE\)/m)
      }
    })

    test("--wait 는 필수 체크를 건너뛰었어도 도는 체크가 끝날 때까지 기다리고, 한도에 닿으면 GATE-PENDING 이다", async (t) => {
      const c = setup(t)
      setBatch(c, true)
      const running = { name: "Lint", status: "IN_PROGRESS" }
      const flags = ["--wait", "--max-wait", "40", "--check-timeout", "1"]
      const state = { "1": pr({ isDraft: true, statusCheckRollup: [skippedTests, running] }) }
      const first = await gate(c, state, 0, flags)
      assert.equal(first.code, 3, both(first))
      assert.match(first.stdout, /^GATE-PENDING 1$/m)
      const second = await gate(c, state, 0, flags)
      assert.equal(second.code, 1, both(second))
      assert.match(second.stdout, /체크가 아직 끝나지 않았다\(진행 중 1/)
    })
  })

  test("걸리면 GATE-FAIL 과 이유를 한 줄씩 내고 종료 코드 1 이다. 이유는 모두 모은다", async (t) => {
    const c = setup(t)
    const r = await gate(c, { "1": pr({ statusCheckRollup: FAILED, body: "<!-- fos-feature-evidence -->" }) }, 2)
    assert.equal(r.code, 1, both(r))
    const lines = r.stdout
      .trim()
      .split("\n")
      .filter((line) => /^GATE-|^ {2}\S/.test(line))
    assert.deepEqual(lines, [
      "GATE-FAIL 1",
      "  실패한 체크 1 개. 실패 로그는 orch ci log 1 로 본다. 다음: 원인을 고쳐 push 한 뒤 다시 검사한다",
      "  미해결 리뷰 스레드 2 개. 다음: 지적을 반영해 push 하고 스레드를 해결한 뒤 다시 검사한다",
    ])
  })

  test("리뷰 설정이 없으면 경고하면서 통과한다", async (t) => {
    const c = setup(t)
    const result = await gate(c, { "1": pr() }, 0)
    assert.equal(result.code, 0, both(result))
    assert.match(result.stdout, /^GATE-OK 1$/m)
    assert.match(result.stderr, /리뷰 영수증 검사가 꺼져 있다.*trusted_bots.*review_checks/)
  })

  test("리뷰 설정이 없으면 이 PR 에 리뷰한 봇과 코디네이터가 넣을 설정 명령을 함께 알린다", async (t) => {
    const c = setup(t)
    const result = await gate(c, { "1": pr({ bot_review: { comments: [receipt(HEAD)] } }) }, 0)
    assert.equal(result.code, 0, both(result))
    assert.match(result.stderr, /^이 PR 에 리뷰나 댓글을 남긴 봇: chatgpt-codex-connector\[bot\]$/m)
    assert.match(
      result.stderr,
      /^코디네이터가 넣을 설정: orch config set queue\.auto_review '\{"trusted_bots":\[\{"login":"chatgpt-codex-connector\[bot\]",.*"request_comment":"@codex review"\}\]\}' --json$/m,
    )
  })

  // 사용자 결정 2026-11-24: 리뷰 댓글 문구로 판정하지 않는다. 봇 영수증이나 리뷰 체크만 본다
  test("리뷰 댓글의 문구만으로는 통과하지 않는다. 옛 문구 판정 키만 있으면 리뷰 설정이 없는 것과 같다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { pass: "PASS", block: "BLOCK", require: ["verdict-on-head"] } } }))
    const blocked = await gate(c, { "1": pr({ reviews: [{ body: "BLOCK", submittedAt: "2026-01-01T00:00:00Z", commit: { oid: HEAD } }], comments: [] }) }, 0)
    assert.equal(blocked.code, 0, both(blocked))
    assert.match(blocked.stderr, /리뷰 영수증 검사가 꺼져 있다/)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"] } } }))
    const phrase = await gate(
      c,
      { "1": pr({ reviews: [{ body: "PASS", submittedAt: "2026-01-01T00:00:00Z", commit: { oid: HEAD } }], comments: [{ body: "판정: 머지 가능", createdAt: "2026-01-01T00:00:00Z" }] }) },
      0,
    )
    assert.equal(phrase.code, 1, both(phrase))
    assert.doesNotMatch(phrase.stderr, /리뷰 영수증 검사가 꺼져 있다/)
    assert.match(gateReason(phrase), /HEAD aaaaaaaa 에 리뷰 체크\(claude-review\) 성공이 없다/)
  })

  test("리뷰 체크가 지금 HEAD 에서 success 면 통과하고, 실패나 진행 중이면 막는다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"] } } }))
    const rollup = (conclusion: string | null, status = "COMPLETED") => [
      { status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "claude-review", status, conclusion, detailsUrl: publicationUrl },
    ]
    const passed = await gate(c, { ...publication(), "1": pr({ statusCheckRollup: rollup("SUCCESS") }) }, 0)
    assert.equal(passed.code, 0, both(passed))
    for (const [conclusion, status] of [
      ["FAILURE", "COMPLETED"],
      [null, "IN_PROGRESS"],
    ] as const) {
      const r = await gate(c, { "1": pr({ statusCheckRollup: rollup(conclusion, status) }) }, 0)
      assert.equal(r.code, 1, both(r))
    }
  })

  test("skip_authors 의 봇 PR 은 건너뛴 리뷰 체크로 막지 않고 gate 와 머지 큐가 근거 줄을 낸다. 같은 이름의 사람은 막는다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"], skip_authors: ["release-bot[bot]"] } } }))
    const state = (author: Json) => ({
      "1": pr({
        author,
        statusCheckRollup: [
          { status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "claude-review", status: "COMPLETED", conclusion: "SKIPPED" },
        ],
      }),
    })
    const note = "리뷰 체크 claude-review 건너뜀 인정(작성자 app/release-bot, queue.auto_review.skip_authors)"
    let author: Json | null = { login: "release-bot[bot]", type: "Bot" }
    answerCommits(t, () => (author ? [[{ sha: HEAD, author, committer: author, parents: [{ sha: "0".repeat(40) }] }]] : undefined))
    const human = state({ login: "release-bot", is_bot: false })
    const blocked = await gate(c, human, 0)
    assert.equal(blocked.code, 1, both(blocked))
    assert.match(gateReason(blocked), /리뷰 체크\(claude-review\) 성공이 없다/)
    const held = await queue(c, human, 0)
    assert.notEqual(held.code, 0, both(held))
    const bot = state({ login: "app/release-bot", is_bot: true })
    const passed = await gate(c, bot, 0)
    assert.equal(passed.code, 0, both(passed))
    assert.ok(passed.stdout.includes(note), both(passed))
    const merged = await queue(c, bot, 0)
    assert.equal(merged.code, 0, both(merged))
    assert.ok(merged.stdout.includes(`경고: 1 ${note}`), both(merged))
    for (const [who, reason] of [
      [{ login: "worker", type: "User" }, "봇이 아닌 커밋이 있어 리뷰가 필요하다(다른 작성자(worker)의 커밋 aaaaaaaa 이 섞였다)"],
      [null, "#1 의 커밋 작성자를 확인하지 못했다"],
    ] as const) {
      author = who
      for (const done of [await gate(c, bot, 0), await queue(c, bot, 0)]) {
        assert.notEqual(done.code, 0, both(done))
        assert.ok(both(done).includes(reason), both(done))
        assert.ok(!both(done).includes(note), both(done))
      }
    }
  })

  describe("자동 리뷰 체크의 사용 한도 실패", () => {
    const JOB = "22"
    const reviewRow = (name = "claude-review") => ({ name, status: "COMPLETED", conclusion: "FAILURE", detailsUrl: `https://git.example.com/owner/repo/actions/runs/11/job/${JOB}` })
    const quotaPr = (name?: string) => pr({ statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }, reviewRow(name)], bot_review: { comments: [receipt(HEAD)] } })
    const QUOTA_LOG = "2026-12-11T00:00:00Z Claude AI usage limit reached|1765400000\nError: process exited with code 1"
    const NOTE = "자동 리뷰 한도, 코디네이터 리뷰로 대신: claude-review"
    const configure = (c: Ctx) => writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"] } } }))

    const previous = "b".repeat(40)
    const intervening = "c".repeat(40)
    const reviewStatus = { context: "claude-review", state: "ERROR", targetUrl: "https://git.example.com/owner/repo/actions/runs/1701700" }
    const firstRollup = [reviewStatus, { ...reviewRow("claude-review-run"), detailsUrl: "https://git.example.com/owner/repo/actions/runs/1701690/job/4888423" }]
    const nextRollup = [
      { name: "claude-review-run", status: "COMPLETED", conclusion: "SKIPPED" },
      { name: "claude-review-carry-over", status: "COMPLETED", conclusion: "SUCCESS" },
    ]
    const quotaFixture = (rollup: Json[], comments: Json[] = [], reviewed = HEAD, check = "claude-review"): Json => ({
      "1": pr({ statusCheckRollup: rollup, commits: [{ oid: previous }, { oid: intervening }, { oid: HEAD }], bot_review: { comments: [...comments, receipt(reviewed)] } }),
      _quota_api: {
        [`commits/${intervening}/status`]: { statuses: [] },
        [`commits/${previous}/status`]: { statuses: [{ context: check, state: "error", target_url: reviewStatus.targetUrl, created_at: "2026-12-13T08:23:56Z" }] },
        "actions/runs/1701700/jobs?per_page=100": {
          jobs: [{ id: 4888498, name: `${check}-run`, conclusion: "failure", html_url: "https://git.example.com/owner/repo/actions/runs/1701700/job/4888498" }],
        },
        "actions/runs/1701690": { workflow_id: 91 },
        "actions/runs/1701700": { workflow_id: 91 },
        "collaborators/coordinator/permission": { permission: "write" },
      },
      _job_logs: { "4888423": "Claude CLI 응답 OK\nProcess completed with exit code 1.", "4888498": "2026-12-13T08:23:56.7248202Z You've hit your weekly limit · resets Dec 17, 5pm (Asia/Seoul)" },
    })

    // 머지 전 검사는 메모리 모델로, 머지 큐는 가짜 gh 대신 _quota_api 를 돌려주는 함수 가짜로 돈다(머지 큐 쪽은 PR2 에서 바뀐다)
    async function runQuotaFixture(c: Ctx, state: Json, mode: "gate" | "queue" = "gate", flags: string[] = [], now = "2026-12-13T09:30:00Z"): Promise<Done> {
      if (mode === "gate") {
        c.env.FAKE_NOW = now
        try {
          return await gate(c, state, 0, flags)
        } finally {
          delete c.env.FAKE_NOW
        }
      }
      c.writeState(state)
      // 머지 큐는 가짜 상태를 메모리 모델로 옮겨 돈다(withFakeState). _quota_api 의 저장소 응답도 메모리 모델이 답한다
      const argv = ["--repo", c.tmp, "--threads-cmd", "echo 0", "--no-sweep", "--stop-on-hold", "--review-timeout", "0", ...flags, "1"]
      const at = Date.parse(now)
      return callIn(
        () => {
          Date.now = () => at
          return withFakeState("0", () => mergeQueueMain(argv, statefulRun(true)))
        },
        c.env,
        c.bins,
      )
    }

    test("첫 커밋의 리뷰 상태가 가리키는 재실행 로그에서 주간 한도를 확인한다", async (t) => {
      const c = setup(t)
      configure(c)
      for (const flags of [[], ["--wait"]]) {
        const r = await runQuotaFixture(c, quotaFixture(firstRollup), "gate", flags)
        assert.equal(r.code, 0, both(r))
        assert.ok(r.stdout.includes(NOTE), both(r))
      }
    })

    test("다른 워크플로에서 같은 이름의 job 이 실패하면 리뷰 재실행의 한도로 덮지 않는다", async (t) => {
      const c = setup(t)
      configure(c)
      const fixture = quotaFixture(firstRollup)
      const api = fixture._quota_api as Json
      api["actions/runs/1701690"] = { workflow_id: 92 }
      const r = await runQuotaFixture(c, fixture)
      assert.equal(r.code, 1, both(r))
      assert.match(gateReason(r), /claude-review-run\(FAILURE\)/)
    })

    test("새 커밋에 리뷰 상태가 없어도 같은 PR 의 이전 주간 한도가 유효하면 코디네이터 리뷰를 안내한다", async (t) => {
      const c = setup(t)
      configure(c)
      const stale = await runQuotaFixture(c, quotaFixture(nextRollup, [], previous))
      assert.equal(stale.code, 1, both(stale))
      assert.match(gateReason(stale), /Codex/)
      const r = await runQuotaFixture(c, quotaFixture(nextRollup))
      assert.equal(r.code, 0, both(r))
      assert.ok(r.stdout.includes(NOTE), both(r))
      const expired = await runQuotaFixture(c, quotaFixture(nextRollup), "gate", [], "2026-12-17T08:00:00Z")
      assert.equal(expired.code, 1, both(expired))
      assert.match(gateReason(expired), /리뷰 체크\(claude-review\) 성공이 없다/)
    })

    test("접미사가 있는 Claude 체크의 앞 한도도 준비 단계 성공과 옛 영수증으로 넘기지 않는다", async (t) => {
      const c = setup(t)
      const check = "claude-review-backend"
      const prepare = { name: "claude-review-prepare", status: "COMPLETED", conclusion: "SUCCESS" }
      writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: [check, prepare.name] } } }))
      const skipped = { name: `${check}-run`, status: "COMPLETED", conclusion: "SKIPPED" }
      for (const rows of [[skipped], [skipped, prepare]]) {
        const stale = await runQuotaFixture(c, quotaFixture(rows, [], previous, check))
        assert.equal(stale.code, 1, both(stale))
        assert.match(gateReason(stale), /Codex/)
        const current = await runQuotaFixture(c, quotaFixture(rows, [], HEAD, check))
        assert.equal(current.code, 0, both(current))
      }
    })

    test("머지 큐는 지금 커밋에 쓰기 권한을 가진 사람이 남긴 리뷰 확인이 있어야 주간 한도를 넘긴다", async (t) => {
      const c = setup(t)
      configure(c)
      const confirmation = (head: string, login = "coordinator") => ({ author: { login, __typename: "User" }, body: `<!-- orch-review-cap-confirm:${head} -->` })
      for (const comment of [confirmation(previous), confirmation(HEAD, "reader")]) {
        const stopped = await runQuotaFixture(c, quotaFixture(nextRollup, [comment]), "queue")
        assert.equal(stopped.code, 1, both(stopped))
        assert.match(queueReason(stopped), /코디네이터 확인 필요/)
      }
      for (const rollup of [firstRollup, nextRollup]) {
        const merged = await runQuotaFixture(c, quotaFixture(rollup, [confirmation(HEAD)]), "queue")
        assert.equal(merged.code, 0, both(merged))
        assert.match(merged.stdout, /MERGED/)
      }
    })

    for (const wait of [false, true]) {
      test(`한도 문구가 로그에 있는 리뷰 체크 실패는 통과로 보이고 대신한다는 줄을 낸다${wait ? "(--wait)" : ""}`, async (t) => {
        const c = setup(t)
        configure(c)
        const r = await gate(c, { "1": quotaPr(), _job_logs: { [JOB]: QUOTA_LOG } }, 0, wait ? ["--wait"] : [])
        assert.equal(r.code, 0, both(r))
        // 시각 붙은 진행 줄은 빼고 판정 줄과 알림 줄만 본다
        assert.deepEqual(
          r.stdout
            .trim()
            .split("\n")
            .filter((line) => !/^\d\d:\d\d /.test(line)),
          ["GATE-OK 1", NOTE],
        )
      })
    }

    test("색상으로 나뉜 주간 한도 문구가 있는 리뷰 로그를 읽어 통과한다", async (t) => {
      const c = setup(t)
      configure(c)
      const log = "You've hit your \x1b[33mweekly\x1b[0m limit · resets \x1b[36m6am\x1b[0m"
      const r = await gate(c, { "1": quotaPr(), _job_logs: { [JOB]: log } }, 0)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /GATE-OK 1/)
      assert.ok(r.stdout.includes(NOTE))
    })

    // gh 가 색상 제어 문자 옵션을 거절할 때 옵션 없이 다시 읽는 것은 gh CLI 의 동작이라 gh-port.spec.ts 가 본다

    for (const [scenario, run, log, expected] of [
      ["같은 실행의 리뷰 job 이 한도로 실패하면 커밋 상태 오류도 한도로 본다", 11, QUOTA_LOG, 0],
      ["같은 실행의 리뷰 job 이 검토 지적으로 실패하면 커밋 상태 오류가 남는다", 11, "Error: review found blocking issues", 1],
      ["같은 실행의 리뷰 job 로그를 읽지 못하면 커밋 상태 오류가 남는다", 11, undefined, 1],
      ["다른 실행의 리뷰 job 이 한도로 실패해도 커밋 상태 오류가 남는다", 12, QUOTA_LOG, 1],
    ] as const) {
      test(scenario, async (t) => {
        const c = setup(t)
        configure(c)
        const status = { context: "claude-review", state: "ERROR", targetUrl: `https://git.example.com/owner/repo/actions/runs/${run}` }
        const rollup = [status, reviewRow()]
        const r = await gate(c, { "1": pr({ statusCheckRollup: rollup, bot_review: { comments: [receipt(HEAD)] } }), _job_logs: { [JOB]: log } }, 0)
        assert.equal(r.code, expected, both(r))
        if (expected === 0) assert.ok(r.stdout.includes(NOTE))
        else assert.match(both(r), /claude-review/)
      })
    }

    test("한도 문구가 체크 실행 요약에 있으면 로그를 읽지 않고 통과로 본다", async (t) => {
      const c = setup(t)
      configure(c)
      const r = await gate(c, { "1": quotaPr(), _check_runs: { [JOB]: { output: { title: "Review failed", summary: "You've hit your limit · resets 3pm" } } } }, 0)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, new RegExp(`^${NOTE}$`, "m"))
      assert.ok(!methods(c).includes("checks.jobLog"), `job 로그를 읽었다: ${methods(c)}`)
    })

    test("한도가 아닌 리뷰 체크 실패는 그대로 실패다", async (t) => {
      const c = setup(t)
      configure(c)
      const r = await gate(c, { "1": quotaPr(), _job_logs: { [JOB]: "Error: review found blocking issues" } }, 0)
      assert.equal(r.code, 1, both(r))
      assert.match(gateReason(r), /실패한 체크 1 개: claude-review\(FAILURE\)/)
      assert.match(gateReason(r), /HEAD aaaaaaaa 에 리뷰 체크\(claude-review\) 성공이 없다/)
      assert.doesNotMatch(r.stdout, /코디네이터 리뷰로 대신/)
    })

    test("요약과 로그를 읽지 못하면 한도로 보지 않고 실패다", async (t) => {
      const c = setup(t)
      configure(c)
      for (const wait of [[], ["--wait"]]) {
        const r = await gate(c, { "1": quotaPr() }, 0, wait)
        assert.equal(r.code, 1, both(r))
        assert.match(r.stdout, /실패한 체크 1 개: claude-review/)
        assert.doesNotMatch(r.stdout, /코디네이터 리뷰로 대신/)
      }
    })

    test("같은 이름의 리뷰 체크가 둘 실패하고 하나만 한도면 실패 그대로다", async (t) => {
      const c = setup(t)
      configure(c)
      const other = { ...reviewRow(), detailsUrl: "https://git.example.com/owner/repo/actions/runs/12/job/33", workflowName: "other-review" }
      const rollup = [{ status: "COMPLETED", conclusion: "SUCCESS" }, { ...reviewRow(), workflowName: "review" }, other]
      for (const wait of [[], ["--wait"]]) {
        const r = await gate(c, { "1": pr({ statusCheckRollup: rollup }), _job_logs: { [JOB]: QUOTA_LOG, "33": "Error: review found blocking issues" } }, 0, wait)
        assert.equal(r.code, 1, both(r))
        assert.match(r.stdout, /실패한 체크 2 개/)
        assert.doesNotMatch(r.stdout, /코디네이터 리뷰로 대신/)
      }
    })

    test("다른 실행이 성공해도 Claude 한도와 현재 커밋의 Codex 리뷰가 없으면 막는다", async (t) => {
      const c = setup(t)
      configure(c)
      const passed = { name: "claude-review", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://git.example.com/owner/repo/actions/runs/12/job/33", workflowName: "other-review" }
      const rollup = [{ status: "COMPLETED", conclusion: "SUCCESS" }, { ...reviewRow(), workflowName: "review" }, passed]
      for (const wait of [[], ["--wait"]]) {
        const r = await gate(c, { ...publication(), "1": pr({ statusCheckRollup: rollup, bot_review: { comments: [] } }), _job_logs: { [JOB]: QUOTA_LOG, ...publication()._job_logs } }, 0, wait)
        assert.equal(r.code, 1, both(r))
        assert.match(gateReason(r), /Codex/)
      }
    })

    test("필수 검사와 게시 체크가 성공해도 소진 경고가 있으면 현재 커밋의 공식 Codex 검토가 필요하다", async (t) => {
      const c = setup(t)
      configure(c)
      const warning = `orch-claude-review:v1 Claude 사용량 소진 · PR #1 · ${HEAD} · 대체 요청 미발송`
      const rows = ["Tests", "claude-review-prepare", "claude-review"].map((name) => ({ name, status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: publicationUrl }))
      const check = (comments: Json[], threads = 0, output = warning) =>
        gate(c, { ...publication(output), "1": pr({ statusCheckRollup: rows, bot_review: { comments } }) }, threads, ["--required", "Tests"])
      for (const comments of [[], [receipt(previous)], [{ ...receipt(HEAD), author: { ...BOT, __typename: "User" } }]]) {
        const result = await check(comments)
        assert.equal(result.code, 1, both(result))
        assert.match(gateReason(result), /Codex/)
      }
      assert.equal((await check([receipt(HEAD)])).code, 0)
      assert.equal((await check([receipt(HEAD)], 1)).code, 1)
      assert.equal((await check([receipt(HEAD)], 0, warning.replace("#1", "#2"))).code, 1)
    })

    test("준비 체크가 성공해도 Claude 한도는 지금 커밋의 신뢰한 Codex 검토로만 넘긴다", async (t) => {
      const c = setup(t)
      writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review-prepare", "claude-review"] } } }))
      const rollup = [{ name: "claude-review-prepare", status: "COMPLETED", conclusion: "SUCCESS" }, reviewRow()]
      const review = { author: BOT, state: "COMMENTED", submittedAt: REVIEWED_AT, commit: { oid: HEAD }, body: "Codex Review" }
      const check = (comments: Json[], reviews: Json[], threads = 0, rows = rollup) =>
        gate(c, { "1": pr({ statusCheckRollup: rows, bot_review: { comments, reviews } }), _job_logs: { [JOB]: QUOTA_LOG } }, threads)
      for (const comments of [[], [receipt(previous)], [{ ...receipt(HEAD), body: "검토했습니다" }], [receipt(HEAD, REVIEWED_AT, "Usage limit reached")]]) {
        const stopped = await check(comments, [])
        assert.equal(stopped.code, 1, both(stopped))
        assert.match(gateReason(stopped), /Codex/)
      }
      for (const change of [
        { author: { ...BOT, __typename: "User" } },
        { commit: { oid: previous } },
        { state: "PENDING" },
        { state: "DISMISSED" },
        { body: "Usage limit reached" },
        { body: "🔴 P1 오류" },
      ]) {
        const stopped = await check([], [{ ...review, ...change }])
        assert.equal(stopped.code, 1, both(stopped))
      }
      assert.equal((await check([], [review])).code, 0)
      assert.equal((await check([receipt(HEAD)], [])).code, 0)
      assert.equal((await check([], [review], 1)).code, 1)
      assert.equal((await check([], [review], 0, [...rollup, reviewRow("Tests")])).code, 1)
    })

    test("직접 제출한 Codex 리뷰는 메인이 같은 저장소와 PR, 커밋, 제출자, 리뷰를 확인한 기록이 있어야 한다", async (t) => {
      const c = setup(t)
      configure(c)
      const runs = join(c.tmp, ".orch", "store", "loop", "loop-runs")
      mkdirSync(runs, { recursive: true })
      writeFileSync(join(runs, "run_decision.json"), JSON.stringify({ run: "run_decision", coordinator_terminal: "term_coordinator" }))
      const body = "| 등급 | 건수 |\n| --- | --- |\n| 🔴 P1 치명 | 0 |\n| 🟠 P2 높음 | 0 |\n| 🟡 P3 보통 | 0 |\n| 🔵 P4 낮음 | 0 |\n| ⚪ P5 참고 | 0 |\n\nCodex 독립 리뷰"
      const review = { id: "PRR_checked", author: { __typename: "User", login: "writer" }, state: "COMMENTED", submittedAt: REVIEWED_AT, commit: { oid: HEAD }, body }
      const record = { type: "status", run_id: "run_decision", from_handle: "run:run_decision", body: `Codex 독립 리뷰 완료 ${pr().url} ${HEAD} writer PRR_checked` }
      const check = (orcaMessages: Json[], reviews: Json[] = [review], permission = "write") =>
        gate(c, { "1": { ...quotaPr(), bot_review: { reviews } }, orcaMessages, _quota_api: { "collaborators/writer/permission": { permission } }, _job_logs: { [JOB]: QUOTA_LOG } }, 0)
      const ok = await check([record])
      assert.equal(ok.code, 0, both(ok))
      assert.equal((await check([])).code, 1)
      assert.equal((await check([record], [])).code, 1)
      assert.equal((await check([record], [review], "read")).code, 1)
      assert.equal((await check([record], [{ ...review, commit: { oid: previous } }])).code, 1)
      assert.equal((await check([record], [{ ...review, body: body.replace("높음 | 0", "높음 | 1") }])).code, 1)
      for (const change of [
        { from_handle: "dispatch:ctx_worker" },
        { run_id: "run_other" },
        ...["owner/repo", "pull/1", HEAD, "writer", "PRR_checked"].map((part) => ({ body: record.body.replace(part, "other") })),
      ]) {
        const stopped = await check([{ ...record, ...change }])
        assert.equal(stopped.code, 1, both(stopped))
      }
    })

    test("설정의 리뷰 체크가 아닌 체크는 한도 문구가 있어도 실패 그대로이고 로그를 읽지 않는다", async (t) => {
      const c = setup(t)
      configure(c)
      const r = await gate(
        c,
        {
          ...publication(),
          "1": pr({ statusCheckRollup: [{ name: "claude-review", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: publicationUrl }, reviewRow("Lint")] }),
          _job_logs: { [JOB]: QUOTA_LOG, ...publication()._job_logs },
        },
        0,
      )
      assert.equal(r.code, 1, both(r))
      assert.equal(gateReason(r), "실패한 체크 1 개: Lint(FAILURE). 실패 로그는 orch ci log 1 로 본다")
      assert.ok(!portCalls(c).some(({ method, args }) => ["checks.checkRun", "checks.jobLog"].includes(method) && String(args[1]) === String(JOB)), "Lint 요약이나 로그를 읽었다")
    })

    test("리뷰 체크 설정이 없어도 이름에 review 가 든 체크가 실제 한도 문구로 실패하면 통과로 보고 대신한다는 줄을 낸다", async (t) => {
      const c = setup(t)
      const r = await gate(c, { "1": quotaPr(), _job_logs: { [JOB]: "2026-12-11T00:00:00Z You've hit your weekly limit · resets 6am\nError: process exited with code 1" } }, 0)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, new RegExp(`^${NOTE}$`, "m"))
    })

    test("리뷰 체크 설정이 없으면 이름에 review 가 없는 체크는 한도 문구가 있어도 실패 그대로이고 로그를 읽지 않는다", async (t) => {
      const c = setup(t)
      const r = await gate(c, { "1": pr({ statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }, reviewRow("Lint")] }), _job_logs: { [JOB]: QUOTA_LOG } }, 0)
      assert.equal(r.code, 1, both(r))
      assert.match(gateReason(r), /실패한 체크 1 개: Lint\(FAILURE\)/)
      assert.ok(!methods(c).some((m) => m === "checks.checkRun" || m === "checks.jobLog"), `체크 요약이나 로그를 읽었다: ${methods(c)}`)
    })

    test("머지 큐는 한도로 실패한 리뷰 체크의 PR 을 머지하고 대신한다는 줄을 머지 기록에 남긴다", async (t) => {
      const c = setup(t)
      configure(c)
      const comment = { author: { login: "coordinator", __typename: "User" }, body: `<!-- orch-review-cap-confirm:${HEAD} -->` }
      const q = await runQuotaFixture(
        c,
        { "1": { ...quotaPr(), bot_review: { comments: [comment, receipt(HEAD)] } }, _quota_api: { "collaborators/coordinator/permission": { permission: "write" } }, _job_logs: { [JOB]: QUOTA_LOG } },
        "queue",
      )
      assert.equal(q.code, 0, both(q))
      assert.match(q.stdout, new RegExp(`경고: 1 ${NOTE}`))
      assert.doesNotMatch(q.stdout, /실패를 허용한 체크 claude-review/)
      assert.match(readFileSync(c.env.FAKE_LOG!, "utf8"), /^pulls\.merge 1 /m)
    })
  })

  test("믿는 봇 영수증을 뒤 페이지까지 읽고 지금 HEAD 의 리뷰로 센다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }))
    const r = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: { split: "comments", comments: [receipt(HEAD)] } }) }, 0)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^GATE-OK 1$/m)
  })

  test("믿는 리뷰 봇 설정 없이 반영하지 않은 지적을 넘기면 설정 오류를 안내한다", async (t) => {
    const c = setup(t)
    const flags = ["--declined-bot", "1:PRRT_finding:run_decision:msg_question"]
    const r = await gate(c, { "1": pr() }, 0, flags)
    assert.equal(r.code, 1, both(r))
    assert.match(gateReason(r), /반영하지 않은 봇 지적을 확인하려면 믿는 리뷰 봇 설정이 필요하다/, both(r))
  })

  test("믿는 봇을 설정하면 봇 지적이나 조회 실패, 영수증 없음은 머지를 막는다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }))
    const cases = [
      { data: { comments: [receipt(HEAD)] }, reason: null },
      { data: undefined, reason: /스레드를 읽지 못했다/ },
      { data: { headRefOid: "b".repeat(40) }, reason: /PR HEAD 가 바뀌었다/ },
      { data: { comments: [receipt(HEAD)], reviewThreads: [{ isResolved: false, comments: { nodes: [{ author: BOT, createdAt: "2026-01-01T00:01:00Z" }] } }] }, reason: /봇의 미해결 줄 댓글 스레드/ },
      { data: {}, reason: /^HEAD aaaaaaaa 에 현재 HEAD 를 확인한 봇 영수증이 없다$/ },
    ]
    for (const { data, reason } of cases) {
      const r = await gate(c, { "1": pr({ reviews: [{ body: "PASS", submittedAt: "2026-01-01T00:02:00Z", commit: { oid: HEAD } }], comments: [], bot_review: data }) }, 0)
      assert.equal(r.code, reason ? 1 : 0, both(r))
      if (reason) assert.match(gateReason(r), reason)
    }
  })

  test("코디네이터가 답한 지적만 통과시키고 머지 기록에 남긴다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }))
    const run = "run_decision"
    const question = "msg_question"
    const finding = "PRRT_declined"
    const worker = "dispatch:ctx_worker"
    const url = String(pr().url)
    const original = {
      id: question,
      thread_id: question,
      run_id: run,
      sequence: 10,
      type: "question",
      from_handle: worker,
      to_handle: `run:${run}`,
      body: `결정: ${url} 봇 지적 ${finding} 처리\n배경: 봇이 두 가지를 제안했다\n선택지:\n- 반영: 고친다\n- 반영하지 않음: 지금 동작을 유지한다\n권장: 반영하지 않음. 입력 조건으로 막힌다`,
    }
    const reply = { id: "msg_answer", thread_id: question, run_id: run, sequence: 11, type: "status", from_handle: `run:${run}`, to_handle: worker, body: "반영하지 않음" }
    const old = "b".repeat(40)
    const parent = { id: "PRR_empty", author: BOT, body: "", submittedAt: REVIEWED_AT, state: "COMMENTED", commit: { oid: old }, comments: { totalCount: 1 } }
    const thread = (id: string, commit: string, resolved = true, author = BOT) => ({
      id,
      isResolved: resolved,
      comments: {
        nodes: [{ id: `PRRC_${id}`, author, createdAt: REVIEWED_AT, body: "![P1 Badge]", originalCommit: { oid: commit }, ...(id === finding ? { pullRequestReview: { id: parent.id } } : {}) }],
      },
    })
    const state = (orcaMessages: Json[], extraThreads: ReturnType<typeof thread>[] = [], declined = thread(finding, old)) => ({
      "1": pr({ bot_review: { comments: [receipt(old)], reviews: [parent], reviewThreads: [declined, ...extraThreads], commits: [old, HEAD] } }),
      orcaMessages,
    })
    const args = ["--declined-bot", `1:${finding}:${run}:${question}`]
    const audit = `BOT-FINDING-DECLINED 1 ${finding} ${run} ${question} ${reply.id}`
    const valid = [original, reply]
    const without = await gate(c, state(valid), 0)
    assert.equal(without.code, 1, both(without))

    for (const messages of [
      [],
      [reply],
      [original],
      [original, { ...reply, from_handle: "term_worker" }],
      [original, { ...reply, to_handle: "dispatch:ctx_someone" }],
      [original, { ...reply, thread_id: "msg_other" }],
      [{ ...original, body: original.body.replace("/pull/1", "/pull/2") }, reply],
      [{ ...original, body: original.body.replace(finding, "PRRT_other") }, reply],
      [...valid, { ...reply, id: "msg_new", sequence: 12, body: "반영" }],
    ]) {
      assert.equal(declinedAnswer(messages, "term_coordinator", url, { finding, run, question }), null)
    }
    const missingReply = await gate(c, state([original]), 0, args)
    assert.equal(missingReply.code, 1, both(missingReply))
    assert.match(gateReason(missingReply), /코디네이터 회신을 확인하지 못했다/)
    assert.ok(!missingReply.stdout.includes(audit))
    const workerRun = await gate(c, { ...state(valid), orcaWorkers: [{ agentTerminalHandle: "term_coordinator", dispatchId: "ctx_other" }] }, 0, args)
    assert.equal(workerRun.code, 1, both(workerRun))
    assert.match(gateReason(workerRun), /코디네이터가 worker 다/)

    for (const row of [thread(finding, old, false), thread(finding, old, true, { __typename: "User", login: BOT.login })]) {
      const bad = await gate(c, state(valid, [], row), 0, args)
      assert.equal(bad.code, 1, both(bad))
      assert.match(gateReason(bad), /봇 지적을 확인할 수 없다/)
    }
    for (const oid of [old, HEAD]) {
      const r = await gate(c, state(valid, [thread("PRRT_other", oid)]), 0, args)
      assert.equal(r.code, 1, both(r))
      assert.match(gateReason(r), /재리뷰가 필요한 지적\(P0·P1·P2\)을 남겼다/)
      assert.ok(r.stdout.includes(audit))
    }
    const passed = await gate(c, state(valid), 0, args)
    assert.equal(passed.code, 0, both(passed))
    assert.ok(passed.stdout.includes(audit))
    const commentId = `PRRC_${finding}`
    const fromTerminal = [
      { ...original, body: original.body.replace(finding, commentId) },
      { ...reply, from_handle: "term_coordinator" },
    ]
    const byComment = await gate(c, state(fromTerminal), 0, ["--declined-bot", `1:${commentId}:${run}:${question}`])
    assert.equal(byComment.code, 0, both(byComment))
    assert.match(byComment.stdout, /BOT-FINDING-DECLINED 1 PRRC_PRRT_declined/)
    const stopped = await queue(c, state([original]), 0, args)
    assert.match(stopped.stdout, /코디네이터 회신을 확인하지 못했다/)
    assert.doesNotMatch(stopped.stdout, /MERGED/)
    const merged = await queue(c, state(valid), 0, args)
    assert.equal(merged.code, 0, both(merged))
    assert.ok(merged.stdout.includes(audit), both(merged))
    const log = readFileSync(join(c.tmp, ".orch", "queue", "merge-1.log"), "utf8")
    assert.ok(log.includes(`${HEAD} ${audit}`))
  })

  test("회차가 상한을 넘으면 지적이 없어도 머지 전 검사가 실패하고 이유가 있으면 통과해 머지 기록에 남긴다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING], max_rounds: 4 } } }))
    const commits = ["b", "c", "d", "e"].map((ch) => ch.repeat(40)).concat(HEAD)
    const comments = commits.map((oid, index) => receipt(oid, `2026-01-0${index + 1}T00:00:00Z`))
    // 회차는 앞 영수증에 P1 지적이 있던 재리뷰만 센다. 마지막을 뺀 회차마다 고친 P1 스레드를 둔다
    const reviewThreads = commits.slice(0, -1).map((oid) => ({ isResolved: true, comments: { nodes: [{ author: BOT, createdAt: REVIEWED_AT, body: "![P1 Badge] 제목", originalCommit: { oid } }] } }))
    const state = { "1": pr({ reviews: [], comments: [], bot_review: { comments, commits, reviewThreads } }) }
    const reason = "사람이 다섯 회차를 넘기기로 했다"
    const blocked = await gate(c, state, 0)
    assert.equal(blocked.code, 1, both(blocked))
    assert.match(blocked.stdout, /GATE-FAIL 1/)
    assert.match(blocked.stdout, /사람 판단 필요: 리뷰 5\/4회차가 상한을 넘었다/)
    assert.match(blocked.stdout, /REVIEW-CAP-EXCEEDED #1 5\/4/)
    const blank = await gate(c, state, 0, ["--review-cap-ack", "   "])
    assert.equal(blank.code, 2, both(blank))
    assert.match(blank.stderr, /이유는 비울 수 없다/)
    const passed = await gate(c, state, 0, ["--review-cap-ack", reason])
    assert.equal(passed.code, 0, both(passed))
    assert.match(passed.stdout, /GATE-OK 1/)
    assert.match(passed.stdout, new RegExp(`REVIEW-CAP-ACK #1 ${reason}`))
    assert.doesNotMatch(passed.stdout, /REVIEW-CAP-EXCEEDED/)
    const merged = await queue(c, state, 0, ["--review-cap-ack", reason])
    assert.equal(merged.code, 0, both(merged))
    assert.match(merged.stdout, new RegExp(`REVIEW-CAP-ACK #1 ${reason}`))
    const log = readFileSync(join(c.tmp, ".orch", "queue", "merge-1.log"), "utf8")
    assert.match(log, new RegExp(`${HEAD} REVIEW-CAP-ACK #1 ${reason}`))
  })

  // PR 619 리뷰: 둘 중 하나면 통과라 리뷰 체크가 success 면 봇 조회가 실패해도 막지 않는다
  test("trusted_bots 와 review_checks 를 함께 두면 리뷰 체크 success 로 봇 조회 실패와 상관없이 통과한다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING], review_checks: ["claude-review"] } } }))
    const rollup = (conclusion: string) => [
      { status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "claude-review", status: "COMPLETED", conclusion, detailsUrl: publicationUrl },
    ]
    const passed = await gate(c, { ...publication(), "1": pr({ statusCheckRollup: rollup("SUCCESS"), bot_review: undefined }) }, 0)
    assert.equal(passed.code, 0, both(passed))
    assert.ok(!methods(c).includes("pulls.reviews"), `봇 리뷰를 읽었다: ${methods(c)}`)
    const failed = await gate(c, { "1": pr({ statusCheckRollup: rollup("FAILURE"), bot_review: undefined }) }, 0)
    assert.equal(failed.code, 1, both(failed))
    assert.match(gateReason(failed), /스레드를 읽지 못했다/)
  })

  // dooray-cli PR 278: --wait 가 Codex 리뷰 진행 중에 바로 「봇 영수증이 없다」 로 실패해 worker 가 폴링 스크립트를 따로 짰다
  // 리뷰 체크만 두고 믿는 봇이 없는 저장소에서 `/review` 로 다시 돈 리뷰가 옛 error 상태로 바로 실패하지 않는다(gate.ts 의 「리뷰 워크플로 대기」)
  describe("--wait 의 리뷰 워크플로 대기", () => {
    const configure = (c: Ctx) =>
      writeFileSync(
        join(c.tmp, ".orch", "config.json"),
        JSON.stringify({
          queue: { auto_review: { review_checks: ["claude-review"], review_workflows: { "claude-review": "claude-review.yml" } } },
        }),
      )
    const rollup = (conclusion: string) => [
      { status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "claude-review", status: "COMPLETED", conclusion, detailsUrl: publicationUrl },
    ]
    const TITLE = "리뷰 대상 PR"
    const comment = { id: 7, status: "in_progress", event: "issue_comment", head_sha: "b".repeat(40), display_title: TITLE }

    test("같은 HEAD 의 리뷰 실행이 끝날 때까지 기다린 뒤 판정한다", async (t) => {
      const c = setup(t)
      configure(c)
      c.env.ORCH_OUTPUT = "short"
      const run = { id: 5, status: "queued", event: "pull_request", head_sha: HEAD, display_title: TITLE }
      const r = await gate(c, { ...publication(), "1": pr({ title: TITLE, statusCheckRollup: rollup("SUCCESS") }), _workflow_runs: [run], _workflow_runs_left: 3 }, 0, [
        "--wait",
        "--poll-max-sec",
        "60",
      ])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /^REVIEW-WAIT 1 1분째 리뷰 워크플로를 기다린다\(claude-review\.yml 실행 5 queued\)$/m)
      assert.match(r.stdout, /^GATE-OK 1$/m)
      // 끝나지 않은 상태마다 따로 조회해 뒤에 생긴 실행이 많아도 놓치지 않는다
      const queries = portCalls(c)
        .filter((call) => call.method === "checks.reviewRuns")
        .map((call) => call.args[1])
      for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
        assert.ok(
          queries.some((q) => JSON.stringify(q) === JSON.stringify({ workflow: "claude-review.yml", status, perPage: 100, page: 1 })),
          `${status} 상태의 리뷰 실행을 조회하지 않았다: ${JSON.stringify(queries)}`,
        )
      }
    })

    test("Draft 는 실행 중인 리뷰를 기다리지 않고 미완료 리뷰를 보류로 알린다", async (t) => {
      const c = setup(t)
      configure(c)
      const checks = [{ status: "COMPLETED", conclusion: "SUCCESS" }]
      const state = { "1": pr({ title: TITLE, isDraft: true, statusCheckRollup: checks }), _workflow_runs: [comment] }
      const r = await gate(c, state, 0, ["--wait"])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /^GATE-OK 1$/m)
      assert.match(r.stdout, /^HOLD HEAD aaaaaaaa .*claude-review/m)
      assert.ok(!methods(c).includes("checks.reviewRuns"))

      const ready = await gate(c, { "1": pr({ statusCheckRollup: checks }) }, 0)
      assert.equal(ready.code, 1, both(ready))
      assert.match(gateReason(ready), /claude-review/)
    })

    test("댓글로 다시 돈 실행은 PR 제목으로 찾고, 한도 안에 끝나지 않으면 옛 error 대신 GATE-PENDING 이다", async (t) => {
      const c = setup(t)
      configure(c)
      const r = await gate(c, { "1": pr({ title: TITLE, statusCheckRollup: rollup("FAILURE") }), _workflow_runs: [comment] }, 0, ["--wait", "--review-timeout", "1"])
      assert.equal(r.code, 3, both(r))
      assert.match(r.stdout, /^GATE-PENDING 1\n {2}리뷰 워크플로를 1분 기다렸지만 끝나지 않았다\n {2}리뷰 워크플로가 아직 돈다\(claude-review\.yml 실행 7 in_progress\)$/m)
      assert.doesNotMatch(r.stdout, /GATE-FAIL/)
    })

    test("다른 PR 의 실행이나 끝난 실행, 조회 실패는 기다리지 않고 원래 판정을 낸다", async (t) => {
      const c = setup(t)
      configure(c)
      const others = [
        { ...comment, display_title: "다른 PR" },
        { id: 8, status: "completed", event: "pull_request", head_sha: HEAD },
      ]
      for (const extra of [{ _workflow_runs: others }, { _workflow_runs: [comment], _workflow_runs_fail: true }]) {
        const r = await gate(c, { "1": pr({ title: TITLE, statusCheckRollup: rollup("FAILURE") }), ...extra }, 0, ["--wait"])
        assert.equal(r.code, 1, both(r))
        assert.match(r.stdout, /^GATE-FAIL 1$/m)
        assert.doesNotMatch(r.stdout, /REVIEW-WAIT|GATE-PENDING/)
      }
    })
  })

  describe("--wait 의 봇 리뷰 대기", () => {
    const trusted = (c: Ctx, requested = false) =>
      writeFileSync(
        join(c.tmp, ".orch", "config.json"),
        JSON.stringify({
          queue: { auto_review: { trusted_bots: [requested ? { ...BOT_SETTING, request_comment: "@example review" } : BOT_SETTING] } },
        }),
      )
    const codexState = (status: string, head = HEAD) => ({
      author: BOT,
      createdAt: REVIEWED_AT,
      body: `요약\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: head, status } })} -->`,
    })
    const eyes = [{ content: "EYES", reactors: { nodes: [{ __typename: "Bot", login: BOT.login }] } }]
    const finding = (level: number, commit: string) => ({
      isResolved: true,
      comments: { nodes: [{ author: BOT, createdAt: REVIEWED_AT, body: `![P${level} Badge] 제목`, originalCommit: { oid: commit } }] },
    })

    test("지금 HEAD 의 영수증이 생길 때까지 기다리고 진행 줄을 낸다", async (t) => {
      const c = setup(t)
      trusted(c)
      c.env.ORCH_OUTPUT = "short"
      const r = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: { comments: [], reactionGroups: eyes, appear: { left: 6, set: { comments: [receipt(HEAD)] } } } }) }, 0, [
        "--wait",
        "--poll-max-sec",
        "60",
      ])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /^REVIEW-WAIT 1 1분째 봇 리뷰를 기다린다\(HEAD aaaaaaaa 에 현재 HEAD 를 확인한 봇 영수증이 없다\)$/m)
      assert.match(r.stdout, /^GATE-OK 1$/m)
    })

    test("한도 안에 끝나지 않으면 실패와 다른 GATE-PENDING 과 종료 코드 3 을 낸다", async (t) => {
      const c = setup(t)
      trusted(c)
      const r = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: { comments: [codexState("running")] } }) }, 0, ["--wait", "--review-timeout", "2"])
      assert.equal(r.code, 3, both(r))
      assert.match(r.stdout, /^GATE-PENDING 1\n {2}봇 리뷰를 2분 기다렸지만 끝나지 않았다\n {2}HEAD aaaaaaaa 에 현재 HEAD 를 확인한 봇 영수증이 없다$/m)
      assert.doesNotMatch(r.stdout, /GATE-FAIL/)
    })

    test("기본 대기 안에 리뷰 시작 표시가 없으면 첫 실행에서 요청 댓글을 단다", async (t) => {
      const c = setup(t)
      trusted(c, true)
      c.env.ORCH_OUTPUT = "short"
      const r = await gate(c, { "1": pr({ bot_review: { comments: [] } }) }, 0, ["--wait"])
      assert.equal(r.code, 3, both(r))
      assert.match(r.stdout, /^BOT-REVIEW-REQUEST #1 aaaaaaaa$/m, both(r))
      assert.match(r.stdout, /^GATE-PENDING 1$/m)
    })

    test("전체 한도 뒤에 리뷰 대기를 이어 가고 시작 표시가 없으면 HEAD 당 한 번만 재요청한다", async (t) => {
      const c = setup(t)
      trusted(c, true)
      const flags = ["--wait", "--max-wait", "300"]
      const stateFile = join(c.tmp, "state.json")
      const first = await gate(c, { "1": pr({ bot_review: { comments: [] } }) }, 0, flags)
      assert.equal(first.code, 3, both(first))
      assert.match(first.stdout, /전체 대기 한도\(300초\)/)
      assert.match(first.stdout, /현재 HEAD 를 확인한 봇 영수증이 없다/)
      assert.doesNotMatch(first.stdout, /BOT-REVIEW-REQUEST/)
      const second = await gate(c, JSON.parse(readFileSync(stateFile, "utf8")), 0, flags)
      assert.equal(second.code, 3, both(second))
      assert.match(second.stdout, /BOT-REVIEW-REQUEST/)
      const saved = JSON.parse(readFileSync(stateFile, "utf8"))
      assert.equal(saved["1"].bot_review.comments[0].body, `@example review\n\n<!-- orch-bot-review-request:${HEAD} -->`)
      const third = await gate(c, saved, 0, flags)
      assert.equal(third.code, 3, both(third))
      assert.equal(
        readFileSync(join(c.tmp, "log.txt"), "utf8")
          .split("\n")
          .filter((line) => line.startsWith("pulls.comment ")).length,
        1,
      )
    })

    test("믿는 봇이 PR 에 눈 표시를 남기면 기다리기만 한다", async (t) => {
      const c = setup(t)
      trusted(c, true)
      const r = await gate(c, { "1": pr({ bot_review: { reactionGroups: eyes } }) }, 0, ["--wait", "--max-wait", "700"])
      assert.equal(r.code, 3, both(r))
      assert.doesNotMatch(readFileSync(join(c.tmp, "log.txt"), "utf8"), /^pulls\.comment /m)
    })

    test("리뷰 요청을 끄면 시작 표시가 없어도 댓글을 달지 않고 영수증을 기다린다", async (t) => {
      const c = setup(t)
      writeFileSync(
        join(c.tmp, ".orch", "config.json"),
        JSON.stringify({
          queue: { auto_review: { trusted_bots: [{ ...BOT_SETTING, request_comment: "@example review" }], gate_request_after_sec: 1 } },
        }),
      )
      c.env.ORCH_OUTPUT = "short"
      const r = await gate(c, { "1": pr({ bot_review: { comments: [], appear: { left: 6, set: { comments: [receipt(HEAD)] } } } }) }, 0, ["--wait", "--no-review-request", "--poll-max-sec", "60"])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /^REVIEW-WAIT 1 /m)
      assert.match(r.stdout, /^GATE-OK 1$/m)
      assert.doesNotMatch(readFileSync(c.env.FAKE_LOG!, "utf8"), /^pulls\.comment /m)
    })

    test("앞 리뷰를 인정할 수 있어도 지금 HEAD 를 리뷰하는 중이면 끝날 때까지 기다린다", async (t) => {
      const c = setup(t)
      trusted(c)
      const before = "b".repeat(40)
      const running = { comments: [receipt(before), codexState("running")], commits: [before, HEAD] }
      const immediate = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: running }) }, 0)
      assert.equal(immediate.code, 1, both(immediate))
      assert.match(gateReason(immediate), /봇이 현재 HEAD 를 리뷰하는 중이다/)
      const r = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: { ...running, appear: { left: 6, set: { comments: [receipt(before), codexState("completed")] } } } }) }, 0, ["--wait"])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /봇 리뷰를 기다린다\(.*리뷰하는 중이다\)/)
      assert.match(r.stdout, /^GATE-OK 1$/m)
    })

    test("리뷰가 끝나 차단 지적이 남았거나 다른 이유가 함께 있으면 기다리지 않고 GATE-FAIL 이다", async (t) => {
      const c = setup(t)
      trusted(c)
      const p1 = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: { comments: [receipt(HEAD), codexState("completed")], reviewThreads: [finding(1, HEAD)], commits: [HEAD] } }) }, 0, [
        "--wait",
      ])
      assert.equal(p1.code, 1, both(p1))
      assert.match(gateReason(p1), /재리뷰가 필요한 지적\(P0·P1·P2\)을 남겼다/)
      assert.doesNotMatch(p1.stdout, /REVIEW-WAIT/)
      const threads = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: { comments: [codexState("running")] } }) }, 2, ["--wait"])
      assert.equal(threads.code, 1, both(threads))
      assert.match(gateReason(threads), /미해결 리뷰 스레드 2 개/)
      assert.doesNotMatch(threads.stdout, /REVIEW-WAIT|GATE-PENDING/)
    })

    // fos-assistant PR 921: P1 을 고친 커밋을 push 한 직후 봇이 재리뷰를 시작하기 전이라 --wait 가 곧바로 GATE-FAIL 로 끝났다
    describe("막는 지적을 고친 새 커밋의 재리뷰", () => {
      const before = "b".repeat(40)
      const fixed = { comments: [receipt(before)], reviewThreads: [finding(1, before)], commits: [before, HEAD] }

      test("고치기 전 영수증으로 상한에 닿으면 코디네이터 판단을 바로 요청한다", async (t) => {
        const c = setup(t)
        trusted(c, true)
        // 이 시나리오는 상한 2회를 본다. 설정을 빼면 기본 5회라 영수증 둘로는 상한에 닿지 않는다.
        writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [{ ...BOT_SETTING, request_comment: "@example review" }], max_rounds: 2 } } }))
        c.env.ORCH_OUTPUT = "short"
        const intermediate = "c".repeat(40)
        const thread = { ...finding(1, before), replies: { nodes: [{ author: { __typename: "User", login: "me" }, pullRequestReview: { commit: { oid: HEAD } } }] } }
        const r = await gate(c, { "1": pr({ bot_review: { comments: [receipt(before), receipt(intermediate)], reviewThreads: [thread], commits: [before, intermediate, HEAD] } }) }, 0, [
          "--wait",
          "--max-wait",
          "180",
        ])
        assert.equal(r.code, 1, both(r))
        assert.match(r.stdout, /^REVIEW-CAP #1 2\/2$/m)
        assert.match(r.stdout, /^GATE-FAIL 1\n  코디네이터 판단 필요:.*현재 HEAD.*영수증/m)
        assert.doesNotMatch(r.stdout, /REVIEW-WAIT|GATE-PENDING/)
        assert.doesNotMatch(readFileSync(c.env.FAKE_LOG!, "utf8"), /^pulls\.comment /m)
      })

      test("리뷰 요청을 끄면 고친 커밋의 재리뷰도 댓글 없이 기다린다", async (t) => {
        const c = setup(t)
        trusted(c, true)
        const r = await gate(c, { "1": pr({ bot_review: { ...fixed, appear: { left: 6, set: { comments: [receipt(before), receipt(HEAD)] } } } }) }, 0, ["--wait", "--no-review-request"])
        assert.equal(r.code, 0, both(r))
        assert.match(r.stdout, /REVIEW-WAIT/)
        assert.doesNotMatch(readFileSync(c.env.FAKE_LOG!, "utf8"), /^pulls\.comment /m)
      })

      test("앞 리뷰의 눈 표시가 남아 있어도 고친 HEAD 에 대기 전에 한 번만 재리뷰를 요청하고, 다시 요청하지 않은 까닭을 한 번 알린다", async (t) => {
        const c = setup(t)
        trusted(c, true)
        c.env.ORCH_OUTPUT = "short"
        const flags = ["--wait", "--max-wait", "180"]
        const state = { "1": pr({ reviews: [], comments: [], bot_review: { ...fixed, reactionGroups: eyes } }) }
        const first = await gate(c, state, 0, flags)
        assert.equal(first.code, 3, both(first))
        assert.match(first.stdout, /^BOT-REVIEW-REQUEST #1 aaaaaaaa\nREVIEW-WAIT 1 /m)

        const saved = JSON.parse(readFileSync(join(c.tmp, "state.json"), "utf8"))
        assert.equal(saved["1"].bot_review.comments.at(-1).body, `@example review\n\n<!-- orch-bot-review-request:${HEAD} -->`)
        const second = await gate(c, saved, 0, flags)
        assert.equal(second.code, 3, both(second))
        assert.doesNotMatch(second.stdout, /BOT-REVIEW-REQUEST/)
        // 다시 요청하지 않은 까닭을 한 줄 낸다
        assert.match(second.stdout, /^REVIEW-REQUEST-SKIP #1 지금 HEAD aaaaaaaa 에 이미 요청했다$/m)
        assert.equal(second.stdout.match(/REVIEW-REQUEST-SKIP/g)?.length, 1)
        assert.equal(
          readFileSync(c.env.FAKE_LOG!, "utf8")
            .split("\n")
            .filter((line) => line.startsWith("pulls.comment ")).length,
          1,
        )
      })

      test("지적 뒤 새 커밋이면 그 HEAD 의 영수증이 생길 때까지 기다린 뒤 통과한다", async (t) => {
        const c = setup(t)
        trusted(c)
        c.env.ORCH_OUTPUT = "short"
        const r = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: { ...fixed, appear: { left: 6, set: { comments: [receipt(before), receipt(HEAD)] } } } }) }, 0, ["--wait"])
        assert.equal(r.code, 0, both(r))
        assert.match(r.stdout, /^REVIEW-WAIT 1 \d+분째 봇 리뷰를 기다린다\(.*재리뷰가 필요한 지적\(P0·P1·P2\)을 남겼다.*\)$/m)
        assert.match(r.stdout, /^GATE-OK 1$/m)
      })

      test("기다리는 사이 지금 HEAD 에 새 막는 지적이 오면 GATE-FAIL 이다", async (t) => {
        const c = setup(t)
        trusted(c)
        c.env.ORCH_OUTPUT = "short"
        const r = await gate(
          c,
          {
            "1": pr({
              reviews: [],
              comments: [],
              bot_review: { ...fixed, appear: { left: 6, set: { comments: [receipt(before), receipt(HEAD)], reviewThreads: [finding(1, before), finding(1, HEAD)] } } },
            }),
          },
          0,
          ["--wait"],
        )
        assert.equal(r.code, 1, both(r))
        assert.match(r.stdout, /^REVIEW-WAIT 1 /m)
        assert.match(r.stdout, /^GATE-FAIL 1$/m)
        // 기본 상한은 첫 리뷰 포함 5회다. 재리뷰 2회차의 새 P1 은 상한 전이라 재리뷰가 필요한 지적 때문에 막는다
        assert.match(gateReason(r), /재리뷰가 필요한 지적\(P0·P1·P2\)을 남겼다/)
      })

      test("지적 뒤 새 커밋이 없으면 기다리지 않고 곧바로 GATE-FAIL 이다", async (t) => {
        const c = setup(t)
        trusted(c, true)
        const r = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: { comments: [], reviewThreads: [finding(1, HEAD)], commits: [before, HEAD] } }) }, 0, ["--wait"])
        assert.equal(r.code, 1, both(r))
        assert.match(gateReason(r), /지적을 남겼다/)
        assert.doesNotMatch(r.stdout, /REVIEW-WAIT|GATE-PENDING|BOT-REVIEW-REQUEST/)
      })
    })

    test("--wait 없이와 --review-timeout 0 은 지금처럼 바로 GATE-FAIL 이다", async (t) => {
      const c = setup(t)
      trusted(c)
      const state = { "1": pr({ reviews: [], comments: [], bot_review: { comments: [codexState("running")] } }) }
      for (const extra of [[], ["--wait", "--review-timeout", "0"]]) {
        const r = await gate(c, state, 0, extra)
        assert.equal(r.code, 1, both(r))
        assert.match(r.stdout, /^GATE-FAIL 1$/m)
        assert.doesNotMatch(r.stdout, /REVIEW-WAIT/)
      }
    })
  })

  test("머지 큐는 P2 를 고친 커밋의 재리뷰를 기다리고 P3 만 고친 커밋은 앞 리뷰로 머지한다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }))
    const finding = (level: number) => ({ isResolved: true, comments: { nodes: [{ author: BOT, createdAt: REVIEWED_AT, body: `![P${level} Badge] 제목`, originalCommit: { oid: "b".repeat(40) } }] } })
    const withReceipt = (head: string, level: number) => ({ "1": pr({ reviews: [], comments: [], bot_review: { comments: [receipt(head)], reviewThreads: [finding(level)], commits: [head, HEAD] } }) })
    const blocked = await queue(c, withReceipt("b".repeat(40), 2), 0)
    assert.equal(blocked.code, 1, both(blocked))
    assert.match(queueReason(blocked), /봇이 재리뷰가 필요한 지적\(P0·P1·P2\)을 남겼다/)
    assert.deepEqual(mergedLines(readFileSync(c.env.FAKE_LOG!, "utf8")), [])
    const merged = await queue(c, withReceipt("b".repeat(40), 3), 0)
    assert.equal(merged.code, 0, both(merged))
    assert.match(merged.stdout, /1 MERGED/)
  })

  // fos-assistant 후보 bot-pr-no-review-request: 버전 봇이 연 PR 에 리뷰 요청을 달 주체가 없어 큐가 영수증 없음으로 떨어뜨렸다
  describe("머지 큐가 봇이 연 PR 에 리뷰를 요청한다", () => {
    const VERSION_BOT = { __typename: "Bot", login: "version-bot" }
    const requestBody = `@example review\n\n<!-- orch-bot-review-request:${HEAD} -->`
    const posts = (c: Ctx) =>
      readFileSync(c.env.FAKE_LOG!, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("pulls.comment ")).length
    const trusted = (c: Ctx) =>
      writeFileSync(
        join(c.tmp, ".orch", "config.json"),
        JSON.stringify({
          queue: { auto_review: { trusted_bots: [{ ...BOT_SETTING, request_comment: "@example review" }] } },
        }),
      )

    test("봇이 연 PR 에 요청도 영수증도 없으면 떨어뜨리기 전에 요청 댓글을 한 번 단다", async (t) => {
      const c = setup(t)
      trusted(c)
      const q = await queue(c, { "1": pr({ reviews: [], comments: [], bot_review: { author: VERSION_BOT, comments: [] } }) }, 0, ["--review-timeout", "2"])
      assert.equal(q.code, 1, both(q))
      assert.match(q.stdout, /BOT-REVIEW-REQUEST #1 aaaaaaaa/)
      assert.equal(posts(c), 1)
      const saved = JSON.parse(readFileSync(join(c.tmp, "state.json"), "utf8"))
      assert.equal(saved["1"].bot_review.comments[0].body, requestBody)
    })

    test("봇이 연 PR 에 현재 HEAD 의 요청이 이미 있으면 다시 달지 않고 기다린다", async (t) => {
      const c = setup(t)
      trusted(c)
      const q = await queue(
        c,
        {
          "1": pr({
            reviews: [],
            comments: [],
            bot_review: { author: VERSION_BOT, comments: [{ id: "request", author: { __typename: "User", login: "me" }, createdAt: REVIEWED_AT, body: requestBody }] },
          }),
        },
        0,
        ["--review-timeout", "2"],
      )
      assert.equal(q.code, 1, both(q))
      assert.doesNotMatch(q.stdout, /BOT-REVIEW-REQUEST/)
      assert.match(q.stdout, /REVIEW-WAIT 1 /)
      assert.equal(posts(c), 0)
    })

    test("봇이 연 PR 에 요청한 뒤 현재 HEAD 의 영수증이 오면 머지한다", async (t) => {
      const c = setup(t)
      trusted(c)
      const q = await queue(
        c,
        { "1": pr({ reviews: [], comments: [], bot_review: { author: VERSION_BOT, comments: [], appear: { left: 4, set: { comments: [{ author: null, body: requestBody }, receipt(HEAD)] } } } }) },
        0,
      )
      assert.equal(q.code, 0, both(q))
      assert.match(q.stdout, /BOT-REVIEW-REQUEST #1 aaaaaaaa/)
      assert.match(q.stdout, /1 MERGED/)
    })

    // 건너뛴 리뷰로 통과하던 버전 봇 PR 이다. 봇 커밋(OLD)을 확인한 깨끗한 영수증이 있고 그 위에 worker 커밋(HEAD)이 올라왔다
    const OLD = "b".repeat(40)
    const mixedPr = (t: TestContext, c: Ctx, botReview: Json, readable = () => true) => {
      const review = { review_checks: ["claude-review"], skip_authors: ["version-bot"], trusted_bots: [{ ...BOT_SETTING, request_comment: "@example review" }] }
      writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: review } }))
      const row = (sha: string, account: Json, parent: string) => ({ sha, author: account, committer: account, parents: [{ sha: parent }] })
      answerCommits(t, () => (readable() ? [[row(OLD, { login: "version-bot[bot]", type: "Bot" }, "0".repeat(40)), row(HEAD, { login: "worker", type: "User" }, OLD)]] : undefined))
      const checks = [
        { name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
        { name: "claude-review", status: "COMPLETED", conclusion: "SKIPPED" },
      ]
      return { "1": pr({ author: { login: "app/version-bot", is_bot: true }, statusCheckRollup: checks, reviews: [], comments: [], bot_review: { author: VERSION_BOT, ...botReview } }) }
    }

    for (const [name, commits] of [
      ["앞 커밋에", [OLD, HEAD]],
      ["force-push 로 빠진 커밋에", [HEAD]],
    ] as const) {
      test(`${name} 깨끗한 봇 영수증이 있어도 그 뒤 worker 커밋의 리뷰를 한 번 요청하고 기다린다`, async (t) => {
        const c = setup(t)
        const q = await queue(c, mixedPr(t, c, { comments: [receipt(OLD)], commits: [...commits] }), 0, ["--review-timeout", "2"])
        assert.equal(q.code, 1, both(q))
        assert.match(q.stdout, /BOT-REVIEW-REQUEST #1 aaaaaaaa/)
        assert.match(q.stdout, /REVIEW-WAIT 1 /)
        assert.equal(posts(c), 1)
        assert.deepEqual(mergedLines(readFileSync(c.env.FAKE_LOG!, "utf8")), [])
      })
    }

    test("요청한 뒤 worker 커밋까지 확인한 영수증이 오면 머지한다", async (t) => {
      const c = setup(t)
      const set = { comments: [receipt(OLD), { author: null, body: requestBody }, receipt(HEAD)] }
      const q = await queue(c, mixedPr(t, c, { comments: [receipt(OLD)], commits: [OLD, HEAD], appear: { left: 8, set } }), 0)
      assert.equal(q.code, 0, both(q))
      assert.match(q.stdout, /BOT-REVIEW-REQUEST #1 aaaaaaaa/)
      assert.match(q.stdout, /1 MERGED/)
    })

    // worker 가 봇 커밋(OLD)에 달린 P2 지적을 고친 커밋(HEAD)을 올리고 스레드를 해결했다
    const fixedP2 = { isResolved: true, comments: { nodes: [{ author: BOT, createdAt: REVIEWED_AT, body: "![P2 Badge] 제목", originalCommit: { oid: OLD } }] } }
    const requested = { id: "request", author: { __typename: "User", login: "me" }, createdAt: "2026-01-01T00:03:00Z", body: requestBody }

    test("worker 가 봇 리뷰의 지적을 고쳤으면 재리뷰를 한 번만 요청하고 기다린다", async (t) => {
      const c = setup(t)
      const state = mixedPr(t, c, { comments: [receipt(OLD)], reviewThreads: [fixedP2], commits: [OLD, HEAD] })
      const q = await queue(c, state, 0, ["--review-timeout", "2"])
      assert.equal(q.code, 1, both(q))
      assert.equal(q.stdout.match(/BOT-REVIEW-REQUEST #1 aaaaaaaa/g)?.length, 1, both(q))
      assert.match(q.stdout, /REVIEW-WAIT 1 /)
      assert.equal(posts(c), 1)
      assert.deepEqual(mergedLines(readFileSync(c.env.FAKE_LOG!, "utf8")), [])
    })

    test("고친 커밋의 재리뷰를 이미 요청했으면 다시 달지 않고 기다린다", async (t) => {
      const c = setup(t)
      const q = await queue(c, mixedPr(t, c, { comments: [receipt(OLD), requested], reviewThreads: [fixedP2], commits: [OLD, HEAD] }), 0, ["--review-timeout", "2"])
      assert.equal(q.code, 1, both(q))
      assert.match(q.stdout, /REVIEW-WAIT 1 /)
      assert.equal(posts(c), 0)
    })

    test("고친 커밋을 확인한 재리뷰가 오면 머지한다", async (t) => {
      const c = setup(t)
      const set = { comments: [receipt(OLD), requested, receipt(HEAD, "2026-01-01T00:04:00Z")] }
      const q = await queue(c, mixedPr(t, c, { comments: [receipt(OLD)], reviewThreads: [fixedP2], commits: [OLD, HEAD], appear: { left: 10, set } }), 0)
      assert.equal(q.code, 0, both(q))
      assert.equal(posts(c), 1)
      assert.match(q.stdout, /1 MERGED/)
    })

    test("사람이 연 PR 의 재리뷰는 머지 큐가 요청하지 않고 기다리기만 한다", async (t) => {
      const c = setup(t)
      trusted(c)
      const person = { __typename: "User", login: "me" }
      const q = await queue(c, { "1": pr({ reviews: [], comments: [], bot_review: { author: person, comments: [receipt(OLD)], reviewThreads: [fixedP2], commits: [OLD, HEAD] } }) }, 0, [
        "--review-timeout",
        "2",
      ])
      assert.equal(q.code, 1, both(q))
      assert.match(q.stdout, /REVIEW-WAIT 1 /)
      assert.equal(posts(c), 0)
    })

    test("대체 리뷰를 연동해도 일반 봇은 사람이 추가한 커밋까지 확인해야 한다", async (t) => {
      const c = setup(t)
      c.writeState(mixedPr(t, c, { comments: [receipt(OLD)], commits: [OLD, HEAD] }))
      const result = await callIn(
        () =>
          withFakeState("0", async () =>
            withReviewSource({ trust, read: () => evidence() }, () => {
              const got = readAcceptedHeads({ repo: c.tmp, host: "github.com", slug: "owner/repo", number: 1, head: HEAD, branch: "feat", base: "main", draft: false })
              assert.deepEqual(got, { ok: true, heads: [HEAD] })
              return 0
            }),
          ),
        c.env,
        c.bins,
      )
      assert.equal(result.code, 0, both(result))
    })

    test("orch queue review-request 도 앞 커밋의 깨끗한 영수증을 인정하지 않고 worker 커밋의 리뷰를 요청한다", async (t) => {
      const c = setup(t)
      const ask = () => callIn(() => withFakeState("0", async () => reviewRequest(["1", "--repo", c.tmp])), c.env, c.bins)
      let readable = false
      c.writeState(mixedPr(t, c, { comments: [receipt(OLD)], commits: [OLD, HEAD] }, () => readable))
      // 커밋을 읽지 못하면 요청하지 않고 실패로 끝낸다
      const failed = await ask()
      assert.equal(failed.code, 1, both(failed))
      assert.match(failed.stderr, /커밋 작성자를 확인하지 못했다/)
      assert.equal(posts(c), 0)
      readable = true
      const first = await ask()
      assert.equal(first.code, 0, both(first))
      assert.match(first.stdout, /^BOT-REVIEW-REQUEST #1 aaaaaaaa$/m)
      assert.match((await ask()).stdout, /^이미 요청했다: /m)
      assert.equal(posts(c), 1)
    })

    test("사람이 연 PR 에는 머지 큐가 요청을 달지 않고 영수증 없음으로 멈춘다", async (t) => {
      const c = setup(t)
      trusted(c)
      const q = await queue(c, { "1": pr({ reviews: [], comments: [], bot_review: { author: { __typename: "User", login: "me" }, comments: [] } }) }, 0)
      assert.equal(q.code, 1, both(q))
      assert.match(queueReason(q), /현재 HEAD 를 확인한 봇 영수증이 없다/)
      assert.equal(posts(c), 0)
    })
  })

  test("페이지를 끝까지 읽을 수 없으면 중간에 찾은 영수증으로 통과하지 않는다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }))
    for (const pageInfo of [{ hasNextPage: true, endCursor: "same" }, { endCursor: null }]) {
      const result = await gate(c, { "1": pr({ reviews: [], comments: [], bot_review: { comments: [receipt(HEAD)], pageInfo } }) }, 0)
      assert.equal(result.code, 1, both(result))
      assert.match(gateReason(result), /스레드를 읽지 못했다/)
    }
  })

  test("리뷰 설정이 없으면 리뷰 없이 통과한다", async (t) => {
    const c = setup(t)
    const r = await gate(c, { "1": pr({ reviews: [], comments: [] }) }, 0)
    assert.equal(r.code, 0, both(r))
  })

  test("머지 큐와 gate 는 리뷰 체크가 없는 PR 에 같은 이유를 낸다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"] } } }))
    const state = { "1": pr() }
    const g = await gate(c, state, 0)
    const q = await queue(c, state, 0)
    assert.equal(g.code, 1, both(g))
    assert.equal(q.code, 1, both(q))
    assert.equal(gateReason(g), queueReason(q))
  })

  test("같은 이름 체크의 이전 실패보다 새 통과를 센다", async (t) => {
    const c = setup(t)
    const checks = [
      { name: "Tests", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-01-01T00:00:00Z" },
      { name: "Tests", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01T01:00:00Z" },
    ]
    const r = await gate(c, { "1": pr({ statusCheckRollup: checks }) }, 0)
    assert.equal(r.code, 0, both(r))
  })

  // 사용자 결정 2026-11-24: worker 가 적은 본문 글로 머지 전 검사를 막거나 통과시키지 않는다
  test("기능 PR 의 본문에 완료 근거 블록이 없거나 대기, 옛 커밋이어도 머지 전 검사는 막지 않는다", async (t) => {
    const block = (review: string, commit: string) => `<!-- fos-feature-evidence -->\n검증 커밋: ${commit}\n독립 리뷰: ${review}\n<!-- /fos-feature-evidence -->`
    for (const body of ["", "<!-- fos-feature-evidence -->", block("대기 | 리뷰 전", HEAD), block("통과 | 링크", "b".repeat(40))]) {
      const r = await gate(setup(t), { "1": pr({ body }) }, 0)
      assert.equal(r.code, 0, both(r))
      assert.doesNotMatch(r.stdout, /근거/)
    }
  })

  test("진행 중인 체크는 기다리지 않고 걸린다", async (t) => {
    const c = setup(t)
    const r = await gate(c, { "1": pr({ statusCheckRollup: [{ status: "IN_PROGRESS" }] }) }, 0)
    assert.equal(r.code, 1, both(r))
    assert.match(gateReason(r), /체크가 아직 끝나지 않았다\(진행 중 1/)
  })

  test("--wait 는 필수 체크가 늦게 붙어도 기다린 뒤 머지 전 검사를 확인한다", async (t) => {
    const c = setup(t)
    const completed = (name: string) => ({ name, status: "COMPLETED", conclusion: "SUCCESS" })
    const state = { "1": pr({ statusCheckRollup: [completed("label")], appear: { left: 7, checks: [completed("Tests")] } }) }
    const required = ["--required-check", "Tests"]
    const immediate = await gate(c, state, 0, required)
    assert.equal(immediate.code, 1, both(immediate))
    assert.match(gateReason(immediate), /나타나지 않은 필수 체크 Tests/)

    const waited = await gate(c, state, 0, [...required, "--wait"])
    assert.equal(waited.code, 0, both(waited))
    assert.match(waited.stdout, /^GATE-OK 1$/m)
  })

  test("필수 이름이 비어 있어도 --wait 는 첫 체크를 기다린다", async (t) => {
    const c = setup(t)
    c.env.ORCH_GH_CACHE = "0"
    const state = {
      "1": pr({
        statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS", headSha: "old" }],
        appear: { left: 7, checks: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }] },
      }),
    }
    const immediate = await gate(c, state, 0)
    assert.equal(immediate.code, 1, both(immediate))
    assert.equal(gateReason(immediate), "PR 에 CI 체크가 하나도 없다")

    const waited = await gate(c, state, 0, ["--wait"])
    assert.equal(waited.code, 0, both(waited))
    assert.match(waited.stdout, /^GATE-OK 1$/m)
  })

  test("--wait 는 늦게 붙는 필수 체크의 대기 한도를 지키고 다른 이유도 알린다", async (t) => {
    const c = setup(t)
    const r = await gate(c, { "1": pr() }, 2, ["--wait", "--missing-timeout", "1", "--required-check", "Tests"])
    assert.equal(r.code, 1, both(r))
    assert.match(gateReason(r), /필수 체크가 1분째 나타나지 않는다.*Tests/)
    assert.match(gateReason(r), /필수 체크 이름이 틀렸을 수 있다/)
    assert.match(gateReason(r), /미해결 리뷰 스레드 2 개/)
  })

  test("체크가 비어 대기 한도를 넘기면 같은 커밋의 시작 실패와 오래 대기 중인 실행을 안내한다", async (t) => {
    const c = setup(t)
    const r = await gate(
      c,
      {
        "1": pr({ statusCheckRollup: [] }),
        _head_runs: [
          { id: 10, workflow_id: 1, status: "completed", conclusion: "startup_failure" },
          { id: 11, workflow_id: 1, status: "queued", updated_at: new Date(Date.now() - 15 * 60_000).toISOString() },
          { id: 12, workflow_id: 2, status: "queued", updated_at: new Date().toISOString() },
          { id: 13, workflow_id: 3, status: "queued" },
        ],
      },
      0,
      ["--wait", "--missing-timeout", "1", "--required-check", "Tests"],
    )
    assert.equal(r.code, 1, both(r))
    assert.match(gateReason(r), /Actions 실행 10 시작 실패\(startup_failure\)/)
    assert.match(gateReason(r), /Actions 실행 11 이 \d+분째 대기 중\(queued\)/)
    assert.match(gateReason(r), /다시 실행하거나 새 커밋으로 CI 를 시작한다/)
    assert.doesNotMatch(gateReason(r), /Actions 실행 1[23]|필수 체크 이름이 틀렸을 수 있다/)
    const calls = portCalls(c)
      .filter((call) => call.method === "checks.headRuns")
      .map((call) => call.args[1])
    assert.deepEqual(calls, [HEAD])
  })

  test("다른 체크가 이미 붙었으면 필수 체크 대기 한도를 넘겨도 실행 목록을 읽지 않는다", async (t) => {
    const c = setup(t)
    const r = await gate(c, { "1": pr() }, 0, ["--wait", "--missing-timeout", "1", "--required-check", "Tests"])
    assert.equal(r.code, 1, both(r))
    assert.match(gateReason(r), /필수 체크 이름이 틀렸을 수 있다/)
    assert.ok(!methods(c).includes("checks.headRuns"), `HEAD 의 Actions 실행 목록을 읽었다: ${methods(c)}`)
  })

  test("체크와 리뷰의 전체 한도에 도달하면 진행 상태를 내고 다음 실행에서 체크 한도까지 이어 간다", async (t) => {
    const c = setup(t)
    const pending = { "1": pr({ statusCheckRollup: [{ name: "Tests", status: "IN_PROGRESS" }] }) }
    const flags = ["--wait", "--max-wait", "40", "--check-timeout", "1", "--required-check", "Tests"]
    const first = await gate(c, pending, 0, flags)
    assert.equal(first.code, 3, both(first))
    assert.match(first.stdout, /^GATE-PENDING 1$/m)
    assert.match(first.stdout, /전체 대기 한도\(40초\)/)
    assert.match(first.stdout, /진행 중인 체크 1개/)
    const second = await gate(c, pending, 0, flags)
    assert.equal(second.code, 1, both(second))
    assert.match(second.stdout, /체크 대기 1분 초과/)
  })

  test("전체 한도보다 먼저 실패한 체크는 GATE-FAIL 이고, 실패 로그를 볼 orch ci log 명령을 함께 안내한다", async (t) => {
    const c = setup(t)
    const r = await gate(c, { "1": pr({ statusCheckRollup: FAILED }) }, 0, ["--wait", "--max-wait", "10"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^ {2}실패한 체크 1 개.*\. 실패 로그는 orch ci log 1 로 본다\. 다음: 원인을 고쳐 push 한 뒤 다시 검사한다$/m)
  })

  // 체크 URL 의 run, job 으로 실행 목록과 job 을 찾는다(core/checks.ts 의 supersedeCancelled)
  const actions = (name: string, conclusion: string, run: number, job: number) => ({
    name,
    workflowName: "W",
    status: "COMPLETED",
    conclusion,
    detailsUrl: `https://git.example.com/owner/repo/actions/runs/${run}/job/${job}`,
  })

  test("같은 워크플로의 새 실행이 대기 중이면 취소를 실패로 세지 않고, 새 실행이 없으면 이름과 결론을 붙여 실패로 낸다", async (t) => {
    const c = setup(t)
    const rollup = [actions("pr-size", "CANCELLED", 10, 100), { name: "unit", status: "COMPLETED", conclusion: "SUCCESS" }]
    const waiting = await gate(
      c,
      {
        "1": pr({ statusCheckRollup: rollup }),
        _head_runs: [
          { id: 10, workflow_id: 1, status: "completed" },
          { id: 11, workflow_id: 1, status: "queued" },
        ],
      },
      0,
    )
    assert.doesNotMatch(waiting.stdout, /실패한 체크/, both(waiting))
    assert.match(waiting.stdout, /진행 중 1/, both(waiting))
    const alone = await gate(c, { "1": pr({ statusCheckRollup: rollup }), _head_runs: [{ id: 10, workflow_id: 1, status: "completed" }] }, 0)
    assert.equal(alone.code, 1, both(alone))
    assert.equal(gateReason(alone), "실패한 체크 1 개: pr-size(CANCELLED). 실패 로그는 orch ci log 1 로 본다")
    // 새 실행은 끝났지만 그 체크가 롤업에 없다. 빼면 통과로 보이므로 진행 중으로 남긴다
    const missing = await gate(
      c,
      {
        "1": pr({ statusCheckRollup: rollup }),
        _head_runs: [
          { id: 10, workflow_id: 1, status: "completed" },
          { id: 12, workflow_id: 1, status: "completed" },
        ],
      },
      0,
    )
    assert.equal(missing.code, 1, both(missing))
    assert.match(missing.stdout, /진행 중 1/, both(missing))
    assert.doesNotMatch(missing.stdout, /GATE-OK/, both(missing))
  })

  test("--wait 는 단계 없이 취소된 필수 체크를 첫 시도에서만 한 번 다시 돌린다", async (t) => {
    const c = setup(t)
    const state = (attempt: number) => ({
      "1": pr({ statusCheckRollup: [actions("e2e", "CANCELLED", 20, 200)], after_rerun: [actions("e2e", "SUCCESS", 20, 201)] }),
      _head_runs: [{ id: 20, workflow_id: 1, status: "completed" }],
      _runs: { 20: { status: "completed", run_attempt: attempt } },
      _jobs: { 200: { steps: [] } },
    })
    const flags = ["--wait", "--max-wait", "10"]
    const first = await gate(c, state(1), 0, flags)
    // 다시 돌린 체크가 통과하면 평소처럼 새 체크가 붙는지 한 번 더 본다(GATE-PENDING)
    assert.equal(first.code, 3, both(first))
    assert.match(first.stdout, /CHECK-RERUN .*e2e\(CANCELLED\)/)
    assert.match(first.stdout, /체크가 통과했다/)
    assert.deepEqual(JSON.parse(readFileSync(join(c.tmp, "state.json"), "utf8"))._reruns, [20])
    const again = await gate(c, state(2), 0, flags)
    assert.equal(again.code, 1, both(again))
    assert.match(again.stdout, /실패한 체크 1 개: e2e\(CANCELLED\)/)
    assert.equal(JSON.parse(readFileSync(join(c.tmp, "state.json"), "utf8"))._reruns, undefined)
  })

  test("머지 전 검사와 머지 큐 모두 새 계획 폴더를 막는다", async (t) => {
    const c = setup(t)
    const state = {
      "1": pr({
        files: [
          { path: "tasks/new-task/index.json", status: "added" },
          { path: "docs/features/example/tasks/new-plan/phase-01.md", status: "added" },
          { path: "src/tasks/work/job.ts", status: "added" },
        ],
      }),
    }
    const r = await gate(c, state, 0)
    const merged = await queue(c, state, 0)
    assert.equal(r.code, 1, both(r))
    for (const reason of ["tasks/new-task", "docs/features/example/tasks/new-plan"]) {
      assert.ok(r.stdout.includes(`${reason}: 계획 폴더는 PR 에 넣지 않는다`), both(r))
      assert.ok(queueReason(merged).includes(`${reason}: 계획 폴더는 PR 에 넣지 않는다`), both(merged))
    }
    assert.doesNotMatch(r.stdout, /src\/tasks\/work/)
  })

  test("오버레이 경로의 기존 계획 문서 수정과 기존 폴더 내 파일 추가는 통과한다", async (t) => {
    const c = setup(t)
    mkdirSync(join(c.tmp, ".claude"))
    writeFileSync(join(c.tmp, ".claude", "plan-overlay.md"), "| tasks 경로 | `work/plans/` |\n")
    const files = [
      { path: "work/plans/existing/index.json", status: "modified" },
      { path: "work/plans/existing/phase-02.md", status: "added" },
    ]
    const r = await gate(c, { "1": pr({ files }), _plan_base_dirs: ["work/plans/existing"] }, 0)
    assert.equal(r.code, 0, both(r))
    const newPlan = await gate(c, { "1": pr({ files: [...files, { path: "work/plans/new/index.json", status: "added" }] }), _plan_base_dirs: ["work/plans/existing"] }, 0)
    assert.equal(newPlan.code, 1, both(newPlan))
    assert.match(newPlan.stdout, /work\/plans\/new: 계획 폴더는 PR 에 넣지 않는다/)
    assert.doesNotMatch(newPlan.stdout, /work\/plans\/existing/)
  })

  test("머지된 PR 은 머지 커밋을 내고 닫힌 PR 은 실패로 끝난다", async (t) => {
    const c = setup(t)
    const merged = await gate(c, { "1": pr({ state: "MERGED", mergeCommit: { oid: HEAD } }) }, 0)
    assert.equal(merged.code, 0, both(merged))
    assert.equal(merged.stdout, `GATE-MERGED ${HEAD}\n`)
    const closed = await gate(c, { "1": pr({ state: "CLOSED" }) }, 0)
    assert.equal(closed.code, 1, both(closed))
    assert.match(closed.stdout, /GATE-FAIL 1\n {2}state=CLOSED/)
  })

  test("설정 파일의 queue.required 를 머지 큐와 같은 길로 읽는다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { required: ["Tests"] } }))
    // 필수 체크 Tests 가 없는 PR 은 통과시키지 않는다
    let r = await gate(c, { "1": pr() }, 0)
    assert.equal(r.code, 1, both(r))
    assert.match(gateReason(r), /나타나지 않은 필수 체크 Tests/)
    // Tests 가 끝난 PR 은 통과한다
    r = await gate(c, { "1": pr({ statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }] }) }, 0)
    assert.equal(r.code, 0, both(r))
    // 명령줄의 --required-check 가 설정보다 우선한다
    r = await gate(c, { "1": pr({ statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] }) }, 0, ["--required-check", "ci"])
    assert.equal(r.code, 0, both(r))
  })

  test("설정 파일의 queue 절이 잘못되면 사용법 오류다", async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { required: 5 } }))
    const r = await gate(c, { "1": pr() }, 0)
    assert.equal(r.code, 2, both(r))
    assert.equal(r.stdout, "")
  })

  test("PR 을 하나만 받는다", async (t) => {
    const c = setup(t)
    c.writeState({ "1": pr() })
    for (const args of [["1", "2"], ["1:echo hi"]]) {
      const r = await gateIn(["--repo", c.tmp, "--threads-cmd", "echo 0", ...args], c.env, c.bins)
      assert.equal(r.code, 2, both(r))
      assert.equal(r.stdout, "")
    }
  })

  test("머지 큐와 같은 입력에서 같은 이유를 낸다", async (t) => {
    const cases: { name: string; state: Json; threads: number }[] = [
      { name: "스레드", state: { "1": pr() }, threads: 2 },
      { name: "실패한 체크와 스레드", state: { "1": pr({ statusCheckRollup: FAILED, body: "" }) }, threads: 1 },
      { name: "충돌과 스레드", state: { "1": pr({ mergeable: "CONFLICTING" }) }, threads: 1 },
    ]
    for (const { name, state, threads } of cases) {
      const c = setup(t)
      const g = await gate(c, state, threads)
      const q = await queue(c, state, threads)
      assert.equal(g.code, 1, `${name}\n${both(g)}`)
      assert.equal(q.code, 1, `${name}\n${both(q)}`)
      assert.equal(gateReason(g), queueReason(q), `${name}\ngate:\n${both(g)}\nqueue:\n${both(q)}`)
    }
  })

  test("머지 큐가 머지하는 PR 은 gate 도 통과시킨다", async (t) => {
    const c = setup(t)
    const g = await gate(c, { "1": pr() }, 0)
    assert.equal(g.code, 0, both(g))
    const q = await queue(c, { "1": pr() }, 0)
    assert.equal(q.code, 0, both(q))
    assert.match(q.stdout, /1 MERGED/)
  })

  test("gateLines 는 이유가 없으면 한 줄, 있으면 판정 줄과 이유 줄이다", () => {
    assert.deepEqual(gateLines("7", []), ["GATE-OK 7"])
    assert.deepEqual(
      gateLines("7", [
        { kind: "ci", stage: "ready", text: "a" },
        { kind: "threads", stage: "ready", text: "b" },
      ]),
      ["GATE-FAIL 7", "  a", "  b"],
    )
  })

  // 가상 낱말만 쓴다. 실제 목록(~/.config/orch/private-words.txt)은 읽지 않는다
  describe("비공개 낱말", () => {
    const WORD = "example-secret"
    function withWords(c: Ctx): Ctx {
      const home = join(c.tmp, "home")
      mkdirSync(join(home, ".config", "orch"), { recursive: true })
      writeFileSync(join(home, ".config", "orch", "private-words.txt"), `# 가상 목록\n\n${WORD}\n`)
      c.env.ORCH_PRIVATE_WORDS = join(home, ".config", "orch", "private-words.txt")
      c.env.ORCH_MACHINE_DIR = join(c.tmp, "machine")
      return c
    }

    test("본문과 댓글에 낱말이 있으면 GATE-FAIL 이고 위치만 알린다", async (t) => {
      const c = withWords(setup(t))
      const state = {
        "1": pr({
          body: `${BODY}\n배경: /srv/${WORD}/data\n`,
          issue_comments: [
            { id: 11, body: "괜찮은 댓글" },
            { id: 12, body: `경로는 ${WORD.toUpperCase()} 다` },
          ],
          reviews_rest: [{ id: 21, body: null }],
          review_comments: [{ id: 31, body: `첫 줄\n${WORD}` }],
        }),
      }
      const g = await gate(c, state, 0)
      assert.equal(g.code, 1, both(g))
      assert.match(g.stdout, /^GATE-FAIL 1$/m)
      const reason = gateReason(g)
      assert.match(reason, /PR 본문 8번째 줄\(목록 3번째 줄\)/)
      assert.match(reason, /일반 댓글 12 1번째 줄/)
      assert.match(reason, /코드 줄 댓글 31 2번째 줄/)
      assert.doesNotMatch(reason, /일반 댓글 11/)
      assert.ok(!`${g.stdout}${g.stderr}`.toLowerCase().includes(WORD), both(g))
      const q = await queue(c, state, 0)
      assert.equal(q.code, 1, both(q))
      assert.ok(!`${q.stdout}${q.stderr}`.toLowerCase().includes(WORD), both(q))
      assert.deepEqual(mergedLines(readFileSync(c.env.FAKE_LOG!, "utf8")), [])
    })

    test("낱말이 없거나 비공개 저장소거나 목록이 없으면 통과한다", async (t) => {
      const clean = await gate(withWords(setup(t)), { "1": pr({ issue_comments: [{ id: 1, body: "문제 없음" }] }) }, 0)
      assert.equal(clean.code, 0, both(clean))
      const hidden = await gate(withWords(setup(t)), { "1": pr({ body: `${BODY}\n${WORD}\n` }), _visibility: "PRIVATE" }, 0)
      assert.equal(hidden.code, 0, both(hidden))
      const c = setup(t)
      c.env.ORCH_PRIVATE_WORDS = join(c.tmp, "empty-home", "private-words.txt")
      c.env.ORCH_MACHINE_DIR = join(c.tmp, "machine")
      const none = await gate(c, { "1": pr({ body: `${BODY}\n${WORD}\n` }) }, 0)
      assert.equal(none.code, 0, both(none))
      const read = portCalls(c).filter((call) => call.method === "repos.info" || (call.method === "pulls.texts" && call.args[2] === "comments"))
      assert.deepEqual(read, [], "낱말 목록이 없는데 공개 여부나 PR 댓글을 읽었다")
    })

    test("공개 여부를 읽지 못하면 공개로 보고, 댓글을 읽지 못하면 조회 실패다", async (t) => {
      const unknown = await gate(withWords(setup(t)), { "1": pr({ body: `${BODY}\n${WORD}\n` }), _visibility_fails: true }, 0)
      assert.equal(unknown.code, 1, both(unknown))
      assert.match(gateReason(unknown), /PR 본문 8번째 줄/)
      const failed = await gate(withWords(setup(t)), { "1": pr({ comments_fail: true }) }, 0)
      assert.equal(failed.code, 1, both(failed))
      assert.match(gateReason(failed), /비공개 낱말 검사: 일반 댓글, 리뷰, 코드 줄 댓글 조회 실패/)
    })

    test("본문에서 옮긴 통합 테스트 생략 이유의 낱말도 가린다", async (t) => {
      const c = withWords(setup(t))
      writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { integration_tests: [{ paths: "modules/<모듈>/src/main/**", command: "./gradlew :<모듈>:integrationTest" }] } }))
      const body = `## 검증\n- 통합 테스트 생략: core ${WORD} 서버에서 확인\n`
      const g = await gate(c, { "1": pr({ body, files: [{ path: "modules/core/src/main/A.kt" }] }), _visibility: "PRIVATE" }, 0)
      assert.equal(g.code, 0, both(g))
      assert.match(g.stdout, /통합 테스트 생략 core: .*\*\*\*/)
      assert.ok(!g.stdout.toLowerCase().includes(WORD), both(g))
    })
  })

  test("진입점은 orch queue gate 를 gate.ts 에 같은 인자로 넘긴다", async (t) => {
    const c = setup(t)
    const r = await throughEntry((start) => orch(["queue", "gate", "1", "--repo", c.tmp, "--wait"], start), c.tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["queue/gate.ts", ["1", "--repo", c.tmp, "--wait"]]],
    )
  })
})
