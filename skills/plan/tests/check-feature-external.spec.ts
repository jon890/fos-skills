// check_feature 가 다른 저장소의 스펙을 `<저장소>:<경로>@<커밋>` 으로 읽는 경계 테스트.
// 임시 부모 폴더에 계획 저장소와 스펙 저장소를 형제로 만들고, 계획 저장소에서 명령을 부른다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { FEATURE, git, run, tempDir, type Result, VALID, write } from "./helpers.ts"

const SPEC_PATH = "docs/features/cancel/spec.md"

type Pair = { home: string; other: string; sha: string; ref: string }

// 부모 폴더 아래 home(계획 저장소)과 assistant(스펙 저장소)를 만든다. 스펙은 커밋한 뒤 작업 트리에서 깨뜨린다
function pair(): Pair {
  const parent = tempDir("plan-external-")
  const home = join(parent, "home")
  const other = join(parent, "assistant")
  for (const dir of [home, other]) {
    write(join(dir, "README.md"), "x\n")
    git(dir, "init", "--quiet", "-b", "main")
    git(dir, "add", ".")
    git(dir, "commit", "--quiet", "-m", "init")
  }
  write(join(other, SPEC_PATH), VALID)
  git(other, "add", ".")
  git(other, "commit", "--quiet", "-m", "spec")
  const sha = git(other, "rev-parse", "HEAD").trim()
  // 커밋 뒤 바뀐 작업 트리 내용이 아니라 고정 커밋의 내용을 읽는지 보려고 작업 트리의 스펙을 비운다
  write(join(other, SPEC_PATH), "# 깨진 스펙\n")
  return { home, other, sha, ref: `assistant:${SPEC_PATH}@${sha}` }
}

const plan = (spec: string) => JSON.stringify({ spec, requirements: ["R1"], phases: [{ requirements: ["R1"] }] })

function check(cwd: string, ...args: string[]): Result {
  return run(FEATURE, { cwd, args })
}

test("다른 저장소의 스펙을 고정 커밋에서 읽어 스펙과 계획을 검사한다", () => {
  const { home, sha, ref } = pair()
  const alone = check(home, ref)
  assert.equal(alone.code, 0, alone.stdout + alone.stderr)
  write(join(home, "index.json"), plan(ref))
  const planned = check(home, ref, "--plan", "index.json")
  assert.equal(planned.code, 0, planned.stdout + planned.stderr)
  // 짧은 SHA 로 적어도 같은 커밋이면 같은 스펙으로 본다
  const short = `assistant:${SPEC_PATH}@${sha.slice(0, 7)}`
  assert.equal(check(home, short, "--plan", "index.json").code, 0)
})

test("고정한 다른 저장소의 스펙에 넘길 예외가 남아 있으면 막지 않고 경고한다", () => {
  const { home, other } = pair()
  const text = git(other, "show", `HEAD:${SPEC_PATH}`)
  write(join(other, SPEC_PATH), `${text}\n## 설계로 넘길 것\n- 동시에 취소하면 먼저 저장된 쪽을 따른다.\n`)
  git(other, "commit", "--quiet", "-am", "handoff")
  const ref = `assistant:${SPEC_PATH}@${git(other, "rev-parse", "HEAD").trim()}`
  write(join(home, "index.json"), plan(ref))
  const result = check(home, ref, "--plan", "index.json")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stderr, /경고: 스펙에 「설계로 넘길 것」 이 남아 있다/)
})

test("계획 저장소가 링크된 워크트리여도 주 checkout 옆의 저장소를 찾는다", () => {
  const { home, ref } = pair()
  const worktree = join(tempDir("plan-external-wt-"), "feature")
  git(home, "worktree", "add", "--quiet", "-b", "feature", worktree)
  const result = check(worktree, ref)
  assert.equal(result.code, 0, result.stdout + result.stderr)
})

test("계획의 spec 이 검사한 다른 저장소 스펙과 다른 커밋을 가리키면 막는다", () => {
  const { home, other, ref } = pair()
  write(join(other, SPEC_PATH), VALID)
  git(other, "commit", "--quiet", "-am", "again", "--allow-empty")
  const next = git(other, "rev-parse", "HEAD").trim()
  write(join(home, "index.json"), plan(`assistant:${SPEC_PATH}@${next}`))
  const result = check(home, ref, "--plan", "index.json")
  assert.equal(result.code, 1)
  assert.match(result.stdout, /검사한 스펙과 계획의 spec 이 다르다/)
})

test("다른 저장소 참조에 커밋이 빠지거나 SHA 가 아니면 이유와 함께 2 로 끝낸다", () => {
  const { home } = pair()
  const cases: [string, RegExp][] = [
    [`assistant:${SPEC_PATH}`, /커밋을 고정해/],
    [`assistant:${SPEC_PATH}@main`, /7~40자리 SHA/],
    [`assistant:${SPEC_PATH}@`, /7~40자리 SHA/],
  ]
  for (const [ref, reason] of cases) {
    const result = check(home, ref)
    assert.equal(result.code, 2, ref)
    assert.match(result.stderr, reason, ref)
  }
})

test("다른 저장소를 찾지 못하거나 커밋, 경로가 없으면 이유와 함께 2 로 끝낸다", () => {
  const { home, sha } = pair()
  const cases: [string, RegExp][] = [
    [`missing:${SPEC_PATH}@${sha}`, /저장소 missing 를 찾지 못했다/],
    [`assistant:${SPEC_PATH}@${"0".repeat(40)}`, /커밋 0+ 이 없다/],
    [`assistant:docs/none.md@${sha}`, /docs\/none\.md 이 없다/],
    [`assistant:../home/README.md@${sha}`, /루트 기준 상대경로/],
  ]
  for (const [ref, reason] of cases) {
    const result = check(home, ref)
    assert.equal(result.code, 2, ref)
    assert.match(result.stderr, reason, ref)
  }
})

test("저장소 안 상대경로 스펙은 예전처럼 읽고 저장소 밖 경로는 막는다", () => {
  const { home } = pair()
  write(join(home, SPEC_PATH), VALID)
  write(join(home, "index.json"), plan(SPEC_PATH))
  assert.equal(check(home, SPEC_PATH, "--plan", "index.json").code, 0)
  // 첫 `/` 뒤의 `:` 는 다른 저장소 참조가 아니라 파일 이름의 일부다
  write(join(home, "docs/a:b.md"), VALID)
  assert.equal(check(home, "docs/a:b.md").code, 0)
  const outside = check(home, "../assistant/README.md")
  assert.equal(outside.code, 2)
  assert.match(outside.stderr, /저장소 밖/)
})
