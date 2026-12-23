// orch board issue 의 진입점으로 기능 이슈 만들기와 붙이기를 확인한다. 스펙: docs/features/orch/issue-tracking/spec.md
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { main as orch } from "../../bin/orch.ts"
import { withIssuesGitHub, type IssuesState } from "../../tests/fixtures/issues-github.ts"
import { POLICY } from "../../tests/fixtures/multi-mac.ts"
import { claimMarker, issuesState, ME, PEER } from "../../tests/helpers/claims-data.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { withProbe } from "../lib/distribution/multi-mac-policy.ts"
import { withLocker } from "../lib/flock.ts"
import { main as boardIssueMain } from "./board-issue.ts"

const SLUG = "jon890/fos-skills"
const SCRIPTS = fileURLToPath(new URL("../", import.meta.url))
const FOLDER = "docs/features/a"
const URL1 = `https://github.com/${SLUG}/issues/1`
const SPEC = "# 기능 A 를 만든다\n\n## 목표\n\n기능 A 의 목표 첫 문장이다. 둘째 문장이다. 셋째 문장이다.\n"

let root: string
beforeEach(() => {
  root = tempDir("board-issue-")
})

function issueFixture(opts: { config?: object | null; words?: null; repo?: NonNullable<IssuesState["repos"]>[string] | null; spec?: string; gh?: object; self?: false } = {}) {
  const repo = join(root, "repo")
  const git = new MemoryGit()
  mkdirSync(join(repo, ".orch"), { recursive: true })
  assert.equal(git.run(["init", "-q", repo]).code, 0)
  assert.equal(git.run(["remote", "add", "origin", `git@github.com:${SLUG}.git`], { cwd: repo }).code, 0)
  const board = join(repo, ".orch", "board.json")
  writeFileSync(board, JSON.stringify({ items: [{ id: "feat-a", title: "기능 A", status: "doing", feature: FOLDER, "feature-repo": repo, details: ["1. 기능 technical-design"] }] }))
  // 사용자가 둔 참고 파일이 있으므로 진입점은 설정 참고 파일 생성기를 호출하지 않는다.
  writeFileSync(join(repo, ".orch", "config.reference.jsonc"), "{}\n")
  if (opts.config !== null) writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify(opts.config ?? { issues: { enabled: true } }))
  const words = join(root, "private-words.txt")
  if (opts.words !== null) writeFileSync(words, "secret-word\n")
  const state = join(root, "gh-state.json")
  const repos = opts.repo === null ? {} : { [SLUG]: opts.repo ?? { visibility: "public", owner: "jon890", default_branch: "main" } }
  writeFileSync(state, JSON.stringify({ ...issuesState({}, { repos, files: { [`${SLUG}:main:${FOLDER}/spec.md`]: opts.spec ?? SPEC } }), ...opts.gh }))
  const policy = join(root, "peer-boundary.json")
  writeFileSync(policy, JSON.stringify({ ...POLICY, self: opts.self === false ? undefined : ME }))
  return { repo, git, board, state, policy, words }
}

type Fixture = ReturnType<typeof issueFixture>

async function boardIssue(f: Fixture, ...args: string[]) {
  const run = () =>
    withLocker(
      async (_lock, work) => work(),
      () =>
        withIssuesGitHub(f.state, () =>
          orch(["board", "issue", ...args, "--repo", f.repo], async (file, argv) => {
            assert.ok(file.endsWith("/board/board-issue.ts"), file)
            return boardIssueMain(argv)
          }),
        ),
    )
  const done = await inProcess(
    () =>
      withProbe((command, args, opts) => {
        assert.equal(command, "git")
        const done = f.git.run(args, opts)
        return { status: done.code, stdout: done.stdout }
      }, run),
    {
      cwd: f.repo,
      env: {
        ORCA_TERMINAL_HANDLE: undefined,
        ORCH_DIR: undefined,
        ORCH_GH_CACHE: "0",
        ORCH_MULTI_MAC_POLICY: f.policy,
        ORCH_OUTPUT: "short",
        ORCH_PRIVATE_WORDS: f.words,
        ORCH_SCRIPTS_DIR: SCRIPTS,
        GITHUB_ISSUES_LOGIN: undefined,
      },
      runner: (argv, opts, refuse) => {
        if (argv[0] === "git") return f.git.run(argv.slice(1), opts)
        return refuse(argv, opts)
      },
    },
  )
  assert.deepEqual(done.spawned, [], done.stderr)
  return done
}

const ghState = (f: Fixture): IssuesState => JSON.parse(readFileSync(f.state, "utf8"))
const creates = (f: Fixture) => (ghState(f).calls ?? []).filter((call) => call.includes(" issue create "))
const patchGh = (f: Fixture, patch: object) => writeFileSync(f.state, JSON.stringify({ ...ghState(f), ...patch }))
const boardItems = (f: Fixture) => JSON.parse(readFileSync(f.board, "utf8")).items
const issueRecords = (f: Fixture) => JSON.parse(readFileSync(join(f.repo, ".orch", "state", "issues.json"), "utf8"))

test("설정을 켠 공개 저장소의 기능 항목에 이슈를 만들고 맡음 댓글과 담당자와 보드 칸을 남긴다", async () => {
  const f = issueFixture()
  const done = await boardIssue(f, "feat-a")
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.match(done.stdout, new RegExp(`^ISSUE-CREATED feat-a ${URL1}$`, "m"))
  const issue = ghState(f).issues[`${SLUG}#1`]
  assert.equal(issue.title, "기능 A 를 만든다")
  assert.equal(issue.body?.split("\n")[0], "기능 A 의 목표 첫 문장이다. 둘째 문장이다.")
  assert.match(issue.body ?? "", new RegExp(`스펙: https://github.com/${SLUG}/blob/main/${FOLDER}/spec.md`))
  assert.match(issue.body ?? "", /<!-- orch-issue [\w-]+ -->/)
  assert.match(issue.comments[0].body, /orch-claim v1 .*"kind":"claim"/)
  assert.deepEqual(issue.assignees, ["jon890"])
  const item = boardItems(f)[0]
  assert.equal(item.issue, URL1)
  assert.match(String(item.claim), /^맡음: jon890 \//)
  const rec = issueRecords(f).items["feat-a"]
  assert.equal(rec.state, "linked")
  assert.equal(rec.project, "none")
})

test("같은 항목을 다시 부르면 이슈를 더 만들지 않고 연결된 이슈를 알린다", async () => {
  const f = issueFixture()
  await boardIssue(f, "feat-a")
  const again = await boardIssue(f, "feat-a")
  assert.equal(again.code, 0)
  assert.match(again.stdout, new RegExp(`ISSUE-LINKED feat-a ${URL1}`))
  assert.equal(creates(f).length, 1)
})

test("비공개 낱말이 든 제목과 본문은 이슈를 만들지 않고 위치만 알리며 낱말은 출력하지 않는다", async () => {
  const f = issueFixture({ spec: "# secret-word 기능\n\n## 목표\n\n목표에 SECRET-WORD 가 있다.\n" })
  const done = await boardIssue(f, "feat-a")
  assert.equal(done.code, 1)
  assert.match(done.stdout, /^ISSUE-LEAK feat-a: 제목, 본문 1번째 줄$/m)
  assert.doesNotMatch(done.stdout + done.stderr, /secret-word/i)
  assert.equal(creates(f).length, 0)
  assert.equal(boardItems(f).length, 1)
})

test("비공개 낱말 목록이 없으면 검사 없이 게시하지 않는다", async () => {
  const f = issueFixture({ words: null })
  const done = await boardIssue(f, "feat-a")
  assert.equal(done.code, 1)
  assert.match(done.stdout, /ISSUE-SKIP feat-a: 비공개 낱말 목록이 없다/)
  assert.equal(creates(f).length, 0)
})

test("목표 절이 없는 스펙에는 이슈를 만들지 않는다", async () => {
  const f = issueFixture({ spec: "# 기능\n\n## 범위\n\n글\n" })
  assert.match((await boardIssue(f, "feat-a")).stdout, /ISSUE-SKIP feat-a: 스펙에 제목이나 목표 절이 없다/)
  assert.equal(creates(f).length, 0)
})

test("설정이 없는 저장소에서는 GitHub 를 부르지 않는다", async () => {
  const f = issueFixture({ config: null })
  const done = await boardIssue(f, "feat-a")
  assert.equal(done.code, 1)
  assert.match(done.stdout, /issues\.enabled 가 꺼져 있다/)
  assert.deepEqual(ghState(f).calls, [])
})

test("비공개이고 다른 사람이 소유한 저장소에는 만들지 않고 이유를 알린다", async () => {
  const f = issueFixture({ repo: { visibility: "private", owner: "company", default_branch: "main" } })
  assert.match((await boardIssue(f, "feat-a")).stdout, /ISSUE-SKIP feat-a: 비공개 저장소이고 소유자\(company\)/)
  assert.equal(creates(f).length, 0)
})

test("공개 여부를 읽지 못하면 만들지 않고 다음 호출에서 다시 판단한다", async () => {
  const f = issueFixture({ repo: null })
  assert.match((await boardIssue(f, "feat-a")).stdout, /공개 여부를 읽지 못했다/)
  assert.equal(issueRecords(f).items["feat-a"].reason && (issueRecords(f).items["feat-a"].reason as { kind: string }).kind, "temporary")
  patchGh(f, { repos: { [SLUG]: { visibility: "public", owner: "jon890", default_branch: "main" } } })
  assert.match((await boardIssue(f, "feat-a")).stdout, /ISSUE-CREATED/)
})

test("머신 정책에 self 가 없으면 GitHub 를 부르기 전에 멈춘다", async () => {
  const f = issueFixture({ self: false })
  assert.match((await boardIssue(f, "feat-a")).stdout, /ISSUE-SKIP feat-a: 머신 정책에 self 칸이 없다/)
  assert.deepEqual(ghState(f).calls, [])
})

test("설정에 Project 를 적으면 새 이슈를 그 Project 에 넣는다", async () => {
  const f = issueFixture({ config: { issues: { enabled: true, project: "jon890/3" } } })
  await boardIssue(f, "feat-a")
  assert.deepEqual(ghState(f).projects, [`jon890/3 ${URL1}`])
  assert.equal(issueRecords(f).items["feat-a"].project, "added")
})

test("Project 에 넣지 못해도 이슈와 항목은 남고 이유를 알리며 다시 부르면 넣는다", async () => {
  const f = issueFixture({ config: { issues: { enabled: true, project: "jon890/3" } }, gh: { fail: ["project item-add"] } })
  const first = await boardIssue(f, "feat-a")
  assert.match(first.stdout, /ISSUE-PROJECT-FAIL feat-a: jon890\/3 에 넣지 못했다/)
  assert.equal(boardItems(f)[0].issue, URL1)
  assert.equal(issueRecords(f).items["feat-a"].project, "failed")
  patchGh(f, { fail: [] })
  const again = await boardIssue(f, "feat-a")
  assert.match(again.stdout, /^ISSUE-PROJECT-ADDED feat-a$/m)
  assert.equal(creates(f).length, 1)
})

test("만들기 응답을 놓친 뒤 다시 부르면 토큰으로 앞서 만든 이슈를 찾아 하나만 남긴다", async () => {
  const f = issueFixture({ gh: { loseCreate: true } })
  assert.match((await boardIssue(f, "feat-a")).stdout, /이슈를 만들지 못했다/)
  assert.equal(issueRecords(f).items["feat-a"].state, "creating")
  const again = await boardIssue(f, "feat-a")
  assert.match(again.stdout, new RegExp(`ISSUE-CREATED feat-a ${URL1}`))
  assert.equal(creates(f).length, 1)
  assert.equal(Object.keys(ghState(f).issues).length, 1)
})

test("이미 있는 이슈를 붙이면 새 이슈를 만들지 않고 맡음 댓글과 보드 칸을 남긴다", async () => {
  const f = issueFixture({ gh: { issues: { [`${SLUG}#7`]: { title: "있던 이슈", comments: [], assignees: [], state: "open" } } } })
  const done = await boardIssue(f, "feat-a", "--attach", "7")
  assert.equal(done.code, 0, done.stdout)
  assert.match(done.stdout, new RegExp(`^ISSUE-ATTACHED feat-a https://github.com/${SLUG}/issues/7$`, "m"))
  assert.equal(creates(f).length, 0)
  assert.equal(boardItems(f)[0].issue, `https://github.com/${SLUG}/issues/7`)
  assert.equal(ghState(f).issues[`${SLUG}#7`].comments.length, 1)
  await boardIssue(f, "feat-a", "--attach", "7")
  assert.equal(ghState(f).issues[`${SLUG}#7`].comments.length, 1, "같은 쪽이 다시 붙이면 댓글이 늘지 않는다")
})

test("다른 쪽이 맡은 이슈는 붙이지 않고 지금 맡은 쪽을 알리며 보드를 그대로 둔다", async () => {
  const peer = claimMarker("jon890", PEER)
  const f = issueFixture({ gh: { issues: { [`${SLUG}#7`]: { title: "있던 이슈", comments: [{ id: 1, ...peer }], assignees: [], state: "open" } } } })
  const done = await boardIssue(f, "feat-a", "--attach", "7")
  assert.equal(done.code, 1)
  assert.match(done.stdout, /^CLAIM-REFUSED feat-a 이미 맡은 쪽이 있다\(맡음: jon890 \/ 회사 맥\)/m)
  assert.equal(boardItems(f)[0].issue, undefined)
})

test("닫힌 이슈와 다른 저장소의 이슈는 붙이지 않는다", async () => {
  const f = issueFixture({ gh: { issues: { [`${SLUG}#7`]: { title: "닫힌 이슈", comments: [], assignees: [], state: "closed" } } } })
  assert.match((await boardIssue(f, "feat-a", "--attach", "7")).stdout, /ISSUE-ATTACH-REFUSED feat-a: .*닫혀 있다/)
  assert.match((await boardIssue(f, "feat-a", "--attach", "https://github.com/other/repo/issues/3")).stdout, /ISSUE-ATTACH-REFUSED feat-a: 이슈 저장소\(other\/repo\)가 기능 폴더 저장소/)
  assert.equal(boardItems(f)[0].issue, undefined)
})

test("만들기 응답을 놓친 뒤 찾기가 한 번 실패해도 다음 시도는 같은 토큰으로 찾아 이슈를 하나만 남긴다", async () => {
  const f = issueFixture({ gh: { loseCreate: true } })
  await boardIssue(f, "feat-a")
  patchGh(f, { fail: ["creator="] })
  assert.match((await boardIssue(f, "feat-a")).stdout, /앞서 만든 이슈를 찾지 못했다/)
  assert.equal(issueRecords(f).items["feat-a"].state, "creating")
  patchGh(f, { fail: [] })
  assert.match((await boardIssue(f, "feat-a")).stdout, new RegExp(`ISSUE-CREATED feat-a ${URL1}`))
  assert.equal(creates(f).length, 1)
})

test("보드에 이미 이슈가 있고 기록이 없는 항목은 새 이슈를 만들지 않고 그 이슈를 붙인다", async () => {
  const url7 = `https://github.com/${SLUG}/issues/7`
  const f = issueFixture({ gh: { issues: { [`${SLUG}#7`]: { title: "받은 이슈", comments: [], assignees: [], state: "open" } } } })
  writeFileSync(f.board, JSON.stringify({ items: [{ ...boardItems(f)[0], issue: url7 }] }))
  const done = await boardIssue(f, "feat-a")
  assert.equal(done.code, 0, done.stdout)
  assert.match(done.stdout, new RegExp(`ISSUE-ATTACHED feat-a ${url7}`))
  assert.equal(creates(f).length, 0)
  assert.equal(boardItems(f)[0].issue, url7)
})
