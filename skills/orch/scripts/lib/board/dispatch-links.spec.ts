// 이어 띄운 기록을 쓰고 따라가는 규칙. 임시 워크트리의 판정이 이 기록으로 옛 dispatch 의 뒤를 찾는다.
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { stateFile } from "../state-layout.ts"
import { relinkBoard } from "./board-relink.ts"
import { dispatchLinks, followDispatch, recordDispatchLink } from "./dispatch-links.ts"

let repo: string
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "dispatch-links-")))
  mkdirSync(join(repo, ".git"))
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

const links = () => stateFile(repo, "dispatch-links.jsonl")
const rows = () => links().read((path) => readFileSync(path, "utf8").split("\n").filter(Boolean))
const broken = (line: string) => links().write((path) => appendFileSync(path, `\n${line}\n`))

test("보드가 없어도 이어 띄운 기록을 남긴다", () => {
  assert.equal(relinkBoard(repo, join(repo, "wt"), null, "ctx_a", "ctx_b"), null)
  assert.deepEqual(followDispatch(repo, "ctx_a"), ["ctx_a", "ctx_b"])
})

test("여러 번 이어 띄웠으면 마지막 것까지 따라가고, 관계없는 연결은 넣지 않는다", () => {
  recordDispatchLink(repo, "ctx_a", "ctx_b")
  recordDispatchLink(repo, "ctx_x", "ctx_y")
  recordDispatchLink(repo, "ctx_b", "ctx_c")
  assert.deepEqual(followDispatch(repo, "ctx_a"), ["ctx_a", "ctx_b", "ctx_c"])
  assert.deepEqual(followDispatch(repo, "ctx_c"), ["ctx_c"])
})

test("끝난 dispatch 에 보낸 글은 연결 종류를 남기고 이어 띄운 기록은 종류를 남기지 않는다", () => {
  recordDispatchLink(repo, "ctx_a", "ctx_b", "message")
  recordDispatchLink(repo, "ctx_b", "ctx_c")
  assert.deepEqual(dispatchLinks(repo).links, [
    { before: "ctx_a", after: "ctx_b", kind: "message" },
    { before: "ctx_b", after: "ctx_c" },
  ])
})

test("같은 연결은 한 번만 적고, 앞 dispatch 를 모르거나 같은 dispatch 면 적지 않는다", () => {
  recordDispatchLink(repo, "ctx_a", "ctx_b")
  recordDispatchLink(repo, "ctx_a", "ctx_b")
  recordDispatchLink(repo, "", "ctx_b")
  recordDispatchLink(repo, "ctx_b", "ctx_b")
  assert.equal(rows().length, 1)
})

test("이어질 수 있는 줄이 손상됐으면 이어진 것이 없다고 읽지 않고 던진다", () => {
  recordDispatchLink(repo, "ctx_a", "ctx_b")
  broken('{"at":"2026-12-01T00:00:00Z","before":"ctx_z","aft')
  assert.deepEqual(followDispatch(repo, "ctx_a"), ["ctx_a", "ctx_b"])
  assert.throws(() => followDispatch(repo, "ctx_z"), /손상된 줄/)
  broken('{"at":"2026-')
  assert.throws(() => followDispatch(repo, "ctx_a"), /손상된 줄/)
})
