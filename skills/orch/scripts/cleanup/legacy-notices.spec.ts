// cleanup/legacy-notices.ts 가 휴지통이 다른 볼륨일 때도 옛 알림을 한 번만 알리고 옮기는지 본다. rename 을 EXDEV 로 실패하게 바꿔 다른 볼륨을 흉내 낸다.

import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { withRun } from "../lib/proc.ts"
import { migrateLegacyNotices } from "./legacy-notices.ts"

test("휴지통이 다른 볼륨이어도 옛 알림 파일을 옮기고 같은 알림을 다시 쌓지 않는다", () => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "legacy-notices-")))
  const repo = join(top, "repo")
  const trash = join(top, "trash")
  const state = (rel: string) => join(repo, ".orch/state", rel)
  const put = (rel: string, text: string) => {
    mkdirSync(dirname(state(rel)), { recursive: true })
    writeFileSync(state(rel), text)
  }
  put("loop-events/R.jsonl", [1, 2].map((seq) => JSON.stringify({ seq, kind: "OLD", text: `row ${seq}` })).join("\n"))
  put("loop-events/R.cursor", "1")
  put("loop-runs/R.json", JSON.stringify({ run: "R", handle: null, registered_at: new Date().toISOString() }))
  put("wait/a.json", "{}")
  const rename = fs.renameSync
  fs.renameSync = ((from: string, to: string) => {
    if (String(to).startsWith(trash)) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" })
    rename(from, to)
  }) as typeof fs.renameSync
  syncBuiltinESMExports()
  const git = (argv: string[]) => ({ code: argv.includes("rev-parse") ? 0 : 1, stdout: argv.includes("rev-parse") ? `${repo}/.git\n` : "", stderr: "", timedOut: false })
  try {
    for (let i = 0; i < 2; i++) withRun(git, () => migrateLegacyNotices(repo, trash, true, () => {}))
    for (const rel of ["loop-events/R.jsonl", "loop-events/R.cursor", "wait"]) assert.equal(existsSync(state(rel)), false, rel)
    assert.deepEqual(
      readdirSync(trash)
        .map((name) => name.replace(/\.\d+\.\d+$/, ""))
        .sort(),
      ["R.cursor", "R.jsonl", "wait"],
    )
    const items = (JSON.parse(readFileSync(state("notice-digest/R.json"), "utf8")) as { items: { kind: string; text: string }[] }).items
    assert.deepEqual(
      items.map(({ kind, text }) => [kind, text]),
      [["LEGACY-NOTICE", "OLD row 2"]],
    )
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
    rmSync(top, { recursive: true, force: true })
  }
})
