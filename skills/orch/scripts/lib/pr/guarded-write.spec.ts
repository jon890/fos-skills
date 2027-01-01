import { host as replyHost } from "../../../../pr-review/scripts/io.ts"
import { writeFileSync } from "node:fs"
import { withOutside } from "../github/outside.ts"
import { mergeContracts } from "./contract-merge.ts"
import { withRun } from "../proc.ts"
import assert from "node:assert/strict"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { batchWorld, PASSED } from "../../../tests/helpers/batch-world.ts"
import { withProtectedWrites, launchProtectedQueue } from "./guarded-port.ts"
import { github, withGitHub } from "../github/port.ts"
import { firstOwner, type Owner } from "./write-record.ts"
import { guarded, type WriteRuntime } from "./guarded-write.ts"
import { WriteHeld } from "../queue/protection.ts"
import { callMerge } from "../../queue/steps/merge.ts"
import { main as reply } from "../../pr/pr-reply.ts"
import { updateBranch } from "../github/gh.ts"

const repo = { host: "github.com", slug: "owner/repo" }
const page = (nodes: unknown[]) => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } })
const access = { viewerPermission: "WRITE", isFork: false, parent: null }
const viewer = { id: "viewer" }
const label = { name: "orch:review-only" }

function world(t: TestContext) {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  const state = { blocked: new Set<number>(), indirect: false, short: false, permitted: true, observed: 0, attempt: 0 }
  const owners = new Map<string, Owner>()
  const logs: string[] = []
  const rows = () =>
    Object.entries(w.github.state.prs).map(([key, p]) => ({
      ...p,
      number: Number(key),
      baseRefOid: w.remote("main"),
      headRepository: { id: "root", nameWithOwner: repo.slug },
      labels: page(state.blocked.has(Number(key)) ? [label] : []),
    }))
  w.github.state.protection = (_, q) => {
    if (q.kind === "source") return { full_name: repo.slug, node_id: "root", fork: false, private: false, visibility: "public", forks_count: 0 }
    const items = rows()
    const values =
      q.kind === "labels"
        ? Object.fromEntries(items.map((p) => ["p" + p.number, p]))
        : { pullRequests: page(items.filter((p) => (q.kind === "branch" ? p.headRefName === q.name : p.state === "OPEN"))) }
    return { data: { viewer, repository: { ...access, id: "root", nameWithOwner: repo.slug, ...values } } }
  }
  const rest = w.github.repos.rest
  w.github.repos.rest = (host, url, o, all) => {
    const pull = /\/pulls\/(\d+)$/.exec(url)
    if (pull && o.cache === false) {
      const n = Number(pull[1])
      return { ok: true, value: { number: n, state: "open", draft: w.pr(n).isDraft, head: { sha: w.pr(n).headRefOid }, base: { ref: "main", sha: w.remote("main") } } }
    }
    if (url.includes("/compare/") && all) {
      const commits = [{ sha: url.split("...")[1].split("?")[0] }]
      if (state.indirect) commits.push({ sha: String(w.pr(3).headRefOid) })
      return { ok: true, value: [{ base_commit: { sha: w.remote("main") }, total_commits: commits.length + Number(state.short), commits }] }
    }
    return rest(host, url, o, all)
  }
  const runtime: WriteRuntime = {
    cwd: w.repo,
    repo,
    report: (line) => logs.push(line),
    observe: (row) => {
      if (row.url && w.pr(Number(row.url.split("/").at(-1)))?.state === "MERGED") return "completed"
      state.observed++
      return "unknown"
    },
    bind: (req) => {
      if (!state.permitted) return null
      const pr = rows().find((row) => (req.number !== undefined ? row.number === req.number : req.branch ? row.headRefName === req.branch : row.number === (w.opened.at(-1) ?? 1)))
      const branch = String(req.branch ?? pr?.headRefName)
      let owner = owners.get(branch)
      if (!owner) {
        const store = { instance: "one", place: { root: join(w.dir, "journal") }, head: { ...repo, ref: "refs/heads/" + branch } }
        const id = firstOwner(store)
        owner = { ...store, owner: id, current: () => id }
        owners.set(branch, owner)
      }
      const oid = String(pr?.headRefOid ?? req.oid ?? w.remote(branch))
      return { owner, number: pr?.number, oid, base: "main", assignment: branch, id: JSON.stringify([req, oid, state.attempt]), isolated: true, permitted: true, paused: false }
    },
  }
  w.enter = (work) => withProtectedWrites(runtime, work)
  const run = <T>(work: () => T) => withGitHub(w.github, () => withProtectedWrites(runtime, work))
  return { w, state, runtime, logs, run }
}

test("직접 편집과 Draft 전환, 댓글, 훅 갱신과 자동 큐 발송은 매번 같은 커밋의 보호를 다시 본다", (t) => {
  const { w, run, state, runtime } = world(t)
  let launches = 0
  runtime.launch = () => ({ ok: true, pid: ++launches })
  run(() => {
    const o = { cwd: w.repo }
    const oid = String(w.pr(1).headRefOid)
    const edit = () => github().pulls.edit(repo, 1, { body: "변경" }, o)
    state.blocked.add(1)
    for (const send of [
      edit,
      () => github().pulls.setDraft(repo, 1, true, o),
      () => github().pulls.setDraft(repo, 1, false, o),
      () => github().pulls.comment(repo, 1, "요청", o),
      () => updateBranch(repo.slug, { number: 1, isDraft: false }, "merge-turn", { host: repo.host, expectedHead: oid }),
      () => launchProtectedQueue([{ number: 1, head: oid }], [], 1),
    ])
      assert.throws(send, WriteHeld)
    assert.equal(launches, 0)
    assert.equal(w.calls("pulls.updateBranch").length, 0)
    assert.equal(w.calls("pulls.edit").length, 0)
    state.blocked.clear()
    assert.ok(edit().ok)
    assert.equal(w.calls("pulls.edit").length, 1)
    assert.throws(edit, WriteHeld)
  })
})

test("단건 머지는 목록 밖 보호 PR의 마지막 커밋이나 잘린 비교 결과를 만나면 요청하지 않는다", (t) => {
  const { w, state, run } = world(t)
  const merge = () => run(() => callMerge("1", "merge", String(w.pr(1).headRefOid)))
  state.blocked.add(3)
  state.indirect = true
  assert.throws(merge, /pull\/3/)
  state.indirect = false
  state.short = true
  assert.throws(merge, /커밋 목록/)
  assert.equal(w.calls("pulls.merge").length, 0)
  state.short = false
  assert.ok(merge().ok)
})

test("접수 응답이 끊기면 새 요청 번호로 재시도해도 앞 요청의 결과만 읽는다", (t) => {
  const { w, state, run } = world(t)
  let sent = 0
  w.github.pulls.edit = () => {
    sent++
    throw Error("단절")
  }
  const send = () => run(() => github().pulls.edit(repo, 1, { body: "수정" }, { cwd: w.repo }))
  assert.throws(send, WriteHeld)
  state.attempt++
  assert.throws(send, WriteHeld)
  assert.equal(sent, 1)
  assert.equal(state.observed, 1)
})

test("묶음 큐가 목록 밖 보호 PR까지 머지할 때 최종 요청을 보류한다", async (t) => {
  const { w, state, logs } = world(t)
  state.blocked.add(3)
  state.indirect = true
  const r = await w.run("--batch", "1", "2")
  assert.equal(w.opened.length, 1, r.text + logs)
  assert.equal(w.calls("pulls.merge").length, 0, r.text)
  assert.match(logs.join(" "), /pull\/3/)
})

test("묶음 큐에서 보호된 구성원을 빼고 남은 PR을 새로 합쳐 정상 머지한다", async (t) => {
  const { w, state, logs } = world(t)
  state.blocked.add(1)
  const r = await w.run("--batch", "1", "2", "3")
  assert.equal(w.pr(1).state, "OPEN")
  assert.equal(w.pr(2).state, "MERGED", r.text + logs)
  assert.equal(w.pr(3).state, "MERGED")
})

test("임시 PR에 보호를 켜면 재시도와 닫기, CI 취소 및 브랜치 삭제를 보류한다", async (t) => {
  const { w, state, run } = world(t)
  w.checks = () => {
    state.blocked.add(4)
    return PASSED
  }
  const r = await w.run("--batch", "1", "2")
  assert.equal(w.opened.length, 1, r.text)
  const n = w.opened[0]
  assert.equal(n, 4)
  const branch = String(w.pr(n).headRefName)
  const o = { cwd: w.repo }
  run(() => {
    for (const send of [
      () => github().checks.rerunFailed(repo, 12, o),
      () => github().checks.cancelRun(repo, 12, o),
      () => github().pulls.close(repo, n, o),
      () => github().repos.deleteBatchBranch(repo, branch, o),
    ])
      assert.throws(send, WriteHeld)
  })
  assert.equal(w.calls("pulls.merge").length, 0)
  assert.ok(w.batchBranches().includes(branch))
})

test("리뷰 회신 명령은 스레드 조회 뒤 보호가 켜지면 리뷰를 만들지 않는다", (t) => {
  const { runtime, run, state, logs } = world(t)
  let mutations = 0
  runtime.review = (args) => {
    const q = args.find((a) => a.startsWith("query=")) ?? ""
    if (q.includes("mutation")) mutations++
    state.blocked.add(1)
    const node = q.includes("pullRequest {")
      ? { pullRequest: { id: "pr", number: 1, url: "https://github.com/owner/repo/pull/1" }, comments: { nodes: [], pageInfo: { hasPreviousPage: false } } }
      : { reviews: { nodes: [] } }
    return [0, JSON.stringify({ data: { node } }), ""]
  }
  const status = run(() =>
    reply(["--pr", "1", "-"], undefined, {
      readStdin: () => JSON.stringify({ T1: "고쳤습니다." }),
      runBatch: () => {
        throw Error("중개 우회")
      },
      sleep: () => {},
      writeErr: () => {},
    }),
  )
  assert.equal(status, 1)
  assert.equal(mutations, 0)
  assert.match(logs.join(" "), /보호 켜짐/)
})

test("묶음을 다시 시작하면 중단 뒤 보호된 구성원을 빼고 새 임시 PR에서 검사한다", async (t) => {
  const { w, state, logs } = world(t)
  w.killAt((method, args) => method === "checks.rollup" && args[0] === String(w.opened[0]))
  await w.run("--batch", "1", "2", "3")
  const [record] = w.records()
  assert.equal(record.phase, "checking")
  state.blocked.add(1)
  const result = await w.run("--batch-resume", record.id)
  assert.equal(w.opened.length, 2, result.text + logs)
  assert.equal(w.pr(1).state, "OPEN")
  assert.equal(w.pr(2).state, "MERGED", result.text + logs)
  assert.equal(w.pr(w.opened[0]).state, "CLOSED")
})

test("실패한 묶음의 재실행 직전에 구성원을 보호하면 이전 CI를 재실행하지 않고 나머지만 검사한다", async (t) => {
  const { w, state, logs, runtime } = world(t)
  w.checks = (_, i) => (i === 0 ? [{ ...PASSED[0], conclusion: "FAILURE", detailsUrl: "https://github.com/owner/repo/actions/runs/55/job/1" }] : PASSED)
  const bind = runtime.bind
  runtime.bind = (req) => {
    if (req.kind === "rerun") state.blocked.add(1)
    return bind(req)
  }
  const result = await w.run("--batch", "1", "2", "3")
  assert.ok(state.blocked.has(1), result.text + logs)
  assert.equal(w.calls("checks.rerunFailed").length, 0)
  assert.equal(w.pr(1).state, "OPEN")
  assert.equal(w.pr(2).state, "MERGED", result.text + logs)
})

test("묶음 머지 응답이 끊기면 다음 큐도 열린 상태만 보고 분할하거나 다시 보내지 않는다", async (t) => {
  const { w, logs } = world(t)
  let sent = 0
  w.github.pulls.merge = () => {
    sent++
    throw Error("응답 단절")
  }
  const result = await w.run("--batch", "1", "2")
  const [record] = w.records()
  assert.equal(record?.phase, "merging", result.text + logs)
  await w.run("--batch-resume", record.id)
  assert.equal(w.records()[0]?.phase, "merging")
  assert.equal(sent, 1)
  assert.equal(w.opened.length, 1)
})

test("단건 큐는 보호된 PR을 건너뛰고 같은 큐의 다음 PR을 머지한다", async (t) => {
  const { w, state, logs } = world(t)
  for (const n of [1, 2]) w.pr(n).statusCheckRollup = PASSED
  state.blocked.add(1)
  const result = await w.run("--continue-on-hold", "1", "2")
  assert.equal(w.pr(1).state, "OPEN")
  assert.equal(w.pr(2).state, "MERGED", result.text + logs)
  assert.equal(w.calls("pulls.merge").length, 1)
})

test("실패한 묶음의 분할 직전에 임시 PR을 보호하면 원래 묶음과 브랜치를 유지한다", async (t) => {
  const { w, state, logs } = world(t)
  w.checks = () => {
    state.blocked.add(4)
    return [{ ...PASSED[0], conclusion: "FAILURE" }]
  }
  const result = await w.run("--batch", "1", "2", "3")
  assert.match(logs.join(" ") + result.text, /보호 켜짐/)
  assert.equal(w.opened.length, 1)
  assert.equal(w.records()[0]?.current?.pr, 4, result.text)
  assert.equal(w.pr(4).state, "OPEN")
  assert.equal(w.calls("pulls.close").length, 0)
  assert.equal(w.calls("repos.deleteBatchBranch").length, 0)
})

test("계약을 합치는 중 보호가 켜지면 로컬 병합 결과를 푸시하지 않는다", async (t) => {
  const { w, state, run } = world(t)
  let diff = 0
  const calls: string[][] = []
  const target = { number: 1, branch: "feat/1", head: String(w.pr(1).headRefOid), base: "main", baseSha: w.remote("main") }
  await assert.rejects(
    run(() =>
      withRun(
        (argv) => {
          calls.push(argv)
          const stdout = argv.includes("diff") && diff++ === 0 ? "a.yml\n" : argv.includes("rev-parse") ? "a".repeat(40) : ""
          return { code: argv.includes("merge") ? 1 : 0, stdout, stderr: "", timedOut: false }
        },
        () =>
          mergeContracts(w.repo, target, { command: "merge-tool", paths: /yml$/ }, () => {
            state.blocked.add(1)
            return null
          }),
      ),
    ),
    WriteHeld,
  )
  assert.ok(calls.some((args) => args.includes("commit")))
  assert.ok(!calls.some((args) => args.includes("push")))
})

test("머지 전 훅이 기준 브랜치 갱신을 요청한 사이 보호하면 갱신과 머지가 모두 멈춘다", async (t) => {
  const { w, state, runtime } = world(t)
  w.pr(1).statusCheckRollup = PASSED
  w.hook("before-merge", () => {
    throw Error("기존 훅을 직접 실행했다")
  })
  w.github.repos.behindBy = () => ({ ok: true, value: "1" })
  runtime.beforeMerge = async () => {
    state.blocked.add(1)
    return { result: "update", durationMs: 1, code: 0, reason: "갱신 요청" }
  }
  const result = await w.run("1")
  assert.ok(state.blocked.has(1), result.text)
  assert.equal(w.calls("pulls.updateBranch").length, 0)
  assert.equal(w.calls("pulls.merge").length, 0)
})

test("자동 큐의 마지막 PR이 발송 전에 막히면 앞 PR도 기록을 쓰지 않고 해제 뒤 한 번만 보낸다", (t) => {
  const { w, runtime, state, run } = world(t)
  const prs = [1, 2].map((number) => ({ number, head: String(w.pr(number).headRefOid) }))
  const bind = runtime.bind
  let checks = 0
  let sent = 0
  runtime.bind = (req) => {
    if (req.number === 2 && ++checks === 3) state.blocked.add(2)
    return bind(req)
  }
  runtime.launch = () => ({ ok: true, pid: ++sent })
  const submit = () => run(() => launchProtectedQueue(prs, ["1", "2"], 1))
  assert.throws(submit, WriteHeld)
  assert.equal(sent, 0)
  state.blocked.clear()
  state.attempt++
  assert.equal(submit()?.ok, true)
  assert.equal(state.observed, 0)
  assert.equal(sent, 1)
  assert.throws(submit, WriteHeld)
  assert.equal(sent, 1)
})

test("여러 PR을 자동 큐에 보낸 뒤 응답이 끊기면 각 PR을 따로 재시도해도 다시 보내지 않는다", (t) => {
  const { w, runtime, state, run } = world(t)
  const prs = [1, 2].map((number) => ({ number, head: String(w.pr(number).headRefOid) }))
  let sent = 0
  runtime.launch = () => {
    sent++
    throw Error("응답 단절")
  }
  const submit = (items: typeof prs) =>
    run(() =>
      launchProtectedQueue(
        items,
        items.map((p) => String(p.number)),
        1,
      ),
    )
  assert.throws(() => submit(prs), WriteHeld)
  state.attempt++
  for (const pr of prs) assert.throws(() => submit([pr]), WriteHeld)
  assert.equal(sent, 1)
  assert.equal(state.observed, 2)
})

for (const batch of [false, true])
  test(`기본 ${batch ? "묶음" : "단건"} 큐는 보호된 PR과 브랜치를 보존하고 나머지 PR을 머지한다`, async (t) => {
    const { w, state } = world(t)
    w.enter = (work) => work()
    w.github.state.rest["repos/" + repo.slug] = { default_branch: "main", allow_merge_commit: true, permissions: { push: true }, node_id: "root", full_name: repo.slug }
    if (!batch) for (const n of [1, 2, 3]) w.pr(n).statusCheckRollup = PASSED
    state.blocked.add(1)
    const head = w.remote("feat/1")
    const r = await w.run(...(batch ? ["--batch", "1", "2", "3"] : ["--continue-on-hold", "1", "2"]))
    assert.equal(w.pr(1).state, "OPEN", r.text)
    assert.equal(w.remote("feat/1"), head)
    assert.equal(w.pr(2).state, "MERGED", r.text)
  })

test("기본 큐는 권한을 확인하지 못하면 머지하지 않는다", async (t) => {
  const { w } = world(t)
  w.enter = (work) => work()
  w.pr(1).statusCheckRollup = PASSED
  await w.run("1")
  assert.equal(w.calls("pulls.merge").length, 0)
})

for (const batch of [false, true])
  test(`기본 ${batch ? "묶음" : "단건"} 큐도 머지 응답이 끊긴 뒤 열린 상태만으로 다시 보내지 않는다`, async (t) => {
    const { w } = world(t)
    w.enter = (work) => work()
    w.github.state.rest["repos/" + repo.slug] = { default_branch: "main", allow_merge_commit: true, permissions: { push: true }, node_id: "root", full_name: repo.slug }
    if (!batch) w.pr(1).statusCheckRollup = PASSED
    let sent = 0
    w.github.pulls.merge = () => {
      sent++
      throw Error("응답 단절")
    }
    await w.run(...(batch ? ["--batch", "1", "2"] : ["1"]))
    await w.run(...(batch ? ["--batch-resume", w.records()[0].id] : ["1"]))
    assert.equal(sent, 1)
    if (batch) assert.equal(w.records()[0].phase, "merging")
  })

test("일반 회신 명령도 조회 뒤 라벨을 붙이면 리뷰를 게시하지 않는다", (t) => {
  const { w, state } = world(t)
  w.github.state.repo.url = "https://github.com/owner/repo"
  w.github.state.rest["repos/" + repo.slug] = { permissions: { push: true }, node_id: "root", full_name: repo.slug }
  const file = join(w.dir, "reply-map.json")
  writeFileSync(file, JSON.stringify({ T1: "고쳤습니다." }))
  let writes = 0
  const status = withGitHub(w.github, () =>
    withOutside(
      {
        reviewRequest: (_host, args) => {
          const query = args.find((a) => a.startsWith("query=")) ?? ""
          if (query.includes("mutation")) writes++
          state.blocked.add(1)
          const node = query.includes("pullRequest {")
            ? { pullRequest: { id: "pr", number: 1, url: "https://github.com/owner/repo/pull/1" }, comments: { nodes: [], pageInfo: { hasPreviousPage: false } } }
            : { reviews: { nodes: [] } }
          return { code: 0, stdout: JSON.stringify({ data: { node } }), stderr: "", timedOut: false }
        },
      },
      () => reply(["--pr", "1", file]),
    ),
  )
  assert.equal(status, 1)
  assert.ok(state.blocked.has(1))
  assert.equal(writes, 0)
  assert.ok(w.calls("pulls.protection").length)
})

for (const batch of [false, true])
  test(`기본 ${batch ? "묶음" : "단건"} 머지 응답이 EOF로 끝나면 재발송과 정리를 보류한다`, async (t) => {
    const { w } = world(t)
    w.enter = (work) => work()
    w.github.state.rest["repos/" + repo.slug] = { default_branch: "main", allow_merge_commit: true, permissions: { push: true }, node_id: "root", full_name: repo.slug }
    if (!batch) w.pr(1).statusCheckRollup = PASSED
    w.github.failNext("pulls.merge", { kind: "exit", stderr: 'Post "https://api.github.com/graphql": EOF' })
    await w.run(...(batch ? ["--batch", "1", "2"] : ["1"]))
    const record = w.records()[0]
    if (batch) assert.equal(record?.phase, "merging")
    await w.run(...(batch ? ["--batch-resume", record.id] : ["1"]))
    assert.equal(w.calls("pulls.merge").length, 1)
    assert.equal(w.calls("repos.deleteBatchBranch").length, 0)
    assert.equal(w.calls("pulls.close").length, 0)
  })

test("같은 커밋이어도 다른 PR의 CI나 소속을 모르는 실행은 다시 보내지 않는다", (t) => {
  const { w, state } = world(t)
  w.github.state.rest["repos/" + repo.slug] = { permissions: { push: true }, node_id: "root", full_name: repo.slug }
  const oid = String(w.pr(1).headRefOid)
  w.pr(2).headRefOid = oid
  state.blocked.add(2)
  const submit = () =>
    withGitHub(w.github, () =>
      guarded(
        { kind: "rerun", repo, number: 1, oid, run: "45" },
        () => github().checks.rerunFailed(repo, 45, { cwd: w.repo }),
        () => "accepted",
      ),
    )
  const set = (numbers: number[]) => (w.github.state.runs["45"] = { id: 45, head_sha: oid, pull_requests: numbers.map((number) => ({ number, head: { sha: oid } })) })
  for (const numbers of [[2], [], [1, 2]]) {
    set(numbers)
    assert.throws(submit, WriteHeld)
  }
  assert.equal(w.calls("checks.rerunFailed").length, 0)
  set([1])
  submit()
  assert.equal(w.calls("checks.rerunFailed").length, 1)
})

test("일반 회신의 조회가 명시적으로 한도에 걸리면 같은 입력으로 다시 시도한다", (t) => {
  const { w } = world(t)
  w.github.state.repo.url = "https://github.com/owner/repo"
  const file = join(w.dir, "rate-map.json")
  writeFileSync(file, JSON.stringify({ T1: "고쳤습니다." }))
  let calls = 0
  const waits: number[] = []
  t.mock.method(Atomics, "wait", (_buffer, _index, _value, ms) => {
    waits.push(ms)
    return "timed-out"
  })
  const status = withGitHub(w.github, () =>
    withOutside(
      {
        reviewRequest: () => {
          calls++
          return { code: 1, stdout: "", stderr: calls === 1 ? "GraphQL: API rate limit exceeded" : "Post graphql: EOF", timedOut: false }
        },
      },
      () => reply(["--pr", "1", file]),
    ),
  )
  assert.equal(status, 1)
  assert.equal(calls, 2)
  assert.deepEqual(waits, [60000])
})

test("단건 머지의 응답을 잃고 묶음을 만들면 미결 PR만 빼고 머지한다", async (t) => {
  const { w } = world(t)
  w.enter = (work) => work()
  w.github.state.rest["repos/" + repo.slug] = { default_branch: "main", allow_merge_commit: true, permissions: { push: true }, node_id: "root", full_name: repo.slug }
  w.pr(1).statusCheckRollup = PASSED
  w.github.failNext("pulls.merge", { kind: "exit", stderr: "Post graphql: EOF" })
  await w.run("1")
  assert.equal(w.calls("pulls.merge").length, 1)
  w.pr(1).statusCheckRollup = []
  const result = await w.run("--batch", "1", "2", "3")
  assert.equal(w.pr(1).state, "OPEN", result.text)
  assert.equal(w.pr(2).state, "MERGED", result.text)
  assert.equal(w.pr(3).state, "MERGED")
})

test("일반 회신에서 저장소를 지정하면 현재 체크아웃 밖의 대상 호스트에서 스레드를 읽는다", (t) => {
  const { w } = world(t)
  const file = join(w.dir, "target-map.json")
  writeFileSync(file, JSON.stringify({ T1: "수정했습니다." }))
  const hosts: string[] = []
  const previous = process.env.GH_HOST
  process.env.GH_HOST = "git.example.com"
  try {
    const status = withGitHub(w.github, () =>
      withOutside(
        {
          reviewRequest: (host, args) => {
            hosts.push(host)
            const q = args.find((a) => a.startsWith("query=")) ?? ""
            const node = q.includes("pullRequest {")
              ? { pullRequest: { id: "pr", number: 1, url: "https://git.example.com/other/project/pull/1" }, comments: { nodes: [], pageInfo: { hasPreviousPage: false } } }
              : { reviews: { nodes: [] } }
            return { code: 0, stdout: JSON.stringify({ data: { node } }), stderr: "", timedOut: false }
          },
        },
        () => reply(["--repo", "other/project", "--pr", "1", "--dry-run", file]),
      ),
    )
    assert.equal(status, 0)
    assert.ok(hosts.length && hosts.every((h) => h === "git.example.com"))
  } finally {
    if (previous === undefined) delete process.env.GH_HOST
    else process.env.GH_HOST = previous
  }
})

test("회신 파일 오류는 사용법 오류로, 본문 참조는 해당 줄과 함께 저장소 조회 전에 알린다", (t) => {
  const { w, state, runtime, run } = world(t)
  const file = join(w.dir, "malformed-map.json")
  const messages: string[] = []
  runtime.review = () => {
    throw Error("입력 검증 전 요청")
  }
  runtime.report = (line) => messages.push(line)
  const submit = () => run(() => reply(["--pr", "1", file]))
  assert.equal(submit(), 2)
  writeFileSync(file, "{")
  assert.equal(submit(), 2)
  writeFileSync(file, JSON.stringify({ T1: "참조 #123" }))
  assert.equal(submit(), 3)
  assert.match(messages.join(" "), /T1.*1/)
  assert.equal(state.observed, 0)
})

test("저장소를 지정해도 로그인 호스트와 원격 주소를 확인하지 못하면 회신 사용법 오류로 끝난다", (t) => {
  const { w } = world(t)
  const file = join(w.dir, "host-map.json")
  writeFileSync(file, JSON.stringify({ T1: "수정했습니다." }))
  const previous = process.env.GH_HOST
  delete process.env.GH_HOST
  t.mock.method(replyHost, "spawn", () => ({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }))
  try {
    const status = withGitHub(w.github, () => reply(["--repo", "other/project", "--pr", "1", file]))
    assert.equal(status, 2)
    assert.equal(w.github.calls.length, 0)
  } finally {
    if (previous !== undefined) process.env.GH_HOST = previous
  }
})

for (const enabled of [true, false])
  test(enabled ? "비공개 범위에서도 단건과 묶음은 보호 주소를 알리고 쓰지 않는다" : "비공개 범위를 확인할 수 없으면 단건과 묶음 모두 머지 요청을 보내지 않는다", async (t) => {
    const { w, run, logs } = world(t)
    const read = w.github.state.protection!
    w.github.state.protection = (repo, q) => {
      if (q.kind === "source") return { full_name: repo.slug, node_id: "root", fork: false, private: true, visibility: "private", forks_count: 0 }
      const repository = { id: "root", nameWithOwner: repo.slug }
      if (q.kind === "forks") return { data: { repository: { ...repository, forks: page([]) } } }
      if (enabled && (q.kind === "branch" || (q.kind === "labels" && q.numbers.includes(9)))) {
        const item = {
          ...w.pr(1),
          number: 9,
          url: "https://github.com/owner/repo/pull/9",
          headRefName: q.kind === "branch" ? q.name : branch,
          headRepository: { nameWithOwner: repo.slug },
          labels: page([label]),
        }
        branch = item.headRefName
        return { data: { repository: { ...repository, pullRequests: page([item]), p9: item } } }
      }
      return read(repo, q)
    }
    let branch = "main"
    const expected = enabled ? /pull\/9 보호 켜짐/ : /전체 포크/
    assert.throws(() => run(() => callMerge("1", "merge", String(w.pr(1).headRefOid))), expected)
    logs.length = 0
    const result = await w.run("--batch", "1", "2")
    assert.equal(w.calls("pulls.merge").length, 0, result.text)
    assert.equal(w.opened.length, 0, result.text)
    assert.match(logs.join(" ") + result.text, expected)
  })

test("직접 편집 직전에 보호가 아닌 라벨이 달라져도 이번 요청만 보류한다", (t) => {
  const { w, run } = world(t)
  const read = w.github.state.protection!
  let count = 0
  w.github.state.protection = (r, q) => {
    const value = read(r, q) as { data: { repository: { p1: { labels: ReturnType<typeof page> } } } }
    if (q.kind === "labels" && ++count > 1) value.data.repository.p1.labels = page([{ name: "new" }])
    return value
  }
  const send = () => run(() => github().pulls.edit(repo, 1, { body: "수정" }, { cwd: w.repo }))
  assert.throws(send, WriteHeld)
  assert.equal(w.calls("pulls.edit").length, 0)
  assert.ok(send().ok)
})

test("머지 직전 간접 머지 대상이 늘어나면 보호가 꺼져 있어도 보내지 않는다", (t) => {
  const { w, run, state } = world(t)
  const read = w.github.state.protection!
  w.github.state.protection = (r, q) => {
    if (q.kind === "open") state.indirect = true
    return read(r, q)
  }
  assert.throws(() => run(() => callMerge("1", "merge", String(w.pr(1).headRefOid))), WriteHeld)
  assert.equal(w.calls("pulls.merge").length, 0)
})

test("브랜치 갱신 중 포크 목록이 같은 수의 다른 저장소로 바뀌면 보내지 않는다", (t) => {
  const { w, run } = world(t)
  const read = w.github.state.protection!
  let index = 0
  w.github.state.protection = (r, q) => {
    if (q.kind === "source") return { ...(read(r, q) as object), forks_count: 1 }
    if (q.kind === "forks") {
      const id = "fork" + ++index
      return { data: { viewer, repository: { ...access, id: "root", nameWithOwner: repo.slug, forks: page([{ id, nameWithOwner: id + "/repo", visibility: "PUBLIC" }]) } } }
    }
    if (r.slug !== repo.slug) return { data: { viewer, repository: { ...access, isFork: true, parent: { id: "root" }, id: r.slug.split("/")[0], nameWithOwner: r.slug, pullRequests: page([]) } } }
    return read(r, q)
  }
  assert.throws(() => run(() => github().pulls.updateBranch(repo, 1, String(w.pr(1).headRefOid))), WriteHeld)
  assert.equal(w.calls("pulls.updateBranch").length, 0)
})

test("묶음의 첫 구성원을 읽은 뒤 보호가 켜지면 임시 브랜치를 푸시하지 않는다", async (t) => {
  const { w, state, logs, runtime } = world(t)
  const read = w.github.state.protection!
  let first: string | undefined
  const pushes: string[] = []
  w.killAt((method, args, when) => {
    if (method === "git" && when === "before" && args.includes("push")) pushes.push(args.join(" "))
    return false
  })
  const bind = runtime.bind
  w.github.state.protection = (r, q) => {
    const result = read(r, q)
    if (first && q.kind === "labels" && q.numbers.includes(1)) state.blocked.add(1)
    return result
  }
  runtime.bind = (req) => {
    if (req.kind === "push") first ??= req.branch
    return bind(req)
  }
  const result = await w.run("--batch", "1", "2")
  assert.ok(state.blocked.has(1), result.text + logs)
  assert.ok(first)
  assert.ok(!pushes.some((line) => line.includes(first!)), pushes.join(" "))
  assert.equal(w.pr(1).state, "OPEN")
  assert.equal(w.pr(2).state, "MERGED", result.text + logs)
  assert.ok(pushes.some((line) => line.includes(String(w.pr(w.opened[0]).headRefName))))
})

test("쓰기 권한을 다시 읽을 때 권한 구성이 달라지면 직접 요청을 보류한다", (t) => {
  const { w } = world(t)
  let calls = 0
  const rest = w.github.repos.rest
  w.github.repos.rest = (host, url, o, all) =>
    url === "repos/" + repo.slug ? { ok: true, value: { full_name: repo.slug, node_id: "root", permissions: { push: true, admin: ++calls === 1 } } } : rest(host, url, o, all)
  let sent = false
  assert.throws(
    () =>
      withGitHub(w.github, () =>
        guarded(
          { kind: "body", repo, number: 1 },
          () => (sent = true),
          () => "completed",
        ),
      ),
    WriteHeld,
  )
  assert.equal(sent, false)
})

test("기준 브랜치에서 출발한 닫힌 PR을 보호하면 머지를 막고 목적지만 같으면 허용한다", (t) => {
  const { w, run, state } = world(t)
  state.blocked.add(2)
  w.pr(2).state = "CLOSED"
  w.pr(2).headRefName = "main"
  const send = () => run(() => callMerge("1", "merge", String(w.pr(1).headRefOid)))
  assert.throws(send, /pull\/2 보호 켜짐/)
  assert.equal(w.calls("pulls.merge").length, 0)
  w.pr(2).headRefName = "feat/2"
  assert.ok(send().ok)
})

test("비공개 범위가 불완전해도 간접 머지될 PR의 보호 주소를 알린다", (t) => {
  const { w, run, state } = world(t)
  state.indirect = true
  state.blocked.add(3)
  const read = w.github.state.protection!
  w.github.state.protection = (r, q) => (q.kind === "source" ? { ...(read(r, q) as object), private: true, visibility: "private" } : read(r, q))
  assert.throws(() => run(() => callMerge("1", "merge", String(w.pr(1).headRefOid))), /pull\/3 보호 켜짐/)
  assert.equal(w.calls("pulls.merge").length, 0)
})

test("같은 계정 권한으로도 조회하는 사람이 바뀌면 편집하지 않는다", (t) => {
  const { w, run } = world(t)
  const read = w.github.state.protection!
  let id = 0
  w.github.state.protection = (r, q) => {
    const value = read(r, q) as { data: { viewer: { id: string } } }
    value.data.viewer = { id: String(++id) }
    return value
  }
  assert.throws(() => run(() => github().pulls.edit(repo, 1, { body: "수정" }, { cwd: w.repo })), WriteHeld)
  assert.equal(w.calls("pulls.edit").length, 0)
})

test("새 브랜치의 비공개 조회 범위를 확인하지 못하면 열린 PR이 있다고 단정하지 않는다", (t) => {
  const { w } = world(t)
  w.github.state.rest["repos/" + repo.slug] = { permissions: { push: true }, node_id: "root", full_name: repo.slug }
  const read = w.github.state.protection!
  w.github.state.protection = (r, q) => {
    if (q.kind === "source") return { ...(read(r, q) as object), private: true, visibility: "private" }
    if (q.kind === "forks") return { data: { viewer, repository: { ...access, id: "root", nameWithOwner: repo.slug, forks: page([]) } } }
    return read(r, q)
  }
  let sent = false
  const create = () =>
    withGitHub(w.github, () =>
      guarded(
        { kind: "create", cwd: w.repo, repo, branch: "new" },
        () => (sent = true),
        () => "completed",
      ),
    )
  assert.throws(create, /확인 불가.*전체 포크/)
  assert.equal(sent, false)
  w.github.state.protection = read
  create()
  assert.equal(sent, true)
})

test("간접 머지 비교가 잘려도 직접 머지할 PR의 보호 주소를 먼저 알린다", (t) => {
  const { w, run, state } = world(t)
  state.short = true
  state.blocked.add(1)
  assert.throws(() => run(() => callMerge("1", "merge", String(w.pr(1).headRefOid))), /pull\/1 보호 켜짐/)
  assert.equal(w.calls("pulls.merge").length, 0)
})
