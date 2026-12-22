// 없어진 명령이 진입점과 직접 경로 어느 쪽으로 불려도 Orca 와 GitHub 를 조회하지 않고 RETIRED 한 줄과 종료 코드 2 로 끝나는지 본다.
// 프로세스를 띄우지 않는다. 진입점은 main 을 함수로 부르고(tests/helpers/entry-start.ts), 직접 경로는 스크립트를 같은 프로세스에서 부른다.
// 같은 프로세스 실행은 lib/proc 의 run 을 모두 거절해 spawned 에 남기므로, spawned 가 비면 orca 도 gh 도 부르지 않은 것이다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { main as orch } from "../../bin/orch.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { SCRIPTS, throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import type { InProcessResult } from "../../tests/helpers/in-process.ts"
import { main as nudgeWorker } from "../worker/nudge-worker.ts"

function retiredLine(r: InProcessResult, label: string, pattern: RegExp): void {
  assert.equal(r.code, 2, `${label}\n${r.stderr}`)
  assert.equal(r.stdout, "", label)
  assert.equal(r.stderr.trim().split("\n").length, 1, `${label}\n${r.stderr}`)
  assert.match(r.stderr, pattern, label)
  assert.deepEqual(r.spawned, [], label)
}

const WAKE = /^RETIRED .*없어졌다.*Orca.*읽을 문서/

test("옛 명령과 NEXT_WAIT 직접 경로는 Orca 조회 없이 한 줄과 2 로 끝난다", async (t) => {
  const dir = tempDir("retired-", t)
  for (const args of [
    ["wait"],
    ["wait", "ack-lost"],
    ["wait", "questions"],
    ["wait", "triage"],
    ["wait", "user-active"],
    ["worker", "nudge"],
    ["wait-important", "--run", "R"],
    ["nudge-worker", "--text", "old"],
  ]) {
    const r = await throughEntry((start) => orch(args, start), dir)
    retiredLine(r, `orch ${args.join(" ")}`, WAKE)
    assert.deepEqual(r.started, [], `orch ${args.join(" ")} 가 스크립트를 띄웠다`)
  }
  // 옛 대기 스크립트는 import 하는 것만으로 안내를 내고 끝난다. 모듈은 한 번만 돌므로 처음 불러오는 이 자리에서 본다
  for (const name of ["wait-important", "watch-questions", "triage-messages", "user-active"]) {
    const r = await inProcess(async () => {
      await import(pathToFileURL(`${SCRIPTS}/wait/${name}.ts`).href)
      return Number(process.exitCode ?? 0)
    })
    retiredLine(r, `wait/${name}.ts`, WAKE)
  }
  retiredLine(await inProcess(() => nudgeWorker(["--terminal", "T", "--text", "old"])), "worker/nudge-worker.ts", WAKE)
})

test("orch queue ready 는 PR 을 조회하지 않고 안내 한 줄과 종료 코드 2 를 낸다", async (t) => {
  const dir = tempDir("retired-ready-", t)
  for (const command of [["queue", "ready"], ["ci-ready"]]) {
    const r = await throughEntry((start) => orch([...command, "123"], start), dir)
    retiredLine(r, command.join(" "), /^RETIRED orch queue ready: .*보류가 없으면 Ready 로 연다/)
    assert.deepEqual(r.started, [])
  }
})
