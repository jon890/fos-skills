// 받는 쪽 공개 처리 기록(lib/records/knowledge-public-store.ts)의 중복과 충돌 판정, 요청 종결 판정, 잠금 안 쓰기를 본다(스펙 REQ7, REQ9, DECISION15).
// 파일은 임시 폴더의 .orch 아래에만 쓴다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { candidatesHash, type Payload, type PayloadCandidate } from "../../core/knowledge-public.ts"
import { withRun } from "../proc.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import { candidateKey, closeCandidate, emptyStore, readStore, registerRequest, requestBaseMerge, requestResults, requestSettled, storeFile, updateStore } from "./knowledge-public-store.ts"

const SOURCE = "/repos/notes"
const fact = (text: string) => ({ date: "2026-12-16", fact: text, source: "https://example.com/docs" })
const cand = (id: string, text = `${id} 사실`): PayloadCandidate => ({ id, layer: "공개", topic: `${id} 주제`, kind: "새 사실", fix: "", facts: [fact(text)] })

function payload(bundle: string, candidates: PayloadCandidate[]): Payload {
  return { kind: "orch-knowledge-public", version: 1, bundle, deliveryId: `knowledge-public-${bundle}-1`, source: { repo: SOURCE, run: "run_s" }, candidates, hash: candidatesHash(candidates) }
}

test("새 후보는 묶음이 맡고, 다른 날 같은 후보가 다시 오면 앞 처리를 참조해 새 묶음에 넣지 않는다", () => {
  const store = emptyStore()
  const first = registerRequest(store, { number: 1, payload: payload("2026-12-16", [cand("a"), cand("b")]), excluded: {} })
  assert.deepEqual(first, { kind: "created", bundle: `${SOURCE}\0${"2026-12-16"}`, fresh: ["a", "b"], referenced: [], conflicts: [] })
  const again = registerRequest(store, { number: 2, payload: payload("2026-12-17", [cand("a"), cand("c")]), excluded: {} })
  assert.equal(again.kind, "created")
  assert.deepEqual(again.kind === "created" && [again.fresh, again.referenced], [["c"], ["a"]])
  assert.deepEqual(
    store.bundles[`${SOURCE}\0${"2026-12-17"}`].candidates.map((c) => c.id),
    ["c"],
    "앞 묶음이 맡은 후보는 새 묶음이 다시 맡지 않는다",
  )
  assert.deepEqual(registerRequest(store, { number: 2, payload: payload("2026-12-17", [cand("a")]), excluded: {} }), { kind: "existing", bundle: `${SOURCE}\0${"2026-12-17"}` })
})

test("같은 후보 id 의 내용이 바뀌어 오면 앞 기록을 그대로 두고 그 요청에서만 충돌로 닫는다", () => {
  const store = emptyStore()
  registerRequest(store, { number: 1, payload: payload("2026-12-16", [cand("a")]), excluded: {} })
  const before = JSON.stringify(store.candidates)
  const got = registerRequest(store, { number: 2, payload: payload("2026-12-17", [cand("a", "바뀐 사실")]), excluded: {} })
  assert.deepEqual(got.kind === "created" && got.conflicts, ["a"])
  assert.equal(JSON.stringify(store.candidates), before)
  assert.equal(requestResults(store, 2).get("a")?.status, "excluded")
  assert.equal(requestSettled(store, 2), true)
  assert.equal(requestSettled(store, 1), false, "앞 요청은 아직 진행 중이다")
})

test("요청은 모든 후보에 결과가 생겨야 닫을 수 있고, 참조한 후보는 앞 처리 결과로 답한다", () => {
  const store = emptyStore()
  registerRequest(store, { number: 1, payload: payload("2026-12-16", [cand("a"), cand("b")]), excluded: { z: { status: "excluded", note: "공개 층 후보가 아니다" } } })
  registerRequest(store, { number: 2, payload: payload("2026-12-17", [cand("a")]), excluded: {} })
  const bundle = store.bundles[`${SOURCE}\0${"2026-12-16"}`]
  closeCandidate(store, bundle, "a", { status: "merged", note: "https://github.com/o/r/pull/9" })
  assert.equal(requestSettled(store, 1), false)
  assert.equal(requestSettled(store, 2), true)
  assert.deepEqual(requestResults(store, 2).get("a"), { status: "merged", note: "https://github.com/o/r/pull/9" })
  closeCandidate(store, bundle, "b", { status: "excluded", note: "사용자가 뺐다" })
  assert.equal(requestSettled(store, 1), true)
  assert.deepEqual([...requestResults(store, 1).keys()].sort(), ["a", "b", "z"])
  closeCandidate(store, bundle, "a", { status: "unmerged", note: "다른 결과" })
  assert.equal(store.candidates[candidateKey(SOURCE, "a")].result?.status, "merged", "종결한 결과는 바꾸지 않는다")
})

let sandbox: string
let repo: string
beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "kp-store-")))
  repo = join(sandbox, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
})
afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

test("기록은 잠금 안에서 읽고 바뀌었을 때만 쓰며 깨진 기록은 예외로 알린다", () => {
  withRun(
    (argv, opts) => repoRunner(argv, opts, () => ({ code: 127, stdout: "", stderr: "refused", timedOut: false })),
    () => {
      updateStore(repo, (s) => registerRequest(s, { number: 1, payload: payload("2026-12-16", [cand("a")]), excluded: {} }))
      assert.equal(readStore(repo).requests["1"].bundle, `${SOURCE}\0${"2026-12-16"}`)
      assert.equal(requestBaseMerge(repo, "knowledge-public/none"), "unknown")
      writeFileSync(storeFile(repo), '{"version":2}')
      assert.throws(() => readStore(repo), /공개 처리 기록 꼴이 다르다/)
      assert.match(readFileSync(storeFile(repo), "utf8"), /"version":2/)
    },
  )
})
