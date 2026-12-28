// loop/folder-move-tick.ts. 상주 루프가 맡은 이동을 하고, 결과를 한 번만 알리고, 그때만 다시 뜨는지 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { folderRepo, proc, type FolderRepo } from "../../tests/helpers/folder-repo.ts"
import { folderHeld, moveFolder, readFolderAsk, readFolderResult, setFolderAsk } from "../lib/layout/folder-move.ts"
import { folderCommand } from "../paths/folder-command.ts"
import { moveFolderTick } from "./folder-move-tick.ts"

let at: FolderRepo
let sent: string[]
let logs: string[]
let online: boolean

beforeEach(() => {
  at = folderRepo()
  ;[sent, logs, online] = [[], [], true]
})

const tick = () =>
  at.inGit(() =>
    moveFolderTick(at.repo, {
      looks: at.looks,
      log: (line) => logs.push(line),
      notify(kind, text) {
        if (online) sent.push(`${kind} ${text}`)
        return online
      },
    }),
  )

const ask = (action: "try" | "revert", name: ".orch" | ".foreman") => at.inGit(() => setFolderAsk(at.repo, name, { action, at: new Date().toISOString(), reason: null }))

test("맡은 일이 없는 저장소에서는 worker 목록도 읽지 않고 아무것도 바꾸지 않는다", async () => {
  const before = at.files()
  assert.equal(await tick(), false)
  assert.deepEqual([at.files(), sent, logs, at.state.asked, at.has(".orch/store-gate")], [before, [], [], 0, false])
})

test("맡은 이동을 하면 새 경로를 한 번 알리고 다시 뜨라고 하며, 다음 틱에는 알리지도 다시 뜨지도 않는다", async () => {
  ask("try", ".orch")
  assert.equal(await tick(), true)
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^FOLDER-MOVED .*\.foreman 으로 옮겼다/)
  assert.equal(readFolderAsk(at.repo, ".foreman"), null)
  assert.equal(await tick(), false)
  assert.equal(sent.length, 1)
  ask("revert", ".foreman")
  assert.equal(await tick(), true)
  assert.match(sent[1], /^FOLDER-REVERTED .*\.orch 로 되돌렸다/)
})

test("조건이 맞지 않으면 이유를 한 번만 적고 맡은 일을 남겨 두었다가, 맞으면 옮긴다", async () => {
  ask("try", ".orch")
  at.state.table = [proc(101, "claude")]
  assert.equal(await tick(), false)
  assert.equal(await tick(), false)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /^FOLDER-WAIT .*pid 101/)
  assert.match(readFolderAsk(at.repo, ".orch")?.reason ?? "", /pid 101/)
  at.state.table = []
  assert.equal(await tick(), true)
})

// 루프가 worker 목록을 기다리는 사이 사용자가 다른 터미널에서 부른 명령
function meanwhile(...words: string[]): void {
  const { workers } = at.looks
  at.looks.workers = async () => {
    at.looks.workers = workers
    assert.equal(await folderCommand(at.repo, words, () => {}, { looks: at.looks, looping: () => true }), 0)
    return workers()
  }
}

const user = (...words: string[]) => at.inGit(() => folderCommand(at.repo, words, () => {}, { looks: at.looks, looping: () => true }))

for (const [from, asked, cancel, held] of [
  [".orch", "try", "revert", true],
  [".foreman", "revert", "try", false],
  [".foreman", "revert", "enable", false],
] as const) {
  test(`루프가 worker 목록을 기다리는 사이 맡긴 ${asked} 를 ${cancel} 로 취소하면 폴더를 바꾸지 않고, 취소한 뒤의 보류를 그대로 둔다`, async () => {
    if (from === ".foreman") at.inGit(() => moveFolder(at.repo, { to: "new" }))
    online = false
    assert.equal(await user(asked), 0)
    const before = at.files()
    meanwhile(cancel)
    // 앞 이동의 결과는 여기서 보지 않는다. 알림 없이 맡은 일만 돌린다
    const last = readFolderResult(at.repo, from)
    if (last) at.put(`${from}/store-gate/folder-last.json`, JSON.stringify({ ...last, notified: true }))
    assert.equal(await tick(), false)
    assert.deepEqual([at.files(), folderHeld(at.repo, from), readFolderAsk(at.repo, from)], [before, held, null])
    assert.equal(at.has(`${from}/store-gate/folder-move.json`), false, "진행 기록이 남지 않는다")
    assert.match(logs[0], /^FOLDER-WAIT 그사이 (맡긴 일을 취소하거나 바꿨다|이 저장소의 이동을 보류했다)/)
    assert.equal(await tick(), false)
    assert.deepEqual(at.files(), before)
  })
}

test("루프가 worker 목록을 기다리는 사이 이동을 다시 맡기면 그 틱은 물러나고 다음 틱에 옮긴다", async () => {
  ask("try", ".orch")
  await new Promise((resolve) => setTimeout(resolve, 5))
  meanwhile("try")
  assert.equal(await tick(), false)
  assert.equal(at.has(".orch/board.json"), true)
  assert.equal(readFolderAsk(at.repo, ".orch")?.action, "try", "새로 맡긴 일은 남는다")
  assert.equal(await tick(), true)
})

test("알리지 못하면 다시 뜨지 않고 다음 틱에 다시 알린다. 다른 명령이 끝낸 이동도 알린다", async () => {
  at.inGit(() => moveFolder(at.repo, { to: "new" }))
  online = false
  assert.equal(await tick(), false)
  assert.equal(readFolderResult(at.repo, ".foreman")?.notified, false)
  online = true
  assert.equal(await tick(), true)
  assert.equal(readFolderResult(at.repo, ".foreman")?.notified, true)
})

test("옮긴 뒤 남은 워크트리를 틱에서 옮긴다", async () => {
  const tree = join(at.top, "tree")
  assert.equal(at.git.run(["worktree", "add", "-b", "feat/a", tree], { cwd: at.repo }).code, 0)
  mkdirSync(join(tree, ".orch/scratch"), { recursive: true })
  writeFileSync(join(tree, ".orch/scratch/a.txt"), "출력\n")
  ask("try", ".orch")
  assert.equal(await tick(), true)
  assert.equal(await tick(), false)
  assert.match(logs.at(-1) ?? "", /^FOLDER-WORKTREES 워크트리 1개/)
  assert.equal(await tick(), false)
})
