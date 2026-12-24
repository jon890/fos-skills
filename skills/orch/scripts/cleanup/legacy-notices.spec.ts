// cleanup/legacy-notices.ts 가 휴지통이 다른 볼륨일 때도 옛 알림을 한 번만 알리고 옮기는지 본다. rename 을 실패하게 바꿔 다른 볼륨과 쓸 수 없는 휴지통을 흉내 낸다.

import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { withRun } from "../lib/proc.ts"
import { migrateLegacyNotices } from "./legacy-notices.ts"

const rename = fs.renameSync
let top: string
let repo: string
let trash: string
let logs: string[]

const state = (rel: string) => join(repo, ".orch/state", rel)

// 휴지통으로 옮기는 rename 만 code 로 실패하게 한다. null 이면 성공한다
function failMoves(code: string | null): void {
  fs.renameSync = ((from: string, to: string) => {
    if (code && String(to).startsWith(trash)) throw Object.assign(new Error(`${code}: rename`), { code })
    rename(from, to)
  }) as typeof fs.renameSync
  syncBuiltinESMExports()
}

function migrate(): void {
  const git = (argv: string[]) => ({ code: argv.includes("rev-parse") ? 0 : 1, stdout: argv.includes("rev-parse") ? `${repo}/.git\n` : "", stderr: "", timedOut: false })
  withRun(git, () => migrateLegacyNotices(repo, trash, true, (line) => logs.push(line)))
}

const digest = () => (JSON.parse(readFileSync(state("notice-digest/R.json"), "utf8")) as { items: { kind: string; text: string }[] }).items.map(({ kind, text }) => [kind, text])

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "legacy-notices-")))
  repo = join(top, "repo")
  trash = join(top, "trash")
  logs = []
  const put = (rel: string, text: string) => {
    mkdirSync(dirname(state(rel)), { recursive: true })
    writeFileSync(state(rel), text)
  }
  put("loop-events/R.jsonl", [1, 2].map((seq) => JSON.stringify({ seq, kind: "OLD", text: `row ${seq}` })).join("\n"))
  put("loop-events/R.cursor", "1")
  put("loop-runs/R.json", JSON.stringify({ run: "R", handle: null, registered_at: new Date().toISOString() }))
  put("wait/a.json", "{}")
})

afterEach(() => {
  failMoves(null)
  rmSync(top, { recursive: true, force: true })
})

test("휴지통이 다른 볼륨이어도 옛 알림 파일을 옮기고 같은 알림을 다시 쌓지 않는다", () => {
  failMoves("EXDEV")
  for (let i = 0; i < 2; i++) migrate()
  for (const rel of ["loop-events/R.jsonl", "loop-events/R.cursor", "wait"]) assert.equal(existsSync(state(rel)), false, rel)
  assert.deepEqual(
    readdirSync(trash)
      .map((name) => name.replace(/\.\d+\.\d+$/, ""))
      .sort(),
    ["R.cursor", "R.jsonl", "wait"],
  )
  assert.deepEqual(digest(), [["LEGACY-NOTICE", "OLD row 2"]])
})

test("휴지통에 쓰지 못하면 남긴 이유를 내고 정리를 계속하며, 다음 정리에서 같은 알림을 다시 쌓지 않는다", () => {
  failMoves("EACCES")
  for (let i = 0; i < 2; i++) migrate()
  assert.ok(existsSync(state("loop-events/R.jsonl")) && existsSync(state("wait/a.json")))
  assert.ok(
    logs.some((line) => line.startsWith(`LEGACY-STATE-KEEP ${state("loop-events/R.jsonl")}: `)),
    logs.join("\n"),
  )
  assert.deepEqual(digest(), [["LEGACY-NOTICE", "OLD row 2"]])
  failMoves(null)
  migrate()
  assert.equal(existsSync(state("loop-events/R.jsonl")), false)
  assert.deepEqual(digest(), [["LEGACY-NOTICE", "OLD row 2"]])
})

test("읽은 자리를 적지 못하면 알림을 쌓지 않고 남긴 이유를 낸다", () => {
  // 폴더라 파일로 쓸 수 없다
  rmSync(state("loop-events/R.cursor"))
  mkdirSync(state("loop-events/R.cursor"))
  const read = fs.readFileSync
  fs.readFileSync = ((file: string, ...rest: []) => (String(file).endsWith("R.cursor") ? "1" : read(file, ...rest))) as typeof fs.readFileSync
  syncBuiltinESMExports()
  try {
    for (let i = 0; i < 2; i++) migrate()
  } finally {
    fs.readFileSync = read
    syncBuiltinESMExports()
  }
  assert.ok(
    logs.some((line) => line.startsWith(`LEGACY-STATE-KEEP ${state("loop-events/R.jsonl")}: `)),
    logs.join("\n"),
  )
  assert.ok(existsSync(state("loop-events/R.jsonl")))
  assert.equal(existsSync(state("notice-digest/R.json")), false)
  assert.equal(existsSync(state("wait")), false, "다른 정리는 계속한다")
})
