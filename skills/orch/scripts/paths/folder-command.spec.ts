// orch paths folder 의 출력, 종료 코드와 상주 루프에 맡기는 갈래를 본다. 이동 조건의 사례는 lib/layout/folder-check.spec.ts 가 다룬다.
import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { folderRepo, orch, proc, type FolderRepo } from "../../tests/helpers/folder-repo.ts"
import { folderHeld, moveFolder, readFolderAsk, readFolderResult } from "../lib/layout/folder-move.ts"
import { scannedRepos } from "../lib/layout/folder-scan.ts"
import { folderCommand } from "./folder-command.ts"

let at: FolderRepo
let looping: boolean

beforeEach(() => {
  at = folderRepo()
  looping = false
})

async function folder(...words: string[]): Promise<{ code: number | null; text: string }> {
  const lines: string[] = []
  const code = await at.inGit(() => folderCommand(at.repo, words, (line) => lines.push(line), { looks: at.looks, looping: () => looping, pauseMs: 1 }))
  return { code, text: lines.join("\n") }
}

test("말 없이 부르면 지금 이름과 옮길 수 있는지를 내고 아무것도 바꾸지 않는다", async () => {
  const before = at.files()
  const ready = await folder()
  assert.equal(ready.code, 0)
  assert.match(ready.text, /^FOLDER old\(\.orch\) .*\nFOLDER-READY .*try\nFOLDER-VERSIONS .*모두/)
  at.state.table = [proc(101, "claude")]
  const waiting = await folder()
  assert.match(waiting.text, /^FOLDER old\(\.orch\) .*\nFOLDER-WAIT 작업 폴더의 이동을 모르는 버전의 세션이 열려 있다\(pid 101\)/)
  assert.doesNotMatch(waiting.text, /FOLDER-VERSIONS/, "같은 이유를 되풀이하지 않는다")
  assert.deepEqual(at.files(), before)
})

test("추적 파일 PR 을 기다리는 저장소에서도 옛 버전이 남았는지 따로 낸다", async () => {
  at.put(".orch/overlay.md", "설정\n")
  at.track(".orch/overlay.md")
  at.state.table = [proc(101, "claude")]
  assert.match((await folder()).text, /FOLDER-WAIT 추적 파일 PR 을 기다린다.*\nFOLDER-VERSIONS .*pid 101/)
})

test("try 로 옮기고 revert 로 되돌리면 결과를 바로 내고, 루프가 다시 알리지 않게 적으며, 되돌린 저장소는 enable 까지 보류한다", async () => {
  const before = at.files()
  const moved = await folder("try")
  assert.equal(moved.code, 0)
  assert.match(moved.text, /^FOLDER-MOVED .*\.foreman 으로 옮겼다/)
  assert.equal(readFolderResult(at.repo, ".foreman")?.notified, true)
  assert.match((await folder()).text, /^FOLDER new\(\.foreman\) .*\nFOLDER-LAST /)
  assert.match((await folder("try")).text, /^FOLDER-NEW /)
  assert.match((await folder("revert")).text, /^FOLDER-REVERTED .*\.orch 로 되돌렸다/)
  assert.deepEqual([at.files(), folderHeld(at.repo, ".orch")], [before, true])
  assert.match((await folder()).text, /FOLDER-HOLD .*enable/)
  assert.match((await folder("revert")).text, /^FOLDER-OLD /)
  assert.match((await folder("enable")).text, /^FOLDER-ENABLED .*보류를 풀었다/)
  assert.equal(folderHeld(at.repo, ".orch"), false)
  assert.equal((await folder("revert")).code, 0)
  assert.equal((await folder("try")).code, 0, "보류한 저장소도 try 는 옮긴다")
})

test("옮길 수 없으면 이유와 종료 코드 3 이고, 훅처럼 잠깐 도는 명령이면 다시 보고 옮긴다", async () => {
  at.state.table = [proc(101, "claude")]
  const kept = await folder("try")
  assert.deepEqual([kept.code, /^FOLDER-KEPT .*pid 101/.test(kept.text)], [3, true])
  let seen = 0
  const hook = [proc(102, orch("hooks/bash-gate.ts"))]
  at.looks.table = () => (++seen <= 2 ? hook : [])
  assert.equal((await folder("try")).code, 0)
  assert.ok(seen > 2)
})

test("상주 루프가 돌면 루프에 맡기고 기다리는 이유를 함께 낸다. 폴더의 모양 때문에 옮길 수 없으면 맡기지 않는다", async () => {
  looping = true
  at.state.table = [proc(101, "claude")]
  const asked = await folder("try")
  assert.equal(asked.code, 0)
  assert.match(asked.text, /^FOLDER-ASKED .*상주 루프에 맡겼다.*\nFOLDER-WAIT .*pid 101/)
  assert.equal(readFolderAsk(at.repo, ".orch")?.action, "try")
  assert.match((await folder()).text, /FOLDER-ASKED 옮기는/)
  assert.equal((await folder("revert")).code, 0)
  assert.equal(readFolderAsk(at.repo, ".orch"), null, "아직 옮기지 않았으면 revert 가 맡긴 일을 지운다")
  at.put(".foreman/other.log", "다른 도구\n")
  assert.equal((await folder("try")).code, 3)
  assert.equal(readFolderAsk(at.repo, ".orch"), null)
})

test("루프가 도는 저장소를 되돌릴 때 worker 나 머지 큐가 돌면 맡기지 않고 거절한다", async () => {
  assert.equal((await folder("try")).code, 0)
  looping = true
  at.state.table = [proc(104, orch("scripts/queue/merge_queue.ts", `--repo ${at.repo} 1`))]
  const kept = await folder("revert")
  assert.deepEqual([kept.code, /머지 큐나 마무리/.test(kept.text), readFolderAsk(at.repo, ".foreman")], [3, true, null])
  at.state.table = []
  assert.equal((await folder("revert")).code, 0)
  assert.deepEqual([readFolderAsk(at.repo, ".foreman")?.action, folderHeld(at.repo, ".foreman")], ["revert", true])
  assert.equal((await folder("enable")).code, 0)
  assert.equal(readFolderAsk(at.repo, ".foreman"), null)
})

test("옮기다 죽은 저장소에서 상태를 물으면 이어서 끝낸 뒤의 이름을 낸다", async () => {
  at.inGit(() => moveFolder(at.repo, { to: "new" }))
  at.put(".foreman/store-gate/folder-move.json", JSON.stringify({ version: 1, direction: "new", stage: "work", started_at: "2026-12-28T00:00:00Z", tracked: [], late: [] }))
  rmSync(join(at.repo, ".orch"))
  assert.match((await folder()).text, /^FOLDER new\(\.foreman\)/)
  assert.equal(at.has(".orch"), true)
})

test("scan 은 작업 폴더의 자료가 있는 저장소만 더하고, 추적 파일만 있거나 없어진 저장소는 뺀다", async () => {
  const work = join(at.top, "work")
  for (const [name, file] of [
    ["a", ".orch/board.json"],
    ["b", "README.md"],
  ]) {
    mkdirSync(join(work, name, ".git"), { recursive: true })
    mkdirSync(join(work, name, ".orch"), { recursive: true })
    writeFileSync(join(work, name, file), "{}")
  }
  assert.match((await folder("scan", work)).text, /^FOLDER-ADDED .*work\/a\nFOLDER-SCAN .*더한 저장소 1개/)
  assert.deepEqual(scannedRepos(), [join(work, "a")])
  rmSync(join(work, "a"), { recursive: true })
  assert.match((await folder("scan", work)).text, /더한 저장소 0개, 지금 목록 0개/)
  assert.equal((await folder("scan", join(at.top, "없음"))).code, 2)
})

test("ignore-session 은 그 pid 의 세션이 있을 때만 빼고, 틀린 말은 사용법 오류다", async () => {
  at.state.table = [proc(101, "claude")]
  assert.equal((await folder("ignore-session", "102")).code, 3)
  assert.equal((await folder("ignore-session", "101")).code, 0)
  assert.equal((await folder("try")).code, 0)
  for (const words of [["undo"], ["try", "x"], ["scan"], ["ignore-session", "abc"]]) assert.equal((await folder(...words)).code, null, words.join(" "))
})
