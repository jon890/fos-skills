// 다른 세션 PR 연결(board/board-follow.ts). git 메모리 가짜(modules/testkit/git-memory.ts)의 원격에 머지 커밋을 만들고 GitHub 메모리 모델로 PR 목록을 준다.
// 프로세스를 띄우지 않는다. followTick 과 board-edit 의 main 을 함수로 부르고, 두 쪽이 부르는 git 은 withRun 으로 같은 가짜가 답한다
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { withRun, type Runner } from "../lib/proc.ts"
import { callMain } from "../../tests/fixtures/in-process.ts"
import { tagFirst } from "../../tests/helpers/tag-first-git.ts"
import { test, type TestContext } from "node:test"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../lib/github/port.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { registerRun, writeLoop } from "../lib/coordinator/loop.ts"
import { withLoopCaller } from "../lib/coordinator/main-guard-context.ts"
import { followTick, linkPlan, main as followMain, redesignPlan } from "./board-follow.ts"
import { featureLinkOp, redesignOp } from "../lib/board/board-ops.ts"
import { linesRev } from "../../../../modules/work-board/item.ts"
import { transact } from "../../../../modules/work-board/store.ts"
import { followStateFile, peekFollowState, setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import type { LinkRecord } from "../lib/board/board-follow.schema.ts"
import { recordUnmatched, unmatchedRecords } from "../lib/board/board-unmatched.ts"

const FEATURE = "docs/features/demo"
const editCli = fileURLToPath(new URL("./board-edit.ts", import.meta.url))
type Op = [path: string, text: string | null]
type Pr = { number: number; mergedAt: string; mergeCommit: { oid: string }; headRefName: string; body: string; commits?: { messageHeadline: string }[] }

// 테스트마다 setup 이 새로 둔다
let mem = new MemoryGit()
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }

function sh(cwd: string, ...args: string[]): string {
  const done = mem.run(args, { cwd, env: GIT_ENV })
  if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
  return done.stdout.trim()
}

// 제품 코드가 부르는 명령은 git 만 있어야 한다. 다른 명령이 오면 테스트가 실패한다
const runner: Runner = (argv, opts = {}) => {
  if (argv[0] !== "git") throw new Error(`git 밖의 명령을 띄우려 했다: ${argv.join(" ")}`)
  return mem.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
}

function setup(t: { after(fn: () => void): void }, items: Record<string, unknown>[] | ((repo: string) => Record<string, unknown>[])) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "board-follow-")))
  mem = new MemoryGit()
  const saved = Object.fromEntries(["ORCH_DIR", "ORCH_GH_CACHE", "ORCH_MACHINE_DIR"].map((key) => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  sh(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  sh(root, "clone", "-q", join(root, "origin.git"), "dev")
  const dev = join(root, "dev")
  writeFileSync(join(dev, "README.md"), "hi\n")
  sh(dev, "add", "-A")
  sh(dev, "commit", "-q", "-m", "init")
  sh(dev, "push", "-q", "origin", "HEAD:main")
  sh(root, "clone", "-q", join(root, "origin.git"), "repo")
  const repo = join(root, "repo")
  Object.assign(process.env, { ORCH_DIR: join(root, "orch"), ORCH_GH_CACHE: "0", ORCH_MACHINE_DIR: join(root, "machine") })
  const board = join(root, "board.json")
  writeFileSync(board, JSON.stringify({ items: typeof items === "function" ? items(repo) : items }))
  // 머지한 PR 은 base main 의 MERGED PR 사실로 둔다. 목록 조회는 필드를 골라 주므로 커밋 제목은 pr view --json commits 로만 읽힌다
  const github = new MemoryGitHub()
  const record = (pr: Pr) => {
    github.state.prs[String(pr.number)] = { state: "MERGED", baseRefName: "main", ...pr }
  }
  const apply = (ops: Op[]) => {
    for (const [path, text] of ops) {
      if (text === null) rmSync(join(dev, path))
      else {
        mkdirSync(dirname(join(dev, path)), { recursive: true })
        writeFileSync(join(dev, path), text)
      }
    }
    sh(dev, "add", "-A")
  }
  let at = Date.now()
  // 커밋마다 ops 를 쓴 브랜치를 머지 커밋으로 합친다. squash 면 한 커밋으로 main 에 바로 둔다
  const merge = (number: number, commits: Op[][], opts: { squash?: boolean; rebase?: boolean; body?: string; head?: string; mergedAt?: string } = {}) => {
    const head = opts.head ?? `feat/pr-${number}`
    if (opts.rebase) {
      commits.forEach((ops, i) => {
        apply(ops)
        sh(dev, "commit", "-q", "--allow-empty", "-m", `pr ${number} step ${i}`)
      })
    } else if (opts.squash) {
      for (const ops of commits) apply(ops)
      sh(dev, "commit", "-q", "-m", `PR ${number} (#${number})`)
    } else {
      sh(dev, "checkout", "-q", "-b", head)
      commits.forEach((ops, i) => {
        apply(ops)
        sh(dev, "commit", "-q", "--allow-empty", "-m", `step ${i}`)
      })
      sh(dev, "checkout", "-q", "main")
      sh(dev, "merge", "-q", "--no-ff", "-m", `Merge pull request #${number} from me/${head}`, head)
    }
    sh(dev, "push", "-q", "origin", "HEAD:main")
    at += 60_000
    record({
      number,
      mergedAt: opts.mergedAt ?? new Date(at).toISOString(),
      mergeCommit: { oid: sh(dev, "rev-parse", "HEAD") },
      headRefName: head,
      body: opts.body ?? "",
      commits: commits.map((_, i) => ({ messageHeadline: opts.rebase ? `pr ${number} step ${i}` : `step ${i}` })),
    })
  }
  const sent: string[] = []
  const lines: string[] = []
  const tick = (extra: { dryRun?: boolean; since?: string; lockWaitMs?: number; run?: string | null; now?: () => Date } = {}) => {
    lines.length = 0
    const code = withRun(runner, () =>
      withGitHub(github, () =>
        followTick({
          repo,
          board,
          run: "run-1",
          send: (_kind, _pr, text) => {
            sent.push(text)
          },
          out: (line) => lines.push(line),
          ...extra,
        }),
      ),
    )
    assert.equal(code, 0, lines.join("\n"))
    return [...lines]
  }
  const item = (id: string) => (JSON.parse(readFileSync(board, "utf8")).items as Record<string, unknown>[]).find((one) => one.id === id)!
  const steps = (id: string) => (item(id).details as { text: string; done: boolean }[]).map((line) => `${line.done ? "✓" : "·"} ${line.text}`)
  // PR 없이 기준 브랜치에 직접 들어간 커밋
  const direct = (subject: string, ops: Op[]) => {
    apply(ops)
    sh(dev, "commit", "-q", "-m", subject)
    sh(dev, "push", "-q", "origin", "HEAD:main")
  }
  // board-edit.ts 의 main 을 같은 git 가짜와 PR 사실의 메모리 모델로 부른다
  const edit = (args: string[]) => withRun(runner, () => withGitHub(github, () => callMain(editCli, args, { env: { ...process.env }, cwd: root })))
  const calls = () => github.calls
  return { root, repo, dev, board, github, calls, edit, merge, tick, direct, sent, item, steps, setBoard: (rows: Record<string, unknown>[]) => writeFileSync(board, JSON.stringify({ items: rows })) }
}

const featureItem = (repo: string, id: string, lines: [string, boolean][], extra: Record<string, unknown> = {}) => ({
  id,
  title: id,
  status: "doing",
  feature: FEATURE,
  "feature-repo": repo,
  createdAt: "2026-12-05T09:00:00+09:00",
  details: lines.map(([text, done], i) => ({ text: `${i + 1}. ${text}`, done })),
  ...extra,
})

const designOps: Op[][] = [[[`${FEATURE}/design.md`, "# 설계\n"]]]
const implOps: Op[][] = [[[`${FEATURE}/tasks/link/index.json`, "{}\n"]], [["skills/x.ts", "x\n"]], [[`${FEATURE}/tasks/link/index.json`, null]]]

test("다른 세션의 설계 PR 과 계획을 지운 구현 PR 이 다음 틱에 연결되고 두 번 붙지 않는다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  assert.ok(peekFollowState(s.repo).cursor, "첫 틱은 지금 끝을 커서로 둔다")
  s.merge(11, designOps)
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #11 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  const listed = s.calls().filter((call) => call.method === "pulls.list")
  assert.ok(listed.length > 0)
  for (const call of listed) {
    const fields = (call.args[0] as { fields: string }).fields
    assert.equal(fields.includes("commits"), false, fields)
  }
  assert.equal(
    s.calls().some((call) => call.method === "pulls.viewJson" && call.args[1] === "commits"),
    false,
    "머지 커밋은 커밋 제목을 따로 읽지 않는다",
  )
  assert.deepEqual(s.steps("feat"), ["✓ 1. 기능 spec", "✓ 2. [ask] 기능 technical-design", "· 3. [auto] 기능 implementation 1/1 (앞 사건: #11 merge)"])
  assert.equal(String(s.item("feat")["merged-pr"]), "11")
  assert.deepEqual([(s.item("feat")["auto-undo"] as { kind: string }).kind, (s.item("feat")["auto-undo"] as { pr: string }).pr], ["link", "11"])
  s.merge(12, implOps)
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #12 link implementation -> verify", "BOARD-FOLLOW-DONE 1"])
  assert.equal(s.steps("feat").at(-1), "· 4. [auto] 기능 verify (앞 사건: #12 merge)")
  const calls = s.calls().length
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  assert.equal(s.calls().length, calls, "새 머지 커밋이 없으면 GitHub 를 부르지 않는다")
  assert.deepEqual(s.tick({ since: peekFollowState(s.repo).cursor ?? "" }), ["BOARD-FOLLOW-DONE 0"])
  assert.deepEqual(Object.keys(peekFollowState(s.repo).prs.feat), ["11", "12"])
  assert.deepEqual(s.sent, [])
})

test("설계 PR 이 스펙 PR 보다 먼저 머지되면 스펙이 끝난 뒤 설계가 붙고, 보류 알림은 한 번이다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["[ask] 기능 spec", false]])])
  s.tick()
  s.merge(21, designOps)
  s.merge(22, [[[`${FEATURE}/spec.md`, "# 스펙\n\n확인: 2026-12-05\n"]]])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #21 held stage-mismatch technical-design/spec", "BOARD-FOLLOW feat PR #22 link spec -> technical-design", "BOARD-FOLLOW-DONE 1"])
  assert.equal(s.sent.length, 1)
  assert.match(s.sent[0], /^BOARD-LINK-HOLD feat PR #21: .*첫 미완료 기능 단계 spec.*orch board ignore feat 21$/)
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #21 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  assert.equal(s.sent.length, 1, "다시 판정해도 같은 PR 로 다시 알리지 않는다")
})

test("스펙과 설계를 함께 바꾼 PR 은 고치지 않고 한 번 알리며, ignore 뒤에는 다시 판정하지 않는다", async (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["[ask] 기능 spec", false]])])
  s.tick()
  const before = readFileSync(s.board, "utf8")
  s.merge(31, [
    [
      [`${FEATURE}/spec.md`, "# 스펙\n\n확인: 2026-12-05\n"],
      [`${FEATURE}/design.md`, "# 설계\n"],
    ],
  ])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #31 held ambiguous spec+technical-design/spec", "BOARD-FOLLOW-DONE 0"])
  assert.equal(readFileSync(s.board, "utf8"), before)
  assert.equal(s.sent.length, 1)
  const ignored = await s.edit(["ignore", "feat", "31", "--repo", s.repo, "--board", s.board, "--not-main", "테스트"])
  assert.equal(ignored.status, 0, ignored.stderr)
  assert.equal(ignored.stdout.trim(), "BOARD-IGNORE feat PR #31")
  assert.equal(peekFollowState(s.repo).prs.feat["31"].state, "ignored")
  s.setBoard([
    featureItem(s.repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  assert.equal(s.sent.length, 1)
})

test("같은 기능 폴더 항목이 둘이면 PR 마다 한 번 알리고, 하나가 끝나 후보가 줄면 연결한다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "a", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
    featureItem(repo, "b", [["[ask] 기능 spec", false]]),
  ])
  s.tick()
  s.merge(41, designOps)
  assert.deepEqual(
    s.tick().filter((line) => line.includes("held")),
    ["BOARD-FOLLOW a PR #41 held many-items technical-design/-", "BOARD-FOLLOW b PR #41 held many-items technical-design/-"],
  )
  assert.equal(s.sent.length, 1)
  assert.match(s.sent[0], /^BOARD-LINK-HOLD a, b PR #41: 같은 기능 폴더.*무시: orch board ignore a 41; orch board ignore b 41$/)
  s.setBoard([
    featureItem(s.repo, "a", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
    { ...featureItem(s.repo, "b", [["기능 spec", true]]), status: "done" },
  ])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW a PR #41 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  assert.equal(s.sent.length, 1)
})

test("커밋을 합친 구현 PR 은 본문 줄이 있을 때만 붙고, 계획만 더한 PR 은 조용히 넘긴다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 technical-design", true],
      ["[ask] 기능 implementation 1/2", false],
    ]),
  ])
  s.tick()
  s.merge(51, [[["skills/y.ts", "y\n"]]], { squash: true })
  s.merge(52, [[[`${FEATURE}/tasks/next/index.json`, "{}\n"]]])
  s.merge(53, [[["skills/z.ts", "z\n"]]], { squash: true, body: `구현\n\n기능: ${FEATURE}/\n` })
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #52 skip", "BOARD-FOLLOW feat PR #53 link implementation -> implementation 2/2", "BOARD-FOLLOW-DONE 1"])
  assert.deepEqual(Object.keys(peekFollowState(s.repo).prs.feat).sort(), ["52", "53"])
  assert.equal(peekFollowState(s.repo).prs.feat["52"].state, "skipped")
  assert.deepEqual(s.sent, [])
})

test("board-sync 가 맡는 PR, 되돌린 PR, 항목이 생기기 전 머지는 기록하지 않는다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(
      repo,
      "feat",
      [
        ["기능 spec", true],
        ["[ask] 기능 technical-design", false],
      ],
      {
        createdAt: "2026-12-05T10:00:00+09:00",
        "auto-undone": ["63"],
        workers: [{ role: "impl", worktree: "wt", branch: "feat/worker", dispatch: "d1", pr: null, status: "working", at: "2026-12-05T10:00:00+09:00", endedAt: null }],
      },
    ),
  ])
  s.tick()
  s.merge(61, designOps, { head: "feat/worker" })
  s.merge(
    62,
    designOps.map((ops) => ops.map(([path]) => [path, "# 설계 2\n"] as Op)),
    { mergedAt: "2026-12-05T00:30:00Z" },
  )
  s.merge(
    63,
    designOps.map((ops) => ops.map(([path]) => [path, "# 설계 3\n"] as Op)),
  )
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  assert.deepEqual(peekFollowState(s.repo).prs, {})
  // 시간대가 달라도 시각으로 비교한다. 02:00Z 는 생성 시각 10:00+09:00(01:00Z) 뒤다
  s.merge(
    64,
    designOps.map((ops) => ops.map(([path]) => [path, "# 설계 4\n"] as Op)),
    { mergedAt: "2026-12-05T02:00:00Z" },
  )
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #64 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
})

test("gh 가 실패하면 커서를 옮기지 않고, dry-run 은 보드와 기록을 쓰지 않는다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(
      repo,
      "feat",
      [
        ["기능 spec", true],
        ["[ask] 기능 technical-design", false],
      ],
      { createdAt: undefined },
    ),
  ])
  s.tick()
  const cursor = peekFollowState(s.repo).cursor
  s.merge(71, designOps)
  s.github.failNext("pulls.list", { kind: "exit", code: 1, stderr: "offline" })
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-SKIP gh 조회가 실패해 커서를 옮기지 않았다"])
  assert.equal(peekFollowState(s.repo).cursor, cursor)
  s.merge(72, [[[`${FEATURE}/tasks/x/index.json`, "{}\n"]]])
  const board = readFileSync(s.board, "utf8")
  const state = JSON.stringify(peekFollowState(s.repo))
  assert.deepEqual(s.tick({ dryRun: true, since: cursor! }), ["BOARD-FOLLOW feat PR #72 skip", "BOARD-FOLLOW feat PR #71 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  assert.equal(readFileSync(s.board, "utf8"), board)
  assert.equal(JSON.stringify(peekFollowState(s.repo)), state)
})

test("커밋을 합친 구현 PR 이 설계 문서도 맞췄으면 본문 줄로 구현 단계에 붙는다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 technical-design", true],
      ["[ask] 기능 implementation 1/1", false],
    ]),
  ])
  s.tick()
  s.merge(
    81,
    [
      [
        [`${FEATURE}/design.md`, "# 설계 갱신\n"],
        ["skills/y.ts", "y\n"],
      ],
    ],
    { squash: true, body: `기능: ${FEATURE}/` },
  )
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #81 link implementation -> verify", "BOARD-FOLLOW-DONE 1"])
})

test("제목의 번호가 PR 이 아닌 직접 커밋은 건너뛰고 커서를 옮긴다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.tick()
  s.direct("설정 고침 (#45)", [["conf.txt", "a\n"]])
  s.github.failNext("pulls.viewJson", { kind: "exit", code: 1, stderr: "GraphQL: Could not resolve to a PullRequest with the number of 45. (repository.pullRequest)" })
  s.merge(91, designOps)
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #91 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  assert.deepEqual(
    s
      .calls()
      .filter((call) => call.method === "pulls.viewJson")
      .map((call) => call.args[0]),
    ["45"],
    "번호가 PR 이 아닌 커밋만 PR 을 따로 읽었다",
  )
  s.github.failNext("pulls.viewJson", { kind: "exit", code: 1, stderr: "error connecting to api.github.com" })
  s.direct("또 고침 (#46)", [["conf.txt", "b\n"]])
  const cursor = peekFollowState(s.repo).cursor
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-SKIP gh 조회가 실패해 커서를 옮기지 않았다"])
  assert.equal(peekFollowState(s.repo).cursor, cursor, "일시 장애는 커서를 멈춘다")
})

test("주 Run 이 없는 루프는 보류를 처음 판정한 틱에만 로그에 적고, 주 Run 이 생기면 알림을 보낸다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [["[ask] 기능 spec", false]]),
    ...["a", "b"].map((id) => ({ ...featureItem(repo, id, [["[ask] 기능 spec", false]]), feature: "docs/features/twin" })),
  ])
  s.tick({ run: null })
  s.merge(101, designOps)
  s.merge(102, [[["docs/features/twin/spec.md", "# 스펙\n"]]])
  const holds = () => s.tick({ run: null }).filter((line) => line.startsWith("BOARD-LINK-HOLD"))
  assert.deepEqual(
    holds().map((line) => line.split(":")[0]),
    ["BOARD-LINK-HOLD feat PR #101", "BOARD-LINK-HOLD a, b PR #102"],
  )
  assert.deepEqual(holds(), [])
  s.tick()
  assert.equal(s.sent.length, 2, s.sent.join("\n"))
})

test("보류 알림 전송이 실패하면 다음 틱에 다시 보낸다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["[ask] 기능 spec", false]])])
  s.tick()
  s.merge(101, designOps)
  let fail = true
  const attempts: string[] = []
  const send = (_kind: string, _pr: number | null, text: string) => {
    attempts.push(text)
    if (fail) throw new Error("offline")
  }
  const run = () => withRun(runner, () => withGitHub(s.github, () => followTick({ repo: s.repo, board: s.board, run: "run-1", send, out: () => {} })))
  assert.equal(run(), 0)
  assert.equal(peekFollowState(s.repo).prs.feat["101"].notified, null)
  fail = false
  assert.equal(run(), 0)
  assert.ok(peekFollowState(s.repo).prs.feat["101"].notified)
  assert.equal(run(), 0)
  assert.equal(attempts.length, 2, "실패한 한 번과 성공한 한 번뿐이다")
})

test("rebase 로 머지한 PR 은 마지막 커밋이 아니라 PR 전체 범위를 읽는다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.tick()
  s.merge(111, [[[`${FEATURE}/design.md`, "# 설계\n"]], [["README.md", "hi again\n"]]], { rebase: true })
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #111 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  const viewed = s.calls().filter((call) => call.method === "pulls.viewJson" && call.args[0] === "111")
  assert.equal(viewed.length, 1)
  assert.equal(viewed[0].args[1], "commits")
})

test("공유 캐시가 켜져 있어도 새 머지 커밋이 생기면 PR 목록을 새로 읽는다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  delete process.env.ORCH_GH_CACHE
  s.tick()
  s.merge(121, designOps)
  const first = sh(s.dev, "rev-parse", "HEAD")
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #121 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  s.merge(122, [[[`${FEATURE}/tasks/x/index.json`, "{}\n"]], [["skills/x.ts", "x\n"]], [[`${FEATURE}/tasks/x/index.json`, null]]], { rebase: true })
  const second = sh(s.dev, "rev-parse", "HEAD")
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #122 link implementation -> verify", "BOARD-FOLLOW-DONE 1"])
  // 메모리 모델은 공유 캐시를 흉내 내지 않는다. 목록 조회의 캐시 열쇠가 끝 커밋마다 달라 새로 읽히는지 본다
  const keys = s
    .calls()
    .filter((call) => call.method === "pulls.list")
    .map((call) => (call.args[1] as { cacheKey?: string }).cacheKey)
  assert.deepEqual(keys, [`board-follow:${first}`, `board-follow:${second}`])
})

test("한글 기능 폴더도 경로 그대로 찾는다", (t) => {
  const folder = "docs/features/알림"
  const s = setup(t, (repo) => [
    {
      ...featureItem(repo, "feat", [
        ["기능 spec", true],
        ["[ask] 기능 technical-design", false],
      ]),
      feature: folder,
    },
  ])
  s.tick()
  s.merge(141, [[[`${folder}/design.md`, "# 설계\n"]]])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #141 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
})

test("목록이 한도까지 차면 목록 밖의 rebase PR 을 SHA 로 찾는다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.tick()
  s.merge(151, [[[`${FEATURE}/design.md`, "# 설계\n"]], [["README.md", "again\n"]]], { rebase: true })
  const sha = sh(s.dev, "rev-parse", "HEAD")
  const target = s.github.state.prs["151"]
  // 메모리 모델의 목록은 번호 차례라 151 보다 작은 번호 50개로 한도를 채워 151 을 목록 밖으로 민다
  for (let i = 0; i < 50; i++) {
    s.github.state.prs[String(100 + i)] = { state: "MERGED", baseRefName: "main", mergedAt: target.mergedAt, mergeCommit: { oid: `f${i}`.padEnd(40, "0") }, headRefName: `x${i}`, body: "" }
  }
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #151 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  const search = s.calls().find((call) => call.method === "pulls.list" && (call.args[0] as { search?: string }).search === sha)
  assert.ok(search, "SHA 로 찾았다")
  assert.equal((search.args[0] as { fields: string }).fields.includes("commits"), false)
  assert.ok(s.calls().some((call) => call.method === "pulls.viewJson" && call.args[0] === "151" && call.args[1] === "commits"))
})

test("대기 중인 PR 도 연결 직전에 마무리가 돌고 있으면 다음 틱으로 미룬다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.tick()
  s.merge(161, designOps)
  s.merge(162, implOps)
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #161 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  const pid = join(process.env.ORCH_DIR!, "queue", "finish-162.pid")
  mkdirSync(dirname(pid), { recursive: true })
  writeFileSync(pid, String(process.pid))
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #162 wait handed-off", "BOARD-FOLLOW-DONE 0"])
  assert.equal(peekFollowState(s.repo).prs.feat["162"].state, "pending")
  rmSync(pid)
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #162 link implementation -> verify", "BOARD-FOLLOW-DONE 1"])
})

test("같은 구현 단계를 맡은 worker 의 PR 이 머지 전이거나 작업 중이면 다른 세션의 구현 PR 은 잇기만 하고 그 단계를 끝내지 않는다", (t) => {
  const lines: [string, boolean][] = [
    ["기능 spec", true],
    ["기능 technical-design", true],
    ["[auto] 기능 implementation 1/1", false],
  ]
  const worker = { role: "impl", worktree: "wa", branch: "feat/a", dispatch: "d1", status: "working", "feature-steps": "3", at: "2026-12-05T10:00:00+09:00", pr: null }
  const tried = { ...worker, pr: "10", status: "done" }
  for (const [row, extra, held, excluded] of [
    [worker, {}, true],
    [tried, { pr: "10" }, true],
    [{ ...worker, status: "lost" }, {}, false],
    [tried, { "merged-pr": "10" }, false],
    [tried, { pr: "10" }, false, "제외"],
  ] as const) {
    const s = setup(t, (repo) => [featureItem(repo, "feat", lines, { workers: [row], ...extra })])
    // 항목에서 제외한 PR 이 걸린 줄은 단계를 붙잡지 않는다
    if (excluded) withRun(runner, () => updateFollowState(s.repo, (state) => setRecord(state, "feat", "10", { state: "ignored", mergedAt: "", stages: [], notified: null })))
    s.tick()
    s.merge(11, implOps)
    assert.deepEqual(s.tick(), [`BOARD-FOLLOW feat PR #11 link implementation${held ? "" : " -> verify"}`, "BOARD-FOLLOW-DONE 1"])
    assert.equal(s.steps("feat").length, held ? 3 : 4)
    assert.equal(s.steps("feat")[2], `${held ? "·" : "✓"} 3. [auto] 기능 implementation 1/1`)
    // PR 은 연결돼 뒤 머지를 막지 않고, worker 가 단계를 끝낸 뒤 어긋난 PR 로 알리지 않는다
    assert.match(String(s.item("feat")["merged-pr"]), /\b11\b/)
    assert.equal(s.item("feat").status, "doing")
    assert.equal(peekFollowState(s.repo).prs.feat["11"].state, "linked")
  }
})

test("스펙의 기술 설계 절에서 문단을 지우기만 한 PR 도 기술 설계로 판정한다", (t) => {
  const spec = (body: string) => `# 데모\n\n확인: 2026-12-05\n\n## 기술 설계\n\n${body}## 결정\n`
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.direct("스펙 초안", [[`${FEATURE}/spec.md`, spec("모듈 A\n\n잘못된 문단\n\n")]])
  s.tick()
  s.merge(171, [[[`${FEATURE}/spec.md`, spec("모듈 A\n\n")]]])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #171 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
})

test("기술 설계 절 바로 뒤의 다른 절만 지운 PR 은 기술 설계로 보지 않는다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.direct("스펙 초안", [[`${FEATURE}/spec.md`, "# 데모\n\n확인: 2026-12-05\n\n## 기술 설계\n\n모듈 A\n\n## 결정\n\n없음\n"]])
  s.tick()
  s.merge(181, [[[`${FEATURE}/spec.md`, "# 데모\n\n확인: 2026-12-05\n\n## 기술 설계\n\n모듈 A\n\n"]]])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #181 skip", "BOARD-FOLLOW-DONE 0"])
})

// 여기부터 PR 줄(docs/features/board/board-feature-pr-rows 의 REQ2, REQ8). 다른 세션에서 머지한 설계 PR 의 PR 나눔 표를 머지 커밋에서 읽는다
const ROW_SPEC = ["# 기능", "", "## 요구사항과 인수 조건", "", "| ID | 요구사항 | 인수 조건 |", "| --- | --- | --- |", "| REQ1 | 저장 | 저장된다 |", "| REQ2 | 화면 | 보인다 |", ""].join("\n")
const rowDesign = (...rows: string[]) => ["# 설계", "", "## PR 나눔", "", "| 번호 | 이름 | 맡는 요구사항 | 앞 PR |", "| --- | --- | --- | --- |", ...rows, ""].join("\n")
type RowOf = { id: string; number: number | null; was?: number; name: string; status: string; prs: { number: number }[] }
const rowsOf = (item: Record<string, unknown>) => (item["pr-rows"] ?? []) as RowOf[]

test("다른 세션에서 머지한 설계 PR 에 PR 나눔 표가 있으면 PR 줄이 생기고, 같은 머지를 다시 봐도 한 번만 만든다", async (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.direct("스펙", [[`${FEATURE}/spec.md`, ROW_SPEC]])
  s.tick()
  s.merge(11, [[[`${FEATURE}/design.md`, rowDesign("| 1 | 저장 | REQ1 | - |", "| 2 | 화면 | REQ2 | 1 |")]]])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #11 link technical-design -> pr-rows", "BOARD-PR-ROWS feat created PR1 저장, PR2 화면", "BOARD-FOLLOW-DONE 1"])
  assert.deepEqual(
    rowsOf(s.item("feat")).map((row) => [row.number, row.name, row.status]),
    [
      [1, "저장", "계획 전"],
      [2, "화면", "차례 전"],
    ],
  )
  assert.deepEqual(s.steps("feat"), ["✓ 1. 기능 spec", "✓ 2. [ask] 기능 technical-design"])
  assert.equal(String(s.item("feat")["merged-pr"]), "11")
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  assert.equal(rowsOf(s.item("feat")).length, 2)
  // 자동 반영을 되돌리면 줄이 사라진다
  const undone = await s.edit(["--repo", s.repo, "--board", s.board, "undo", "feat"])
  assert.equal(undone.status, 0, undone.stderr)
  assert.equal(s.item("feat")["pr-rows"], undefined)
})

test("PR 줄이 있는 항목의 PR 나눔을 고친 설계 PR 이 머지되면 이름으로 줄을 맞추고, 열린 PR 이 걸린 빠진 줄은 남겨 알린다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.direct("스펙", [[`${FEATURE}/spec.md`, ROW_SPEC]])
  s.tick()
  s.merge(11, [[[`${FEATURE}/design.md`, rowDesign("| 1 | 저장 | REQ1 | - |", "| 2 | 화면 | REQ2 | 1 |")]]])
  s.tick()
  // 화면 줄에 열린 PR 이 걸렸다
  const board = JSON.parse(readFileSync(s.board, "utf8"))
  board.items[0]["pr-rows"][1].prs = [{ repo: "", number: 102 }]
  writeFileSync(s.board, JSON.stringify(board))
  s.merge(13, [[[`${FEATURE}/design.md`, rowDesign("| 1 | 검색 | REQ2 | - |", "| 2 | 저장 | REQ1 | 1 |")]]])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #13 link pr-rows", "BOARD-PR-ROWS feat created PR1 검색", "BOARD-PR-ROW-KEPT feat 화면 #102", "BOARD-FOLLOW-DONE 1"])
  assert.deepEqual(
    rowsOf(s.item("feat")).map((row) => [row.id, row.number, row.was ?? null, row.name]),
    [
      ["r3", 1, null, "검색"],
      ["r1", 2, null, "저장"],
      ["r2", null, 2, "화면"],
    ],
  )
  assert.equal(String(s.item("feat")["merged-pr"]), "11, 13")
  // 설계 문서만 고쳤고 표는 그대로인 머지는 같은 표를 다시 맞출 뿐 줄을 바꾸지 않는다
  s.merge(14, [[[`${FEATURE}/design.md`, `${rowDesign("| 1 | 검색 | REQ2 | - |", "| 2 | 저장 | REQ1 | 1 |")}\n보충 설명.\n`]]])
  s.tick()
  assert.deepEqual(
    rowsOf(s.item("feat")).map((row) => row.id),
    ["r3", "r1", "r2"],
  )
  assert.deepEqual(s.sent, [])
})

test("설계 PR 의 PR 나눔 표가 깨졌으면 줄을 만들지 않고 보류로 한 번 알린다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.direct("스펙", [[`${FEATURE}/spec.md`, ROW_SPEC]])
  s.tick()
  s.merge(11, [[[`${FEATURE}/design.md`, rowDesign("| 1 | 저장 | REQ9 | - |")]]])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #11 held refused technical-design/technical-design", "BOARD-FOLLOW-DONE 0"])
  assert.equal(s.item("feat")["pr-rows"], undefined)
  assert.equal(s.sent.length, 1)
  assert.match(s.sent[0], /BOARD-LINK-HOLD feat PR #11: .*PR 나눔 표를 읽지 못했다/)
  s.tick()
  assert.equal(s.sent.length, 1)
})

test("연결 계획 함수는 판정 뒤 줄이 바뀐 보드면 다음 틱으로 미루고, 같은 보드면 연결하고, 이미 붙은 PR 이면 지문을 보기 전에 그대로 끝난다", (t) => {
  const item = {
    id: "feat",
    status: "doing",
    feature: FEATURE,
    details: [
      { text: "1. [ask] 기능 spec", done: false },
      { text: "2. [ask] 기능 technical-design", done: false },
    ],
  }
  const rev = linesRev(item)
  const op = featureLinkOp("feat", "11", { done: [1], add: null, status: "doing", lastStage: false })
  const s = setup(t, [structuredClone(item)])
  const write = (row: Record<string, unknown>) => {
    s.setBoard([row])
    return transact(s.board, linkPlan("feat", op, rev))
  }
  const changed = write({ ...structuredClone(item), details: [{ text: "1. [ask] 기능 spec 사람이 고침", done: false }, item.details[1]] })
  assert.deepEqual(changed.ok ? null : changed.refusal.kind, "retry-later")
  assert.equal(s.item("feat").details && (s.item("feat").details as { text: string }[])[0].text, "1. [ask] 기능 spec 사람이 고침")
  const linked = write(structuredClone(item))
  assert.equal(linked.ok, true, linked.ok ? "" : linked.refusal.message)
  assert.equal(String(s.item("feat")["merged-pr"]), "11")
  // 그 사이 사람이 닫거나 결정 대기로 바꿨으면 작업 중으로 되돌리지 않는다
  for (const status of ["done", "decide"]) {
    const closed = write({ ...structuredClone(item), status })
    assert.deepEqual(closed.ok ? null : closed.refusal.kind, "retry-later", status)
    assert.equal(s.item("feat").status, status)
  }
  const already = write({ ...structuredClone(item), "merged-pr": "11", details: [{ text: "1. [ask] 기능 spec 사람이 고침", done: true }, item.details[1]] })
  assert.deepEqual(already.ok ? already.saved : already.refusal.kind, false)
})

test("재설계 계획 함수는 판정 뒤 적용 설계 커밋이 바뀌면 다음 틱으로 미루고, 같은 설계 커밋이면 그대로 끝난다", (t) => {
  const op = redesignOp("feat", "11", { rows: [], commit: "c2" })
  const s = setup(t, [{ id: "feat", status: "doing", "pr-rows-design": "c9" }])
  const moved = transact(s.board, redesignPlan("feat", op, "c1"))
  assert.deepEqual(moved.ok ? null : moved.refusal.kind, "retry-later")
  // 그 사이 닫은 항목은 새 줄로 다시 열지 않는다
  const rows = [{ name: "앞", number: 1, requirements: ["REQ1"], predecessors: [] }]
  s.setBoard([{ id: "feat", status: "done", "pr-rows-design": "c1" }])
  const closed = transact(s.board, redesignPlan("feat", redesignOp("feat", "11", { rows, commit: "c2" }), "c1"))
  assert.deepEqual(closed.ok ? null : closed.refusal.kind, "retry-later")
  assert.equal(s.item("feat").status, "done")
  s.setBoard([{ id: "feat", status: "doing", "pr-rows-design": "c2" }])
  const same = transact(s.board, redesignPlan("feat", op, "c1"))
  assert.deepEqual(same.ok ? same.saved : same.refusal.kind, false)
})

test("연결할 항목이 저장 직전에 없어졌으면 저장소가 「항목이 없다」 로 거절해 보류 사유로 남길 글이 된다", (t) => {
  const s = setup(t, [{ id: "other", status: "doing" }])
  const op = featureLinkOp("feat", "11", { done: [1], add: null, status: "doing", lastStage: false })
  const result = transact(s.board, linkPlan("feat", op, "x"))
  assert.equal(result.ok, false)
  if (!result.ok) assert.deepEqual([result.refusal.kind, result.refusal.message], ["no-item", "항목이 없다: feat"])
})

test("틱이 보드를 읽은 뒤에 생긴 항목의 연결 기록은 지우지 않고, 지금 보드에 없는 항목의 기록만 지운다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["기능 spec", true]])])
  s.tick()
  const ignored = { state: "ignored" as const, mergedAt: "", stages: [], notified: null }
  updateFollowState(s.repo, (state) => setRecord(state, "gone", "11", { ...ignored }))
  // now 는 틱이 보드와 연결 기록을 읽은 바로 뒤에 불린다. 그 사이 인계를 받아 항목과 제외 기록이 생긴 것으로 둔다
  let received = false
  const now = () => {
    if (!received) {
      received = true
      s.setBoard([s.item("feat"), { id: "issue-7", title: "받은 항목", status: "wait" }])
      updateFollowState(s.repo, (state) => setRecord(state, "issue-7", "12", { ...ignored }))
    }
    return new Date()
  }
  s.tick({ now })
  assert.equal(received, true)
  assert.deepEqual(peekFollowState(s.repo).prs, { "issue-7": { "12": ignored } })
})

test("보드 잠금을 기다리다 시간이 지나면 연결을 보류로 두고, 사유는 「보드 잠금을」 으로 시작한다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.tick()
  s.merge(11, designOps)
  writeFileSync(`${s.board}.lock`, "someone-else")
  assert.deepEqual(s.tick({ lockWaitMs: 100 }), [
    "BOARD-FOLLOW feat PR #11 link technical-design -> implementation 1/1",
    "BOARD-FOLLOW feat PR #11 held refused technical-design/technical-design",
    "BOARD-FOLLOW-DONE 0",
  ])
  const record = peekFollowState(s.repo).prs.feat["11"]
  assert.equal(record.state, "held")
  assert.match(String(record.detail), /^보드 잠금을/)
  assert.deepEqual(s.steps("feat"), ["✓ 1. 기능 spec", "· 2. [ask] 기능 technical-design"])
})

test("설계 문서를 다른 폴더로 옮기며 링크만 고친 PR 은 연결하지 않고, 옮기며 내용도 바꾼 PR 은 연결한다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  const old = "docs/features/old/demo"
  const doc = "# 설계\n\n[스펙](../../x/spec.md)\n"
  s.direct("옛 설계", [[`${old}/design.md`, doc]])
  s.tick()
  // 폴더를 옮기며 상대 링크만 고친 PR(#1424 와 같은 꼴)
  s.merge(41, [
    [
      [`${old}/design.md`, null],
      [`${FEATURE}/design.md`, doc.replace("../../x", "../x")],
    ],
  ])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #41 skip", "BOARD-FOLLOW-DONE 0"])
  assert.equal(s.item("feat")["merged-pr"], undefined)
  s.merge(42, [[[`${FEATURE}/design.md`, "# 설계\n\n[스펙](../x/spec.md)\n\n모듈을 나눈다\n"]]])
  s.tick()
  assert.equal(String(s.item("feat")["merged-pr"]), "42")
})

test("ignore 는 이미 merged-pr 칸에 붙은 PR 을 그 칸에서 빼고 다른 PR 과 단계 표시는 남긴다", async (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["기능 spec", true]], { "merged-pr": "1401, 1424" }), featureItem(repo, "only", [["기능 spec", true]], { "merged-pr": "1424" })])
  const steps = s.steps("feat")
  const ignored = await s.edit(["ignore", "feat", "#1424", "--repo", s.repo, "--board", s.board, "--not-main", "테스트"])
  assert.equal(ignored.status, 0, ignored.stderr)
  assert.match(ignored.stdout, /^BOARD-IGNORE feat PR #1424 merged-pr 에서 뺐다/)
  assert.deepEqual([String(s.item("feat")["merged-pr"]), s.steps("feat"), s.item("only")["merged-pr"]], ["1401", steps, "1424"])
  await s.edit(["ignore", "only", "1424", "--repo", s.repo, "--board", s.board, "--not-main", "테스트"])
  assert.ok(!s.item("only")["merged-pr"])
  assert.equal(peekFollowState(s.repo).prs.feat["1424"].state, "ignored")
})

test("ignore 는 그 항목과 PR 의 못 맞춘 머지 기록만 지워 show 에 다시 나오지 않게 한다", async (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["수동 확인", false]]), featureItem(repo, "other", [["수동 확인", false]])])
  const pending = [{ number: 1, done: false, text: "1. 수동 확인" }]
  for (const [id, pr] of [
    ["feat", "70"],
    ["feat", "71"],
    ["other", "70"],
  ])
    assert.ok(withRun(runner, () => recordUnmatched(s.repo, { id }, pending, pr)))
  const args = ["--repo", s.repo, "--board", s.board]
  const ignored = await s.edit(["ignore", "feat", "#70", ...args, "--not-main", "테스트"])
  assert.equal(ignored.status, 0, ignored.stderr)
  const records = withRun(runner, () => unmatchedRecords(s.repo))
  assert.deepEqual([Object.keys(records.feat), Object.keys(records.other)], [["71"], ["70"]])
  const shown = await s.edit(["show", "feat", ...args])
  assert.equal(shown.status, 0, shown.stderr)
  assert.doesNotMatch(shown.stdout, /BOARD-UNMATCHED feat PR #70/)
  assert.match(shown.stdout, /BOARD-UNMATCHED feat PR #71/)
})

test("ignore 가 연결 기록을 읽지 못해 실패하면 못 맞춘 머지 기록을 남긴다", async (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["수동 확인", false]])])
  assert.ok(withRun(runner, () => recordUnmatched(s.repo, { id: "feat" }, [{ number: 1, done: false, text: "1. 수동 확인" }], "70")))
  writeFileSync(
    withRun(runner, () => String(followStateFile(s.repo))),
    "{깨진 글",
  )
  const ignored = await s.edit(["ignore", "feat", "70", "--repo", s.repo, "--board", s.board, "--not-main", "테스트"])
  assert.equal(ignored.status, 1)
  assert.deepEqual(Object.keys(withRun(runner, () => unmatchedRecords(s.repo)).feat), ["70"])
})

test("원격에 기준 브랜치와 이름이 같은 태그가 있어도 새로 머지된 PR 을 본다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [
      ["기능 spec", true],
      ["[ask] 기능 technical-design", false],
    ]),
  ])
  s.tick()
  sh(s.dev, "push", "-q", "origin", "HEAD:refs/tags/main")
  s.merge(11, designOps)
  tagFirst(t, mem, "main")
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #11 link technical-design -> implementation 1/1", "BOARD-FOLLOW-DONE 1"])
  assert.equal(sh(s.repo, "rev-parse", "refs/remotes/origin/main"), sh(s.dev, "rev-parse", "HEAD"))
})

// 여기부터 읽기 실패, 경계값, 겹친 목록처럼 틀리면 다른 PR 이 붙거나 머지를 놓치는 조건이다
const atDesign: [string, boolean][] = [
  ["기능 spec", true],
  ["[ask] 기능 technical-design", false],
]
const linkedDesign = (pr: number) => [`BOARD-FOLLOW feat PR #${pr} link technical-design -> implementation 1/1`, "BOARD-FOLLOW-DONE 1"]

// 맞는 git 호출만 실패로 답한다. 돌려준 함수를 부르면 메모리 git 이 다시 답한다
function failGit(t: TestContext, fails: (args: string[]) => boolean): () => void {
  const run = mem.run
  const mock = t.mock.method(mem, "run", function (this: MemoryGit, args: string[], call?: Parameters<MemoryGit["run"]>[1]) {
    return fails(args) ? { code: 128, stdout: "", stderr: "fatal: 읽지 못했다\n" } : run.call(this, args, call)
  })
  return () => mock.mock.restore()
}

// 커밋 제목 조회(pr view --json commits)만 실패시킨다. 돌려준 함수를 부르면 다시 답한다
function failTitles(github: MemoryGitHub): () => void {
  let failing = true
  github.onEveryCall((method, args) => {
    if (failing && method === "pulls.viewJson" && args[1] === "commits") github.failNext("pulls.viewJson", { kind: "exit", code: 1, stderr: "offline" })
  })
  return () => {
    failing = false
  }
}

const pendingRecord = (mergedAt: string, commit: string, stages: LinkRecord["stages"]): LinkRecord => ({ state: "pending", mergedAt, commit, stages, notified: null })

// 번호가 작은 다른 PR 50개로 목록 한도를 채워 뒤 번호의 PR 을 목록 밖으로 민다
function fillList(github: MemoryGitHub, body = ""): void {
  for (let i = 0; i < 50; i++) {
    github.state.prs[String(100 + i)] = { state: "MERGED", baseRefName: "main", mergedAt: "2026-12-06T00:00:00Z", mergeCommit: { oid: `f${i}`.padEnd(40, "0") }, headRefName: `x${i}`, body }
  }
}

test("다른 저장소의 기능 항목은 폴더 이름이 같아도 이 저장소의 PR 에 붙지 않고 후보로 세지도 않는다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign), featureItem(join(dirname(repo), "elsewhere"), "other", atDesign)])
  s.tick()
  s.merge(11, designOps)
  assert.deepEqual(s.tick(), linkedDesign(11))
  assert.equal(s.item("other")["merged-pr"], undefined)
})

test("주 Run 을 준 dry-run 은 보류 알림을 보내지 않고, 이미 보류한 PR 도 결과에 적는다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["[ask] 기능 spec", false]])])
  s.tick()
  s.merge(11, designOps)
  const hold = (lines: string[]) => lines.filter((line) => line.startsWith("BOARD-LINK-HOLD feat PR #11"))
  assert.equal(hold(s.tick({ dryRun: true })).length, 1)
  assert.equal(hold(s.tick({ run: null })).length, 1)
  assert.equal(hold(s.tick({ dryRun: true })).length, 1)
  assert.deepEqual(s.sent, [])
})

test("dry-run 은 앞 PR 이 끝낼 단계를 반영한 셈 치고 뒤 PR 까지 이어서 판정하며, 보드와 기록은 그대로 둔다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.tick()
  const before = [readFileSync(s.board, "utf8"), JSON.stringify(peekFollowState(s.repo))]
  s.merge(11, designOps)
  s.merge(12, implOps)
  assert.deepEqual(s.tick({ dryRun: true }), [linkedDesign(11)[0], "BOARD-FOLLOW feat PR #12 link implementation -> verify", "BOARD-FOLLOW-DONE 2"])
  assert.deepEqual([readFileSync(s.board, "utf8"), JSON.stringify(peekFollowState(s.repo))], before)
})

test("PR 의 바꾼 파일을 git 에서 읽지 못하면 뒤 PR 도 판정하지 않고 커서를 두어, 다음 틱에 앞 PR 부터 다시 읽는다", (t) => {
  const spec = (body: string) => `# 데모\n\n확인: 2026-12-05\n\n## 기술 설계\n\n${body}\n`
  // show 는 옛 쪽과 새 쪽을 비교할 때 두 번, 스펙의 바뀐 절을 볼 때 새 쪽과 옛 쪽 차례로 두 번 불린다
  const nth = (word: string, at: number) => {
    let seen = 0
    return (args: string[]) => args.includes(word) && ++seen === at
  }
  const cases: [string, (sha: string) => (args: string[]) => boolean][] = [
    ["부모 커밋", (sha) => (args) => args.includes("rev-list") && args.at(-1) === sha],
    ["바꾼 파일 목록", (sha) => (args) => args.includes("diff") && args.includes("--name-status") && args.at(-1) === sha],
    ["옛 문서 내용", () => nth("show", 1)],
    ["새 문서 내용", () => nth("show", 2)],
    ["PR 커밋들의 파일", (sha) => (args) => args.includes("log") && args.includes("--name-status") && args.at(-1)!.startsWith(sha)],
    ["새 스펙 글", () => nth("show", 3)],
    ["스펙의 바뀐 줄", () => (args) => args.includes("-U0")],
    ["옛 스펙 글", () => nth("show", 4)],
  ]
  for (const [name, fails] of cases) {
    const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
    s.direct("스펙 초안", [[`${FEATURE}/spec.md`, spec("모듈 A")]])
    s.tick()
    const cursor = peekFollowState(s.repo).cursor
    s.merge(11, [[[`${FEATURE}/spec.md`, spec("모듈 B")]]])
    const first = s.github.state.prs["11"].mergeCommit!.oid
    s.merge(12, implOps)
    const restore = failGit(t, fails(first))
    assert.deepEqual(s.tick(), ["BOARD-FOLLOW-SKIP PR #11 의 바꾼 파일을 읽지 못해 커서를 옮기지 않았다", "BOARD-FOLLOW-DONE 0"], name)
    restore()
    assert.deepEqual([peekFollowState(s.repo).cursor, peekFollowState(s.repo).prs], [cursor, {}], name)
    assert.deepEqual(s.tick(), linkedDesign(11), name)
  }
})

test("다른 기능의 스펙을 지운 PR 이 있어도 커서가 멈추지 않고 뒤 PR 이 붙는다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.direct("옛 스펙", [["docs/features/old/spec.md", "# 옛 기능\n"]])
  s.tick()
  s.merge(11, [[["docs/features/old/spec.md", null]]])
  s.merge(12, designOps)
  assert.deepEqual(s.tick(), linkedDesign(12))
  assert.equal(peekFollowState(s.repo).cursor, sh(s.dev, "rev-parse", "HEAD"))
})

test("원격, 끝 커밋, 커밋 목록 가운데 하나라도 읽지 못하면 커서를 옮기지 않고 다음 틱에 이어서 붙인다", (t) => {
  const cases: [RegExp, (args: string[]) => boolean][] = [
    [/^BOARD-FOLLOW-SKIP fetch: fatal: 읽지 못했다$/, (args) => args.includes("fetch")],
    [/^BOARD-FOLLOW-SKIP origin\/main 를 읽지 못했다$/, (args) => args.includes("rev-parse") && args.at(-1) === "refs/remotes/origin/main"],
    [/^BOARD-FOLLOW-SKIP git log: fatal: 읽지 못했다$/, (args) => args.includes("log") && args.includes("--reverse")],
  ]
  for (const [line, fails] of cases) {
    const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
    s.tick()
    const cursor = peekFollowState(s.repo).cursor
    s.merge(11, designOps)
    const restore = failGit(t, fails)
    const skipped = s.tick()
    restore()
    assert.equal(skipped.length, 1, skipped.join("\n"))
    assert.match(skipped[0], line)
    assert.equal(peekFollowState(s.repo).cursor, cursor)
    assert.deepEqual(s.tick(), linkedDesign(11))
  }
})

test("커서가 기준 브랜치의 조상이 아니게 되면 지금 끝부터 다시 보고, 그 뒤 머지는 붙인다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.tick()
  updateFollowState(s.repo, (state) => {
    state.cursor = "f".repeat(40)
  })
  s.merge(11, implOps)
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  assert.equal(peekFollowState(s.repo).cursor, sh(s.dev, "rev-parse", "HEAD"))
  s.merge(12, designOps)
  assert.deepEqual(s.tick(), linkedDesign(12))
})

test("--since 는 저장한 커서보다 앞서고, 기준 브랜치의 조상이 아니면 커서를 옮기지 않고 그만둔다", (t) => {
  const s = setup(t, [])
  s.tick()
  const before = peekFollowState(s.repo).cursor!
  s.merge(11, designOps)
  s.tick()
  // 커서가 지나간 뒤에 항목이 생겼다
  s.setBoard([featureItem(s.repo, "feat", atDesign)])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  const cursor = peekFollowState(s.repo).cursor
  s.merge(12, [[["skills/a.ts", "a\n"]]])
  const stranger = "f".repeat(40)
  assert.deepEqual(s.tick({ since: stranger }), [`BOARD-FOLLOW-SKIP ${stranger} 는 origin/main 의 조상이 아니다`])
  assert.equal(peekFollowState(s.repo).cursor, cursor)
  assert.deepEqual(s.tick({ since: before }), linkedDesign(11))
})

test("항목이 생긴 시각은 createdAt, 가장 이른 worker 줄의 시각 차례로 정하고, 그 전 머지는 붙이지 않는다", (t) => {
  const row = (at: string) => ({ role: "impl", worktree: "wt", branch: "feat/w", dispatch: "d1", pr: null, status: "done", at, endedAt: null })
  for (const [name, extra, before, after] of [
    ["createdAt 이 worker 줄보다 먼저다", { createdAt: "2026-12-05T01:00:00Z", workers: [row("2026-12-05T03:00:00Z")] }, "2026-12-05T00:59:59Z", "2026-12-05T01:00:00Z"],
    // 글로는 뒤 줄이 앞서지만 시각은 첫 줄(01:00Z)이 이르다. 시각이 빈 줄은 세지 않는다
    [
      "createdAt 이 없으면 가장 이른 worker 줄이다",
      { createdAt: undefined, workers: [row("2026-12-05T10:00:00+09:00"), row("2026-12-05T03:00:00Z"), row("")] },
      "2026-12-05T00:30:00Z",
      "2026-12-05T02:00:00Z",
    ],
  ] as const) {
    const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign, extra)])
    s.tick()
    s.merge(11, designOps, { mergedAt: before })
    assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"], name)
    s.merge(12, [[[`${FEATURE}/design.md`, "# 설계 2\n"]]], { mergedAt: after })
    assert.deepEqual(s.tick(), linkedDesign(12), name)
  }
})

test("생긴 시각을 모르는 항목은 처음 본 틱의 시각을 기억해 그 뒤 머지만 붙이고, 보드에서 사라지면 그 시각도 지운다", (t) => {
  const unknown = (repo: string) => featureItem(repo, "feat", atDesign, { createdAt: undefined })
  const at = (hour: string) => ({ now: () => new Date(`2026-12-06T${hour}:00Z`) })
  const s = setup(t, (repo) => [featureItem(repo, "known", [["기능 spec", true]], { feature: "docs/features/known" })])
  s.tick(at("09:00"))
  // 항목과 그 전 머지를 같은 틱에 처음 본다
  s.setBoard([s.item("known"), unknown(s.repo)])
  const before = peekFollowState(s.repo).cursor!
  s.merge(11, designOps, { mergedAt: "2026-12-06T09:30:00Z" })
  assert.deepEqual(s.tick({ ...at("10:00"), dryRun: true, since: before }), linkedDesign(11), "dry-run 은 지난 머지를 다시 보려고 거르지 않는다")
  assert.deepEqual(s.tick(at("10:00")), ["BOARD-FOLLOW-DONE 0"])
  s.tick(at("12:00"))
  assert.deepEqual(peekFollowState(s.repo).since, { feat: "2026-12-06T10:00:00.000Z" })
  s.merge(12, [[[`${FEATURE}/design.md`, "# 설계 2\n"]]], { mergedAt: "2026-12-06T11:00:00Z" })
  assert.deepEqual(s.tick(at("13:00")), linkedDesign(12))
  s.setBoard([s.item("known")])
  s.tick(at("14:00"))
  assert.deepEqual(peekFollowState(s.repo).since, {})
})

test("worker 줄의 PR, 연동 요청 항목, PR 줄에 걸린 PR, 이미 붙은 PR, 마무리 중인 PR 은 다른 세션의 머지로 기록하지 않는다", (t) => {
  const row = { role: "impl", worktree: "wt", branch: "feat/renamed", dispatch: "d1", pr: "11", status: "done", at: "2026-12-05T10:00:00+09:00", endedAt: null }
  const cases: [string, Record<string, unknown>, (repo: string) => void][] = [
    ["worker 줄의 PR", { workers: [row] }, () => {}],
    ["이미 붙은 PR", { "merged-pr": "11" }, () => {}],
    ["PR 줄에 걸린 PR", { "pr-rows": [{ id: "r1", number: 1, name: "저장", requirements: ["REQ1"], predecessors: [], prs: [{ repo: "", number: 11 }], status: "머지 대기" }] }, () => {}],
    [
      "연동 요청 항목",
      {},
      (repo) => {
        const file = join(process.env.ORCH_DIR!, "state/requests/R1.json")
        const at = "2026-12-05T00:00:00Z"
        mkdirSync(dirname(file), { recursive: true })
        const history = [{ at, state: "accepted", reason: null, run: null }]
        const request = {
          id: "R1",
          number: 1,
          repo,
          title: "요청",
          body: "내용",
          state: "accepted",
          reason: null,
          from: { repo: "/x", run: null, terminal: null },
          to_run: "r",
          created_at: at,
          updated_at: at,
        }
        writeFileSync(file, JSON.stringify({ ...request, ack_notice_at: null, board: { to: "feat", from: null }, history, delivery_id: "d-1", delivery_state: "delivered", response_version: 1 }))
      },
    ],
    [
      "마무리 중인 PR",
      {},
      () => {
        const pid = join(process.env.ORCH_DIR!, "queue", "finish-11.pid")
        mkdirSync(dirname(pid), { recursive: true })
        writeFileSync(pid, String(process.pid))
      },
    ],
  ]
  for (const [name, extra, prepare] of cases) {
    const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign, extra)])
    s.tick()
    prepare(s.repo)
    s.merge(11, designOps)
    assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"], name)
    assert.deepEqual(peekFollowState(s.repo).prs, {}, name)
  }
})

test("보드에 붙인 뒤 기록을 고치기 전에 멈춘 PR 은 다시 붙이거나 알리지 않고, 제외한 PR 의 기록은 그대로 둔다", (t) => {
  const undone = { "auto-undone": ["11"] }
  const merged = { "merged-pr": "11" }
  for (const [state, extra, expected] of [
    ["pending", merged, "linked"],
    ["held", merged, "linked"],
    ["ignored", merged, "ignored"],
    ["pending", undone, "ignored"],
    ["held", undone, "ignored"],
    ["linked", undone, "linked"],
  ] as const) {
    const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign, extra)])
    s.merge(11, designOps)
    s.tick()
    const base = pendingRecord("2026-12-06T00:00:00Z", sh(s.dev, "rev-parse", "HEAD"), ["technical-design"])
    updateFollowState(s.repo, (follow) => setRecord(follow, "feat", "11", { ...base, state, ...(state === "held" ? { reason: "refused", stage: "technical-design" } : {}) }))
    const board = readFileSync(s.board, "utf8")
    assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"], `${state} ${JSON.stringify(extra)}`)
    assert.equal(peekFollowState(s.repo).prs.feat["11"].state, expected)
    assert.deepEqual([readFileSync(s.board, "utf8"), s.sent], [board, []])
  }
})

test("한 틱에 여러 PR 이 밀렸으면 번호가 아니라 머지한 차례로 붙인다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.tick()
  s.merge(30, designOps)
  s.merge(20, implOps)
  assert.deepEqual(s.tick(), linkedDesign(30))
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #20 link implementation -> verify", "BOARD-FOLLOW-DONE 1"])
  assert.deepEqual(s.sent, [])
})

test("앞 PR 이 마무리 중이거나 설계 문서를 읽지 못해 밀리면 뒤 PR 도 판정하지 않고 함께 미룬다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["[ask] 기능 spec", false]])])
  s.tick()
  s.merge(10, [[[`${FEATURE}/spec.md`, "# 스펙\n"]]])
  s.merge(11, designOps)
  s.merge(12, implOps)
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #10 link spec -> technical-design", "BOARD-FOLLOW-DONE 1"])
  const states = () => ["11", "12"].map((pr) => peekFollowState(s.repo).prs.feat[pr].state)
  const pid = join(process.env.ORCH_DIR!, "queue", "finish-11.pid")
  mkdirSync(dirname(pid), { recursive: true })
  writeFileSync(pid, String(process.pid))
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #11 wait handed-off", "BOARD-FOLLOW-DONE 0"])
  assert.deepEqual(states(), ["pending", "pending"])
  rmSync(pid)
  const board = readFileSync(s.board, "utf8")
  const restore = failGit(t, (args) => args.includes("show") || args.includes("cat-file"))
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  restore()
  assert.deepEqual([states(), readFileSync(s.board, "utf8"), s.sent], [["pending", "pending"], board, []])
  assert.deepEqual(s.tick(), linkedDesign(11))
})

test("대기 중인 PR 이 있는데 같은 폴더를 가리키는 항목이 하나 더 생기면 붙이지 않고 항목이 둘이라고 알린다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["[ask] 기능 spec", false]])])
  s.tick()
  s.merge(10, [[[`${FEATURE}/spec.md`, "# 스펙\n"]]])
  s.merge(11, designOps)
  s.tick()
  s.setBoard([s.item("feat"), featureItem(s.repo, "twin", atDesign)])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW feat PR #11 held many-items technical-design/technical-design", "BOARD-FOLLOW-DONE 0"])
  assert.equal(s.sent.length, 1)
  assert.match(s.sent[0], /^BOARD-LINK-HOLD feat PR #11: 같은 기능 폴더/)
})

test("이미 알린 PR 에 같은 폴더 항목이 더 생겨도 같은 PR 을 다시 알리지 않는다", (t) => {
  const s = setup(t, (repo) => ["a", "b"].map((id) => featureItem(repo, id, atDesign)))
  s.tick()
  const before = peekFollowState(s.repo).cursor!
  s.merge(11, designOps)
  s.tick()
  assert.equal(s.sent.length, 1)
  s.setBoard([s.item("a"), s.item("b"), featureItem(s.repo, "c", atDesign)])
  assert.ok(s.tick({ since: before }).includes("BOARD-FOLLOW c PR #11 held many-items technical-design/-"))
  assert.equal(s.sent.length, 1, s.sent.join("\n"))
})

test("틱이 보드를 읽은 뒤 사람이 단계 줄을 고치면 보류로 알리지 않고 다음 틱에 고친 줄로 다시 판정한다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.tick()
  s.merge(11, designOps)
  s.merge(12, implOps)
  const now = () => {
    s.setBoard([featureItem(s.repo, "feat", [...atDesign, ["사람이 더한 확인", false]])])
    return new Date()
  }
  assert.equal(s.tick({ now }).at(-1), "BOARD-FOLLOW-DONE 0")
  assert.deepEqual(s.steps("feat"), ["✓ 1. 기능 spec", "· 2. [ask] 기능 technical-design", "· 3. 사람이 더한 확인"])
  assert.deepEqual(
    ["11", "12"].map((pr) => peekFollowState(s.repo).prs.feat[pr].state),
    ["pending", "pending"],
  )
  assert.deepEqual(s.sent, [])
  assert.equal(s.tick().at(-1), "BOARD-FOLLOW-DONE 1")
  assert.equal(String(s.item("feat")["merged-pr"]), "11")
})

test("틱이 기록을 읽은 뒤 사람이 제외한 PR 은 붙이지 않고 제외 기록을 지킨다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.tick()
  s.merge(11, designOps)
  const ignored = { state: "ignored" as const, mergedAt: "", stages: [], notified: null }
  const now = () => {
    updateFollowState(s.repo, (state) => setRecord(state, "feat", "11", { ...ignored }))
    return new Date()
  }
  assert.deepEqual(s.tick({ now }), ["BOARD-FOLLOW-DONE 0"])
  assert.deepEqual(peekFollowState(s.repo).prs.feat, { "11": ignored })
  assert.equal(s.item("feat")["merged-pr"], undefined)
})

test("이미 PR 줄이 있는 항목의 재설계는 dry-run, 표 없는 설계, 옛 설계면 줄을 바꾸지 않고, 쓰지 못하면 이유대로 미루거나 알린다", (t) => {
  const first = rowDesign("| 1 | 저장 | REQ1 | - |", "| 2 | 화면 | REQ2 | 1 |")
  const second = rowDesign("| 1 | 검색 | REQ2 | - |", "| 2 | 저장 | REQ1 | 1 |")
  const design = (text: string): Op[][] => [[[`${FEATURE}/design.md`, text]]]
  const start = () => {
    const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
    s.direct("스펙", [[`${FEATURE}/spec.md`, ROW_SPEC]])
    s.tick()
    s.merge(11, design(first))
    s.tick()
    return { ...s, names: () => rowsOf(s.item("feat")).map((row) => row.name) }
  }
  const applied = ["저장", "화면"]
  const stateOf = (repo: string, pr: string) => peekFollowState(repo).prs.feat[pr].state

  const dry = start()
  dry.merge(13, design(second))
  assert.deepEqual(dry.tick({ dryRun: true }), ["BOARD-FOLLOW feat PR #13 link pr-rows", "BOARD-FOLLOW-DONE 1"])
  assert.deepEqual(dry.names(), applied)

  const absent = start()
  absent.merge(13, design("# 설계\n\n나눔 표를 뺐다\n"))
  assert.deepEqual(absent.tick(), ["BOARD-FOLLOW feat PR #13 skip", "BOARD-FOLLOW-DONE 0"])
  assert.deepEqual([absent.names(), stateOf(absent.repo, "13")], [applied, "skipped"])

  // 마무리가 뒤 설계(14)를 이미 적용했다. 늦게 본 앞 설계(13)의 표로 되돌리지 않는다
  const older = start()
  older.merge(13, design(second))
  older.merge(14, design(`${first}\n보충\n`))
  older.setBoard([{ ...older.item("feat"), "pr-rows-design": sh(older.dev, "rev-parse", "HEAD") }])
  assert.deepEqual(older.tick(), ["BOARD-FOLLOW feat PR #13 skip", "BOARD-FOLLOW feat PR #14 skip", "BOARD-FOLLOW-DONE 0"])
  assert.deepEqual(older.names(), applied)

  // 틱이 보드를 읽은 뒤 결정 대기로 바뀌었다
  const moved = start()
  moved.merge(13, design(second))
  const now = () => {
    moved.setBoard([{ ...moved.item("feat"), status: "decide" }])
    return new Date()
  }
  assert.deepEqual(moved.tick({ now }), ["BOARD-FOLLOW feat PR #13 link pr-rows", "BOARD-FOLLOW-DONE 0"])
  assert.deepEqual([moved.names(), stateOf(moved.repo, "13"), moved.sent], [applied, "pending", []])

  const locked = start()
  locked.merge(13, design(second))
  writeFileSync(`${locked.board}.lock`, "someone-else")
  assert.deepEqual(locked.tick({ lockWaitMs: 0 }), ["BOARD-FOLLOW feat PR #13 link pr-rows", "BOARD-FOLLOW feat PR #13 held refused technical-design/-", "BOARD-FOLLOW-DONE 0"])
  assert.deepEqual([locked.names(), stateOf(locked.repo, "13"), locked.sent.length], [applied, "held", 1])
  assert.match(locked.sent[0], /보드 잠금을/)
})

test("rebase 머지를 가릴 커밋 제목이나 SHA 검색을 읽지 못하면 PR 을 놓치지 않게 커서를 두고 다음 틱에 붙인다", (t) => {
  const two: Op[][] = [[[`${FEATURE}/design.md`, "# 설계\n"]], [["README.md", "again\n"]]]
  const offline = { kind: "exit" as const, code: 1, stderr: "offline" }
  for (const [name, number, opts, full, fail] of [
    ["목록에 있는 PR 의 커밋 제목", 151, { rebase: true }, false, failTitles],
    ["SHA 검색", 151, { rebase: true }, true, (github: MemoryGitHub) => (github.failNext("pulls.list", offline), () => {})],
    ["SHA 로 찾은 PR 의 커밋 제목", 151, { rebase: true }, true, failTitles],
    ["제목 번호로 찾은 PR 의 커밋 제목", 151, { squash: true }, true, failTitles],
  ] as const) {
    const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
    s.direct("앞 커밋", [["conf.txt", "a\n"]])
    s.tick()
    const cursor = peekFollowState(s.repo).cursor
    s.merge(number, two, opts)
    if (full) fillList(s.github)
    // SHA 검색은 목록 조회 다음 호출이다
    const restore = name === "SHA 검색" ? (s.github.onCall("pulls.list", 2, () => void fail(s.github)), () => {}) : fail(s.github)
    assert.deepEqual(s.tick(), ["BOARD-FOLLOW-SKIP gh 조회가 실패해 커서를 옮기지 않았다"], name)
    restore()
    assert.equal(peekFollowState(s.repo).cursor, cursor, name)
    assert.deepEqual(s.tick(), linkedDesign(number), name)
  }
})

test("다른 PR 의 머지 커밋에서 찾은 번호나 검색 결과로는 직접 넣은 커밋을 그 PR 로 붙이지 않는다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.tick()
  // 45 는 다른 커밋으로 머지된 PR 이다. 그 번호를 제목에 적은 직접 커밋이 설계 문서를 고쳤다
  s.github.state.prs["45"] = { state: "MERGED", baseRefName: "main", mergedAt: "2026-12-06T00:00:00Z", mergeCommit: { oid: "e".repeat(40) }, headRefName: "x", body: "" }
  s.direct("설계 보충 (#45)", [[`${FEATURE}/design.md`, "# 설계 보충\n"]])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  // SHA 를 본문에 적은 다른 PR 만 검색에 걸린다
  s.direct("설계 또 보충", [[`${FEATURE}/design.md`, "# 설계 또 보충\n"]])
  fillList(s.github, `참고 ${sh(s.dev, "rev-parse", "HEAD")}`)
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  assert.deepEqual(peekFollowState(s.repo).prs, {})
})

test("PR 목록에 아직 없는 머지 커밋도 제목의 번호로 PR 을 찾아 붙인다", (t) => {
  for (const opts of [{}, { squash: true }]) {
    const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
    s.tick()
    s.merge(11, designOps, opts)
    const pr = s.github.state.prs["11"]
    s.github.onCall("pulls.list", 1, (state) => void delete state.prs["11"])
    s.github.onCall("pulls.viewJson", 1, (state) => void (state.prs["11"] = pr))
    assert.deepEqual(s.tick(), linkedDesign(11))
  }
})

test("커밋 여러 개를 합친 PR 은 바로 앞 직접 커밋이 바꾼 설계 문서를 자기 변경으로 읽지 않는다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.tick()
  // 앞 커밋의 제목이 PR 의 첫 커밋 제목과 같아도 나머지가 다르면 rebase 머지가 아니다
  s.direct("step 0", [[`${FEATURE}/design.md`, "# 설계 초안\n"]])
  s.merge(11, [[["skills/a.ts", "a\n"]], [["skills/b.ts", "b\n"]]], { squash: true })
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"])
  assert.deepEqual(peekFollowState(s.repo).prs, {})
})

test("마지막이 아닌 구현 단계, 설계 단계, 이미 보고한 worker 줄은 다른 세션의 PR 이 단계를 끝내는 것을 막지 않는다", (t) => {
  const worker = { role: "impl", worktree: "wa", branch: "feat/a", dispatch: "d1", status: "working", "feature-steps": "2", at: "2026-12-05T10:00:00+09:00", pr: null }
  for (const [step, ops, row, linked] of [
    ["implementation 1/2", implOps, worker, "implementation -> implementation 2/2"],
    ["technical-design", designOps, worker, "technical-design -> implementation 1/1"],
    ["implementation 1/1", implOps, { ...worker, "feature-report": "done" }, "implementation -> verify"],
  ] as const) {
    const lines: [string, boolean][] = [
      ["기능 spec", true],
      [`[auto] 기능 ${step}`, false],
    ]
    const s = setup(t, (repo) => [featureItem(repo, "feat", lines, { workers: [row] })])
    s.tick()
    s.merge(11, ops)
    assert.deepEqual(s.tick(), [`BOARD-FOLLOW feat PR #11 link ${linked}`, "BOARD-FOLLOW-DONE 1"])
  }
})

test("단계가 그대로면 보류한 PR 을 틱마다 다시 판정하지 않고, 붙였거나 제외한 PR 은 항목이 둘 이상이라고 알리지 않는다", (t) => {
  const s = setup(t, (repo) => [
    featureItem(repo, "feat", [["[ask] 기능 spec", false]]),
    ...["a", "b"].map((id) => ({ ...featureItem(repo, id, [["[ask] 기능 spec", false]]), feature: "docs/features/twin" })),
  ])
  s.tick({ run: null })
  s.merge(11, designOps)
  s.merge(12, [[["docs/features/twin/spec.md", "# 스펙\n"]]])
  s.tick({ run: null })
  assert.deepEqual(s.tick({ run: null }), ["BOARD-FOLLOW-DONE 0"])
  // 주 Run 이 없어 알리지 못한 동안 b 에서 12 를 제외하고 닫았다
  updateFollowState(s.repo, (state) => {
    state.prs.b["12"].state = "ignored"
  })
  s.setBoard([s.item("feat"), s.item("a"), { ...s.item("b"), status: "done" }])
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW a PR #12 link spec -> technical-design", "BOARD-FOLLOW-DONE 1"])
  assert.deepEqual(
    s.sent.map((text) => text.split(":")[0]),
    ["BOARD-LINK-HOLD feat PR #11"],
  )
})

test("기본 브랜치가 main 이 아닌 저장소는 그 브랜치의 끝을 커서로 두고 그 브랜치에 머지한 PR 을 붙인다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  const trunk = () => sh(s.dev, "push", "-q", "origin", "HEAD:trunk")
  trunk()
  sh(s.repo, "fetch", "-q", "origin")
  sh(s.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk")
  s.tick()
  s.merge(11, designOps)
  s.github.state.prs["11"].baseRefName = "trunk"
  assert.deepEqual(s.tick(), ["BOARD-FOLLOW-DONE 0"], "아직 trunk 에 없다")
  trunk()
  assert.deepEqual(s.tick(), linkedDesign(11))
})

test("틱 중간에 연결 기록이 깨지면 보드에 붙이지 않고 코드 1 로 끝내며 깨진 파일을 덮지 않는다", (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.tick()
  s.merge(11, designOps)
  const file = withRun(runner, () => String(followStateFile(s.repo)))
  const board = readFileSync(s.board, "utf8")
  const now = () => {
    writeFileSync(file, "{깨진 글")
    return new Date()
  }
  const code = withRun(runner, () => withGitHub(s.github, () => followTick({ repo: s.repo, board: s.board, run: "run-1", send: () => assert.fail("알림을 보냈다"), out: () => {}, now })))
  assert.equal(code, 1)
  assert.deepEqual([readFileSync(file, "utf8"), readFileSync(s.board, "utf8")], ["{깨진 글", board])
})

// 여기부터 명령 진입점이다. 가짜 Orca 는 등록한 두 Run 가운데 other 가 부른 것으로 답하고, 보낸 알림을 모은다
function withOrca(orca: string[][]): Runner {
  const runs = ["main", "other"].map((id) => ({ id, coordinator_handle: `t-${id}` }))
  const terminals = runs.map((one) => ({ handle: one.coordinator_handle, agentIdentity: "codex" }))
  return (argv, opts = {}) => {
    if (argv[0] === "git") return runner(argv, opts)
    if (argv[0] === "ps") return { code: 0, stdout: "1 Mon Dec  7 09:00:00 2026 node orch-loop.ts\n", stderr: "", timedOut: false }
    orca.push(argv.slice(1))
    const result = argv.includes("run-list") ? { runs } : argv.includes("run-current") ? { run: { id: "other" } } : argv.includes("send") ? { message: { id: "m1" } } : { terminals }
    return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false }
  }
}

const command = (s: ReturnType<typeof setup>, args: string[], orca: string[][] = []) =>
  inProcess(() => withGitHub(s.github, () => followMain(["--repo", s.repo, "--board", s.board, ...args])), { runner: withOrca(orca), env: { ORCA_TERMINAL_HANDLE: "t-other" } })

const registerMain = (repo: string) => withRun(runner, () => registerRun(repo, "main", null, false, "t-main"))

test("dry-run 명령은 메인이 아닌 Run 도 부를 수 있고, 준 보드와 커밋부터 판정하되 아무것도 쓰지 않는다", async (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  s.tick()
  const before = peekFollowState(s.repo).cursor!
  s.merge(11, designOps)
  // 커서는 이미 11 을 지났다
  updateFollowState(s.repo, (state) => {
    state.cursor = sh(s.dev, "rev-parse", "HEAD")
  })
  registerMain(s.repo)
  const saved = [readFileSync(s.board, "utf8"), JSON.stringify(peekFollowState(s.repo))]
  const orca: string[][] = []
  const shown = await command(s, ["--dry-run", "--since", before], orca)
  assert.equal(shown.code, 0, shown.stderr)
  assert.deepEqual(shown.stdout.trim().split("\n"), linkedDesign(11))
  assert.deepEqual([orca, readFileSync(s.board, "utf8"), JSON.stringify(peekFollowState(s.repo))], [[], ...saved])
})

test("--run 으로 준 Run 에 보류 알림을 보내고, 모르는 인자와 빈 우회 이유는 아무것도 하지 않고 코드 2 로 끝난다", async (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", [["[ask] 기능 spec", false]])])
  s.tick()
  s.merge(11, designOps)
  for (const args of [["--dryrun"], ["--not-main", ""]]) assert.equal((await command(s, args)).code, 2, args.join(" "))
  assert.deepEqual(peekFollowState(s.repo).prs, {})
  const orca: string[][] = []
  const done = await command(s, ["--run", "run-7"], orca)
  assert.equal(done.code, 0, done.stderr)
  const sends = orca.filter((argv) => argv.includes("send"))
  assert.equal(sends.length, 1)
  assert.equal(sends[0][sends[0].indexOf("--to") + 1], "run:run-7")
  assert.ok(peekFollowState(s.repo).prs.feat["11"].notified)
})

test("다른 저장소에 있는 보드는 그 저장소의 메인만 고칠 수 있고, 이 저장소의 루프가 부르면 이 저장소의 메인으로 본다", async (t) => {
  const s = setup(t, (repo) => [featureItem(repo, "feat", atDesign)])
  // 저장소마다 자기 상태 폴더를 쓰게 한다
  delete process.env.ORCH_DIR
  sh(s.root, "clone", "-q", join(s.root, "origin.git"), "shared")
  const shared = join(s.root, "shared")
  s.tick()
  const shown = { ...s, board: join(shared, "board.json") }
  writeFileSync(shown.board, readFileSync(s.board, "utf8"))
  s.merge(11, designOps)
  registerMain(shared)
  const denied = await command(shown, [])
  assert.equal(denied.code, 1)
  assert.match(denied.stderr, /NOT-MAIN main=main caller=other/)
  assert.deepEqual(peekFollowState(s.repo).prs, {})

  registerMain(s.repo)
  const at = new Date().toISOString()
  withRun(runner, () => writeLoop(s.repo, { pid: process.pid, run: "main", repo: s.repo, tick_sec: 60, started_at: at, alive_at: at, last_tick: null, ticks: 0, errors: {} }))
  const looped = await withRun(withOrca([]), () => withLoopCaller(s.repo, "main", () => command(shown, [])))
  assert.equal(looped.code, 0, looped.stderr)
  assert.match(looped.stdout, /BOARD-FOLLOW-DONE 1/)
})
