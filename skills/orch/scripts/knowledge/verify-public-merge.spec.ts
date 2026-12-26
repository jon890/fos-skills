// 공개 지식 머지 검사 진입점(knowledge/verify-public-merge.ts)을 가짜 git 으로 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { test as nodeTest } from "node:test"
import { docPath, renderDoc } from "../core/knowledge-public.ts"
import { withRun } from "../lib/proc.ts"
import { PublicGit } from "../../tests/helpers/public-git.ts"
import { main } from "./verify-public-merge.ts"

let fake: PublicGit

const test = (name: string, body: () => void) =>
  nodeTest(name, () => {
    fake = new PublicGit()
    withRun(fake.runner, body)
  })

const call = (argv: string[]) => {
  const lines: string[] = []
  const code = main(argv, (line) => lines.push(line))
  return { code, lines }
}

const doc = (context: string) => fake.doc(renderDoc({ topic: "Codex 리뷰", verified: "2026-12-16", context: [context], evidence: ["https://example.com/docs 공식 문서"] }))
const A = docPath("codex-리뷰")

test("실제 base 와 head 커밋, 합친 트리를 결과 줄에 적고 통과와 공개 경로 없음은 0 으로 끝낸다", () => {
  const base = fake.commit({})
  const head = fake.commit({ [A]: doc("리뷰 설정은 Settings 에 있다") }, [base], "docs: 공개")
  const got = call(["--repo", "/r", "--base", base, "--head", head])
  assert.equal(got.code, 0)
  assert.match(got.lines[0], new RegExp(`^KNOWLEDGE-PUBLIC-MERGE pass base=${base} head=${head} tree=[0-9a-f]{40} paths=${A}$`))
  const other = fake.commit({ "README.md": fake.doc("x") }, [base], "docs: readme")
  assert.deepEqual(call(["--repo", "/r", "--base", base, "--head", other]), { code: 0, lines: [`KNOWLEDGE-PUBLIC-MERGE none base=${base} head=${other}`] })
})

test("위반은 1, 검사 불가와 커밋을 찾지 못한 경우는 3 으로 끝내 성공 상태를 내지 않는다", () => {
  const base = fake.commit({})
  const bad = fake.commit({ [A]: doc("관리 화면은 10.1.2.3 이다") }, [base], "docs: 공개")
  const blocked = call(["--repo", "/r", "--base", base, "--head", bad])
  assert.equal(blocked.code, 1)
  assert.match(blocked.lines[0], /^KNOWLEDGE-PUBLIC-MERGE blocked /)
  assert.doesNotMatch(blocked.lines[0], /10\.1\.2\.3/)
  assert.equal(call(["--repo", "/r", "--base", base, "--head", "f".repeat(40)]).code, 3)
  fake.fail.add("merge-tree")
  const unknown = call(["--repo", "/r", "--base", base, "--head", bad])
  assert.equal(unknown.code, 3)
  assert.match(unknown.lines[0], /^KNOWLEDGE-PUBLIC-MERGE unknown .*합친 트리를 계산하지 못했다/)
})

test("base 나 head 가 빠지거나 모르는 옵션이면 사용법 오류 2 다", () => {
  assert.equal(call(["--base", "a"]).code, 2)
  assert.equal(call(["--base", "a", "--head", "b", "--force"]).code, 2)
})
