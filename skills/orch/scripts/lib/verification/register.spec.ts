// 등록과 담당자 교체가 저장된 기록에 남는 것을 본다. 상태마다 붙는 사건은 core/verification.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { emptyMemoryState, MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { assign, cancel, choice, merge, pass, putRecord, recordEvents, recordFile, request, stopped } from "../../../tests/fixtures/verification-events.ts"
import { verifySpec } from "../../../tests/fixtures/verification-specs.ts"
import { verificationState } from "../../core/verification.ts"
import { parseVerification, renderVerification } from "../../core/verifications.schema.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import type { PrFacts } from "../github/port.ts"
import { withGitHub } from "../github/port.ts"
import { withRun } from "../proc.ts"
import { assignRegistered, moveAssignee, registerFrom, registerSpec, registerSpecChoice, verifyTarget } from "./register.ts"

const BRANCH = "feat/x"
const B = { dispatch: "ctx_b", terminal: "term_b" }

function world(t: TestContext, prs: Record<string, PrFacts> = {}) {
  const repo = tempDir("verification-register-", t)
  const orch = join(repo, ".orch")
  mkdirSync(orch)
  const github = new MemoryGitHub(emptyMemoryState())
  for (const [number, over] of Object.entries(prs)) github.state.prs[number] = { headRefName: BRANCH, state: "OPEN", closedAt: null, isCrossRepository: false, ...over }
  return {
    repo,
    orch,
    github,
    put: (...events: VerificationEvent[]) => putRecord(orch, BRANCH, events),
    events: () => recordEvents(orch, BRANCH),
    state: (pr: number | null) => verificationState(recordEvents(orch, BRANCH), pr),
    run: <T>(action: () => T): T =>
      withGitHub(github, () =>
        withRun(
          () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
          () => action(),
        ),
      ),
  }
}

describe("등록", () => {
  test("PR 번호를 알면 그 PR 에, 브랜치만 알면 PR 없이 적는다", (t) => {
    const w = world(t)
    w.run(() => registerFrom(w.repo, { branch: BRANCH, pr: null }, { source: "spec", key: "/a.md", reason: "위험하다" }))
    assert.equal(w.state(null).status, "waiting")
    const other = world(t)
    other.run(() => registerFrom(other.repo, { branch: BRANCH, pr: 7 }, { source: "verify-spec", key: "K", reason: "띄웠다", assignee: B }))
    assert.deepEqual(other.state(7).assignee, { kind: "worker", ...B })
  })

  test("기록이 깨졌으면 던지고 파일을 고치지 않는다", (t) => {
    const w = world(t)
    writeFileSync(w.put(), "{")
    assert.throws(() => w.run(() => registerFrom(w.repo, { branch: BRANCH, pr: 7 }, { source: "spec", key: "/a.md", reason: "위험하다" })), /깨졌다/)
  })

  test("이미 머지된 PR 이면 등록하지 않고 오류도 내지 않는다", (t) => {
    const w = world(t)
    w.put(merge(7, "done"))
    w.run(() => registerFrom(w.repo, { branch: BRANCH, pr: 7 }, { source: "spec", key: "/a.md", reason: "위험하다" }))
    assert.equal(w.events().length, 1)
  })

  test("이미 등록한 검증 지시서는 GitHub 를 읽지 못해도 성공한다", (t) => {
    const w = world(t)
    const input = { source: "verify-spec" as const, key: "K", reason: "띄웠다" }
    w.run(() => registerFrom(w.repo, { branch: BRANCH, pr: null }, input))
    const before = w.events()
    w.github.failNext("pulls.list", { kind: "timeout" })
    w.run(() => registerFrom(w.repo, { branch: BRANCH, pr: null }, input))
    assert.deepEqual(w.events(), before)
  })

  test("같은 등록을 되풀이해도 기록이 그대로다", (t) => {
    const w = world(t)
    const again = () => w.run(() => registerFrom(w.repo, { branch: BRANCH, pr: 7 }, { source: "verify-spec", key: "K", reason: "띄웠다" }))
    again()
    const before = w.events()
    again()
    assert.deepEqual(w.events(), before)
  })
})

describe("검증 지시서의 대상", () => {
  const spec = (line: string) => verifySpec(line)

  test("PR 이 적혀 있으면 그 PR 의 브랜치를, target 만 있으면 그 브랜치를 낸다", (t) => {
    const w = world(t, { "7": {} })
    assert.deepEqual(
      w.run(() => verifyTarget(w.repo, spec("pr: 7"))),
      { branch: BRANCH, pr: 7 },
    )
    assert.deepEqual(
      w.run(() => verifyTarget(w.repo, spec("target: feat/y"))),
      { branch: "feat/y", pr: null },
    )
  })

  test("닫혔거나 머지된 PR 은 막을 머지가 없어 대상이 없다", (t) => {
    const w = world(t, { "7": { state: "MERGED" }, "8": { state: "CLOSED" } })
    for (const pr of [7, 8]) {
      assert.equal(
        w.run(() => verifyTarget(w.repo, spec(`pr: ${pr}`))),
        null,
      )
    }
  })

  test("대상 줄이 없는 옛 검증 지시서는 대상이 없고, PR 을 읽지 못하면 던진다", (t) => {
    const w = world(t)
    assert.equal(
      w.run(() => verifyTarget(w.repo, "# 검증\n\nworker 역할: 검증\n")),
      null,
    )
    assert.throws(() => w.run(() => verifyTarget(w.repo, spec("pr: 7"))), /PR 7 의 브랜치/)
  })
})

describe("담당자", () => {
  test("등록 번호로 연 검증에만 담당자를 적는다", (t) => {
    const w = world(t)
    w.run(() => registerFrom(w.repo, { branch: BRANCH, pr: 7 }, { source: "verify-spec", key: "K", reason: "띄웠다" }))
    w.run(() => assignRegistered(w.repo, BRANCH, "다른 번호", B))
    assert.equal(w.state(7).status, "waiting")
    w.run(() => assignRegistered(w.repo, BRANCH, "K", B))
    assert.equal(w.state(7).assignee?.kind === "worker" && w.state(7).assignee.dispatch, "ctx_b")
  })

  test("옛 dispatch 가 맡은 검증만 새 dispatch 로 바뀐다", (t) => {
    const w = world(t)
    w.put(request(1), assign(1), request(2, "r2"), assign(2, "r2", "ctx_other"))
    w.run(() => moveAssignee(w.repo, "ctx_a", B))
    const dispatches = [1, 2].map((pr) => {
      const { assignee } = w.state(pr)
      return assignee?.kind === "worker" ? assignee.dispatch : null
    })
    assert.deepEqual(dispatches, ["ctx_b", "ctx_other"])
  })

  test("맡은 검증이 없거나 통과했거나 PR 이 머지됐으면 기록을 쓰지 않는다", (t) => {
    for (const events of [[request(1)], [request(1), assign(1), pass(1, "a".repeat(40))], [request(1), assign(1), stopped(1), merge(1, "done")]]) {
      const w = world(t)
      w.put(...events)
      w.run(() => moveAssignee(w.repo, "ctx_a", B))
      assert.equal(w.events().length, events.length)
      assert.equal(readdirSync(join(w.orch, "state", "verifications")).length, 1)
    }
  })

  test("깨진 다른 기록이 있어도 담당자를 바꾸고, 읽지 못한 것은 오류로 알린다", (t) => {
    const w = world(t)
    w.put(request(1), assign(1))
    writeFileSync(recordFile(w.orch, "feat/broken"), "{")
    assert.throws(() => w.run(() => moveAssignee(w.repo, "ctx_a", B)), /깨졌다/)
    const { assignee } = w.state(1)
    assert.equal(assignee?.kind === "worker" && assignee.dispatch, "ctx_b")
  })
})

describe("PR 을 열기 전 검증의 대상 커밋", () => {
  // 원격 feat/x 에 올린 커밋(pushed)과 로컬에만 있는 커밋(local)을 가진 저장소
  function remoteWorld(t: TestContext) {
    const w = world(t)
    const memory = new MemoryGit()
    const origin = join(tempDir("verification-origin-", t), "origin.git")
    const git = (...args: string[]): string => {
      const done = memory.run(args, { cwd: w.repo })
      assert.equal(done.code, 0, `${args.join(" ")}: ${done.stderr}`)
      return done.stdout.trim()
    }
    git("init", "-q", "-b", "main", w.repo)
    git("init", "-q", "--bare", "-b", "main", origin)
    git("remote", "add", "origin", origin)
    git("commit", "-q", "--allow-empty", "-m", "올린 커밋")
    git("push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`)
    const pushed = git("rev-parse", "HEAD")
    git("commit", "-q", "--allow-empty", "-m", "로컬 커밋")
    const local = git("rev-parse", "HEAD")
    // override 는 git 한 번의 답을 바꾸고, calls 는 부른 인자와 환경 변수를 남긴다
    const calls: { args: string[]; env: Record<string, string | undefined> }[] = []
    const register = (line: string, override: (args: string[]) => { code: number; stdout?: string; stderr?: string } | null = () => null) =>
      withGitHub(w.github, () =>
        withRun(
          (argv, opts) => {
            const args = argv.slice(1).filter((arg) => arg !== "--exit-code")
            calls.push({ args, env: opts.env ?? {} })
            const forced = override(args)
            if (forced) return { stdout: "", stderr: "", timedOut: false, ...forced }
            const done = memory.run(args, opts)
            // 메모리 git 의 ls-remote 는 --exit-code 를 모른다
            return argv.includes("--exit-code") && done.code === 0 && !done.stdout ? { ...done, code: 2 } : done
          },
          () => registerSpec(w.repo, "spec-verify.md", verifySpec(line), "K"),
        ),
      )
    const written = () => readdirSync(w.orch, { recursive: true }).filter((name) => String(name).includes("verifications"))
    return { ...w, git, pushed, local, register, written, calls }
  }

  test("원격 브랜치에 올린 커밋이나 브랜치 끝을 대상으로 하면 등록한다", (t) => {
    for (const pick of [(sha: string) => `${BRANCH} ${sha}`, (sha: string) => `${BRANCH} ${sha.slice(0, 10)}`, () => BRANCH]) {
      const w = remoteWorld(t)
      w.register(`target: ${pick(w.pushed)}`)
      assert.equal(w.state(null).status, "waiting")
    }
  })

  test("브랜치 끝보다 앞서 올린 커밋도 등록한다", (t) => {
    const w = remoteWorld(t)
    w.git("push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`)
    w.register(`target: ${BRANCH} ${w.pushed}`)
    assert.equal(w.state(null).status, "waiting")
  })

  test("push 하지 않은 커밋이면 등록하지 않고 먼저 push 하라고 알린다", (t) => {
    const w = remoteWorld(t)
    assert.throws(() => w.register(`target: ${BRANCH} ${w.local}`), new RegExp(`검증 대상 커밋 ${w.local} 이 ${BRANCH} 에 없다.*먼저 push`))
    assert.deepEqual(w.written(), [])
  })

  test("원격에 없는 브랜치면 등록하지 않고 먼저 push 하라고 알린다", (t) => {
    const w = remoteWorld(t)
    assert.throws(() => w.register("target: feat/none"), /원격에 검증 대상 브랜치가 없다\(origin\/feat\/none\).*먼저 push/)
    assert.deepEqual(w.written(), [])
  })

  test("원격을 읽지 못하면 커밋이 없다는 말 대신 확인하지 못했다고 알리고 등록하지 않는다", (t) => {
    const w = remoteWorld(t)
    w.git("remote", "set-url", "origin", join(w.repo, "gone.git"))
    assert.throws(
      () => w.register(`target: ${BRANCH} ${w.pushed}`),
      (error: Error) => /원격을 읽지 못해 검증 대상 커밋을 확인하지 못했다/.test(error.message) && !/push/.test(error.message),
    )
    assert.deepEqual(w.written(), [])
  })

  // 원격을 읽는 git 호출에 넣은 GIT_SSH_COMMAND. 호출 환경의 GIT_SSH 값은 테스트가 정한다
  function sshOfRemoteCalls(t: TestContext, setup: (w: ReturnType<typeof remoteWorld>) => void, gitSsh?: string) {
    const saved = { GIT_SSH: process.env.GIT_SSH, GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND }
    delete process.env.GIT_SSH_COMMAND
    delete process.env.GIT_SSH
    if (gitSsh) process.env.GIT_SSH = gitSsh
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })
    const w = remoteWorld(t)
    setup(w)
    // 브랜치 끝이 아닌 커밋이라야 fetch 까지 간다
    w.git("push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`)
    w.register(`target: ${BRANCH} ${w.pushed}`)
    const remote = w.calls.filter(({ args }) => args.includes("ls-remote") || args.includes("fetch"))
    assert.equal(remote.length, 2, JSON.stringify(w.calls))
    return remote.map(({ env }) => env.GIT_SSH_COMMAND)
  }

  test("저장소의 core.sshCommand 가 있으면 GIT_SSH_COMMAND 로 덮지 않는다", (t) => {
    // 덮으면 전용 키를 쓰는 저장소는 원격을 읽지 못해 검증을 등록하지 못한다
    assert.deepEqual(
      sshOfRemoteCalls(t, (w) => w.git("config", "core.sshCommand", "ssh -i key")),
      [undefined, undefined],
    )
  })

  test("GIT_SSH 가 있으면 GIT_SSH_COMMAND 를 넣지 않는다", (t) => {
    assert.deepEqual(
      sshOfRemoteCalls(t, () => {}, "/usr/local/bin/my-ssh"),
      [undefined, undefined],
    )
  })

  test("SSH 설정이 없으면 비밀번호를 묻지 않는 ssh 를 넣는다", (t) => {
    assert.deepEqual(
      sshOfRemoteCalls(t, () => {}),
      ["ssh -o BatchMode=yes", "ssh -o BatchMode=yes"],
    )
  })

  test("같은 브랜치를 두 번 확인해도 임시 ref 이름이 달라 서로 지우지 않는다", (t) => {
    const w = remoteWorld(t)
    assert.throws(() => w.register(`target: ${BRANCH} ${w.local}`))
    assert.throws(() => w.register(`target: ${BRANCH} ${w.local}`))
    const refs = w.calls.filter(({ args }) => args.includes("update-ref")).map(({ args }) => args.at(-1))
    assert.equal(new Set(refs).size, 2, JSON.stringify(refs))
  })

  test("로컬 merge-base 가 실패하면 원격을 읽지 못했다고 하지 않고 로컬 확인 실패로 알린다", (t) => {
    const w = remoteWorld(t)
    assert.throws(
      () => w.register(`target: ${BRANCH} ${w.local}`, (args) => (args.includes("merge-base") ? { code: 128, stderr: "fatal: bad object" } : null)),
      (error: Error) => /로컬 git 으로 검증 대상 커밋을 확인하지 못했다.*bad object/.test(error.message) && !/원격을 읽지 못해/.test(error.message),
    )
    assert.deepEqual(w.written(), [])
  })

  test("얕은 clone 에서 이력에 없어 보이면 push 하라고 하지 않고 --unshallow 를 안내한다", (t) => {
    // 얕은 clone 은 이력이 잘려 있어 이미 push 한 커밋도 브랜치 이력에 없어 보인다
    const w = remoteWorld(t)
    const shallow = (args: string[]) => (args.includes("--is-shallow-repository") ? { code: 0, stdout: "true\n" } : args.includes("merge-base") ? { code: 1 } : null)
    assert.throws(
      () => w.register(`target: ${BRANCH} ${w.local}`, shallow),
      (error: Error) => /얕은 clone.*확인하지 못했다.*git fetch --unshallow/.test(error.message) && !/push/.test(error.message),
    )
    assert.deepEqual(w.written(), [])
  })

  test("fetch 가 실패해도 임시 ref 를 지우고, 서브모듈은 받지 않는다", (t) => {
    // fetch 는 ref 를 쓴 뒤에도 실패할 수 있다. 이름이 매번 달라 지우지 않으면 쌓인다
    const w = remoteWorld(t)
    assert.throws(() => w.register(`target: ${BRANCH} ${w.local}`, (args) => (args.includes("fetch") ? { code: 1, stderr: "submodule 원격을 읽지 못했다" } : null)), /원격을 읽지 못해/)
    const fetch = w.calls.find(({ args }) => args.includes("fetch"))!.args
    assert.ok(fetch.includes("fetch.recurseSubmodules=false"), fetch.join(" "))
    const ref = fetch.at(-1)!.split(":")[1]
    assert.ok(
      w.calls.some(({ args }) => args.includes("update-ref") && args.includes("-d") && args.at(-1) === ref),
      JSON.stringify(w.calls.map(({ args }) => args.slice(2))),
    )
  })

  test("얕은 clone 이어도 merge-base 가 실패한 것은 로컬 확인 실패로 알린다", (t) => {
    const w = remoteWorld(t)
    const broken = (args: string[]) => (args.includes("--is-shallow-repository") ? { code: 0, stdout: "true\n" } : args.includes("merge-base") ? { code: 128, stderr: "fatal: bad object" } : null)
    assert.throws(() => w.register(`target: ${BRANCH} ${w.local}`, broken), /로컬 git 으로 검증 대상 커밋을 확인하지 못했다.*bad object/)
  })
})

describe("클라우드 지시서가 미리 고른 독립 검증 여부", () => {
  const choose = (w: ReturnType<typeof world>, choice: "needed" | "not-needed" = "not-needed") =>
    w.run(() => registerSpecChoice(w.repo, { branch: BRANCH, pr: 7 }, { id: "job", spec: "/a.md", choice, reason: "문서만 고친다" }))

  test("필요 없음은 비어 있는 기록에 한 번만 적고, 그 사이 들어온 선택이나 검증은 덮지 않는다", (t) => {
    const empty = world(t)
    assert.deepEqual([choose(empty), choose(empty), empty.events().length], [true, false, 1])
    for (const event of [choice(7, "needed"), request(7)]) {
      const w = world(t)
      w.put(event)
      assert.deepEqual([choose(w), w.events()], [false, [event]])
    }
  })

  test("필요는 취소하지 않은 검증이 있을 때만 한 번 적고, 앞 선택은 덮지 않는다", (t) => {
    for (const [events, added] of [
      [[request(7)], true],
      [[request(7), pass(7, "a".repeat(40))], true],
      [[], false],
      [[request(7), cancel(7)], false],
      [[request(7), choice(7, "not-needed")], false],
      [[request(null)], false],
      [[request(7), request(null, "r2")], false],
    ] as [VerificationEvent[], boolean][]) {
      const w = world(t)
      if (events.length > 0) w.put(...events)
      const before = w.events().length
      assert.deepEqual([choose(w, "needed"), choose(w, "needed"), w.events().length - before], [added, false, added ? 1 : 0], JSON.stringify(events.map((event) => event.type)))
    }
  })

  test("이미 머지된 PR 이면 적지 않고 오류도 내지 않는다", (t) => {
    const w = world(t)
    w.put(merge(7, "done"))
    assert.deepEqual([choose(w), w.events().length], [false, 1])
  })

  test("지시서 칸이 없는 앞 버전의 선택은 그대로 읽고, 지시서 칸이 틀리면 깨진 기록으로 본다", () => {
    const old = choice(7, "not-needed")
    const read = (event: unknown) => parseVerification(renderVerification(BRANCH, [event as VerificationEvent]), BRANCH)
    assert.deepEqual(read(old), { ok: true, events: [old] })
    for (const spec of ["/a.md", { path: "/a.md" }, { path: "/a.md", reason: "" }]) assert.equal(read({ ...old, spec }).ok, false, JSON.stringify(spec))
  })
})

describe("원격이 없는 저장소의 검증 대상", () => {
  test("origin 이 없으면 push 할 곳이 없어 원격 확인 없이 등록한다", (t) => {
    const w = world(t)
    w.run(() => registerSpec(w.repo, "spec-verify.md", verifySpec(`target: ${BRANCH}`), "K"))
    assert.equal(w.state(null).status, "waiting")
  })
})
