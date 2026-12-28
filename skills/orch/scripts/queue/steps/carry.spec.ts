// 머지 큐가 앞 독립 검증을 이어 쓰는 길을 본다(queue.verification_carry_over, 스펙 verify-before-merge 의 DECISION23).
// 이력은 git 메모리 가짜, GitHub 는 메모리 모델이 답한다. 줄 비교와 조건 표의 규칙은 lib/verification/commit.spec.ts 와 core/merge-readiness.spec.ts 가 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { assign, pass, putRecord, recordEvents, request } from "../../../tests/fixtures/verification-events.ts"
import { readUnreadHolds } from "../../lib/queue/unread-hold.ts"
import { verificationFile } from "../../lib/verification/store.ts"
import { joinFile, JOIN_DIR_ENV, readJoin, writeJoin } from "./join.ts"
import { queueIn, shell } from "../../../tests/helpers/queue-world.ts"
import type { Bins, Done, HookFake } from "../../../tests/helpers/queue-world.ts"

type Json = Record<string, unknown>
const check = (name: string, conclusion: string) => ({ name, status: "COMPLETED", conclusion, startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:00Z" })
const GREEN = [check("backend", "SUCCESS")]
const ON = { verification_carry_over: { enabled: true, reverify_paths: ["src/auth/**"], reverify_labels: ["security"] } }
const WITHOUT_BASE = { verification_carry_over: { ...ON.verification_carry_over, without_base_merge: true } }
const both = (r: Done) => `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
const plain = (first: string, middle: string, last: string) => [first, "2", "3", "4", middle, "6", "7", "8", last].join("\n") + "\n"

// PR 1(feat)은 a.ts 의 첫 줄을 고쳤고 그 커밋(verified)이 독립 검증을 통과했다. 그 뒤 기준 브랜치가 a.ts 의 끝 줄을 고쳤다(first).
// second 는 기준 브랜치가 a.ts 의 가운데 줄을 더 고친 커밋이다. 아직 올라가지 않았고 moveBase 를 부르면 올라간다.
// merged 와 again 은 GitHub 의 update-branch 가 차례로 만들 HEAD 다
function world(t: TestContext, queue: Json = ON, text = (first: string, middle: string, last: string): Record<string, string> => ({ "a.ts": plain(first, middle, last) })) {
  const tmp = realpathSync(tempDir("queue-carry-", t))
  const [repo, origin] = [join(tmp, "repo"), join(tmp, "origin.git")]
  const memory = new MemoryGit()
  let clock = 1_700_000_000
  const at = (cwd: string, ...args: string[]): string => {
    const done = memory.run(args, { cwd, env: { GIT_COMMITTER_DATE: `${(clock += 60)} +0000` } })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
    return done.stdout.trim()
  }
  const git = (...args: string[]) => at(repo, ...args)
  const commit = (branch: string, files: Record<string, string>): string => {
    if (git("rev-parse", "--abbrev-ref", "HEAD") !== branch) git("checkout", "-q", branch)
    for (const [file, body] of Object.entries(files)) writeFileSync(join(repo, file), body)
    git("add", ...Object.keys(files))
    git("commit", "-q", "-m", "작업")
    return git("rev-parse", "HEAD")
  }
  const mergeOf = (ours: string, theirs: string) => git("commit-tree", git("merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs), "-p", ours, "-p", theirs, "-m", "합친다")
  at(tmp, "init", "-q", "--bare", "-b", "main", origin)
  at(tmp, "init", "-q", "-b", "main", repo)
  git("remote", "add", "origin", origin)
  const start = commit("main", text("1", "5", "9"))
  git("branch", "tmp-base")
  git("checkout", "-q", "-b", "feat")
  const verified = commit("feat", text("PR", "5", "9"))
  const first = commit("main", text("1", "5", "기준 하나"))
  const second = commit("main", text("1", "기준 둘", "기준 하나"))
  const conflicting = commit("main", text("기준 첫 줄", "기준 둘", "기준 하나"))
  const merged = mergeOf(verified, first)
  const again = mergeOf(merged, second)
  // 앞 차례 PR 2 의 HEAD. 다른 파일만 고쳤다
  git("checkout", "-q", "-b", "front", "tmp-base")
  writeFileSync(join(repo, "b.ts"), "앞 PR\n")
  git("add", "b.ts")
  git("commit", "-q", "-m", "앞 PR")
  const front = git("rev-parse", "HEAD")
  // PR 과 겹치지 않는 기준 브랜치(front)를 합친 HEAD
  const beside = mergeOf(verified, front)
  const names = { front, verified, first, second, merged, again, beside, conflicting }
  for (const [name, sha] of Object.entries(names)) {
    git("update-ref", `refs/heads/tmp-${name}`, sha)
    git("push", "-q", "origin", `tmp-${name}`)
  }
  git("update-ref", "refs/heads/main", first)
  const setBase = (sha: string) => void at(origin, "update-ref", "refs/heads/main", sha)
  setBase(first)

  mkdirSync(join(repo, ".orch"))
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue }))
  putRecord(join(repo, ".orch"), "feat", [request(1), assign(1), pass(1, verified)])
  const stateFile = join(tmp, "state.json")
  const logFile = join(tmp, "log.txt")
  writeFileSync(logFile, "")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA: "orca",
    HOME: join(tmp, "home"),
    TMPDIR: tmp,
    FAKE_STATE: stateFile,
    FAKE_LOG: logFile,
    FAKE_GH_CALLS: join(tmp, "gh.txt"),
    MERGE_QUEUE_SLEEP_SCALE: "0",
  }
  for (const name of ["GH", "MERGE_QUEUE_FAKE_GIT", "ORCH_DIR"]) delete env[name]
  const commands: Record<string, () => void> = {}
  const state = () => JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, Json>
  const joins = join(tmp, "joins")
  const w = {
    names,
    repo,
    // 도는 큐에 PR 1 을 넘긴다. 큐가 끝난 뒤 답을 읽는다
    offer(head: string): () => ReturnType<typeof readJoin> {
      env[JOIN_DIR_ENV] = joins
      writeJoin(joinFile(joins, 1), { pr: 1, item: "1", head, run: "run_t", last: false, pid: process.pid, at: "2026-01-01T00:00:00Z", status: "pending" })
      return () => readJoin(joinFile(joins, 1))
    },
    commands,
    moveBase: () => setBase(second),
    // 겹치는 변경이 아직 올라오지 않은 기준 브랜치로 둔다
    rewindBase: () => setBase(start),
    showFirst: () => setBase(first),
    showBeside: () => setBase(front),
    showConflict: () => setBase(conflicting),
    hooks: {} as Record<string, HookFake>,
    hook(event: string, fake: HookFake): void {
      mkdirSync(join(repo, ".orch", "hooks"), { recursive: true })
      writeFileSync(join(repo, ".orch", "hooks", `${event}.ts`), "")
      w.hooks[`${event}.ts`] = fake
    },
    // 마지막 판정이 시작된 뒤 처음 도는 git 앞에서 한 번 부른다
    beforeMerge: null as (() => void) | null,
    beforeRemoteBase: null as (() => void) | null,
    behindAfterUpdate: 1,
    // 체크를 after 번째 읽을 때 PR 1 에 덮을 칸
    transition: undefined as { after: number; pr: Json } | undefined,
    change(over: Json): void {
      const now = state()
      Object.assign(now["1"], over)
      writeFileSync(stateFile, JSON.stringify(now))
    },
    head: () => state()["1"].headRefOid,
    // 검증한 커밋 위에 문서만 더한 HEAD. 기준 브랜치의 변경은 들어 있지 않다
    stuck(i: number): string {
      git("checkout", "-q", "feat")
      mkdirSync(join(repo, "docs"), { recursive: true })
      writeFileSync(join(repo, "docs", "a.md"), `문서 ${i}\n`)
      git("add", "docs/a.md")
      git("commit", "-q", "-m", "문서")
      git("push", "-q", "origin", "feat:refs/heads/tmp-stuck")
      return git("rev-parse", "HEAD")
    },
    merged: () => state()["1"].state === "MERGED",
    merges: () => recordEvents(join(repo, ".orch"), "feat").flatMap((event) => (event.type === "merge" ? [event] : [])),
    // at 조회를 GitHub API 한도로 한 번 거절한다. pr 은 기다리는 사이 PR 1 에 덮을 칸이다. 기본은 합친 뒤 처음 HEAD 를 읽는 조회다
    limitOnce(at = "pulls.view headRefOid", pr: Json = {}): void {
      const now = state() as Record<string, unknown>
      now.limits = [{ at, pr, reset_at: Math.floor(Date.now() / 1000) * 1000 + 20 * 60_000 }]
      writeFileSync(stateFile, JSON.stringify(now))
    },
    run(over: Json, ...args: string[]): Promise<Done> {
      const pr = {
        state: "OPEN",
        statusCheckRollup: GREEN,
        mergeable: "MERGEABLE",
        url: "https://git.example.com/owner/repo/pull/1",
        headRefName: "feat",
        baseRefName: "main",
        headRefOid: verified,
        isCrossRepository: false,
        labels: [],
        after_update: GREEN,
        after_update_heads: [merged, again],
        ...over,
      }
      writeFileSync(
        stateFile,
        JSON.stringify({
          "1": pr,
          "2": { ...pr, headRefName: "front", headRefOid: front, url: pr.url.replace("/1", "/2"), statusCheckRollup: [], appear: { left: 14, checks: GREEN } },
          _behind: 1,
          _behind_after_update: w.behindAfterUpdate,
          transition: w.transition,
        }),
      )
      const bins: Bins = {
        bash: shell(commands),
        git: (argv, opts) => {
          if (w.beforeRemoteBase && argv.includes("ls-remote") && argv.at(-1) === "refs/heads/main") {
            const inject = w.beforeRemoteBase
            w.beforeRemoteBase = null
            inject()
          }
          if (w.beforeMerge && readFileSync(logFile, "utf8").includes("isDraft,baseRefName")) {
            const inject = w.beforeMerge
            w.beforeMerge = null
            inject()
          }
          // PR 브랜치의 원격 끝은 GitHub 의 HEAD 다
          at(origin, "update-ref", "refs/heads/feat", String(w.head()))
          at(origin, "update-ref", "refs/heads/front", front)
          return { ...memory.run(argv.slice(1), { cwd: opts.cwd ?? repo, env: opts.env }), timedOut: false }
        },
      }
      return queueIn(["--repo", repo, "--threads-cmd", "echo 0", "--no-sweep", ...args], env, bins, { hooks: w.hooks })
    },
  }
  return w
}

const WHY = "기준 브랜치 main 가 PR 이 고친 파일을 바꿨지만 PR 이 더하고 뺀 줄은 검증한 때와 같다(a.ts)"

describe("앞 독립 검증을 이어 쓰는 큐", () => {
  test("현재 HEAD 의 CI 가 통과하면 기준 브랜치를 합치지 않고 머지하고 CI 확인 범위를 기록한다", async (t) => {
    const w = world(t, WITHOUT_BASE)
    const r = await w.run({ after_update: [check("backend", "FAILURE")] }, "1")
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.verified], both(r))
    assert.match(r.stdout, /VERIFICATION-CARRIED 1 .*기준 브랜치를 합친 커밋의 CI 는 확인하지 않았다/)
    assert.ok(w.merges().every((event) => event.carried?.includes("PR HEAD 의 CI 가 통과했다")))
  })

  test("기준 브랜치를 합치지 않는 설정을 켜도 큐가 따로 최신화를 요구하면 합친 HEAD 로 머지한다", async (t) => {
    for (const when of ["always", "overlap"]) {
      const w = world(t, WITHOUT_BASE)
      w.behindAfterUpdate = 0
      const r = await w.run({}, "--required", "backend", "--require-up-to-date", "--up-to-date-when", when, "1")
      assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.merged], both(r))
      assert.doesNotMatch(r.stdout, /CI 는 확인하지 않았다/)
    }
  })

  test("이어 쓰기로 판정한 직후 기준 브랜치가 PR 과 충돌하는 줄을 바꾸면 다시 판정하고 보류한다", async (t) => {
    const w = world(t, WITHOUT_BASE)
    w.beforeRemoteBase = () => {
      assert.ok(verificationFile(w.repo, "feat").beside(".lock").read(existsSync), "검증 기록을 잠근 뒤 기준 브랜치를 마지막으로 대조한다")
      w.showConflict()
    }
    const r = await w.run({}, "1")
    assert.match(r.stdout, /머지 직전에 base\(main\) 가 움직였다/, both(r))
    assert.match(r.stdout, /충돌하는 파일이 있다: a\.ts/, both(r))
    assert.deepEqual([w.merged(), w.head(), w.merges()], [false, w.names.verified, []])
  })

  test("기준 브랜치를 합치지 않는 설정을 켜도 다시 검증할 라벨이나 라벨 조회 실패는 머지를 막는다", async (t) => {
    for (const [labels, expected] of [
      [[{ name: "Security" }], /다시 검증하도록 정한 라벨/],
      [null, /라벨을 읽지 못했다/],
    ] as const) {
      const w = world(t, WITHOUT_BASE)
      const r = await w.run({ labels }, "1")
      assert.match(r.stdout, expected, both(r))
      assert.deepEqual([w.merged(), w.head()], [false, w.names.verified])
    }
  })

  test("현재 PR HEAD 의 CI 가 실패하거나 진행 중이면 기준 브랜치를 합치지도 머지하지도 않는다", async (t) => {
    for (const rollup of [[check("backend", "FAILURE")], [{ name: "backend", status: "IN_PROGRESS" }]]) {
      const w = world(t, WITHOUT_BASE)
      const r = await w.run({ statusCheckRollup: rollup }, "--check-timeout", "0", "1")
      assert.equal(r.code, 1, both(r))
      assert.deepEqual([w.merged(), w.head()], [false, w.names.verified])
      assert.match(r.stdout, /^STOP 1 .*체크/m, both(r))
      assert.doesNotMatch(r.stdout, /VERIFICATION-CARRIED/)
    }
  })

  test("겹친 PR 은 최신화 옵션이 없어도 기준 브랜치를 합치고, 합친 HEAD 의 CI 를 기다린 뒤 이유를 남기고 머지한다", async (t) => {
    const w = world(t)
    const r = await w.run({}, "1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual([w.merged(), w.head()], [true, w.names.merged], both(r))
    assert.match(r.stdout, /합친 커밋의 CI 가 통과하면 앞 독립 검증을 이어 쓴다/)
    assert.ok(r.stdout.includes(`VERIFICATION-CARRIED 1 ${WHY}`), both(r))
    assert.deepEqual(
      w.merges().map(({ step, head, carried }) => [step, head, carried]),
      [
        ["attempt", w.names.merged, WHY],
        ["done", w.names.merged, WHY],
      ],
    )
  })

  test("설정하지 않은 저장소는 지금처럼 합치지 않고 다시 검증으로 보류한다", async (t) => {
    const w = world(t, {})
    const r = await w.run({}, "1")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^GATE-HOLD 다시 독립 검증해야 한다\. 기준 브랜치 main 가 PR 이 고친 파일을 바꿨다: a\.ts\. 같은 커밋을/m)
    assert.deepEqual([w.merged(), w.head(), w.merges()], [false, w.names.verified, []])
  })

  test("합친 HEAD 의 CI 가 실패하면 합치기 전 CI 가 통과했어도 머지하지 않는다", async (t) => {
    const w = world(t)
    const r = await w.run({ after_update: [check("backend", "FAILURE")] }, "1")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STOP 1 .*backend/m, both(r))
    assert.deepEqual([w.merged(), w.head()], [false, w.names.merged])
  })

  test("실패를 허용한 체크라도 합친 HEAD 에서 실패하면 이어 쓰지 않는다", async (t) => {
    const w = world(t)
    const r = await w.run({ after_update: [...GREEN, check("flaky", "FAILURE")] }, "--allow-fail", "flaky", "1")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^GATE-HOLD 다시 독립 검증해야 한다\. .*실패를 허용한 체크가 실패했다\(flaky\)/m, both(r))
    assert.equal(w.merged(), false)
  })

  test("체크가 없어도 되는 저장소도 합친 HEAD 에는 체크가 붙기를 기다리고, 끝내 없으면 머지하지 않는다", async (t) => {
    const waits = world(t, { ...ON, allow_no_checks: true })
    const ok = await waits.run({ after_update_left: 4 }, "1")
    assert.deepEqual([ok.code, waits.merged()], [0, true], both(ok))
    const none = world(t, { ...ON, allow_no_checks: true })
    const r = await none.run({ after_update: [] }, "1")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STOP 1 .*CI 체크가/m, both(r))
    // 이미 켠 설정을 켜라고 하면 다음 할 일을 알 수 없다
    assert.doesNotMatch(r.stdout, /allow_no_checks 를 켠다/, both(r))
    assert.match(r.stdout, /^STOP 1 .*앞 검증을 이어 쓰려면 .*CI 를 돌린 뒤 다시 걸거나 `orch verification request 1 --reason <이유>` 로 다시 검증받는다$/m, both(r))
    assert.equal(none.merged(), false)
  })

  test("체크가 없어도 되는 저장소에서 before-merge 가 기준 브랜치를 합치게 해도, 합친 HEAD 에 체크가 붙기를 기다려 이어 쓴다", async (t) => {
    // 이미 이어 쓰던 PR 과, 합치는 사이 처음 겹친 PR
    for (const already of [true, false]) {
      const w = world(t, { ...ON, allow_no_checks: true })
      if (!already) w.rewindBase()
      let asked = 0
      w.hook("before-merge", () => {
        if (++asked > 1) return { code: 0 }
        if (already) w.moveBase()
        else w.showFirst()
        return { code: 11, stderr: "기준 브랜치를 합친다" }
      })
      const next = already ? w.names.again : w.names.merged
      const r = await w.run({ headRefOid: already ? w.names.merged : w.names.verified, after_update_heads: [next], after_update_left: 4 }, "1")
      assert.deepEqual([r.code, w.merged(), w.head(), asked], [0, true, next, 2], both(r))
      assert.match(r.stdout, /VERIFICATION-CARRIED 1 /)
    }
  })

  test("합치는 사이 처음 겹친 PR 이 GitHub API 한도에 걸려도, 풀린 뒤 합친 HEAD 에 체크가 붙기를 기다려 이어 쓴다", async (t) => {
    const w = world(t, { ...ON, allow_no_checks: true })
    w.rewindBase()
    let asked = 0
    w.hook("before-merge", () => {
      if (++asked > 1) return { code: 0 }
      w.showFirst()
      w.limitOnce()
      return { code: 11, stderr: "기준 브랜치를 합친다" }
    })
    const r = await w.run({ after_update_heads: [w.names.merged], after_update_left: 8 }, "1")
    assert.match(r.stdout, /API-RESUME 1 /, both(r))
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.merged], both(r))
    assert.match(r.stdout, /VERIFICATION-CARRIED 1 /)
  })

  test("다시 검증하도록 정한 라벨은 처음부터 있어도, 합친 뒤에 붙어도 막는다", async (t) => {
    const before = world(t)
    const b = await before.run({ labels: [{ name: "Security" }] }, "1")
    assert.match(b.stdout, /^GATE-HOLD 다시 독립 검증해야 한다\. .*라벨이 있어 앞 통과를 이어 쓰지 못한다: Security/m, both(b))
    assert.deepEqual([before.merged(), before.head()], [false, before.names.verified])
    const late = world(t)
    late.commands.라벨 = () => late.change({ labels: [{ name: "security" }] })
    const l = await late.run({}, "1:라벨")
    assert.match(l.stdout, /^GATE-HOLD 다시 독립 검증해야 한다/m, both(l))
    assert.deepEqual([late.merged(), late.merges()], [false, []])
  })

  test("--up-to-date-when overlap 이 최신화하지 않아도 되는 겹침으로 보아도, 앞 검증을 이어 쓰려면 기준 브랜치를 합친다", async (t) => {
    const w = world(t)
    const r = await w.run({}, "--required", "backend", "--require-up-to-date", "--up-to-date-when", "overlap", "--docs-glob", "*.ts", "1")
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.merged], both(r))
  })

  test("체크를 기다리는 사이 다시 검증하도록 정한 라벨이 붙으면, 이어 쓰지 못할 PR 의 브랜치에 기준 브랜치를 합치지 않는다", async (t) => {
    const w = world(t)
    w.transition = { after: 2, pr: { labels: [{ name: "security" }] } }
    const r = await w.run({}, "1")
    assert.match(r.stdout, /^GATE-HOLD 다시 독립 검증해야 한다\. .*라벨이 있어 앞 통과를 이어 쓰지 못한다/m, both(r))
    assert.deepEqual([w.merged(), w.head()], [false, w.names.verified])
  })

  test("체크가 없어도 되는 저장소에서 검사 중 다른 곳이 처음 겹친 기준 브랜치를 합쳐도, 합친 HEAD 에 체크가 붙기를 기다려 이어 쓴다", async (t) => {
    const w = world(t, { ...ON, allow_no_checks: true })
    w.rewindBase()
    let asked = 0
    w.hook("before-merge", () => {
      if (++asked > 1) return { code: 0 }
      w.showFirst()
      w.change({ headRefOid: w.names.merged, statusCheckRollup: [], appear: { left: 8, checks: GREEN } })
      return { code: 0 }
    })
    const r = await w.run({}, "1")
    assert.deepEqual([r.code, w.merged(), w.head(), asked], [0, true, w.names.merged, 2], both(r))
    assert.match(r.stdout, /VERIFICATION-CARRIED 1 /)
  })

  test("체크가 없어도 되는 저장소에서 한도를 기다리는 사이 다른 곳이 처음 겹친 기준 브랜치를 합쳐도, 합친 HEAD 에 체크가 붙기를 기다려 이어 쓴다", async (t) => {
    const w = world(t, { ...ON, allow_no_checks: true })
    w.rewindBase()
    let asked = 0
    w.hook("before-merge", () => {
      if (++asked > 1) return { code: 0 }
      w.showFirst()
      w.limitOnce("checks.rollup", { headRefOid: w.names.merged, statusCheckRollup: [], appear: { left: 8, checks: GREEN } })
      return { code: 0 }
    })
    const r = await w.run({}, "1")
    assert.match(r.stdout, /API-RESUME 1 /, both(r))
    assert.deepEqual([r.code, w.merged(), w.head(), asked], [0, true, w.names.merged, 2], both(r))
    assert.match(r.stdout, /VERIFICATION-CARRIED 1 /)
  })

  test("체크가 없어도 되는 저장소에서 한도를 기다리는 사이 다른 곳이 겹치지 않는 기준 브랜치를 합쳤으면, 없는 체크를 기다리지 않고 머지한다", async (t) => {
    const w = world(t, { ...ON, allow_no_checks: true })
    w.rewindBase()
    let asked = 0
    w.hook("before-merge", () => {
      if (++asked > 1) return { code: 0 }
      w.showBeside()
      w.limitOnce("checks.rollup", { headRefOid: w.names.beside, statusCheckRollup: [] })
      return { code: 0 }
    })
    const r = await w.run({ statusCheckRollup: [] }, "1")
    assert.match(r.stdout, /API-RESUME 1 /, both(r))
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.beside], both(r))
    assert.doesNotMatch(r.stdout, /VERIFICATION-CARRIED/)
  })

  test("머지 전 명령을 도는 사이나 머지 직전에 기준 브랜치가 같은 파일을 또 바꾸면, 다시 합치고 CI 를 본 뒤 머지한다", async (t) => {
    for (const when of ["명령", "직전"]) {
      const w = world(t)
      let ran = 0
      w.commands.명령 = () => {
        ran += 1
        if (when === "명령" && ran === 1) w.moveBase()
      }
      if (when === "직전") w.beforeMerge = w.moveBase
      const r = await w.run({}, "1:명령")
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /판정한 뒤 기준 브랜치가 PR 과 같은 파일을 바꿨다\. 기준 브랜치를 합치고 다시 판정한다/)
      assert.deepEqual([w.merged(), w.head(), ran], [true, w.names.again, 2], both(r))
      assert.deepEqual([...new Set(w.merges().map((event) => event.head))], [w.names.again])
    }
  })

  test("최신화 옵션을 켠 저장소도 겹친 PR 을 한 번만 합치고 머지한다", async (t) => {
    const w = world(t)
    const r = await w.run({}, "--require-up-to-date", "--up-to-date-when", "overlap", "--required", "backend", "1")
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.merged], both(r))
  })

  test("앞 PR 이 CI 를 기다리는 동안에는 겹친 PR 을 앞질러 합치지 않고, 제 차례에 합쳐 머지한다", async (t) => {
    const w = world(t)
    const r = await w.run({}, "--required", "backend", "--require-up-to-date", "--up-to-date-when", "overlap", "2", "1")
    assert.match(r.stdout, /1 앞지르지 않는다: 앞 독립 검증을 이어 쓰려면 base 최신화가 필요하다/, both(r))
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.merged], both(r))
    assert.ok(r.stdout.indexOf("2 MERGED") < r.stdout.indexOf("1 MERGED"), both(r))
  })

  test("도는 큐에 넘긴 PR 도 같은 판정을 받는다. 합치기 전이면 돌려주고, 합친 HEAD 의 CI 가 통과했으면 이어 써서 머지한다", async (t) => {
    const args = ["--required", "backend", "--sweep-arg", "--run", "--sweep-arg", "run_t", "2"]
    const before = world(t)
    const declined = before.offer(before.names.verified)
    const b = await before.run({}, ...args)
    assert.equal(declined()?.status, "declined", both(b))
    assert.match(declined()?.reason ?? "", /앞 독립 검증을 이어 쓰려면 base 최신화가 필요하다/)
    assert.deepEqual([before.merged(), before.head()], [false, before.names.verified])
    const after = world(t)
    const answer = after.offer(after.names.merged)
    const a = await after.run({ headRefOid: after.names.merged }, ...args)
    assert.deepEqual([answer()?.status, after.merged()], ["merged", true], both(a))
    assert.ok(a.stdout.includes(`VERIFICATION-CARRIED 1 ${WHY}`), both(a))
    const labeled = world(t)
    const held = labeled.offer(labeled.names.merged)
    const l = await labeled.run({ headRefOid: labeled.names.merged, labels: [{ name: "security" }] }, ...args)
    assert.notEqual(held()?.status, "merged", both(l))
    assert.equal(labeled.merged(), false)
  })

  test("기준 브랜치가 판정할 때마다 같은 파일을 바꾸면 한도까지 다시 판정한 뒤 보류한다", async (t) => {
    const w = world(t)
    // update-branch 가 겹친 변경을 담지 못한 HEAD 를 계속 만드는 경우다
    const r = await w.run({ after_update_heads: Array.from({ length: 12 }, (_, i) => w.stuck(i)) }, "1")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STOP 1 /m, both(r))
    assert.equal(w.merged(), false)
  })
})

test("넘겨받은 PR 에 읽지 않은 커밋이 올라와 받지 않으면, 상주 루프가 다시 걸지 않게 그 HEAD 를 적는다", async (t) => {
  const w = world(t)
  const head = w.stuck(1)
  const reply = w.offer(w.names.verified)
  const r = await w.run(
    { headRefOid: head, statusCheckRollup: [{ ...check("backend", "SUCCESS"), completedAt: new Date(Date.now() - 5 * 60_000).toISOString() }] },
    "--sweep-arg",
    "--run",
    "--sweep-arg",
    "run_t",
    "--missing-timeout",
    "0",
    "--required",
    "backend",
    "2",
  )
  assert.equal(reply()?.status, "declined", both(r))
  assert.equal(w.merged(), false)
  const hold = readUnreadHolds(w.repo)["1"]
  assert.deepEqual([hold?.checked, hold?.head], [w.names.verified, head], both(r))
})

describe("위험한 PR 에만 최신화를 요구하는 큐(--up-to-date-when risky)", () => {
  const RISKY = ["--required", "backend", "--require-up-to-date", "--up-to-date-when", "risky"]
  const SECURITY = [{ name: "Security" }]
  const withBot = { verification_carry_over: { ...WITHOUT_BASE.verification_carry_over, bot_overlap: { paths: ["a.ts"], bots: ["release-bot"] } } }

  // PR 1 은 독립 검증을 요청하지 않았다
  function unverified(t: TestContext, queue: Json = WITHOUT_BASE) {
    const w = world(t, queue)
    putRecord(join(w.repo, ".orch"), "feat", [])
    w.behindAfterUpdate = 0
    return w
  }

  // 기준 브랜치의 겹친 커밋(first)을 넣은 PR 을 이미 확인해 적어 두었다
  function landed(w: ReturnType<typeof world>, opener: string): void {
    const sha = w.names.first
    mkdirSync(join(w.repo, ".orch", "state"), { recursive: true })
    const entry = { pr: 9, head: sha, opener, commits: [{ sha, author: opener, committer: opener }] }
    writeFileSync(join(w.repo, ".orch", "state", "landed-commits.json"), JSON.stringify({ [`git.example.com/owner/repo main ${sha}`]: entry }))
  }

  test("위험하지 않은 PR 은 뒤처졌어도 기준 브랜치를 합치지 않고 머지한다. 같은 PR 도 always 면 합친다", async (t) => {
    const w = unverified(t)
    const r = await w.run({}, ...RISKY, "1")
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.verified], both(r))
    const always = unverified(t)
    const a = await always.run({}, ...RISKY.slice(0, -1), "always", "1")
    assert.deepEqual([a.code, always.merged(), always.head()], [0, true, always.names.merged], both(a))
  })

  test("문서 glob 을 함께 써도 핸들러나 문서 갱신 설정 없이 돈다. always 는 전처럼 옵션 오류로 거절한다", async (t) => {
    const w = unverified(t)
    const r = await w.run({}, ...RISKY, "--docs-glob", "docs/**", "1")
    assert.deepEqual([r.code, w.merged()], [0, true], both(r))
    const always = unverified(t)
    const a = await always.run({}, ...RISKY.slice(0, -1), "always", "--docs-glob", "docs/**", "1")
    assert.deepEqual([a.code, always.merged()], [2, false], both(a))
  })

  test("독립 검증을 요청하지 않은 위험한 PR 은 봇만 바꾼 겹침이어도 기준 브랜치를 합친 뒤 머지한다. 라벨을 읽지 못한 PR 도 같다", async (t) => {
    const byPath = { verification_carry_over: { ...withBot.verification_carry_over, reverify_paths: ["a.ts"] } }
    for (const [queue, labels, why] of [
      [withBot, SECURITY, /위험한 라벨이 있다: Security/],
      [withBot, null, /PR 라벨을 읽지 못했다/],
      [byPath, [], /위험한 경로를 바꿨다: a\.ts/],
    ] as const) {
      const w = unverified(t, queue)
      landed(w, "app/release-bot")
      const r = await w.run({ labels }, ...RISKY, "1")
      assert.match(r.stdout, why, both(r))
      assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.merged], both(r))
    }
  })

  test("검증을 통과한 위험한 PR 은 봇만 바꾼 겹침이면 합치지 않고 앞 통과를 이어 써 머지한다", async (t) => {
    const w = world(t, withBot)
    landed(w, "app/release-bot")
    const r = await w.run({ labels: SECURITY }, ...RISKY, "1")
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.verified], both(r))
    assert.match(r.stdout, /VERIFICATION-CARRIED 1 .*정한 봇만 바꿨다/)
  })

  // 기준 브랜치(first)는 끝 줄 대신 앞머리의 버전을 바꾼다
  const skill = (first: string, middle: string, last: string) => `---\nname: x\nmetadata:\n  version: "${last === "9" ? "0.1.0" : "0.2.0"}"\n---\n\n${plain(first, middle, "9")}`

  test("버전 번호만 바뀐 겹침은 봇이 바꿨으면 합치지 않고 머지하고, 봇이 아니면 다시 검증하지 않되 기준 브랜치를 합치고 CI 를 기다려 머지한다", async (t) => {
    const queue = { verification_carry_over: { ...withBot.verification_carry_over, bot_overlap: { paths: ["SKILL.md"], bots: ["release-bot"] } } }
    for (const [opener, head, why] of [
      ["app/release-bot", "verified", /VERIFICATION-CARRIED 1 .*정한 봇만 바꿨다/],
      ["worker", "merged", /VERIFICATION-CARRIED 1 .*버전 번호만 바꿨다\(SKILL\.md\)/],
    ] as const) {
      const w = world(t, queue, (...lines) => ({ "SKILL.md": skill(...lines) }))
      w.behindAfterUpdate = 0
      landed(w, opener)
      const r = await w.run({ labels: SECURITY }, ...RISKY, "1")
      assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names[head]], both(r))
      assert.match(r.stdout, why, both(r))
    }
  })

  test("봇이 바꿨다고 확인한 파일과 확인하지 못한 버전 번호가 함께 겹치면 이어 쓰되 기준 브랜치를 합친 뒤 머지한다", async (t) => {
    const w = world(t, withBot, (...lines) => ({ "a.ts": plain(...lines), "SKILL.md": skill(...lines) }))
    w.behindAfterUpdate = 0
    landed(w, "app/release-bot")
    const r = await w.run({ labels: SECURITY }, ...RISKY, "1")
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.merged], both(r))
    assert.match(r.stdout, /VERIFICATION-CARRIED 1 .*정한 봇만 바꿨다\. 버전 번호만 바뀐 파일은 겹친 것으로 세지 않았다\(SKILL\.md\)/)
  })

  test("검증을 통과했어도 사람이 바꾼 겹침이면 위험한 PR 을 머지하지 않는다", async (t) => {
    const w = world(t, withBot)
    landed(w, "worker")
    const r = await w.run({ labels: SECURITY }, ...RISKY, "1")
    assert.match(r.stdout, /다시 독립 검증해야 한다/, both(r))
    assert.equal(w.merged(), false)
  })

  test("최신화하지 않아도 된다고 정한 뒤 위험한 라벨이 붙으면, 머지 직전에 알아채고 기준 브랜치를 합친다", async (t) => {
    const w = unverified(t)
    w.commands.라벨 = () => w.change({ labels: SECURITY })
    const r = await w.run({}, ...RISKY, "1:라벨")
    assert.match(r.stdout, /판정한 뒤 최신화가 필요한 PR 이 되었다/, both(r))
    assert.deepEqual([r.code, w.merged(), w.head()], [0, true, w.names.merged], both(r))
  })
})
