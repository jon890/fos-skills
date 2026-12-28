// PR 여럿의 HEAD 가 정하는 값을 읽는 GraphQL 응답(pr-queries.ts 의 parseHeadFacts)에서 믿을 수 없는 것을 버리는지 본다
import assert from "node:assert/strict"
import { test } from "node:test"
import { headFactsQuery, parseHeadFacts } from "./pr-queries.ts"

const HEAD = "a".repeat(40)
const OLD = "c".repeat(40)
const BASE = "b".repeat(40)

const files = (...rows: [path: string, changeType: string][]) => ({ totalCount: rows.length, nodes: rows.map(([path, changeType]) => ({ path, changeType })) })

const node = (over: object = {}) => ({
  state: "OPEN",
  headRefOid: HEAD,
  baseRefName: "main",
  changedFiles: 1,
  baseRef: { target: { oid: BASE } },
  files: files(["a.ts", "MODIFIED"]),
  commits: { nodes: [{ commit: { oid: OLD } }, { commit: { oid: HEAD } }] },
  tip: { nodes: [{ commit: { oid: HEAD, checkSuites: { nodes: [{ workflowRun: { databaseId: 9, event: "dynamic", workflow: { databaseId: 3 } } }, { workflowRun: null }] } } }] },
  ...over,
})

const parse = (over?: object) => parseHeadFacts({ data: { repository: { n0: node(over) } } }, [7]).get(7)

test("한 응답에서 상태, HEAD, 기준 커밋, 파일, 최근 커밋, 실행의 종류를 읽는다", () => {
  assert.deepEqual(parse(), {
    state: "OPEN",
    facts: { head: HEAD, base: "main", baseSha: BASE, files: [{ filename: "a.ts", status: "modified" }], commits: [OLD, HEAD], runs: { 9: { event: "dynamic", workflow: 3 } } },
  })
  assert.equal(headFactsQuery("o", "r", [7, 8]).match(/pullRequest\(number: \d+\)/g)?.length, 2)
})

test("커밋 목록의 끝이 HEAD 가 아니면 push 를 다 반영하지 않은 응답이라 상태만 쓴다", () => {
  assert.deepEqual(parse({ commits: { nodes: [{ commit: { oid: OLD } }] } }), { state: "OPEN", facts: null })
  assert.deepEqual(parse({ tip: { nodes: [{ commit: { oid: OLD, checkSuites: { nodes: [] } } }] } }), { state: "OPEN", facts: null })
  assert.deepEqual(parse({ baseRef: null }), { state: "OPEN", facts: null }, "기준 브랜치가 지워졌다")
})

test("파일이 잘렸거나 이름을 바꾼 파일이 있거나 하나도 없으면 파일 목록을 주지 않는다", () => {
  for (const over of [
    { changedFiles: 101, files: { ...files(["a.ts", "MODIFIED"]), totalCount: 101 } },
    { changedFiles: 2 },
    { files: files(["a.ts", "RENAMED"]) },
    { files: files(["a.ts", "COPIED"]) },
    { files: files(["a.ts", "모르는 종류"]) },
    { changedFiles: 0, files: files() },
  ]) {
    assert.equal(parse(over)?.facts?.files, null, JSON.stringify(over))
    assert.deepEqual(parse(over)?.facts?.commits, [OLD, HEAD])
  }
})

test("답에 없는 번호는 담지 않는다", () => {
  assert.equal(parseHeadFacts({ data: { repository: { n0: null } } }, [7]).size, 0)
  assert.equal(parseHeadFacts({ message: "Bad gateway" }, [7]).size, 0)
})
