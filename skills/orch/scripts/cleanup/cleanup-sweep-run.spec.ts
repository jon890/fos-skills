// cleanup-sweep.ts 의 명령 경계(사용법, 인자 오류, 요약 줄, 조회 실패, 예상하지 못한 예외)를 같은 프로세스에서 본다.
// 프로세스를 띄우지 않는다(사용자 결정 2026-12-14). 가짜 실행 파일을 평가한 결과가 실제로 띄운 결과와 같은지는
// modules/testkit/tests/inproc-bin.spec.ts 가 본다.
import assert from "node:assert/strict"
import { statSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { main, reportError } from "./cleanup-sweep.ts"
import { withCleanupGitHub } from "../../tests/fixtures/cleanup-github.ts"
import { callIn, fx, inWorld, REMOVE, save } from "../../tests/fixtures/cleanup-sweep.ts"

const trash = () => ["--trash", join(fx.tmp, "trash")]

test("cleanup 의 help 는 사용법과 종료 코드 0 이다", async () => {
  const done = await callIn(join(import.meta.dirname, "cleanup-sweep.ts"), ["--help"])
  assert.equal(done.status, 0, done.stderr)
  assert.match(done.stdout, /사용법:/)
})

test("cleanup 의 잘못된 인자는 사용법과 종료 코드 2 다", async () => {
  const done = await callIn(join(import.meta.dirname, "cleanup-sweep.ts"), ["--unknown-option"])
  assert.equal(done.status, 2)
  assert.match(done.stderr, /사용법:/)
})

test("cleanup 의 dry-run 은 저장소와 정리 요약을 낸다", async () => {
  save()
  const done = await callIn(join(import.meta.dirname, "cleanup-sweep.ts"), ["--repo", fx.repo, ...trash()])
  assert.equal(done.status, 0, done.stderr)
  assert.match(done.stdout, /cleanup-sweep dry-run:/)
})

test("cleanup 의 Orca 조회 실패는 stderr 와 종료 코드 2 다", async () => {
  fx.orcaFail = true
  save()
  const done = await callIn(join(import.meta.dirname, "cleanup-sweep.ts"), ["--repo", fx.repo, ...trash()])
  assert.equal(done.status, 2)
  assert.match(done.stderr, /orca terminal list/)
})

test("출력이 예상하지 못한 예외를 내면 main 이 그 예외로 끝나고, reportError 는 접두를 붙여 종료 코드 1 로 둔다", async () => {
  save()
  const write = process.stdout.write
  const savedEnv = { ...process.env }
  Object.assign(process.env, fx.env)
  process.stdout.write = (() => {
    throw new Error("forced-output-error")
  }) as typeof write
  try {
    await assert.rejects(
      inWorld(() => withCleanupGitHub(fx.env, () => main(["--repo", fx.repo, ...trash()]))),
      /forced-output-error/,
    )
  } finally {
    process.stdout.write = write
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]
    Object.assign(process.env, savedEnv)
  }
  const err = process.stderr.write
  let said = ""
  process.stderr.write = ((data: string) => {
    said += data
    return true
  }) as typeof err
  try {
    reportError(new Error("forced-output-error"))
  } finally {
    process.stderr.write = err
  }
  assert.equal(process.exitCode, 1)
  process.exitCode = undefined
  assert.match(said, /^cleanup-sweep: Error: forced-output-error/)
})

test("같은 가짜 본문은 링크 경로가 달라도 같은 inode 를 쓴다", () => {
  const body = "console.log('same')"
  const a = linkBin(fx.tmp, "first", body)
  const b = linkBin(fx.tmp, "second", body)
  assert.equal(statSync(a).ino, statSync(b).ino)
})

test("remove-worktree 를 import 하면 삭제 명령을 실행하지 않는다", async () => {
  const write = process.stdout.write
  let said = ""
  process.stdout.write = ((data: string) => {
    said += data
    return true
  }) as typeof write
  try {
    await import(`${new URL(`file://${REMOVE}`).href}?import-only`)
  } finally {
    process.stdout.write = write
  }
  assert.deepEqual([process.exitCode, said], [undefined, ""])
})

test("진입점은 orch cleanup sweep 과 cleanup worktree 를 cleanup-sweep.ts 와 remove-worktree.ts 로 넘긴다", async () => {
  const swept = await throughEntry((start) => orch(["cleanup", "sweep", "--repo", fx.repo, "--apply"], start), fx.tmp)
  assert.equal(swept.code, 0, swept.stderr)
  const removed = await throughEntry((start) => orch(["cleanup", "worktree", join(fx.tmp, "wt"), "--delete-branch"], start), fx.tmp)
  assert.equal(removed.code, 0, removed.stderr)
  assert.deepEqual(
    [...swept.started, ...removed.started].map((s) => [s.script, s.args]),
    [
      // 진입점은 지시서 폴더(orch 루트의 specs)를 함께 넘긴다
      ["cleanup/cleanup-sweep.ts", ["--specs-dir", join(fx.repo, ".orch", "specs"), "--repo", fx.repo, "--apply"]],
      ["cleanup/remove-worktree.ts", [join(fx.tmp, "wt"), "--delete-branch"]],
    ],
  )
})
