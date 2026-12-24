// PR 번호의 묶음 조회가 일부만 성공했을 때를 본다. 정리가 쓰는 전체 흐름은 cleanup/cleanup-sweep-state.spec.ts 가 본다
import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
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

test("실패한 묶음 조회의 출력을 읽지 못하면 아무 상태도 담지 않고 다시 묻지 않는다", () => {
  for (const stdout of ["", "{", '{"message":"Bad gateway"}']) assert.deepEqual(lookup(stdout), { states: [], calls: ["repos.info", "pulls.byNumbers"] })
})
