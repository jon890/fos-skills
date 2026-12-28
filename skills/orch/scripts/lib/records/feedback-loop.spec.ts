// 여러 저장소의 피드백 조회와 알림 조건(lib/records/feedback-loop.ts)을 본다. 프로세스를 띄우지 않는다.
// git 은 modules/testkit/git-memory.ts 의 MemoryGit 이 답하고, gh 는 withGhCall 로 끼운 함수, ssh 와 orca 는 in-process.ts 의 runner 가 답한다.
// gh 가 받은 host 와 repoFromCwd 를 GH_HOST, GH_REPO 환경으로 바꾸는 일은 lib/github/gh-call.ts 가 맡는다. 여기서는 feedback-loop 이 넘긴 값만 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { afterEach, beforeEach, test as nodeTest } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { main as orch } from "../../../bin/orch.ts"
import { throughEntry } from "../../../tests/helpers/entry-start.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import type { InProcessOptions } from "../../../tests/helpers/in-process.ts"
import { main as feedbackCandidates } from "../../feedback/feedback-candidates.ts"
import type { GhCall } from "../github/gh-port.ts"
import { withGhCall } from "../github/gh-port.ts"
import type { RunResult } from "../proc.ts"
import {
  collectFeedback,
  feedbackRepos,
  finishedLocal,
  localFeedbackCount,
  notifyFeedback,
  pendingFeedback,
  prResult,
  releasedVersion,
  saveStatus,
  sentMarker,
  trashFinished,
  versionResult,
} from "./feedback-loop.ts"
import { type Candidate, duplicateOf, parse, render } from "./feedback.ts"

let root: string, core: string, local: string, merged: string
let mem: MemoryGit
// 테스트마다 바꾸는 gh, ssh, orca 의 답이다. ssh 와 orca 가 null 이면 runner 가 거절한다
let gh: GhCall
let ssh: ((args: string[]) => RunResult) | null
let orcaRepos: unknown[] | null

const ok = (stdout: string): RunResult => ({
  code: 0,
  stdout,
  stderr: "",
  timedOut: false,
})

const failed = (stderr: string): RunResult => ({
  code: 1,
  stdout: "",
  stderr,
  timedOut: false,
})

function git(repo: string, ...args: string[]): string {
  const done = mem.run(args, { cwd: repo })
  assert.equal(done.code, 0, done.stderr)
  return done.stdout.trim()
}

// 가짜 git 이 모르는 `log --first-parent --reverse --format=%H <범위> -- <경로>` 를 같은 뜻으로 풀어 답한다.
// 테스트 저장소는 갈래 없이 한 줄이라 첫 부모 경로가 곧 전체 경로다. 범위의 커밋 가운데 그 경로를 바꾼 것을 오래된 것부터 낸다
function pathLog(args: string[], cwd: string | undefined): RunResult | null {
  if (args[0] !== "log" || !args.includes("--first-parent")) return null
  // git log 의 경로는 저장소 루트가 아니라 부른 폴더 기준이다
  const top = mem.run(["rev-parse", "--show-toplevel"], { cwd }).stdout.trim()
  const file = relative(top, join(cwd ?? top, args[args.indexOf("--") + 1]))
  const range = args.find((a) => a.includes(".."))
  if (!range) return null
  const listed = mem.run(["log", "--name-only", "--format=%H", range], { cwd })
  if (listed.code !== 0) return listed
  const touched: string[] = []
  let current = ""
  for (const line of listed.stdout.split("\n")) {
    if (/^[0-9a-f]{40}$/.test(line)) current = line
    else if (line === file && current) touched.push(current)
  }
  return ok(
    touched
      .reverse()
      .map((sha) => `${sha}\n`)
      .join(""),
  )
}

const runner: InProcessOptions["runner"] = (argv, opts, refuse) => {
  if (argv[0] === "git") {
    const args = argv.slice(1)
    const done = pathLog(args, opts.cwd) ?? mem.run(args, { cwd: opts.cwd })
    return { ...done, timedOut: false }
  }
  if (argv[0] === "ssh" && ssh) return ssh(argv.slice(1))
  if (argv[0] === "orca" && argv[1] === "repo" && argv[2] === "list" && orcaRepos) return ok(JSON.stringify({ ok: true, result: { repos: orcaRepos } }))
  return refuse(argv, opts)
}

// 테스트 본문을 같은 프로세스 실행 안에서 돌린다. 몰래 띄운 프로세스나 거절된 명령이 있으면 실패로 알린다
async function inRepos(body: () => void | Promise<void>): Promise<void> {
  let thrown: unknown
  const done = await inProcess(
    () =>
      withGhCall(
        (args, opts) => gh(args, opts),
        async () => {
          try {
            await body()
          } catch (error) {
            thrown = error
          }
          return 0
        },
      ),
    {
      runner,
      env: { ORCA: undefined, GH: undefined, ORCA_TERMINAL_HANDLE: undefined },
    },
  )
  if (thrown) throw thrown
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(done.spawned, [], "알려 둔 명령 말고는 부르지 않는다")
}

const test = (name: string, body: () => void | Promise<void>) => nodeTest(name, () => inRepos(body))

// 예전 가짜 gh 와 같다. PR 3 은 닫힘, 4 는 열림, 5 는 조회 실패, 나머지는 merged 커밋으로 머지됨이다
const defaultGh: GhCall = (args) => {
  const pr = args[2]
  if (pr === "5") return failed("")
  return ok(JSON.stringify(pr === "3" ? { state: "CLOSED" } : pr === "4" ? { state: "OPEN" } : { state: "MERGED", mergeCommit: { oid: merged } }))
}

// origin 호스트를 받았는지 본다. host 가 다르거나 GH_REPO 를 따르면(repoFromCwd 가 아니면) 실패한다
const hostGh =
  (host: string, reply: unknown): GhCall =>
  (_args, opts) =>
    opts.host === host && opts.repoFromCwd === true ? ok(JSON.stringify(reply)) : failed(`wrong host ${opts.host} repoFromCwd=${opts.repoFromCwd}`)

function candidate(repo: string, slug: string, status: string, target?: string): string {
  const dir = join(repo, ".orch", "feedback")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${slug}.md`)
  const text = render(slug, {
    스킬: "orch (SKILL.md)",
    대상: target || "확인 필요",
    상황: "실행",
    문제: "실패",
    "바라는 기능": "개선",
    근거: "log:1",
    판단: "반복·구조·효과 확인",
    상태: status,
  })
  writeFileSync(file, target ? text : text.replace(/^- 대상: .*\n/m, ""))
  return file
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "feedback-loop-")))
  core = join(root, "fos-skills")
  local = join(root, "sample")
  mem = new MemoryGit()
  for (const repo of [core, local]) {
    mkdirSync(repo)
    git(repo, "init", "-q", "-b", "main")
  }
  mkdirSync(join(core, ".claude-plugin"))
  writeFileSync(join(core, ".claude-plugin", "plugin.json"), '{"version":"1.0.0"}\n')
  git(core, "add", "-A")
  git(core, "commit", "-q", "-m", "initial")
  writeFileSync(join(core, "change.txt"), "merged\n")
  git(core, "add", "-A")
  git(core, "commit", "-q", "-m", "merged PR")
  merged = git(core, "rev-parse", "HEAD")
  writeFileSync(join(core, ".claude-plugin", "plugin.json"), '{"version":"1.1.0"}\n')
  git(core, "add", "-A")
  git(core, "commit", "-q", "-m", "version")
  git(core, "update-ref", "refs/remotes/origin/main", "HEAD")
  gh = defaultGh
  ssh = null
  orcaRepos = null
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

// 진입점 확인은 파일 앞쪽에 둔다(check-subcommand-tests.ts 가 테스트 파일의 호출을 센다)
nodeTest("orch feedback collect 와 notify 는 feedback-candidates.ts 를 같은 인자로 부른다", async () => {
  const routed = (r: Awaited<ReturnType<typeof throughEntry>>) => {
    assert.equal(r.code, 0, r.stderr)
    return r.started.map((s) => [s.script, s.args])
  }
  const script = "feedback/feedback-candidates.ts"
  assert.deepEqual(routed(await throughEntry((start) => orch(["feedback", "collect", "--trash", "trash"], start), root)), [[script, ["collect", "--trash", "trash"]]])
  assert.deepEqual(routed(await throughEntry((start) => orch(["feedback", "notify", "--trash", "trash"], start), root)), [[script, ["notify", "--trash", "trash"]]])
})

test("보드는 후보와 받은 알림을 저장소별로 세고 보류는 뺀다", () => {
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  candidate(local, "core-new", "후보", "core 스킬")
  candidate(local, "mine-new", "후보", "이 저장소")
  candidate(core, "own-new", "후보", "이 저장소")
  candidate(local, "received", "반영됨 #2 (1.1.0)", "core 스킬")
  candidate(local, "rejected", "기각(이유)", "이 저장소")
  candidate(local, "held", "보류(나중)", "core 스킬")
  candidate(local, "waiting", "채택 #4", "core 스킬")
  assert.equal(localFeedbackCount(core, repos), 2)
  assert.equal(localFeedbackCount(local, repos), 3)
})

test("보드는 대표를 기다리는 core 중복을 세지 않고, 보낼 수 있게 되면 fos-skills 보드만 센다", () => {
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  candidate(core, "rep", "후보", "core 스킬")
  candidate(core, "core-dup", "기각(중복: rep)", "core 스킬")
  candidate(local, "local-dup", "기각(중복: fos-skills/rep)", "core 스킬")
  candidate(local, "own-dup", "기각(중복: own)", "이 저장소")
  collectFeedback(repos)
  assert.equal(localFeedbackCount(core, repos), 1, "대표 후보만 센다")
  assert.equal(localFeedbackCount(local, repos), 1, "저장소 몫의 중복 기각만 받은 알림이다")
  // 대표가 기각되면 중복 둘은 보낼 알림이 된다. 보낼 알림은 fos-skills 보드만 센다
  candidate(core, "rep", "기각(이유)", "core 스킬")
  collectFeedback(repos)
  assert.equal(localFeedbackCount(core, repos), 3)
  assert.equal(localFeedbackCount(local, repos), 1)
})

test("이미 있는 보류 파일은 모아 보기에서 보류로 묶고 저장소 몫은 저장소 묶음에 남긴다", () => {
  const files = [candidate(local, "held", "보류(나중)", "core 스킬"), candidate(local, "old", "보류(나중)"), candidate(local, "own", "보류(나중)", "이 저장소")]
  const texts = files.map((file) => readFileSync(file, "utf8"))
  const { rows, errors } = collectFeedback([
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ])
  assert.deepEqual(
    rows.map((row) => [row.candidate.slug, row.group]),
    [
      ["held", "보류"],
      ["old", "보류"],
      ["own", "저장소 몫"],
    ],
  )
  assert.deepEqual(errors, [])
  assert.deepEqual(
    files.map((file) => readFileSync(file, "utf8")),
    texts,
  )
})

// 기본 알림 경로는 터미널 핸들이 없어 받는 메인 없음으로 읽힌다
test("PR 머지 뒤 실제 version 변경 commit이 있어야 알림 대상으로 분류한다", () => {
  assert.equal(releasedVersion(core, merged), "1.1.0")
  const coreFile = candidate(local, "accepted", "채택 #2")
  candidate(local, "closed", "채택 #3")
  candidate(local, "open", "채택 #4")
  candidate(local, "failed", "채택 #5")
  candidate(local, "new", "후보")
  candidate(local, "mine", "후보", "이 저장소")
  const mineAccepted = candidate(local, "mine-accepted", "채택 #2", "이 저장소")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  const result = collectFeedback(repos)
  // 보드 개수는 PR 을 조회하지 않는다
  gh = () => assert.fail("보드 개수는 gh 를 부르지 않는다")
  assert.equal(localFeedbackCount(core, repos), 2, "core 보드는 후보와 마지막 분류의 보낼 알림을 센다")
  assert.equal(localFeedbackCount(local, repos), 1, "다른 저장소는 자기 몫 후보만 센다")
  assert.equal(localFeedbackCount(core, repos, Date.now() + 31 * 60 * 1000), 1, "오래된 분류는 보낼 알림에 쓰지 않는다")
  gh = defaultGh
  assert.deepEqual(result.rows.map((row) => [row.candidate.slug, row.group]).sort(), [
    ["accepted", "보낼 알림"],
    ["closed", "닫힌 PR"],
    ["failed", "조회 실패"],
    ["mine", "저장소 몫"],
    ["mine-accepted", "저장소 몫"],
    ["new", "판정할 core 후보"],
    ["open", "PR 머지 대기"],
  ])
  assert.equal(result.rows.find((row) => row.candidate.slug === "accepted")?.version, "1.1.0")
  assert.equal(parse(readFileSync(coreFile, "utf8"))?.values.상태, "채택 #2", "모아 보기는 읽기 전용이다")
  const lines = notifyFeedback(result, join(root, "trash"))
  assert.ok(lines.some((line) => line.includes("UPDATED sample\taccepted")))
  assert.ok(lines.some((line) => line.includes("MESSAGE-SKIP sample none")))
  assert.equal(parse(readFileSync(coreFile, "utf8"))?.values.상태, "반영됨 #2 (1.1.0)")
  assert.equal(parse(readFileSync(mineAccepted, "utf8"))?.values.상태, "채택 #2", "저장소 몫은 원래 저장소 doctor가 처리한다")
  assert.equal(collectFeedback(repos).rows.find((row) => row.candidate.slug === "accepted")?.group, "받은 알림")
})

test("셸의 GH_HOST 가 다른 호스트여도 PR 은 저장소 origin 호스트로 조회한다", () => {
  gh = hostGh("github.com", { state: "MERGED", mergeCommit: { oid: merged } })
  process.env.GH_HOST = "git.internal.example"
  process.env.GH_REPO = "git.internal.example/team/other"
  git(core, "remote", "add", "origin", "git@github.com:example/fos-skills.git")
  assert.deepEqual(prResult(core, 2), { state: "merged", sha: merged })
  candidate(local, "accepted", "채택 #2")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  assert.equal(collectFeedback(repos).rows[0].group, "보낼 알림")
})

test("origin 이 ssh 별칭이면 별칭을 풀어 실제 GitHub 호스트로 조회한다", () => {
  gh = hostGh("github.com", { state: "MERGED", mergeCommit: { oid: merged } })
  ssh = (args) => (args[0] === "-G" && args[1] === "gh-alias-example" ? ok("user git\nhostname github.com\n") : { code: 255, stdout: "", stderr: "", timedOut: false })
  process.env.GH_HOST = "git.internal.example"
  git(core, "remote", "add", "origin", "git@gh-alias-example:example/fos-skills.git")
  assert.deepEqual(prResult(core, 2), { state: "merged", sha: merged })
})

test("ssh 가 별칭을 풀지 못하면 origin 의 호스트 이름을 그대로 쓴다", () => {
  gh = hostGh("unknown-alias-example", { state: "OPEN" })
  ssh = () => ({ code: 255, stdout: "", stderr: "", timedOut: false })
  git(core, "remote", "add", "origin", "git@unknown-alias-example:example/fos-skills.git")
  assert.deepEqual(prResult(core, 2), { state: "open" })
})

test("https origin 은 ssh 설정이 호스트를 바꿔도 origin 의 호스트로 조회한다", () => {
  gh = hostGh("code.example.test", { state: "OPEN" })
  ssh = () => ok("hostname ssh.example.test\n")
  git(core, "remote", "add", "origin", "https://code.example.test/team/fos-skills.git")
  assert.deepEqual(prResult(core, 2), { state: "open" })
})

test("반영 PR보다 먼저 오른 version은 알림 조건을 채우지 않는다", () => {
  const later = git(core, "rev-parse", "HEAD")
  assert.equal(releasedVersion(core, later), null)
})

test("origin/main 누락과 깨진 plugin.json은 버전 대기가 아닌 조회 실패다", () => {
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  candidate(local, "accepted", "채택 #2")
  git(core, "update-ref", "-d", "refs/remotes/origin/main")
  assert.equal(collectFeedback(repos).rows[0].group, "조회 실패")
  git(core, "reset", "--hard", merged)
  writeFileSync(join(core, ".claude-plugin", "plugin.json"), "{broken\n")
  git(core, "add", "-A")
  git(core, "commit", "-q", "-m", "broken version")
  git(core, "update-ref", "refs/remotes/origin/main", "HEAD")
  assert.match(versionResult(core, merged).error ?? "", /JSON/)
  assert.equal(collectFeedback(repos).rows[0].group, "조회 실패")
})

test("저장소 이름에 공백과 한글이 있는 중복 대표도 읽는다", () => {
  const file = candidate(local, "duplicate", "기각(중복: 한국 저장소/accepted)")
  assert.equal(duplicateOf(parse(readFileSync(file, "utf8"))!), "한국 저장소/accepted")
})

test("저장소별 메시지 한 통을 보낸 뒤에만 파일을 휴지통으로 옮긴다", () => {
  const accepted = candidate(local, "accepted", "채택 #2")
  const rejected = candidate(local, "rejected", "기각(고칠 필요 없음)")
  const collected = collectFeedback([
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ])
  const sent: string[] = []
  const lines = notifyFeedback(collected, join(root, "trash"), {
    findMain: () => ({
      kind: "main",
      run: "run",
      terminal: "terminal",
      alive: ["run"],
    }),
    notifyRun: (_run, _kind, body) => {
      sent.push(body)
      return { ok: true, id: "message" }
    },
  })
  assert.equal(sent.length, 1)
  assert.match(sent[0], /accepted: PR #2, 버전 1\.1\.0/)
  assert.match(sent[0], /rejected: 기각\(고칠 필요 없음\)/)
  assert.match(sent[0], /플러그인 갱신 필요/)
  assert.ok(lines.some((line) => line === "MESSAGE-SENT sample 2"))
  assert.equal(readFileSync(join(root, "trash", "sample", "accepted.md"), "utf8").includes("반영됨 #2 (1.1.0)"), true)
  assert.equal(readFileSync(join(root, "trash", "sample", "rejected.md"), "utf8").includes("기각(고칠 필요 없음)"), true)
  assert.equal(
    collectFeedback([
      { name: "fos-skills", path: core },
      { name: "sample", path: local },
    ]).rows.length,
    0,
  )
  assert.throws(() => readFileSync(accepted, "utf8"))
  assert.throws(() => readFileSync(rejected, "utf8"))
})

test("메시지 전송 실패는 알림 상태를 남겨 doctor가 나중에 보게 한다", () => {
  const file = candidate(local, "accepted", "채택 #2")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  const lines = notifyFeedback(collectFeedback(repos), join(root, "trash"), {
    findMain: () => ({
      kind: "main",
      run: "run",
      terminal: "terminal",
      alive: ["run"],
    }),
    notifyRun: () => ({ ok: false, error: "연결 실패" }),
  })
  assert.ok(lines.some((line) => line === "MESSAGE-FAIL sample 연결 실패"))
  assert.equal(parse(readFileSync(file, "utf8"))?.values.상태, "반영됨 #2 (1.1.0)")
  assert.equal(collectFeedback(repos).rows.find((row) => row.candidate.slug === "accepted")?.group, "받은 알림")
})

test("서로 다른 저장소의 같은 이름을 섞지 않고 휴지통의 대표 결과도 읽는다", () => {
  candidate(core, "same", "채택 #2", "core 스킬")
  candidate(local, "same", "채택 #3", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  const trash = join(root, "trash")
  const first = collectFeedback(repos, trash)
  assert.equal(first.rows.find((row) => row.repo.name === "sample" && row.candidate.slug === "same")?.group, "닫힌 PR")
  notifyFeedback(first, trash, {
    findMain: () => ({
      kind: "main",
      run: "run",
      terminal: "terminal",
      alive: ["run"],
    }),
    notifyRun: () => ({ ok: true, id: "sent" }),
  })
  candidate(local, "duplicate", "기각(중복: fos-skills/same)", "core 스킬")
  const second = collectFeedback(repos, trash)
  const duplicate = second.rows.find((row) => row.candidate.slug === "duplicate")
  assert.equal(duplicate?.group, "보낼 알림")
  assert.equal(duplicate?.pr, 2)
  assert.equal(duplicate?.version, "1.1.0")
})

test("대표와 중복 후보를 한 통으로 알리고 대표의 결과를 중복 후보에 남긴다", () => {
  candidate(local, "representative", "채택 #2", "core 스킬")
  const duplicate = candidate(local, "duplicate", "기각(중복: representative)", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  const sent: string[] = []
  const lines = notifyFeedback(collectFeedback(repos), join(root, "trash"), {
    findMain: () => ({
      kind: "main",
      run: "run",
      terminal: "terminal",
      alive: ["run"],
    }),
    notifyRun: (_run, _kind, body) => {
      sent.push(body)
      return { ok: true, id: "sent" }
    },
  })
  assert.equal(sent.length, 1)
  assert.match(sent[0], /representative: PR #2, 버전 1\.1\.0/)
  assert.match(sent[0], /duplicate: PR #2, 버전 1\.1\.0/)
  assert.ok(lines.includes("MESSAGE-SENT sample 2"))
  assert.equal(parse(readFileSync(join(root, "trash", "sample", "duplicate.md"), "utf8"))?.values.상태, "반영됨 #2 (1.1.0)")
  assert.equal(existsSync(duplicate), false)
})

test("대표가 기각됐거나 없으면 중복 후보에 그 결과를 알린다", () => {
  candidate(local, "rejected", "기각(효과 없음)", "core 스킬")
  const duplicate = candidate(local, "duplicate", "기각(중복: rejected)", "core 스킬")
  const missing = candidate(local, "missing", "기각(중복: absent)", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  const collected = collectFeedback(repos)
  assert.equal(collected.rows.find((row) => row.candidate.slug === "duplicate")?.resultStatus, "기각(대표 rejected: 기각(효과 없음))")
  assert.equal(collected.rows.find((row) => row.candidate.slug === "missing")?.resultStatus, "기각(대표 없음: absent)")
  const sent: string[] = []
  notifyFeedback(collected, join(root, "trash"), {
    findMain: () => ({
      kind: "main",
      run: "run",
      terminal: "terminal",
      alive: ["run"],
    }),
    notifyRun: (_run, _kind, body) => {
      sent.push(body)
      return { ok: true, id: "sent" }
    },
  })
  assert.equal(sent.length, 1)
  assert.match(sent[0], /대표 rejected: 기각\(효과 없음\)/)
  assert.match(sent[0], /대표 없음: absent/)
  assert.equal(existsSync(duplicate), false)
  assert.equal(existsSync(missing), false)
})

test("휴지통에 옮긴 기각 대표도 나중에 생긴 중복 후보의 결과로 쓴다", () => {
  candidate(local, "rejected", "기각(효과 없음)", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  const trash = join(root, "trash")
  notifyFeedback(collectFeedback(repos, trash), trash, {
    findMain: () => ({
      kind: "main",
      run: "run",
      terminal: "terminal",
      alive: ["run"],
    }),
    notifyRun: () => ({ ok: true, id: "sent" }),
  })
  candidate(local, "duplicate", "기각(중복: rejected)", "core 스킬")
  assert.equal(collectFeedback(repos, trash).rows[0].resultStatus, "기각(대표 rejected: 기각(효과 없음))")
})

test("저장소 몫 대표를 휴지통으로 옮긴 뒤에도 core 중복 후보에 같은 결과를 알린다", () => {
  candidate(core, "accepted", "채택 #2", "이 저장소")
  candidate(core, "rejected", "기각(효과 없음)", "이 저장소")
  candidate(local, "dup-accepted", "기각(중복: fos-skills/accepted)", "core 스킬")
  candidate(local, "dup-rejected", "기각(중복: fos-skills/rejected)", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  const trash = join(root, "trash")
  const results = () =>
    collectFeedback(repos, trash)
      .rows.filter((row) => row.repo.name === "sample")
      .map(({ candidate: { slug }, group, pr, version, resultStatus }) => ({ slug, group, pr, version, resultStatus }))
  const before = results()
  assert.deepEqual(
    before.map((row) => row.group),
    ["보낼 알림", "보낼 알림"],
  )
  const { finished } = finishedLocal(core, () => new Map([[2, "MERGED"]]))
  assert.equal(finished.length, 2)
  for (const row of finished) trashFinished(row.candidate, join(trash, "fos-skills"))
  assert.deepEqual(finishedLocal(core, () => new Map()).finished, [])
  assert.deepEqual(results(), before)
})

test("고른 뒤에 상태가 바뀌거나 사라진 후보는 옮기지 않고, 옮긴 후보의 남은 전송 표시는 지운다", () => {
  const changed = candidate(local, "changed", "기각(효과 없음)", "이 저장소")
  const removed = candidate(local, "removed", "기각(효과 없음)", "이 저장소")
  const marked = candidate(local, "marked", "기각(효과 없음)", "이 저장소")
  writeFileSync(sentMarker(marked), "전송 표시\n")
  const { finished } = finishedLocal(local, () => new Map())
  candidate(local, "changed", "후보", "이 저장소")
  rmSync(removed)
  const trash = join(root, "trash")
  assert.deepEqual(
    finished.map((row) => [row.candidate.slug, trashFinished(row.candidate, trash)]),
    [
      ["changed", null],
      ["marked", join(trash, "marked.md")],
      ["removed", null],
    ],
  )
  assert.equal(existsSync(changed), true)
  assert.equal(existsSync(sentMarker(marked)), false)
})

test("메시지 뒤 휴지통 이동이 실패해도 같은 알림을 다시 보내지 않는다", () => {
  const file = candidate(local, "accepted", "채택 #2", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
  ]
  const trash = join(root, "trash")
  writeFileSync(trash, "휴지통 경로를 파일로 막는다")
  let count = 0
  const deps = {
    findMain: () => ({
      kind: "main" as const,
      run: "run",
      terminal: "terminal",
      alive: ["run"],
    }),
    notifyRun: () => {
      count++
      return { ok: true as const, id: "sent" }
    },
  }
  assert.ok(notifyFeedback(collectFeedback(repos), trash, deps).some((line) => line.startsWith("TRASH-FAIL")))
  assert.equal(existsSync(`${file}.sent`), true)
  notifyFeedback(collectFeedback(repos), trash, deps)
  assert.equal(count, 1)
})

const reposOf = () => [
  { name: "fos-skills", path: core },
  { name: "sample", path: local },
]

const statusOf = (file: string) => parse(readFileSync(file, "utf8"))?.values.상태

// 메시지 본문을 모으는 가짜 전송. before 는 전송하는 동안 할 일이다
function sender(before: () => void = () => {}) {
  const sent: string[] = []
  return {
    sent,
    deps: {
      findMain: () => ({ kind: "main" as const, run: "run", terminal: "terminal", alive: ["run"] }),
      notifyRun: (_run: string, _kind: string, body: string) => {
        before()
        sent.push(body)
        return { ok: true as const, id: "sent" }
      },
    },
  }
}

test("메시지를 보내다 끊기면 보낸 표시가 남지 않아 다음 실행이 다시 보낸다", () => {
  const file = candidate(local, "accepted", "채택 #2", "core 스킬")
  const trash = join(root, "trash")
  // 전송 중에 프로세스가 끝난 것을 예외로 흉내 낸다
  const cut = sender(() => {
    throw new Error("끊김")
  })
  assert.throws(() => notifyFeedback(collectFeedback(reposOf(), trash), trash, cut.deps), /끊김/)
  assert.equal(existsSync(sentMarker(file)), false)
  const again = sender()
  notifyFeedback(collectFeedback(reposOf(), trash), trash, again.deps)
  assert.equal(again.sent.length, 1)
  assert.equal(existsSync(join(trash, "sample", "accepted.md")), true)
})

test("모아 본 뒤에 바뀌거나 사라진 후보는 옛 글로 되돌리거나 다시 알리지 않는다", () => {
  const changed = candidate(local, "changed", "채택 #2", "core 스킬")
  const removed = candidate(local, "removed", "채택 #2", "core 스킬")
  const shown = candidate(local, "shown", "기각(이유)", "core 스킬")
  const trash = join(root, "trash")
  const collected = collectFeedback(reposOf(), trash)
  candidate(local, "changed", "채택 #7", "core 스킬")
  rmSync(removed)
  rmSync(shown)
  const { sent, deps } = sender()
  notifyFeedback(collected, trash, deps)
  assert.equal(statusOf(changed), "채택 #7")
  assert.equal(existsSync(removed), false)
  assert.deepEqual(sent, [])
  assert.deepEqual([changed, removed, shown].map(sentMarker).filter(existsSync), [])
})

test("보내는 동안 다른 쪽이 옮긴 후보의 전송 표시를 남기지 않는다", () => {
  const file = candidate(local, "accepted", "채택 #2", "core 스킬")
  const trash = join(root, "trash")
  const { deps } = sender(() => rmSync(file))
  notifyFeedback(collectFeedback(reposOf(), trash), trash, deps)
  assert.equal(existsSync(sentMarker(file)), false)
})

test("대표가 다시 다른 후보의 중복이면 마지막 대표의 결과를 기다리고 알린다", () => {
  const top = candidate(local, "top", "후보", "core 스킬")
  candidate(local, "middle", "기각(중복: top)", "core 스킬")
  candidate(core, "leaf", "기각(중복: sample/middle)", "core 스킬")
  const leaf = () => collectFeedback(reposOf(), join(root, "trash")).rows.find((row) => row.candidate.slug === "leaf")!
  assert.equal(leaf().group, "버전 대기")
  candidate(local, "top", "채택 #2", "core 스킬")
  assert.deepEqual([leaf().group, leaf().pr, leaf().version, leaf().resultStatus], ["보낼 알림", 2, "1.1.0", undefined])
  candidate(local, "top", "기각(효과 없음)", "core 스킬")
  assert.equal(leaf().resultStatus, "기각(대표 sample/top: 기각(효과 없음))")
  rmSync(top)
  assert.equal(leaf().resultStatus, "기각(대표 없음: sample/top)")
  // 서로 가리키면 끝이 없으므로 지금처럼 가리킨 후보의 상태를 알린다
  candidate(local, "top", "기각(중복: middle)", "core 스킬")
  assert.equal(leaf().group, "보낼 알림")
})

test("다른 저장소 몫 대표의 PR 이 머지되면 플러그인 버전을 찾지 않고 저장소 PR 로 알린다", () => {
  gh = () => ok(JSON.stringify({ state: "MERGED", mergeCommit: { oid: "f".repeat(40) } }))
  candidate(local, "representative", "채택 #9", "이 저장소")
  candidate(local, "duplicate", "기각(중복: representative)", "core 스킬")
  const trash = join(root, "trash")
  const collected = collectFeedback(reposOf(), trash)
  const row = collected.rows.find((one) => one.candidate.slug === "duplicate")!
  assert.deepEqual([row.group, row.pr, row.version, row.detail], ["보낼 알림", 9, undefined, undefined])
  const { sent, deps } = sender()
  notifyFeedback(collected, trash, deps)
  assert.deepEqual(sent, ["duplicate: PR #9, 버전 저장소 PR"])
  assert.equal(statusOf(join(trash, "sample", "duplicate.md")), "반영됨 #9 (저장소 PR)")
  // 휴지통에 간 그 후보를 대표로 가리키는 후보도 플러그인 버전으로 읽지 않는다
  candidate(local, "second", "기각(중복: duplicate)", "core 스킬")
  notifyFeedback(collectFeedback(reposOf(), trash), trash, deps)
  assert.equal(sent[1], "second: PR #9, 버전 저장소 PR")
})

test("대표 파일이나 그 폴더를 읽지 못하면 대표가 없다고 기각하지 않고 조회 실패로 남긴다", () => {
  const file = candidate(local, "representative", "채택 #2", "core 스킬")
  writeFileSync(file, `${readFileSync(file, "utf8")}손으로 더한 줄\n`)
  const duplicate = candidate(local, "duplicate", "기각(중복: representative)", "core 스킬")
  const broken = join(root, "broken")
  mkdirSync(join(broken, ".orch"), { recursive: true })
  git(broken, "init", "-q", "-b", "main")
  writeFileSync(join(broken, ".orch", "feedback"), "파일이므로 읽을 수 없다")
  candidate(local, "elsewhere", "기각(중복: broken/representative)", "core 스킬")
  const trash = join(root, "trash")
  const collected = collectFeedback([...reposOf(), { name: "broken", path: broken }], trash)
  assert.deepEqual(
    collected.rows.map((row) => [row.candidate.slug, row.group]),
    [
      ["duplicate", "조회 실패"],
      ["elsewhere", "조회 실패"],
    ],
  )
  const { sent, deps } = sender()
  notifyFeedback(collected, trash, deps)
  assert.deepEqual(sent, [])
  assert.equal(statusOf(duplicate), "기각(중복: representative)")
})

test("대표가 있는 저장소의 작업 폴더를 정하지 못하면 대표가 없다고 기각하지 않고, 읽지 못한 저장소를 이유와 함께 알린다", () => {
  const blocked = join(root, "blocked")
  mkdirSync(join(blocked, ".orch"), { recursive: true })
  git(blocked, "init", "-q", "-b", "main")
  candidate(blocked, "representative", "채택 #2", "core 스킬")
  // 두 폴더에 모두 보드가 있어 어느 쪽이 맞는지 정할 수 없다
  for (const name of [".orch", ".foreman"]) {
    mkdirSync(join(blocked, name), { recursive: true })
    writeFileSync(join(blocked, name, "board.json"), "{}")
  }
  const duplicate = candidate(local, "duplicate", "기각(중복: blocked/representative)", "core 스킬")
  const repos = [...reposOf(), { name: "blocked", path: blocked }]
  const trash = join(root, "trash")
  const collected = collectFeedback(repos, trash)
  assert.deepEqual(
    collected.rows.map((row) => [row.candidate.slug, row.group]),
    [["duplicate", "조회 실패"]],
  )
  assert.equal(collected.errors.length, 1)
  assert.match(collected.errors[0], /^blocked\t.*어느 폴더를 쓸지 정할 수 없다/)
  const { sent, deps } = sender()
  notifyFeedback(collected, trash, deps)
  assert.deepEqual(sent, [])
  assert.equal(statusOf(duplicate), "기각(중복: blocked/representative)")
  const pending = pendingFeedback(core, repos)
  assert.deepEqual(
    pending.errors.map((row) => [row.repo.name, row.here, row.reason.includes("정할 수 없다")]),
    [["blocked", false, true]],
  )
})

test("기각 이유의 $ 표현을 바꾸지 않고 상태에 적는다", () => {
  const reason = "기각(대표 rep: 기각($$ 와 $& 와 $' 를 쓴다))"
  const file = candidate(local, "duplicate", "기각(중복: rep)", "core 스킬")
  saveStatus(parse(readFileSync(file, "utf8"), file, "duplicate") as Candidate, reason)
  assert.equal(statusOf(file), reason)
})

test("휴지통에 같은 이름이 열 개를 넘어도 가장 나중 대표의 결과를 읽는다", () => {
  const trash = join(root, "trash")
  mkdirSync(join(trash, "sample"), { recursive: true })
  for (const [suffix, status] of [
    ["", "기각(첫 판정)"],
    [".9", "기각(아홉째 판정)"],
    [".10", "반영됨 #2 (1.1.0)"],
  ]) {
    const file = candidate(local, "same", status, "core 스킬")
    writeFileSync(join(trash, "sample", `same.md${suffix}`), readFileSync(file, "utf8"))
    rmSync(file)
  }
  candidate(local, "duplicate", "기각(중복: same)", "core 스킬")
  const [row] = collectFeedback(reposOf(), trash).rows
  assert.deepEqual([row.pr, row.version, row.resultStatus], [2, "1.1.0", undefined])
})

nodeTest("실제 Orca 목록 형식과 읽지 못하는 저장소를 명령에서 표시한다", async () => {
  const broken = join(root, "broken")
  mkdirSync(join(broken, ".orch"), { recursive: true })
  writeFileSync(join(broken, ".orch", "feedback"), "파일이므로 읽을 수 없다")
  candidate(local, "new", "후보")
  orcaRepos = [
    { path: core, displayName: "fos-skills" },
    { path: local, displayName: "sample" },
    { path: broken, displayName: "broken" },
  ]
  await inRepos(() => assert.equal(feedbackRepos().length, 3))
  const before = readFileSync(join(local, ".orch", "feedback", "new.md"), "utf8")
  const done = await inProcess(() => withGhCall(gh, () => feedbackCandidates(["collect"])), { cwd: core, runner, env: { ORCA: undefined, GH: undefined } })
  assert.equal(done.code, 0, done.stderr)
  assert.match(done.stdout, /판정할 core 후보/)
  assert.match(done.stdout, /READ-FAIL broken/)
  assert.equal(readFileSync(join(local, ".orch", "feedback", "new.md"), "utf8"), before)
})

// Orca 에는 저장소와 그 하위 폴더가 따로 등록될 수 있다. 둘은 git 루트가 같아 후보 폴더도 하나다
const subfolder = (repo: string, name: string): string => {
  const path = join(repo, "packages", name)
  mkdirSync(path, { recursive: true })
  return path
}

test("저장소와 하위 폴더가 함께 등록되면 후보를 한 번만 모으고 알림도 실패 없이 한 번만 고친다", () => {
  const sub = { name: "sample-web", path: subfolder(local, "web") }
  const repos = [{ name: "fos-skills", path: core }, sub, { name: "sample", path: local }]
  candidate(local, "accepted", "채택 #2", "core 스킬")
  writeFileSync(join(local, ".orch", "feedback", "old.md"), "옛 메모\n")
  const collected = collectFeedback(repos)
  assert.deepEqual(
    collected.rows.map((row) => [row.repo.name, row.candidate.slug, row.group]),
    [["sample", "accepted", "보낼 알림"]],
    "하위 폴더가 먼저 나와도 git 루트로 등록한 쪽을 남긴다",
  )
  assert.deepEqual(collected.errors, ["sample\t읽지 못한 후보 형식: old.md"])
  const asked: string[] = []
  const lines = notifyFeedback(collected, join(root, "trash"), {
    findMain: (repo) => {
      asked.push(repo)
      return { kind: "main", run: "run", terminal: "terminal", alive: ["run"] }
    },
    notifyRun: () => ({ ok: true, id: "message" }),
  })
  assert.deepEqual(asked, [local])
  assert.deepEqual(lines, ["UPDATED sample\taccepted\t반영됨 #2 (1.1.0)", "MESSAGE-SENT sample 1", `TRASHED sample\taccepted\t${join(root, "trash", "sample", "accepted.md")}`])
})

test("git 루트가 등록되지 않고 하위 폴더 둘만 등록되면 먼저 나온 쪽으로 한 번만 모은다", () => {
  candidate(local, "new", "후보", "core 스킬")
  const { rows } = collectFeedback([
    { name: "fos-skills", path: core },
    { name: "sample-web", path: subfolder(local, "web") },
    { name: "sample-api", path: subfolder(local, "api") },
  ])
  assert.deepEqual(
    rows.map((row) => [row.repo.name, row.candidate.slug]),
    [["sample-web", "new"]],
  )
})

test("보드는 하위 폴더가 함께 등록된 저장소의 후보를 한 번만 세고, 루트와 하위 폴더 어느 쪽에서 열어도 자기 후보로 센다", () => {
  const own = subfolder(core, "tool")
  const web = subfolder(local, "web")
  const repos = [
    { name: "tool", path: own },
    { name: "fos-skills", path: core },
    { name: "sample-web", path: web },
    { name: "sample", path: local },
  ]
  candidate(core, "own-core", "후보", "core 스킬")
  candidate(core, "own-local", "후보", "이 저장소")
  candidate(local, "core-new", "후보", "core 스킬")
  candidate(local, "mine", "후보", "이 저장소")
  candidate(local, "ready", "채택 #2", "core 스킬")
  collectFeedback(repos)
  assert.equal(localFeedbackCount(core, repos), 4, "core 후보 둘, 이 저장소 몫 하나, 보낼 알림 하나")
  assert.equal(localFeedbackCount(local, repos), 1)
  assert.equal(localFeedbackCount(web, repos), 1)
})

test("세션 마무리의 후보 목록은 하위 폴더가 함께 등록돼도 후보와 읽지 못한 파일을 한 번만 낸다", () => {
  const repos = [
    { name: "tool", path: subfolder(core, "tool") },
    { name: "fos-skills", path: core },
    { name: "sample-web", path: subfolder(local, "web") },
    { name: "sample", path: local },
  ]
  candidate(core, "own-core", "후보", "core 스킬")
  candidate(core, "own-local", "후보", "이 저장소")
  writeFileSync(join(core, ".orch", "feedback", "old.md"), "옛 메모\n")
  candidate(local, "core-new", "후보", "core 스킬")
  const found = pendingFeedback(core, repos)
  assert.deepEqual(
    found.rows.map((row) => [row.repo.name, row.candidate.slug]),
    [
      ["fos-skills", "own-core"],
      ["fos-skills", "own-local"],
      ["sample", "core-new"],
    ],
  )
  assert.deepEqual(
    found.errors.map((error) => [error.repo.name, error.here]),
    [["fos-skills", true]],
  )
})

test("중복 후보가 대표를 하위 폴더로 등록한 이름으로 적었어도 같은 대표를 찾는다", () => {
  const trash = join(root, "trash")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
    { name: "sample-web", path: subfolder(local, "web") },
  ]
  candidate(local, "rep", "채택 #4", "core 스킬")
  candidate(core, "live", "기각(중복: sample-web/rep)", "core 스킬")
  // 하위 폴더 이름으로 알린 옛 대표는 휴지통에서도 그 폴더 이름 아래에 있다
  mkdirSync(join(trash, "web"), { recursive: true })
  writeFileSync(join(trash, "web", "gone.md"), readFileSync(candidate(local, "gone", "기각(이유)", "core 스킬"), "utf8"))
  rmSync(join(local, ".orch", "feedback", "gone.md"))
  candidate(core, "trashed", "기각(중복: sample-web/gone)", "core 스킬")
  const rows = collectFeedback(repos, trash).rows.filter((row) => row.repo.name === "fos-skills")
  assert.deepEqual(
    rows.map((row) => [row.candidate.slug, row.group, row.resultStatus]),
    [
      ["live", "PR 머지 대기", undefined],
      ["trashed", "보낼 알림", "기각(대표 sample-web/gone: 기각(이유))"],
    ],
  )
})

test("fos-skills 가 하위 폴더로 등록되고 루트가 다른 이름이어도 그 PR 은 플러그인 버전으로 알린다", () => {
  candidate(core, "rep", "채택 #2", "이 저장소")
  candidate(core, "dup", "기각(중복: rep)", "core 스킬")
  const { rows } = collectFeedback([
    { name: "fos-skills", path: subfolder(core, "tool") },
    { name: "fos-root", path: core },
  ])
  assert.deepEqual(
    rows.map((row) => [row.repo.name, row.candidate.slug, row.group, row.version]),
    [
      ["fos-root", "dup", "보낼 알림", "1.1.0"],
      ["fos-root", "rep", "저장소 몫", undefined],
    ],
  )
})

test("대표를 적은 이름이 여러 저장소의 하위 폴더에 있으면 그 후보가 실제로 있는 저장소에서 대표를 찾는다", () => {
  const beta = join(root, "beta")
  mkdirSync(beta)
  git(beta, "init", "-q", "-b", "main")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
    { name: "web", path: subfolder(local, "web") },
    { name: "beta", path: beta },
    { name: "web", path: subfolder(beta, "web") },
  ]
  candidate(beta, "rep", "채택 #4", "core 스킬")
  candidate(core, "dup", "기각(중복: web/rep)", "core 스킬")
  const { rows } = collectFeedback(repos)
  assert.deepEqual(
    rows.map((row) => [row.repo.name, row.candidate.slug, row.group]),
    [
      ["fos-skills", "dup", "PR 머지 대기"],
      ["beta", "rep", "PR 머지 대기"],
    ],
  )
})

test("하위 폴더와 폴더 이름이 같은 다른 저장소의 휴지통 기록은 대표로 쓰지 않는다", () => {
  const trash = join(root, "trash")
  const web = join(root, "web")
  mkdirSync(web)
  git(web, "init", "-q", "-b", "main")
  mkdirSync(join(trash, "web"), { recursive: true })
  writeFileSync(join(trash, "web", "gone.md"), readFileSync(candidate(web, "gone", "기각(다른 저장소의 이유)", "core 스킬"), "utf8"))
  rmSync(join(web, ".orch", "feedback", "gone.md"))
  candidate(local, "dup", "기각(중복: gone)", "core 스킬")
  const { rows } = collectFeedback(
    [
      { name: "fos-skills", path: core },
      { name: "sample", path: local },
      { name: "sample-web", path: subfolder(local, "web") },
      { name: "web", path: web },
    ],
    trash,
  )
  assert.deepEqual(
    rows.map((row) => [row.repo.name, row.candidate.slug, row.resultStatus]),
    [["sample", "dup", "기각(대표 없음: gone)"]],
  )
})

// 하위 폴더를 web 으로 등록한 sample 과, 이름도 폴더도 web 인 다른 저장소가 함께 등록된 상황이다
function webTwins(): { web: string; repos: { name: string; path: string }[]; trash: string; trashAs: (dir: string, slug: string, status: string) => void } {
  const trash = join(root, "trash")
  const web = join(root, "web")
  mkdirSync(web)
  git(web, "init", "-q", "-b", "main")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
    { name: "web", path: subfolder(local, "web") },
    { name: "web", path: web },
  ]
  const trashAs = (dir: string, slug: string, status: string) => {
    const file = candidate(join(root, "draft"), slug, status, "core 스킬")
    mkdirSync(join(trash, dir), { recursive: true })
    writeFileSync(join(trash, dir, `${slug}.md`), readFileSync(file, "utf8"))
  }
  return { web, repos, trash, trashAs }
}

const outcome = (rows: ReturnType<typeof collectFeedback>["rows"]) => rows.map((row) => [row.repo.name, row.candidate.slug, row.group, row.resultStatus ?? row.version])

test("대표를 적은 이름의 저장소가 따로 있으면, 하위 폴더를 그 이름으로 등록한 저장소의 같은 이름 후보보다 그 저장소의 휴지통 기록을 쓴다", () => {
  const { repos, trash, trashAs } = webTwins()
  trashAs("web", "rep", "반영됨 #2 (1.1.0)")
  candidate(local, "rep", "기각(중복: web/rep)", "core 스킬")
  assert.deepEqual(outcome(collectFeedback(repos, trash).rows), [["sample", "rep", "보낼 알림", "1.1.0"]])
})

test("대표를 적은 이름의 저장소에서 그 파일을 읽지 못하면 다른 저장소의 같은 이름 후보로 판정하지 않고 조회 실패로 남긴다", () => {
  const { web, repos, trash } = webTwins()
  mkdirSync(join(web, ".orch", "feedback"), { recursive: true })
  writeFileSync(join(web, ".orch", "feedback", "rep.md"), "깨진 후보\n")
  candidate(local, "rep", "기각(중복: web/rep)", "core 스킬")
  assert.deepEqual(outcome(collectFeedback(repos, trash).rows), [["sample", "rep", "조회 실패", undefined]])
})

test("여러 저장소가 하위 폴더를 같은 이름으로 등록했으면 후보 자신이 아니라 다른 저장소의 대표를 찾는다", () => {
  const beta = join(root, "beta")
  mkdirSync(beta)
  git(beta, "init", "-q", "-b", "main")
  candidate(local, "rep", "기각(중복: web/rep)", "core 스킬")
  candidate(beta, "rep", "채택 #4", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample", path: local },
    { name: "web", path: subfolder(local, "web") },
    { name: "beta", path: beta },
    { name: "web", path: subfolder(beta, "web") },
  ]
  const { rows } = collectFeedback(repos)
  assert.deepEqual(outcome(rows), [
    ["sample", "rep", "PR 머지 대기", undefined],
    ["beta", "rep", "PR 머지 대기", undefined],
  ])
  writeFileSync(join(beta, ".orch", "feedback", "rep.md"), "깨진 후보\n")
  assert.deepEqual(outcome(collectFeedback(repos).rows), [["sample", "rep", "조회 실패", undefined]], "읽지 못한 대표는 기각하지 않고 기다린다")
})

test("하위 폴더의 폴더 이름이 다른 저장소와 겹치면 휴지통에서 자기 저장소의 기록을 먼저 쓴다", () => {
  const { repos, trash, trashAs } = webTwins()
  repos[2].name = "sample-web"
  trashAs("web", "gone", "기각(다른 저장소의 이유)")
  trashAs("sample", "gone", "반영됨 #2 (1.1.0)")
  candidate(local, "dup", "기각(중복: sample-web/gone)", "core 스킬")
  assert.deepEqual(outcome(collectFeedback(repos, trash).rows), [["sample", "dup", "보낼 알림", "1.1.0"]])
})

test("휴지통의 대표끼리 서로 중복으로 가리키면 대표가 없다고 하지 않고 처음 가리킨 대표의 상태를 알린다", () => {
  const { repos, trash, trashAs } = webTwins()
  trashAs("sample", "one", "기각(중복: two)")
  trashAs("sample", "two", "기각(중복: one)")
  candidate(local, "dup", "기각(중복: one)", "core 스킬")
  assert.deepEqual(outcome(collectFeedback(repos, trash).rows), [["sample", "dup", "보낼 알림", "기각(대표 one: 기각(중복: two))"]])
})

test("서로 중복으로 가리키는 후보는 다른 저장소가 하위 폴더를 같은 이름으로 등록했어도 순환으로 끝낸다", () => {
  const { web, repos, trash } = webTwins()
  candidate(web, "a", "기각(중복: b)", "core 스킬")
  candidate(web, "b", "기각(중복: a)", "core 스킬")
  candidate(local, "a", "채택 #2", "core 스킬")
  const rows = collectFeedback(repos, trash).rows.filter((row) => row.repo.name === "web")
  assert.deepEqual(outcome(rows), [
    ["web", "a", "보낼 알림", "기각(대표 b: 기각(중복: a))"],
    ["web", "b", "보낼 알림", "기각(대표 a: 기각(중복: b))"],
  ])
})

test("먼저 등록된 하위 폴더의 이름으로 휴지통에 옮겨 둔 옛 대표도 찾는다", () => {
  const { trash, trashAs } = webTwins()
  trashAs("web", "gone", "반영됨 #2 (1.1.0)")
  candidate(local, "dup", "기각(중복: gone)", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "sample-web", path: join(local, "packages", "web") },
    { name: "sample", path: local },
  ]
  assert.deepEqual(outcome(collectFeedback(repos, trash).rows), [["sample", "dup", "보낼 알림", "1.1.0"]])
})

test("먼저 등록된 하위 폴더와 폴더 이름이 같은 다른 저장소가 있으면 그 휴지통 기록으로 알리거나 기각하지 않고 조회 실패로 남긴다", () => {
  const { repos, trash, trashAs } = webTwins()
  trashAs("web", "gone", "기각(다른 저장소의 이유)")
  candidate(local, "dup", "기각(중복: gone)", "core 스킬")
  const [fos, sample, sub, web] = repos
  sub.name = "sample-web"
  assert.deepEqual(outcome(collectFeedback([fos, sub, sample, web], trash).rows), [["sample", "dup", "조회 실패", undefined]])
  assert.deepEqual(outcome(collectFeedback([fos, sub, web], trash).rows), [["sample-web", "dup", "조회 실패", undefined]], "git 루트가 등록되지 않아도 같다")
})

test("대표를 하위 폴더로 등록한 이름으로 적었어도 폴더 이름만 같은 다른 저장소의 휴지통 기록으로 알리지 않는다", () => {
  const { repos, trash, trashAs } = webTwins()
  repos[2].name = "sample-web"
  trashAs("web", "gone", "기각(다른 저장소의 이유)")
  candidate(local, "dup", "기각(중복: sample-web/gone)", "core 스킬")
  assert.deepEqual(outcome(collectFeedback(repos, trash).rows), [["sample", "dup", "조회 실패", undefined]])
})

test("다른 저장소가 하위 폴더로만 등록됐어도 그 git 루트의 폴더 이름으로 옮긴 휴지통 기록으로 알리지 않는다", () => {
  const { web, repos, trash, trashAs } = webTwins()
  trashAs("web", "gone", "기각(다른 저장소의 이유)")
  candidate(local, "dup", "기각(중복: gone)", "core 스킬")
  const [fos, sample, sub] = repos
  const other = { name: "web-api", path: subfolder(web, "api") }
  assert.deepEqual(outcome(collectFeedback([fos, sub, sample, other], trash).rows), [["sample", "dup", "조회 실패", undefined]])
})

test("git 루트의 폴더 이름이 같은 두 저장소는 휴지통 기록이 누구 것인지 몰라 조회 실패로 남긴다", () => {
  const { web, trash, trashAs } = webTwins()
  const twin = join(root, "b", "web")
  mkdirSync(twin, { recursive: true })
  git(twin, "init", "-q", "-b", "main")
  trashAs("web", "gone", "기각(다른 저장소의 이유)")
  candidate(twin, "dup", "기각(중복: gone)", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "web", path: web },
    { name: "web-b", path: twin },
  ]
  assert.deepEqual(outcome(collectFeedback(repos, trash).rows), [["web-b", "dup", "조회 실패", undefined]])
})

test("다른 저장소가 같은 이름의 하위 폴더로만 등록됐으면 git 루트의 휴지통 기록도 조회 실패로 남긴다", () => {
  const { web, repos, trash, trashAs } = webTwins()
  trashAs("web", "gone", "기각(다른 저장소의 이유)")
  candidate(web, "dup", "기각(중복: gone)", "core 스킬")
  const [fos, , sub, root] = repos
  sub.name = "sample-web"
  assert.deepEqual(outcome(collectFeedback([fos, sub, root], trash).rows), [["web", "dup", "조회 실패", undefined]])
})

test("다른 저장소가 하위 폴더 뒤에 루트까지 등록했어도 하위 폴더 이름으로 옮긴 기록을 git 루트의 것으로 알리지 않는다", () => {
  const { web, repos, trash, trashAs } = webTwins()
  trashAs("web", "gone", "기각(다른 저장소의 이유)")
  candidate(web, "dup", "기각(중복: gone)", "core 스킬")
  const [fos, sample, sub, own] = repos
  sub.name = "sample-web"
  assert.deepEqual(outcome(collectFeedback([fos, sub, sample, own], trash).rows), [["web", "dup", "조회 실패", undefined]])
})

test("주인을 모르는 휴지통 기록을 만나면 이름이 같은 다음 저장소의 후보로 넘어가지 않고 조회 실패로 남긴다", () => {
  const { repos, trash, trashAs } = webTwins()
  const beta = join(root, "beta")
  mkdirSync(beta)
  git(beta, "init", "-q", "-b", "main")
  trashAs("web", "rep", "기각(이유)")
  candidate(beta, "rep", "채택 #4", "core 스킬")
  candidate(core, "dup", "기각(중복: web/rep)", "core 스킬")
  const [fos, sample, sub] = repos
  const rows = collectFeedback([fos, sample, sub, { name: "beta", path: beta }, { name: "web", path: subfolder(beta, "web") }], trash).rows
  assert.deepEqual(outcome(rows.filter((row) => row.candidate.slug === "dup")), [["fos-skills", "dup", "조회 실패", undefined]])
})

test("폴더 이름이 겹쳐도 휴지통에 그 대표의 기록이 없으면 대표가 없다고 알린다", () => {
  const { repos, trash } = webTwins()
  const [fos, sample, sub, web] = repos
  sub.name = "sample-web"
  candidate(local, "dup", "기각(중복: gone)", "core 스킬")
  assert.deepEqual(outcome(collectFeedback([fos, sub, sample, web], trash).rows), [["sample", "dup", "보낼 알림", "기각(대표 없음: gone)"]])
})

test("워크트리가 먼저 등록돼 그 폴더 이름으로 휴지통에 옮겨 둔 옛 대표도 찾는다", () => {
  const { trash, trashAs } = webTwins()
  const tree = join(root, "sample-fix")
  git(local, "commit", "-q", "--allow-empty", "-m", "initial")
  git(local, "worktree", "add", "-q", "-b", "fix", tree)
  trashAs("sample-fix", "gone", "반영됨 #2 (1.1.0)")
  candidate(local, "dup", "기각(중복: gone)", "core 스킬")
  const repos = [
    { name: "fos-skills", path: core },
    { name: "fix", path: tree },
    { name: "sample", path: local },
  ]
  assert.deepEqual(outcome(collectFeedback(repos, trash).rows), [["sample", "dup", "보낼 알림", "1.1.0"]])
})

test("ORCH_DIR 이 절대경로라 저장소들이 후보 폴더를 함께 써도 대표의 PR 은 적힌 이름의 저장소에서 조회한다", () => {
  const before = process.env.ORCH_DIR
  process.env.ORCH_DIR = join(root, "draft", ".orch")
  try {
    candidate(join(root, "draft"), "rep", "채택 #2", "이 저장소")
    candidate(join(root, "draft"), "dup", "기각(중복: sample/rep)", "core 스킬")
    const asked: unknown[] = []
    gh = (args, opts) => {
      asked.push(opts.cwd)
      return defaultGh(args, opts)
    }
    const { rows } = collectFeedback([
      { name: "fos-skills", path: core },
      { name: "sample", path: local },
    ])
    assert.deepEqual(outcome(rows), [
      ["fos-skills", "dup", "보낼 알림", undefined],
      ["fos-skills", "rep", "저장소 몫", undefined],
    ])
    assert.deepEqual(asked, [local])
  } finally {
    if (before === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = before
  }
})

test("따라간 대표가 저장소 이름 없이 다음 대표를 적었으면 이름이 같은 다른 저장소가 아니라 같은 폴더에서 찾는다", () => {
  const { web, repos, trash } = webTwins()
  candidate(core, "dup", "기각(중복: web/one)", "core 스킬")
  candidate(local, "one", "기각(중복: two)", "core 스킬")
  candidate(local, "two", "반영됨 #2 (1.1.0)", "core 스킬")
  candidate(web, "two", "기각(관계없는 이유)", "core 스킬")
  const rows = collectFeedback([repos[0], repos[3], repos[1], repos[2]], trash).rows.filter((row) => row.candidate.slug === "dup")
  assert.deepEqual(outcome(rows), [["fos-skills", "dup", "보낼 알림", "1.1.0"]])
})
