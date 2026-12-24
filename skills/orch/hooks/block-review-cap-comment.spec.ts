// worker 터미널이 재리뷰 상한에 닿은 PR에 설정의 요청 댓글을 다는 호출을 막는지 본다.
// 회차를 읽지 못하거나 worker 가 아니면 막지 않는다.
// 훅의 main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts) stdin 대신 입력 글을 넘긴다. 프로세스를 띄우지 않는다.
// GitHub 은 포트의 메모리 모델(withGitHub)이고, 가짜 orca 실행 파일은 이 프로세스에서 평가한다(modules/testkit/inproc-bin.ts).
// 저장소 위치를 묻는 git 은 가벼운 가짜(tests/helpers/repo-git.ts)가 답한다. 그 밖의 자식 실행은 거절되어 spawned 에 남는다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { withGitHub } from "../scripts/lib/github/port.ts"
import { bodyMatchesRequest, main, reviewCommentPosts } from "./block-review-cap-comment.ts"
import { BASH_RULES } from "./lib/bash-rules.ts"
import { BOT, BOT_SETTING, receipt } from "../tests/fixtures/codex-review.ts"
import { fakeBin, type FakeBin } from "../tests/fixtures/fake-bin.ts"
import { portCallLine } from "../tests/fixtures/github-memory-model.ts"
import { memoryOf, type MemorySpec } from "../tests/fixtures/github-spec.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoRunner } from "../tests/helpers/repo-git.ts"

const HANDLE = "term-worker"
const REQUEST = "@codex review"

test("요청 댓글은 본문 전체나 한 줄이 같을 때만 맞고 명령에서 PR 과 본문을 읽는다", (t) => {
  const cwd = tempDir("review-cap-hook-", t)
  const bodyFile = join(cwd, "body.txt")
  writeFileSync(bodyFile, `${REQUEST}\n`)
  assert.equal(bodyMatchesRequest(REQUEST, [REQUEST]), true)
  assert.equal(bodyMatchesRequest(`${REQUEST}\n\n<!-- orch-bot-review-request:abc -->`, [REQUEST]), true)
  assert.equal(bodyMatchesRequest(`please ${REQUEST}`, [REQUEST]), false)
  assert.equal(bodyMatchesRequest(`${REQUEST} please`, [REQUEST]), false)
  const posts = (command: string) => reviewCommentPosts(command, cwd)
  assert.deepEqual(
    posts(`gh pr comment --body '${REQUEST}' 12`).map((post) => ({ pr: post.pr, bodies: post.bodies })),
    [{ pr: "12", bodies: [REQUEST] }],
  )
  assert.deepEqual(
    posts(`gh pr comment 12 --body '${REQUEST}'`).map((post) => post.pr),
    ["12"],
  )
  const fromFile = posts(`gh pr comment --body-file ${bodyFile} 12`)
  assert.deepEqual(
    fromFile.map((post) => post.bodies),
    [[`${REQUEST}\n`]],
  )
  assert.equal(bodyMatchesRequest(fromFile[0].bodies[0], [REQUEST]), true)
  assert.deepEqual(posts(`echo gh pr comment 12 --body '${REQUEST}'`), [])
  assert.deepEqual(posts("gh api repos/o/r/issues/12/comments"), [])
  assert.deepEqual(
    posts(`gh api -X POST repos/o/r/issues/12/comments -f body='${REQUEST}'`).map((post) => ({ pr: post.pr, bodies: post.bodies })),
    [{ pr: "12", bodies: [REQUEST] }],
  )
  assert.deepEqual(
    posts(`gh api --method POST repos/o/r/pulls/12/comments -f 'body=${REQUEST}'`).map((post) => post.bodies),
    [[REQUEST]],
  )
  assert.deepEqual(
    posts(`gh api -X POST -fbody='${REQUEST}' https://github.test/repos/o/r/issues/12/comments`).map((post) => post.pr),
    ["12"],
  )
  // 메서드를 적지 않아도 필드 인자가 있으면 gh api 는 POST 로 보낸다. GET 을 적으면 댓글을 달지 않는다.
  assert.deepEqual(
    posts(`gh api repos/o/r/issues/12/comments -f body='${REQUEST}'`).map((post) => post.pr),
    ["12"],
  )
  assert.deepEqual(
    posts(`gh api repos/o/r/issues/12/comments -fbody='${REQUEST}'`).map((post) => post.pr),
    ["12"],
  )
  assert.deepEqual(posts(`gh api -X GET repos/o/r/issues/12/comments -f body='${REQUEST}'`), [])
  // 다른 저장소에 다는 댓글은 그 저장소를 남겨 같은 PR 의 회차를 조회하게 한다.
  const repoOf = (command: string) => posts(command).map((post) => ({ pr: post.pr, repo: post.repo }))
  assert.deepEqual(repoOf(`gh pr comment 12 --body '${REQUEST}'`), [{ pr: "12", repo: null }])
  assert.deepEqual(repoOf(`gh pr comment 12 --repo other/repo --body '${REQUEST}'`), [{ pr: "12", repo: "other/repo" }])
  assert.deepEqual(repoOf(`gh pr comment -R=other/repo 12 --body '${REQUEST}'`), [{ pr: "12", repo: "other/repo" }])
  assert.deepEqual(repoOf(`gh pr comment https://ghe.test/o2/r2/pull/7 --body '${REQUEST}'`), [{ pr: "7", repo: "ghe.test/o2/r2" }])
  assert.deepEqual(repoOf(`gh api repos/o/r/issues/12/comments -f body='${REQUEST}'`), [{ pr: "12", repo: "o/r" }])
  assert.deepEqual(repoOf(`gh api --hostname ghe.test repos/o/r/issues/12/comments -f body='${REQUEST}'`), [{ pr: "12", repo: "ghe.test/o/r" }])
  assert.deepEqual(repoOf(`gh api https://api.github.com/repos/o/r/issues/12/comments -f body='${REQUEST}'`), [{ pr: "12", repo: "github.com/o/r" }])
  assert.deepEqual(repoOf(`gh api 'repos/{owner}/{repo}/issues/12/comments' -f body='${REQUEST}'`), [{ pr: "12", repo: null }])
  // --input 파일로 보내는 요청 본문도 JSON 의 body 를 읽어 검사한다.
  const inputFile = join(cwd, "body.json")
  writeFileSync(inputFile, JSON.stringify({ body: REQUEST }))
  assert.deepEqual(
    posts(`gh api -X POST repos/o/r/issues/12/comments --input ${inputFile}`).map((post) => ({ pr: post.pr, bodies: post.bodies })),
    [{ pr: "12", bodies: [REQUEST] }],
  )
  assert.deepEqual(
    posts(`gh api repos/o/r/issues/12/comments --input=${inputFile}`).map((post) => post.bodies),
    [[REQUEST]],
  )
  const stdinInput = posts("gh api repos/o/r/issues/12/comments --input -")
  assert.equal(stdinInput.length, 1)
  assert.equal(stdinInput[0].uncertain, true)
  // cd 뒤 상대 경로의 본문 파일은 cd 한 폴더 기준으로 읽는다. cd 대상을 모르면 본문을 모른다고 남긴다.
  mkdirSync(join(cwd, "repo"))
  writeFileSync(join(cwd, "repo", "req.txt"), `${REQUEST}\n`)
  const moved = posts("cd repo && gh pr comment 12 --body-file req.txt")
  assert.deepEqual(
    moved.map((post) => ({ bodies: post.bodies, cwd: post.cwd })),
    [{ bodies: [`${REQUEST}\n`], cwd: join(cwd, "repo") }],
  )
  assert.deepEqual(
    posts(`cd ${join(cwd, "repo")}; gh pr comment 12 --body-file req.txt`).map((post) => post.bodies),
    [[`${REQUEST}\n`]],
  )
  const unknownDir = posts('cd "$DIR" && gh pr comment 12 --body-file req.txt')
  assert.equal(unknownDir.length, 1)
  assert.deepEqual(unknownDir[0].bodies, [])
  assert.equal(unknownDir[0].uncertain, true)
  // 브랜치 이름도 선택자로 남기고, 선택자를 생략하면 지금 브랜치의 PR 로 본다.
  assert.deepEqual(repoOf(`gh pr comment feature/review-cap --body '${REQUEST}'`), [{ pr: "feature/review-cap", repo: null }])
  assert.deepEqual(repoOf(`gh pr comment --body '${REQUEST}'`), [{ pr: "", repo: null }])
  const variable = posts('gh pr comment 12 --body "$BODY"')
  assert.equal(variable.length, 1)
  assert.deepEqual(variable[0].bodies, [])
  assert.equal(variable[0].uncertain, true)
})

test("제어문과 괄호로 감싼 댓글, 공백이 든 대입, 이스케이프와 heredoc 본문도 읽는다", (t) => {
  const cwd = tempDir("review-cap-hook-", t)
  mkdirSync(join(cwd, "repo"))
  const posts = (command: string) => reviewCommentPosts(command, cwd)
  const plain = `gh pr comment 12 --body '${REQUEST}'`
  for (const command of [
    `if ${plain}; then echo ok; fi`,
    `x=$(${plain})`,
    `(${plain})`,
    `{ ${plain}; }`,
    `GH_TOKEN="a b" ${plain}`,
    `GH_TOKEN=$(token) ${plain}`,
    `# don't\n${plain}`,
    `gh pr comment 12 --body "$(cat <<'EOF'\n${REQUEST}\nEOF\n)"`,
  ])
    assert.deepEqual(
      posts(command).map((post) => ({ pr: post.pr, bodies: post.bodies, uncertain: post.uncertain })),
      [{ pr: "12", bodies: [REQUEST], uncertain: false }],
      command,
    )
  assert.deepEqual(
    posts(`gh pr comment 12 --body "${REQUEST}\n\\"a\\" \\\`b\\\` \\$c"`).map((post) => post.bodies),
    [[`${REQUEST}\n"a" \`b\` $c`]],
  )
  assert.deepEqual(
    posts(`gh pr comment 12 --body "$(cat <<'EOF'\n${REQUEST}\nit's\nEOF\n)"`).map((post) => post.bodies),
    [[`${REQUEST}\nit's`]],
  )
  // 괄호 안의 cd 는 뒤 명령의 폴더를 바꾸지 않는다
  assert.deepEqual(
    posts(`(cd repo && ls); ${plain}`).map((post) => post.cwd),
    [cwd],
  )
})

test("재리뷰 상한 댓글 훅이 Bash 규칙 목록에 있다", () => {
  assert.ok(BASH_RULES.some((rule) => rule.file === "block-review-cap-comment.ts"))
})

// 회차는 앞 영수증에 P1 지적이 있던 재리뷰만 센다. 마지막 영수증을 뺀 커밋마다 고친 P1 스레드를 둔다
function fixedFindings(commits: string[]) {
  return commits.slice(0, -1).map((oid, index) => ({
    id: `T${index}`,
    isResolved: true,
    comments: { nodes: [{ id: `T${index}-c`, author: BOT, createdAt: "2026-01-01T00:00:00Z", body: "![P1 Badge] 고칠 것", originalCommit: { oid } }] },
  }))
}

// 메모리 모델의 봇 리뷰 노드(MemoryReviews). 커밋마다 영수증을 둔다
function snapshot(head: string, commits: string[]) {
  const comments = commits.map((oid, index) => receipt(oid, `2026-01-0${index + 1}T00:00:00Z`))
  return {
    pr: { headRefOid: head, state: "OPEN", isDraft: false, commits: { nodes: commits.map((oid) => ({ commit: { oid } })) } },
    comments,
    reviews: [],
    reviewThreads: fixedFindings(commits),
    timelineItems: [],
  }
}

type Bin = { cwd: string; memory: MemorySpec; gh: { calls: () => string[] }; orca: FakeBin; orch: string; last: { calls: string[] } }

function harness(t: TestContext, rounds: number) {
  const cwd = tempDir("review-cap-hook-", t)
  const commits = Array.from({ length: rounds }, (_, index) => String.fromCharCode(97 + index).repeat(40))
  const head = commits[commits.length - 1]
  const orch = join(cwd, ".orch")
  mkdirSync(orch, { recursive: true })
  writeFileSync(
    join(orch, "config.json"),
    JSON.stringify({
      queue: { auto_review: { trusted_bots: [{ ...BOT_SETTING, request_comment: REQUEST }], max_rounds: 4 } },
    }),
  )
  // GitHub 은 메모리 모델이다. 번호 없는 pr view 는 PR 12 를 고른다
  const memory: MemorySpec = {
    state: { prs: { 12: { headRefOid: head, url: "https://github.test/o/r/pull/12" } }, reviews: { 12: snapshot(head, commits) } },
    currentPr: "12",
  }
  // 마지막 실행에서 메모리 모델이 받은 GitHub 호출(`<메서드> <인자>` 줄)
  const last = { calls: [] as string[] }
  const gh = { calls: () => last.calls }
  const orca = fakeBin(cwd, "orca", [
    { args: ["worker-list"], stdout: JSON.stringify({ ok: true, result: { workers: [{ agentTerminalHandle: HANDLE, dispatchId: "ctx", runId: "run" }], page: {}, scope: { source: "all" } } }) },
    { code: 1, stderr: "unexpected orca" },
  ])
  return { cwd, memory, gh, orca, orch, last }
}

async function invoke(command: string, bin: Bin, handle: string | null = HANDLE) {
  const memory = memoryOf(bin.memory)
  const input = JSON.stringify({ cwd: bin.cwd, tool_name: "Bash", tool_input: { command } })
  try {
    const result = await inProcess(() => withGitHub(memory, () => main(() => input)), {
      env: { ORCA: bin.orca.path, ORCH_DIR: bin.orch, ORCA_TERMINAL_HANDLE: handle ?? undefined },
      runner: (argv, opts, refuse) => (argv[0] === bin.orca.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse)),
    })
    assert.equal(result.code, 0, result.stderr)
    // 포트를 거치지 않은 gh 호출이나 다른 자식 실행은 없어야 한다
    assert.deepEqual(result.spawned, [])
    return result.stdout
  } finally {
    bin.last.calls = memory.calls.map((call) => portCallLine(call))
  }
}

test("훅은 상한에 닿은 PR의 요청 댓글을 막는다", async (t) => {
  const bin = harness(t, 4)
  const output = JSON.parse(await invoke(`gh pr comment 12 --body '${REQUEST}'`, bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, "deny")
  assert.match(output.permissionDecisionReason, /재리뷰 4\/4회차가 상한에 닿았다/)
  assert.match(output.permissionDecisionReason, /ask 로 넘기고/)
  assert.ok(
    bin.gh.calls().some((call) => call.startsWith("pulls.reviews ")),
    bin.gh.calls().join("\n"),
  )
})

test("훅은 다른 저장소에 다는 요청 댓글이면 그 저장소의 PR 회차를 조회한다", async (t) => {
  const bin = harness(t, 4)
  const output = JSON.parse(await invoke(`gh pr comment 12 --repo other/repo --body '${REQUEST}'`, bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, "deny")
  const view = bin.gh.calls().find((call) => call.startsWith("pulls.viewJson "))
  assert.ok(view)
  assert.match(view, /^pulls\.viewJson 12 headRefOid,url,number \{"repo":"other\/repo",/)
})

test("훅은 PR 선택자를 생략한 요청 댓글이면 지금 브랜치 PR 의 회차로 막는다", async (t) => {
  const bin = harness(t, 4)
  const output = JSON.parse(await invoke(`gh pr comment --body '${REQUEST}'`, bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, "deny")
  assert.match(output.permissionDecisionReason, /PR #12 재리뷰 4\/4회차/)
  const view = bin.gh.calls().find((call) => call.startsWith("pulls.viewJson "))
  assert.ok(view)
  assert.match(view, /^pulls\.viewJson null headRefOid,url,number /)
})

test("훅은 cd 뒤 상대 경로 본문 파일로 다는 요청 댓글도 막는다", async (t) => {
  const bin = harness(t, 4)
  mkdirSync(join(bin.cwd, "sub"))
  writeFileSync(join(bin.cwd, "sub", "req.txt"), `${REQUEST}\n`)
  const output = JSON.parse(await invoke("cd sub && gh pr comment 12 --body-file req.txt", bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, "deny")
  assert.match(output.permissionDecisionReason, /재리뷰 4\/4회차가 상한에 닿았다/)
})

test("훅은 상한 전의 요청 댓글을 막지 않는다", async (t) => {
  const bin = harness(t, 3)
  assert.equal(await invoke(`gh pr comment --body '${REQUEST}' 12`, bin), "")
})

test("훅은 회차를 읽지 못하면 요청 댓글을 막지 않는다", async (t) => {
  const bin = harness(t, 4)
  bin.memory.failures = { "pulls.reviews": [{ kind: "exit", code: 1, stderr: "graphql down" }] }
  assert.equal(await invoke(`gh api -X POST repos/o/r/issues/12/comments -f body='${REQUEST}'`, bin), "")
})

test("훅은 worker 가 아니거나 요청 댓글이 아니면 막지 않고 조회하지 않는다", async (t) => {
  const bin = harness(t, 4)
  assert.equal(await invoke(`gh pr comment 12 --body '${REQUEST}'`, bin, null), "")
  assert.equal(bin.orca.calls().length, 0)
  assert.equal(bin.gh.calls().length, 0)
  bin.orca.setRules([{ args: ["worker-list"], stdout: JSON.stringify({ ok: true, result: { workers: [], page: {}, scope: { source: "all" } } }) }])
  assert.equal(await invoke(`gh pr comment 12 --body '${REQUEST}'`, bin), "")
  assert.equal(bin.gh.calls().length, 0)
  assert.equal(await invoke("gh pr comment 12 --body '다른 댓글'", bin), "")
  assert.equal(bin.orca.calls().length, 1)
  assert.equal(bin.gh.calls().length, 0)
})

test("훅은 worker 가 코디네이터 확인 표지를 담은 댓글을 다는 호출을 막고 PR 을 조회하지 않는다", async (t) => {
  const bin = harness(t, 4)
  const body = `<!-- orch-review-cap-confirm:${"d".repeat(40)} --> 확인했다`
  const output = JSON.parse(await invoke(`gh pr comment 12 --body '${body}'`, bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, "deny")
  assert.match(output.permissionDecisionReason, /코디네이터만 단다/)
  assert.equal(bin.gh.calls().length, 0)
})

test("훅은 worker 가 아닌 터미널(코디네이터)의 확인 표지 댓글을 막지 않는다", async (t) => {
  const bin = harness(t, 4)
  const body = `<!-- orch-review-cap-confirm:${"d".repeat(40)} --> 확인했다`
  assert.equal(await invoke(`gh pr comment 12 --body '${body}'`, bin, null), "")
  bin.orca.setRules([{ args: ["worker-list"], stdout: JSON.stringify({ ok: true, result: { workers: [], page: {}, scope: { source: "all" } } }) }])
  assert.equal(await invoke(`gh pr comment 12 --body '${body}'`, bin), "")
  assert.equal(bin.gh.calls().length, 0)
})
