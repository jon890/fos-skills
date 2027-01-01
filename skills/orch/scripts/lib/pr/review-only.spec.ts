import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../github/port.ts"
import { withGhCall } from "../github/gh-port.ts"
import { withGhRetryableErrors } from "../github/gh-call.ts"
import { withRun } from "../proc.ts"
import { branchTarget, lookupBranch, lookupPr, openPullHeads } from "./review-only.ts"

const base = { host: "git.example", slug: "org/app" }
const head = { ...base, ref: "refs/heads/work/a" }
const target = { head, base }
const pr = { ...base, number: 1 }
const source = { full_name: base.slug, node_id: "root", fork: false, private: false, visibility: "public", forks_count: 0 }
const fork = { id: "fork", nameWithOwner: "user/app", visibility: "PUBLIC" }
const label = { name: "orch:review-only" }
const page = (nodes: unknown[], totalCount = nodes.length, endCursor: string | null = null) => ({ nodes, totalCount, pageInfo: { hasNextPage: endCursor !== null, endCursor } })
const data = (fields: object) => ({ data: { repository: { id: "root", nameWithOwner: base.slug, ...fields } } })

const row = (number: number, fields: object = {}) => ({
  number,
  state: "OPEN",
  url: `https://git.example/org/app/pull/${number}`,
  headRefName: "work/a",
  headRepository: { nameWithOwner: base.slug },
  headRefOid: "a".repeat(40),
  labels: page([]),
  ...fields,
})

const success = (value: unknown) => ({ code: 0, timedOut: false, stderr: "", stdout: JSON.stringify(value) })

test("HTTPS 호스트와 같은 이름의 SSH 별칭은 원격 주소 형식에 따라 서로 다른 보호 상태를 읽는다", () => {
  const calls: string[][] = []
  withRun(
    (argv) => {
      calls.push(argv)
      return { code: 0, stdout: "hostname mirror.example\n", stderr: "", timedOut: false }
    },
    () => {
      const memory = new MemoryGitHub({
        protection: (repo, q) => {
          const item = row(1, { url: `https://${repo.host}/org/app/pull/1`, labels: page(repo.host === "reviewhost" ? [label] : []) })
          return q.kind === "source" ? source : q.kind === "branch" ? data({ pullRequests: page([item]) }) : data({ p1: item })
        },
      })
      const lookup = (url: string) => withGitHub(memory, () => lookupBranch(".", branchTarget(".", url, head.ref, [])!).branch.status)
      assert.equal(lookup("https://reviewhost/org/app.git"), "켜짐")
      assert.deepEqual(calls, [])
      assert.equal(lookup("git@reviewhost:org/app.git"), "꺼짐")
      assert.deepEqual(calls, [["ssh", "-G", "-l", "git", "reviewhost"]])
    },
  )
})

test("SSH 사용자에 따라 호스트가 달라지면 두 원격 주소 형식에서 모두 사용자 이름을 전달한다", () => {
  withRun(
    (argv) => {
      const isGit = argv.join(" ") === "ssh -G -l git git.example"
      return { ...success(null), stdout: isGit ? "hostname mirror.example\n" : "hostname git.example\n" }
    },
    () => {
      for (const remote of ["git@git.example:org/app.git", "ssh://git@git.example/org/app.git"]) assert.equal(branchTarget(".", remote, head.ref, [])?.head.host, "mirror.example")
      assert.equal(branchTarget(".", "git.example:org/app.git", head.ref, [])?.head.host, "git.example")
    },
  )
})

test("점이 있는 SSH 별칭도 실제 호스트를 조회하고 해석에 실패하면 보류한다", () => {
  const resolve = (code: number, stdout: string) =>
    withRun(
      () => ({ code, stdout, stderr: "", timedOut: false }),
      () => branchTarget(".", "ssh://git@git.example/org/app.git", head.ref, []),
    )
  assert.equal(resolve(0, "hostname mirror.example\n")?.head.host, "mirror.example")
  assert.equal(resolve(1, "hostname git.example\n"), null)
  assert.equal(resolve(0, ""), null)
})

test("SSH 경로의 숫자 소유자는 새 작업으로 조회하고 URL의 명시 포트는 보류한다", () => {
  const remote = withRun(
    () => ({ ...success(null), stdout: "hostname git.example\n" }),
    () => branchTarget(".", "git@git.example:123/app.git", head.ref, []),
  )
  assert.ok(remote)
  assert.equal(remote.head.slug, "123/app")
  const memory = new MemoryGitHub({ protection: (_, q) => (q.kind === "source" ? { ...source, full_name: "123/app" } : data({ nameWithOwner: "123/app", pullRequests: page([]) })) })
  assert.deepEqual(
    withGitHub(memory, () => lookupBranch(".", remote)),
    { pr: null, branch: { status: "꺼짐" } },
  )
  assert.equal(memory.calls.length, 2)
  for (const url of ["https://git.example:123/org/app.git", "ssh://git@git.example:123/org/app.git"]) assert.equal(branchTarget(".", url, head.ref, []), null)
})

test("단건 조회는 지정한 호스트에서 매번 라벨을 끝까지 읽고 두 구현의 결과가 같다", () => {
  const answers = [data({ p1: row(1, { labels: page([{ name: "x" }], 2, "next") }) }), data({ p1: row(1, { labels: page([label], 2) }) }), data({ p1: row(1) })]
  const run = () => [lookupPr(".", pr, head), lookupPr(".", pr, head)]
  let index = 0
  const memory = new MemoryGitHub({ protection: () => answers[index++] })
  const expected = withGitHub(memory, run)
  assert.deepEqual(
    expected.map((p) => p.status),
    ["켜짐", "꺼짐"],
  )
  assert.equal(memory.calls.length, 3)
  const calls: string[][] = []
  const actual = withGhCall((args, opts) => {
    assert.equal(opts.cache, false)
    calls.push(args)
    return success(answers[calls.length - 1])
  }, run)
  assert.deepEqual(actual, expected)
  assert.equal(calls.length, 3)
  for (const args of calls) {
    assert.deepEqual(args.slice(0, 5), ["api", "--hostname", base.host, "graphql", "-f"])
    assert.match(args[5], /owner:"org", name:"app".*pullRequest\(number:1\).*labels/)
  }
  assert.match(calls[1][5], /after:"next"/)
})

test("같은 번호의 다른 호스트, 기준 저장소, 번호 불일치와 다른 head는 연결하지 않는다", () => {
  const memory = new MemoryGitHub({ protection: () => data({ p1: row(1), p2: row(1) }) })
  withGitHub(memory, () => {
    for (const other of [
      { ...pr, host: "other.example" },
      { ...pr, slug: "user/app" },
      { ...pr, number: 2 },
    ])
      assert.equal(lookupPr(".", other).status, "확인 불가")
    for (const other of [
      { ...head, slug: "user/app" },
      { ...head, ref: "refs/heads/Work/a" },
    ])
      assert.equal(lookupPr(".", pr, other).status, "확인 불가")
  })
})

test("닫고 다시 열거나 커밋, 담당자와 Draft 상태가 바뀌어도 같은 PR의 보호는 유지된다", () => {
  for (const fields of [{ state: "CLOSED" }, { state: "OPEN", headRefOid: "b".repeat(40), isDraft: false, assignees: [] }]) {
    const memory = new MemoryGitHub({ protection: () => data({ p1: row(1, { ...fields, labels: page([label]) }) }) })
    assert.equal(withGitHub(memory, () => lookupPr(".", pr)).status, "켜짐")
  }
})

test("같은 브랜치의 닫힌 보호 PR은 새 PR 본문을 막지 않고 푸시만 막는다", () => {
  const old = row(1, { state: "CLOSED", labels: page([label]) })
  const current = row(2)
  const other = row(3, { headRepository: { nameWithOwner: fork.nameWithOwner } })
  const memory = new MemoryGitHub({
    protection: (_, q) => {
      if (q.kind === "source") return source
      if (q.kind === "branch") return data({ pullRequests: q.after ? page([old], 3) : page([current, other], 3, "more") })
      if (q.kind === "labels" && q.numbers.join() === "2,1") return data({ p1: old, p2: current })
    },
  })
  const result = withGitHub(memory, () => lookupBranch(".", target))
  assert.deepEqual(result.pr, { status: "꺼짐", url: current.url })
  assert.equal(result.branch.status, "켜짐")
  assert.equal(result.branch.url, old.url)
  assert.equal(memory.calls.length, 4)
})

test("포크로 푸시할 때 원본의 같은 이름은 제외하고 포크를 head로 쓰는 PR만 확인한다", () => {
  const match = row(2, { headRepository: { nameWithOwner: fork.nameWithOwner } })
  const memory = new MemoryGitHub({
    protection: (repo, q) => {
      if (q.kind === "source") return { full_name: fork.nameWithOwner, node_id: fork.id, private: false, visibility: "public", fork: true, source: { ...source, forks_count: 1 } }
      if (q.kind === "forks") return data({ forks: page([fork]) })
      if (repo.slug === fork.nameWithOwner) return data({ ...fork, pullRequests: page([]) })
      if (q.kind === "branch") return data({ pullRequests: page([row(1), match]) })
      if (q.kind === "labels" && q.numbers.join() === "2") return data({ p2: match })
    },
  })
  const result = withGitHub(memory, () => lookupBranch(".", { base, head: { ...head, slug: fork.nameWithOwner } }))
  assert.equal(result.pr?.url, match.url)
  assert.equal(result.branch.status, "꺼짐")
  assert.equal(memory.calls.length, 5)
})

test("포크 다음 쪽의 한도 실패는 다른 호스트의 새 작업을 막지 않는다", () => {
  const memory = new MemoryGitHub({
    protection: (repo, q) => {
      if (q.kind === "source") return { ...source, forks_count: repo.host === base.host ? 2 : 0 }
      if (q.kind === "forks") return data({ forks: page([fork], 2, "last") })
      return data({ pullRequests: page([]) })
    },
  })
  memory.onCall("pulls.protection", 3, () => memory.failNext("pulls.protection", { kind: "rateLimit" }))
  withGitHub(memory, () => {
    assert.equal(withGhRetryableErrors(() => lookupBranch(".", target)).branch.status, "확인 불가")
    const other = { ...head, host: "other.example" }
    assert.deepEqual(lookupBranch(".", { head: other }), { pr: null, branch: { status: "꺼짐" } })
  })
  assert.ok(memory.calls.some(({ args }) => (args[0] as typeof base).slug === fork.nameWithOwner && (args[1] as { kind: string }).kind === "branch"))
})

test("비공개 범위, 포크 수 불일치, 빠진 기준 저장소와 끊긴 연결은 새 작업이 아니다", () => {
  for (const response of [{ ...source, private: true }, { ...source, visibility: "internal" }, { ...source, forks_count: 2 }, source]) {
    const memory = new MemoryGitHub({ protection: (_, q) => (q.kind === "source" ? response : q.kind === "forks" ? data({ forks: page([fork]) }) : data({ pullRequests: page([]) })) })
    withGitHub(memory, () => {
      if (response !== source) assert.equal(lookupBranch(".", target).branch.status, "확인 불가")
      else for (const hint of [{ base: { ...base, slug: "other/app" } }, { linked: true }, { number: 1 }]) assert.equal(lookupBranch(".", { ...target, ...hint }).branch.status, "확인 불가")
    })
  }
})

test("여러 열린 후보는 명시한 번호가 있을 때만 연결한다", () => {
  const memory = new MemoryGitHub({ protection: (_, q) => (q.kind === "source" ? source : q.kind === "branch" ? data({ pullRequests: page([row(1), row(2)]) }) : data({ p1: row(1), p2: row(2) })) })
  withGitHub(memory, () => {
    assert.equal(lookupBranch(".", target).branch.status, "확인 불가")
    assert.equal(lookupBranch(".", { ...target, number: 1 }).pr?.url, row(1).url)
  })
})

test("이전 연결을 잃고 새 PR이 보호되면 브랜치만 보호하고 이전 PR 주소는 비운다", () => {
  const next = row(2, { labels: page([label]) })
  const memory = new MemoryGitHub({ protection: (_, q) => (q.kind === "source" ? source : q.kind === "branch" ? data({ pullRequests: page([next]) }) : data({ p2: next })) })
  const result = withGitHub(memory, () => lookupBranch(".", { ...target, linked: true }))
  assert.equal(result.branch.status, "켜짐")
  assert.equal(result.branch.url, next.url)
  assert.equal(result.pr?.status, "확인 불가")
  assert.equal(result.pr?.url, undefined)
})

test("이전 연결의 번호를 잃었으면 같은 브랜치의 새 PR에 연결하지 않는다", () => {
  const memory = new MemoryGitHub({ protection: (_, q) => (q.kind === "source" ? source : q.kind === "branch" ? data({ pullRequests: page([row(2)]) }) : data({ p2: row(2) })) })
  const result = withGitHub(memory, () => lookupBranch(".", { ...target, linked: true }))
  assert.equal(result.branch.status, "확인 불가")
  assert.equal(result.pr?.status, "확인 불가")
})

test("실제 포트도 원본과 모든 상태의 PR을 읽고 다음 포크 페이지의 한도 실패를 보류한다", () => {
  const calls: string[][] = []
  const answers = [source, data({ pullRequests: page([]) }), { ...source, forks_count: 2 }, data({ forks: page([fork], 2, "next") })]
  const results = withGhCall(
    (args, opts) => {
      calls.push(args)
      if (opts.cache !== false) return success(null)
      return answers.length ? success(answers.shift()) : { code: 1, stdout: "", stderr: "API rate limit exceeded", timedOut: false }
    },
    () => [lookupBranch(".", target), lookupBranch(".", target)],
  )
  assert.equal(results[0].branch.status, "꺼짐")
  assert.equal(results[1].branch.status, "확인 불가")
  assert.match(results[1].branch.reason!, /호출 한도/)
  for (const owner of ["org", "user"]) assert.ok(calls.slice(5).some((args) => args.at(-1)?.includes('owner:"' + owner + '"') && args.at(-1)?.includes("headRefName")))
  assert.deepEqual(calls[0], ["api", "--hostname", base.host, "repos/org/app"])
  assert.match(calls[1].at(-1)!, /headRefName:"work\/a", states:\[OPEN,CLOSED,MERGED\]/)
  assert.match(calls[4].at(-1)!, /forks\(first:100, after:"next"\)/)
})

test("누락된 head와 라벨, GraphQL 오류 또는 잘린 목록을 해제로 읽지 않는다", () => {
  for (const response of [
    data({ pullRequests: page([row(1, { headRepository: null })]) }),
    data({ pullRequests: page([], 1) }),
    data({ pullRequests: page([row(1), row(1)]) }),
    { ...data({ pullRequests: page([]) }), errors: [{}] },
    data({ pullRequests: page([row(1)]) }),
  ]) {
    const memory = new MemoryGitHub({ protection: (_, q) => (q.kind === "source" ? source : q.kind === "labels" ? data({ p1: row(1, { labels: page([], 1) }) }) : response) })
    assert.equal(withGitHub(memory, () => lookupBranch(".", target)).branch.status, "확인 불가")
  }
})

test("원격 주소와 배정, 지시서의 전체 ref와 번호가 맞아야 대상을 만든다", () => {
  const resolve = (...hints: Parameters<typeof branchTarget>[3]) => branchTarget(".", "https://git.example/org/app.git", head.ref, hints)
  assert.equal(resolve({ base }, { number: 2 })?.number, 2)
  assert.equal(resolve({ number: 1 }, { number: 2 }), null)
  assert.equal(resolve({ head: { ...head, ref: "work/a" } }), null)
  assert.equal(resolve({ base }, { base: { ...base, host: "else.example" } }), null)
})

test("간접 머지 대조용 열린 PR은 마지막 쪽의 head까지 반환하고 쪽이 빠지면 실패한다", () => {
  const last = row(9, { headRefOid: "b".repeat(40) })
  const calls: string[][] = []
  const result = withGhCall(
    (args) => {
      calls.push(args)
      return success(data({ pullRequests: calls.length === 1 ? page([row(1)], 2, "next") : page([last], 2) }))
    },
    () => openPullHeads(".", base),
  )
  assert.equal(result?.[1].oid, last.headRefOid)
  assert.equal(result?.[1].number, 9)
  assert.match(calls[1].at(-1)!, /after:"next".*states:\[OPEN\]/)
  for (const broken of [page([], 1), page([row(1, { headRefOid: null })]), page([row(1)], 2, "again")]) {
    const memory = new MemoryGitHub({ protection: () => data({ pullRequests: broken }) })
    assert.equal(
      withGitHub(memory, () => openPullHeads(".", base)),
      null,
    )
  }
})

const hidden = { ...source, private: true, visibility: "private" }

test("비공개 원본의 범위를 증명하지 못해도 손자 포크에서 확인한 보호 주소를 알린다", () => {
  const child = { id: "nested", nameWithOwner: "next/app", visibility: "PRIVATE" }
  const item = row(9, { url: "https://git.example/next/app/pull/9", labels: page([label]) })
  const memory = new MemoryGitHub({
    protection: (repo, q) => {
      if (q.kind === "source") return hidden
      const current = repo.slug === base.slug ? {} : repo.slug === fork.nameWithOwner ? fork : child
      if (q.kind === "forks") return data({ ...current, forks: page(repo.slug === base.slug ? [fork] : repo.slug === fork.nameWithOwner ? [child] : []) })
      return data({ ...current, pullRequests: page(current === child ? [item] : []), p9: item })
    },
  })
  const result = withGitHub(memory, () => lookupBranch(".", target))
  assert.equal(result.branch.status, "켜짐")
  assert.equal(result.branch.url, item.url)
})

test("목록 일부가 빠지고 라벨 묶음에 오류가 섞여도 개별 조회로 보호를 찾고 해제는 보류한다", () => {
  for (const enabled of [true, false]) {
    const item = row(2, { labels: page(enabled ? [label] : []) })
    const memory = new MemoryGitHub({
      protection: (_, q) => {
        if (q.kind === "source") return source
        if (q.kind === "branch") return data({ pullRequests: page([null, row(1), item]) })
        if (q.kind === "labels" && q.numbers.length === 1) return data({ p1: row(1), p2: item })
        return { ...data({ p1: row(1) }), errors: [{ type: "FORBIDDEN" }] }
      },
    })
    const result = withGitHub(memory, () => lookupBranch(".", target))
    assert.equal(result.branch.status, enabled ? "켜짐" : "확인 불가")
    if (enabled) assert.equal(result.branch.url, item.url)
  }
})

test("원본 조회가 끊겨도 알려진 기준 저장소의 명시한 PR은 head와 주소를 대조한다", () => {
  for (const ref of ["work/a", "other"]) {
    const item = row(1, { headRefName: ref, labels: page([label]) })
    const memory = new MemoryGitHub({ protection: (_, q) => (q.kind === "labels" ? data({ p1: item }) : null) })
    const result = withGitHub(memory, () => lookupBranch(".", { ...target, number: 1 }))
    assert.equal(result.branch.status, ref === "work/a" ? "켜짐" : "확인 불가")
  }
})

test("보호 미발견과 범위 미확인을 구분하고 실패한 대상과 재확인할 근거를 알린다", () => {
  for (const [answer, pattern] of [
    [hidden, /버전.*전체 포크/],
    [source, /누락/],
  ] as const) {
    const memory = new MemoryGitHub({
      protection: (_, q) => (q.kind === "source" ? answer : q.kind === "forks" ? data({ forks: page([]) }) : data({ pullRequests: page([], answer === source ? 1 : 0) })),
    })
    const result = withGitHub(memory, () => lookupBranch(".", target)).branch
    assert.equal(result.status, "확인 불가")
    assert.match(result.reason!, pattern)
    assert.match(result.reason!, /org\/app/)
  }
  for (const [stderr, pattern] of [
    ["HTTP 403", /권한/],
    ["connection refused", /연결/],
    ["API rate limit exceeded", /호출 한도/],
  ] as const) {
    const result = withGhCall(
      () => ({ code: 1, stdout: "", stderr, timedOut: false }),
      () => lookupPr(".", pr),
    )
    assert.equal(result.status, "확인 불가")
    assert.match(result.reason!, pattern)
    assert.equal(result.url, row(1).url)
  }
})

test("번호만 읽힌 PR을 다시 조회하고 잘못된 라벨 뒤에서 찾은 보호만 인정한다", () => {
  for (const enabled of [true, false]) {
    const item = row(1, { labels: page([null, ...(enabled ? [label] : [])]) })
    const memory = new MemoryGitHub({ protection: (_, q) => (q.kind === "source" ? source : q.kind === "branch" ? data({ pullRequests: page([{ number: 1 }]) }) : data({ p1: item })) })
    const result = withGitHub(memory, () => lookupBranch(".", target))
    assert.equal(result.branch.status, enabled ? "켜짐" : "확인 불가")
    if (enabled) assert.equal(result.branch.url, item.url)
  }
})

test("원본 조회가 실패해도 원격의 포크에서 읽은 보호를 알린다", () => {
  const item = row(1, { url: "https://git.example/user/app/pull/1", labels: page([label]) })
  const memory = new MemoryGitHub({
    protection: (repo, q) => {
      if (q.kind === "source") return null
      if (repo.slug === base.slug) return data({ forks: page([fork]), pullRequests: page([]) })
      return data({ ...fork, forks: page([]), pullRequests: page([item]), p1: item })
    },
  })
  const result = withGitHub(memory, () => lookupBranch(".", target))
  assert.equal(result.branch.status, "켜짐")
  assert.equal(result.branch.url, item.url)
})

test("비공개 포크를 끝까지 읽었다면 조회 실패 대신 전체 범위를 증명할 근거를 안내한다", () => {
  const privateFork = { ...fork, visibility: "PRIVATE" }
  const memory = new MemoryGitHub({
    protection: (repo, q) => {
      if (q.kind === "source") return { ...hidden, forks_count: 1 }
      const root = repo.slug === base.slug
      return data({ ...(root ? {} : privateFork), forks: page(root ? [privateFork] : []), pullRequests: page([]) })
    },
  })
  const result = withGitHub(memory, () => lookupBranch(".", target)).branch
  assert.equal(result.status, "확인 불가")
  assert.match(result.reason!, /전체 포크/)
  assert.doesNotMatch(result.reason!, /조회 실패/)
})

test("권한 오류로 저장소가 비어 있으면 라벨 조회 권한을 확인하도록 안내한다", () => {
  const memory = new MemoryGitHub({ protection: () => ({ data: { repository: null }, errors: [{ type: "FORBIDDEN" }] }) })
  const result = withGitHub(memory, () => lookupPr(".", pr))
  assert.equal(result.status, "확인 불가")
  assert.match(result.reason!, /권한/)
})

test("전체 건수와 다음 쪽 표시가 어긋나면 보호는 계속 찾고 쓰기는 보류한다", () => {
  for (const enabled of [false, true]) {
    const item = row(2, { labels: page(enabled ? [label] : []) })
    const memory = new MemoryGitHub({
      protection: (_, q) => {
        if (q.kind === "source") return source
        if (q.kind === "branch") return data({ pullRequests: q.after ? page([item], 1) : page([row(1)], 1, "next") })
        return data({ p1: row(1), p2: item })
      },
    })
    const result = withGitHub(memory, () => lookupBranch(".", target)).branch
    assert.equal(result.status, enabled ? "켜짐" : "확인 불가")
    if (enabled) assert.equal(result.url, item.url)
  }
})

for (const state of ["CLOSED", "MERGED"])
  test(`열린 PR이 라벨 조회 중 ${state}로 바뀌면 같은 브랜치에서 확인한 보호만 알리고 쓰기는 보류한다`, () => {
    for (const [ref, enabled] of [
      ["work/a", true],
      ["work/a", false],
      ["other", true],
    ] as const) {
      const item = row(1, { state, headRefName: ref, labels: page(enabled ? [label] : []) })
      const memory = new MemoryGitHub({ protection: (_, q) => (q.kind === "source" ? source : q.kind === "branch" ? data({ pullRequests: page([row(1)]) }) : data({ p1: item })) })
      const result = withGitHub(memory, () => lookupBranch(".", { ...target, number: 1 }))
      if (enabled && ref === "work/a") {
        assert.equal(result.branch.status, "켜짐")
        assert.equal(result.branch.url, item.url)
        assert.equal(result.pr?.status, "켜짐")
      } else {
        assert.equal(result.branch.status, "확인 불가")
        assert.equal(result.pr?.status, "확인 불가")
      }
    }
  })
