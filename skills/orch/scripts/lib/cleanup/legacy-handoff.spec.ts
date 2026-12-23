// lib/cleanup/legacy-handoff.ts 를 임시 orch 폴더(ORCH_DIR)로 돌려 본다. 휴지통도 임시 폴더다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { RetentionCandidate } from "./folder-retention.ts"
import { legacyHandoffRefusal, legacyHandoffRefusals, migrateLegacyHandoff, movesFile, pruneMoves, readMoves, REAPPEARED } from "./legacy-handoff.ts"

let root: string
let orch: string
let trash: string
let saved: string | undefined

function make(rel: string, text = "본문"): string {
  const file = join(orch, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

// pr-77 만 정리할 것이라 고르는 판정
function closed77(dir: string): RetentionCandidate[] {
  const path = join(dir, "pr-77")
  return existsSync(path) ? [{ path, rel: "pr-77", reason: "pr-closed", pr: 77 }] : []
}

function migrate(apply: boolean, judge: (dir: string) => RetentionCandidate[] | null = closed77): string[] {
  const lines: string[] = []
  migrateLegacyHandoff(root, { apply, trash, log: (line) => lines.push(line), judge, why: (c) => `PR #${c.pr} 이 닫혔다` })
  return lines
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "legacy-handoff-")))
  orch = join(root, ".orch")
  trash = join(root, "trash")
  saved = process.env.ORCH_DIR
  process.env.ORCH_DIR = orch
})

afterEach(() => {
  if (saved === undefined) delete process.env.ORCH_DIR
  else process.env.ORCH_DIR = saved
  rmSync(root, { recursive: true, force: true })
})

describe("옛 handoff 옮기기", () => {
  test("미리 보기는 옮길 목록만 내고 파일과 대응 기록을 바꾸지 않는다", () => {
    const body = make("handoff/pending/wt-a/body.md")
    const closed = make("handoff/pr-77/reply.md")
    const lines = migrate(false)
    assert.deepEqual(lines, [`옛 handoff 를 휴지통으로 옮길 것 ${dirname(closed)}: PR #77 이 닫혔다`, `옛 handoff 를 옮길 것 ${body} -> ${join(orch, "from-workers/pending/wt-a/body.md")}`])
    assert.ok(existsSync(body))
    assert.ok(existsSync(closed))
    assert.equal(existsSync(String(movesFile(root))), false)
  })

  test("--apply 는 정리할 것을 휴지통으로, 나머지를 같은 상대 경로로 옮기고 파일마다 대응을 남긴 뒤 옛 폴더를 지운다", () => {
    const body = make("handoff/pending/wt-a/body.md", "새 본문")
    const loose = make("handoff/note.md", "메모")
    const closed = make("handoff/pr-77/reply.md", "닫힌 PR")
    const lines = migrate(true)
    const moved = join(orch, "from-workers/pending/wt-a/body.md")
    const trashed = join(trash, "handoff/pr-77/reply.md")
    assert.equal(readFileSync(moved, "utf8"), "새 본문")
    assert.equal(readFileSync(join(orch, "from-workers/note.md"), "utf8"), "메모")
    assert.equal(readFileSync(trashed, "utf8"), "닫힌 PR")
    assert.equal(existsSync(join(orch, "handoff")), false, "빈 옛 폴더는 지운다")
    assert.ok(lines.includes(`옛 handoff 옮김 ${body} -> ${moved}`), lines.join("\n"))
    assert.ok(lines.includes(`옛 handoff 휴지통으로 옮김 ${dirname(closed)} -> ${dirname(trashed)}: PR #77 이 닫혔다`), lines.join("\n"))
    const moves = readMoves(root)!.moves.map(({ from, to, trashed: t }) => ({ from, to, trashed: t }))
    assert.deepEqual(moves, [
      { from: closed, to: trashed, trashed: true },
      { from: loose, to: join(orch, "from-workers/note.md"), trashed: undefined },
      { from: body, to: moved, trashed: undefined },
    ])
  })

  test("새 자리에 같은 이름이 있으면 확장자 앞에 번호를 넣어 덮어쓰지 않는다", () => {
    make("from-workers/pending/wt-a/body.md", "먼저 있던 본문")
    make("handoff/pending/wt-a/body.md", "옛 본문")
    migrate(true)
    assert.equal(readFileSync(join(orch, "from-workers/pending/wt-a/body.md"), "utf8"), "먼저 있던 본문")
    assert.equal(readFileSync(join(orch, "from-workers/pending/wt-a/body.2.md"), "utf8"), "옛 본문")
    assert.equal(readMoves(root)!.moves[0].to, join(orch, "from-workers/pending/wt-a/body.2.md"))
  })

  test("PR 상태를 읽지 못해 판정이 null 이면 휴지통 없이 모두 새 자리로 옮긴다", () => {
    make("handoff/pr-77/reply.md")
    migrate(true, () => null)
    assert.ok(existsSync(join(orch, "from-workers/pr-77/reply.md")))
    assert.equal(existsSync(trash), false)
  })

  test("옮긴 뒤 옛 폴더가 다시 생기면 경고 한 줄을 먼저 내고 같은 방법으로 옮긴다", () => {
    make("handoff/pending/wt-a/body.md")
    assert.equal(migrate(true)[0].startsWith("경고"), false, "처음 옮길 때는 경고하지 않는다")
    const again = make("handoff/pending/wt-b/late.md")
    const lines = migrate(true)
    assert.equal(lines[0], REAPPEARED)
    assert.equal(existsSync(again), false)
    assert.ok(existsSync(join(orch, "from-workers/pending/wt-b/late.md")))
    assert.equal(readMoves(root)!.moves.length, 2, "대응 기록은 이어 붙인다")
  })

  test("옛 폴더가 없으면 아무 줄도 내지 않는다", () => {
    assert.deepEqual(migrate(true), [])
  })
})

describe("대응 기록 정리", () => {
  test("새 자리 파일이 없어진 대응만 지우고 모두 없어지면 기록 파일을 지운다", () => {
    make("handoff/pending/wt-a/a.md")
    make("handoff/pending/wt-a/b.md")
    migrate(true)
    rmSync(join(orch, "from-workers/pending/wt-a/a.md"))
    pruneMoves(root)
    assert.deepEqual(
      readMoves(root)!.moves.map(({ to }) => to),
      [join(orch, "from-workers/pending/wt-a/b.md")],
    )
    rmSync(join(orch, "from-workers/pending/wt-a/b.md"))
    pruneMoves(root)
    assert.equal(existsSync(String(movesFile(root))), false)
  })
})

describe("옛 경로 거절", () => {
  test("옮긴 파일은 새 경로를, 휴지통으로 간 파일은 휴지통 경로를, 대응이 없으면 새 폴더를 알린다", () => {
    const body = make("handoff/pending/wt-a/body.md")
    const closed = make("handoff/pr-77/reply.md")
    migrate(true)
    assert.equal(legacyHandoffRefusal(body, root), `옛 handoff/ 경로다: ${body}. 옮긴 곳: ${join(orch, "from-workers/pending/wt-a/body.md")}`)
    assert.equal(legacyHandoffRefusal(closed, root), `옛 handoff/ 경로다: ${closed}. 휴지통으로 옮겼다: ${join(trash, "handoff/pr-77/reply.md")}`)
    const unknown = join(orch, "handoff/pending/wt-z/x.md")
    assert.equal(legacyHandoffRefusal(unknown, root), `옛 handoff/ 는 더 읽지 않는다: ${unknown}. ${join(orch, "from-workers")}/ 아래를 쓴다`)
  })

  test("같은 옛 경로가 다시 생겨 두 번 옮겨졌으면 가장 최근에 옮긴 곳을 알린다", () => {
    const body = make("handoff/pending/wt-a/body.md", "첫 본문")
    migrate(true)
    make("handoff/pending/wt-a/body.md", "새 본문")
    migrate(true)
    const latest = join(orch, "from-workers/pending/wt-a/body.2.md")
    assert.equal(readFileSync(latest, "utf8"), "새 본문")
    assert.equal(legacyHandoffRefusal(body, root), `옛 handoff/ 경로다: ${body}. 옮긴 곳: ${latest}`)
  })

  test("새 폴더와 다른 폴더의 handoff 이름은 거절하지 않는다", () => {
    assert.equal(legacyHandoffRefusal(join(orch, "from-workers/pending/wt-a/body.md"), root), null)
    assert.equal(legacyHandoffRefusal(join(root, "docs/handoff/x.md"), root), null)
    assert.equal(legacyHandoffRefusal(join(orch, "state/handoffs/ho-1.json"), root), null)
  })

  test("글 안의 절대경로 가운데 옛 폴더 안의 것만 문구로 돌려준다", () => {
    const old = join(orch, "handoff/pr-12/body.md")
    const text = `본문: ${old}. 다른 파일: ${join(orch, "from-workers/pr-12/a.md")} 와 handoff/pr-12/b.md`
    assert.deepEqual(legacyHandoffRefusals(text, root), [`옛 handoff/ 는 더 읽지 않는다: ${old}. ${join(orch, "from-workers")}/ 아래를 쓴다`])
    assert.deepEqual(legacyHandoffRefusals("경로 없는 글", root), [])
  })
})
