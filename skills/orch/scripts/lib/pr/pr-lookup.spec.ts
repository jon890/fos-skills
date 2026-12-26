// PR 번호와 이름의 묶음 조회가 일부만 성공했을 때를 본다. 정리가 쓰는 전체 흐름은 cleanup/cleanup-sweep-state.spec.ts 가 본다
import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { parseHeads } from "../github/pr-queries.ts"
import { withGitHub } from "../github/port.ts"
import { PrLookup } from "./pr-lookup.ts"

function lookup(stdout: string) {
  const memory = new MemoryGitHub({ repo: { url: "https://github.example/owner/repo" } })
  memory.failNext("pulls.byNumbers", { kind: "exit", code: 1, stdout, stderr: "Could not resolve to a PullRequest with the number of 99." })
  const states = withGitHub(memory, () => new PrLookup("/repo", "number,state").batchStates([41, 99, 42]))
  return { states: [...states], calls: memory.calls.map(({ method }) => method) }
}

test("없는 PR 번호가 섞여 묶음 조회가 실패로 끝나도 함께 온 PR 상태는 살리고 다시 묻지 않는다", () => {
  const data = { data: { repository: { n0: { state: "MERGED" }, n1: null, n2: { state: "OPEN" } } }, errors: [{ type: "NOT_FOUND" }] }
  const got = lookup(JSON.stringify(data))
  assert.deepEqual(got.states, [
    [41, "MERGED"],
    [42, "OPEN"],
  ])
  assert.deepEqual(got.calls, ["repos.info", "pulls.byNumbers"])
})

test("GH_REPO 가 있으면 기준 저장소를 묻지 않고 GH_REPO 의 저장소를 묶어 읽는다", (t) => {
  const previous = { GH_REPO: process.env.GH_REPO, GH_HOST: process.env.GH_HOST }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  delete process.env.GH_HOST
  const targets = (given: string) => {
    process.env.GH_REPO = given
    const memory = new MemoryGitHub({ repo: { url: "https://github.example/owner/repo" }, prs: { 41: { state: "MERGED" } } })
    const states = withGitHub(memory, () => new PrLookup("/repo", "number,state").batchStates([41]))
    return { states: [...states], calls: memory.calls.map(({ method, args }) => [method, args[0]]) }
  }
  const read = (host: string, slug: string) => ({ states: [[41, "MERGED"]], calls: [["pulls.byNumbers", { host, slug }]] })
  assert.deepEqual(targets("github.example/other/repo"), read("github.example", "other/repo"))
  // gh 가 어느 저장소로 읽을지 확실하지 않으면 묶지 않고, 기준 저장소로 바꿔 읽지도 않는다
  const unsure = ["other/repo", "repo", "www.github.com/other/repo", "https://github.com/other/repo", "git@github.com:other/repo.git", "github.com/other/repo.git", "github.com:443/other/repo"]
  for (const given of unsure) assert.deepEqual(targets(given), { states: [], calls: [] }, given)
  process.env.GH_HOST = "ghe.example"
  assert.deepEqual(targets("other/repo"), read("ghe.example", "other/repo"))
})

test("번호가 PR 인지 이슈인지와 상태를 묶음 조회 한 번으로 읽고, 없는 번호는 담지 않는다", () => {
  const memory = new MemoryGitHub({
    repo: { url: "https://github.example/owner/repo" },
    prs: { 41: { state: "OPEN", isDraft: true, headRefName: "feat/a" }, 42: { state: "MERGED" } },
    issues: { "owner/repo#7": { title: "", state: "closed", comments: [], assignees: [] } },
  })
  const refs = withGitHub(memory, () => new PrLookup("/repo", "number,state").refs([41, 42, 7, 99]))
  assert.deepEqual(
    [...refs],
    [
      [41, { kind: "pr", state: "OPEN", draft: true, head: "feat/a" }],
      [42, { kind: "pr", state: "MERGED", draft: false, head: "" }],
      [7, { kind: "issue", state: "CLOSED", draft: false, head: "" }],
    ],
  )
  assert.deepEqual(
    memory.calls.map(({ method }) => method),
    ["repos.info", "pulls.refsByNumbers"],
  )
})

test("실패한 묶음 조회의 출력을 읽지 못하면 아무 상태도 담지 않고 다시 묻지 않는다", () => {
  for (const stdout of ["", "{", '{"message":"Bad gateway"}']) assert.deepEqual(lookup(stdout), { states: [], calls: ["repos.info", "pulls.byNumbers"] })
})

test("묶음 응답에서 읽지 못한 이름은 빈 목록으로도 담지 않고 정상 이름만 담는다", () => {
  const pr = { number: 7, state: "OPEN" }
  const names = ["good", "bad", "empty"]
  const parsed = (repository: Record<string, unknown>) => [...parseHeads({ data: { repository: { h0: { nodes: [pr] }, h2: { nodes: [] }, ...repository } } }, names)]
  // PR 이 정말 없는 이름은 빈 목록으로 담는다. 담지 않은 이름은 부르는 쪽이 하나씩 다시 읽는다
  const rest = [
    ["good", [pr]],
    ["empty", []],
  ]
  const broken: [string, Record<string, unknown>][] = [
    ["별칭 없음", {}],
    ["별칭이 null", { h1: null }],
    ["nodes 가 null", { h1: { nodes: null } }],
    ["nodes 에 null", { h1: { nodes: [pr, null] } }],
  ]
  for (const [why, repository] of broken) assert.deepEqual(parsed(repository), rest, why)
  for (const data of [null, {}, { data: null }, { data: { repository: null } }]) assert.deepEqual([...parseHeads(data, names)], [], JSON.stringify(data))
})
