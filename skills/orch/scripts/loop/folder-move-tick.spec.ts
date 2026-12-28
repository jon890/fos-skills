// loop/folder-move-tick.ts. 상주 루프가 맡은 이동을 하고, 결과를 한 번만 알리고, 그때만 다시 뜨는지 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { folderRepo, proc, type FolderRepo } from "../../tests/helpers/folder-repo.ts"
import { moveFolder, readFolderAsk, readFolderResult, setFolderAsk } from "../lib/layout/folder-move.ts"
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
