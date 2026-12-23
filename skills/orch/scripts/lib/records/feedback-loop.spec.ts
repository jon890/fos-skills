// 여러 저장소의 피드백 조회와 알림 조건(lib/records/feedback-loop.ts)을 본다. 프로세스를 띄우지 않는다.
// git 은 modules/testkit/git-memory.ts 의 MemoryGit 이 답하고, gh 는 withGhCall 로 끼운 함수, ssh 와 orca 는 in-process.ts 의 runner 가 답한다.
// gh 가 받은 host 와 repoFromCwd 를 GH_HOST, GH_REPO 환경으로 바꾸는 일은 lib/github/gh-call.ts 가 맡는다. 여기서는 feedback-loop 이 넘긴 값만 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
import { collectFeedback, feedbackRepos, finishedLocal, localFeedbackCount, notifyFeedback, prResult, releasedVersion, sentMarker, trashFinished, versionResult } from "./feedback-loop.ts"
import { duplicateOf, parse, render } from "./feedback.ts"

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
  const file = args[args.indexOf("--") + 1]
  const range = args.find((a) => a.includes(".."))
  if (!range || !file) return null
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
