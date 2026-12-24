// pr-review 의 fold_fixup 명령 경계 테스트. main 을 부르고 git 을 메모리 가짜로 대신해 어떤 git 명령을 어떤 순서로 부르고 무엇으로 끝나는지 본다.
// 접기 자체(fixup 커밋을 대상 밑으로 옮겨 합치고, 스테이징하지 않은 변경을 되살리는 것)는 git 의 rebase --autosquash --autostash 가 맡는다.
// 그래서 그 옵션과 편집기를 막는 환경을 넘기는지만 본다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { describe, test, type TestContext } from "node:test"
import { main } from "../scripts/fold_fixup.ts"
import { call, type Answer } from "./helpers.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = main
// ──

const A = "a".repeat(40)
const B = "b".repeat(40)
const C = "c".repeat(40)

// a, b, c 세 커밋이 선형으로 쌓인 저장소. HEAD 는 c, 루트는 a 다. 스테이징한 변경이 있다.
// over 로 명령 하나의 답을 바꾼다. 열쇠는 `git` 뒤 인자를 공백으로 이은 것이다
function repo(t: TestContext, over: Record<string, Answer> = {}) {
  const names: Record<string, string> = { HEAD: C, "HEAD~1": B, "HEAD~2": A, [A]: A, [B]: B, [C]: C }
  const parents: Record<string, string> = { [B]: A, [C]: B }
  const calls: { args: string[]; editor?: string; sequence?: string }[] = []
  const answer = (args: string[]): Answer => {
    const key = args.join(" ")
    if (key in over) return over[key]
    const rev = /^rev-parse --verify --quiet (.+)\^\{commit\}$/.exec(key)
    if (rev) return names[rev[1]] ? { stdout: `${names[rev[1]]}\n` } : { code: 1 }
    const parent = /^rev-parse --verify --quiet (.+)\^$/.exec(key)
    if (parent) return parents[parent[1]] ? { stdout: `${parents[parent[1]]}\n` } : { code: 128 }
    if (key === "rev-parse HEAD") return { stdout: `${C}\n` }
    if (key === "diff --cached --quiet") return { code: 1 }
    if (key.startsWith("merge-base --is-ancestor ")) return {}
    if (key.startsWith("rev-list --merges ")) return {}
    if (key.startsWith("commit ") || key.startsWith("rebase ")) return {}
    throw new Error(`가짜 git 이 모르는 명령: git ${key}`)
  }
  const fold = (...args: string[]) =>
    call(t, COMMAND, args, {
      spawn: (argv, env) => {
        assert.equal(argv[0], "git")
        calls.push({ args: argv.slice(1), editor: env.GIT_EDITOR, sequence: env.GIT_SEQUENCE_EDITOR })
        return answer(argv.slice(1))
      },
    })
  // 이력이나 작업 트리를 바꾸는 명령만 고른다
  const writes = () => calls.filter(({ args }) => args[0] === "commit" || args[0] === "rebase").map(({ args }) => args.join(" "))
  return { fold, calls, writes }
}

describe("fold_fixup", () => {
  test("앞 커밋에 접으면 fixup 커밋을 만들고 그 부모부터 편집기 없이 autosquash rebase 한다", (t) => {
    const r = repo(t)
    const done = r.fold(B)
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(r.writes(), [`commit --fixup=${B} --quiet`, `rebase -i --autosquash --autostash ${B}^`])
    const rebase = r.calls.find(({ args }) => args[0] === "rebase")!
    assert.deepEqual([rebase.editor, rebase.sequence], ["true", "true"])
  })

  test("성공하면 받은 인자 그대로 한 줄을 낸다", (t) => {
    const r = repo(t)
    const done = r.fold("HEAD~1")
    assert.deepEqual([done.code, done.stdout], [0, "접었다: HEAD~1 의 새 해시는 git log 로 다시 읽는다\n"])
    assert.deepEqual(r.writes(), [`commit --fixup=${B} --quiet`, `rebase -i --autosquash --autostash ${B}^`])
  })

  test("HEAD 가 원인이면 rebase 없이 amend 하고 git commit 의 출력과 종료 코드를 그대로 낸다", (t) => {
    const r = repo(t, { "commit --amend --no-edit": { stdout: "[main 1234567] add c\n" } })
    const done = r.fold(C)
    assert.deepEqual([done.code, done.stdout], [0, "[main 1234567] add c\n"])
    assert.deepEqual(r.writes(), ["commit --amend --no-edit"])

    const failed = repo(t, { "commit --amend --no-edit": { code: 5 } })
    assert.equal(failed.fold("HEAD").code, 5)
  })

  test("루트 커밋이 원인이면 부모가 없어 --root 로 rebase 한다", (t) => {
    const r = repo(t)
    const done = r.fold(A)
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(r.writes(), [`commit --fixup=${A} --quiet`, "rebase -i --autosquash --autostash --root"])
  })

  test("스테이징한 변경이 없으면 아무것도 쓰지 않고 2", (t) => {
    const r = repo(t, { "diff --cached --quiet": { code: 0 } })
    const done = r.fold(B)
    assert.deepEqual([done.code, done.stdout], [2, ""])
    assert.match(done.stderr, /스테이징된 변경이 없다/)
    assert.deepEqual(r.writes(), [])
  })

  test("모르는 커밋이면 2", (t) => {
    const r = repo(t)
    const done = r.fold("nope")
    assert.equal(done.code, 2)
    assert.match(done.stderr, /커밋을 찾을 수 없다: nope/)
    assert.deepEqual(r.writes(), [])
  })

  test("원인이 HEAD 의 조상이 아니면 2", (t) => {
    const r = repo(t, { [`merge-base --is-ancestor ${B} ${C}`]: { code: 1 } })
    const done = r.fold(B)
    assert.equal(done.code, 2)
    assert.match(done.stderr, /원인 커밋이 HEAD 의 조상이 아니다/)
    assert.deepEqual(r.writes(), [])
  })

  test("범위에 머지 커밋이 있으면 2 로 거부하고 이력을 건드리지 않는다", (t) => {
    const r = repo(t, { [`rev-list --merges ${A}..HEAD`]: { stdout: `${C}\n` } })
    const done = r.fold(A)
    assert.equal(done.code, 2, done.stderr)
    assert.match(done.stderr, /머지 커밋이 있어 접을 수 없다/)
    assert.deepEqual(r.writes(), [])
  })

  test("원인 커밋이 머지 커밋이면 2 로 거부하고 이력을 건드리지 않는다", (t) => {
    const r = repo(t, { [`rev-list --merges --no-walk ${B}`]: { stdout: `${B}\n` } })
    const done = r.fold(B)
    assert.equal(done.code, 2, done.stderr)
    assert.match(done.stderr, /원인 커밋이 머지 커밋이라 접을 수 없다/)
    assert.deepEqual(r.writes(), [])
  })

  test("rebase 가 충돌하면 rebase --abort 로 되돌리고 fixup 커밋을 HEAD 에 남긴 채 1", (t) => {
    const r = repo(t, { [`rebase -i --autosquash --autostash ${B}^`]: { code: 1 } })
    const done = r.fold(B)
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stderr, /rebase 가 충돌해 중단했다/)
    assert.deepEqual(r.writes(), [`commit --fixup=${B} --quiet`, `rebase -i --autosquash --autostash ${B}^`, "rebase --abort"])
  })

  test("HEAD 를 읽지 못하거나 fixup 커밋이 실패하면 그 git 의 종료 코드로 끝나고 rebase 하지 않는다", (t) => {
    const head = repo(t, { "rev-parse HEAD": { code: 128 } })
    assert.equal(head.fold(B).code, 128)
    assert.deepEqual(head.writes(), [])

    const fixup = repo(t, { [`commit --fixup=${B} --quiet`]: { code: 7 } })
    assert.equal(fixup.fold(B).code, 7)
    assert.deepEqual(fixup.writes(), [`commit --fixup=${B} --quiet`])
  })

  test("인자 수가 틀리면 git 을 부르지 않고 2 와 사용법", (t) => {
    const r = repo(t)
    for (const args of [[], ["a", "b"]]) {
      const done = r.fold(...args)
      assert.deepEqual([done.code, done.stdout], [2, ""])
      assert.match(done.stderr, /fold_fixup\.\w+ <원인커밋>/)
    }
    assert.deepEqual(r.calls, [])
  })
})
