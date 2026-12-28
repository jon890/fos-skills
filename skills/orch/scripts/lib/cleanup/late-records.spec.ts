// lib/cleanup/late-records.ts. 작업 폴더를 옮기는 사이 옛 버전이 만든 기록에 나오는 워크트리와 브랜치를 남기는지 임시 폴더에서 본다.
import assert from "node:assert/strict"
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { folderRepo, type FolderRepo } from "../../../tests/helpers/folder-repo.ts"
import { brokenLateRecords, lateReason } from "./late-records.ts"
import { brokenOwnerReason } from "./owner-records.ts"

const LATE = ".orch/store-gate/late-1766900000000"
let at: FolderRepo
let tree = ""

beforeEach(() => {
  at = folderRepo()
  tree = join(at.top, "tree")
  mkdirSync(tree)
})

const reason = (target: { path?: string; branch?: string }) => at.inGit(() => lateReason(at.repo, target))

test("치운 기록이 없으면 아무것도 막지 않는다", () => {
  assert.equal(reason({ path: tree, branch: "feat/a" }), null)
})

test("치운 기록에 적힌 워크트리와 브랜치만 남기고, 확인한 뒤 폴더를 치우면 풀린다", () => {
  at.put(`${LATE}/state/launched-workers/ctx_1.json`, JSON.stringify({ dispatch: "ctx_1", worktree: tree, branch: "feat/a" }))
  assert.match(reason({ path: tree }) ?? "", /옛 버전이 띄운 worker.*ctx_1\.json/)
  assert.match(reason({ branch: "feat/a" }) ?? "", /ctx_1\.json/)
  assert.equal(reason({ path: join(at.top, "tree-2"), branch: "feat/ab" }), null)
  assert.match(at.inGit(() => brokenOwnerReason(at.repo, { branch: "feat/a" })) ?? "", /ctx_1\.json/, "자동 삭제가 모두 부르는 확인에서도 남긴다")
  assert.equal(
    at.inGit(() => brokenOwnerReason(at.repo, { branch: "other" })),
    null,
  )
  rmSync(join(at.repo, LATE), { recursive: true })
  assert.equal(reason({ path: tree, branch: "feat/a" }), null)
})

test("워크트리 안의 파일만 적었거나 여러 줄 기록(jsonl)에만 있어도 그 워크트리를 남긴다", () => {
  at.put(`${LATE}/state/launch-history.jsonl`, `${JSON.stringify({ task: "t" })}\n${JSON.stringify({ args: ["--spec", join(tree, ".orch/worker-specs/a.md")] })}\n`)
  assert.match(reason({ path: tree }) ?? "", /launch-history\.jsonl/)
})

test("깨진 기록이 있으면 어느 worker 의 것인지 몰라 그 저장소에서 아무것도 지우지 않는다", () => {
  at.put(`${LATE}/state/launched-workers/ctx_2.json`, "{깨진")
  assert.equal(at.inGit(() => brokenLateRecords(at.repo)).length, 1)
  assert.match(at.inGit(() => brokenOwnerReason(at.repo, { branch: "other" })) ?? "", /읽지 못한 기록이 있다: .*ctx_2\.json/)
})
