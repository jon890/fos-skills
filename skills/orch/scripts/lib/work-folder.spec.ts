// 작업 폴더 이름의 함수를 본다. 어느 이름을 쓰는지는 folder-place.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { isWorkFolderName, NEW_FOLDER, OLD_FOLDER, otherFolderName, workFolderKey, workFolderNamePattern, workFolderRel } from "./work-folder.ts"

test("옛 이름은 .orch, 새 이름은 .foreman 이고 서로의 짝이다", () => {
  assert.deepEqual([OLD_FOLDER, NEW_FOLDER], [".orch", ".foreman"])
  assert.equal(otherFolderName(OLD_FOLDER), NEW_FOLDER)
  assert.equal(otherFolderName(NEW_FOLDER), OLD_FOLDER)
})

test("형식 설명에 쓰는 상대 경로는 .orch 뒤에 조각을 슬래시로 붙인다", () => {
  assert.equal(workFolderRel("board.json"), ".orch/board.json")
})

test("조각 비교는 두 이름만 참으로 보고 더 긴 이름은 거짓으로 본다", () => {
  for (const name of [".orch", ".foreman"]) assert.equal(isWorkFolderName(name), true, name)
  for (const name of [".orch-old", ".foreman2", "orch", "foreman", ""]) assert.equal(isWorkFolderName(name), false, name)
})

test("패턴 문자열은 두 이름을 맞추고 조각 끝에서는 더 긴 이름을 맞지 않는다", () => {
  const segment = new RegExp(`^${workFolderNamePattern()}$`)
  for (const name of [".orch", ".foreman"]) assert.equal(segment.test(name), true, name)
  for (const name of [".orch-old", "xorch", "xforeman"]) assert.equal(segment.test(name), false, name)
})

test("키는 저장소 바로 아래의 작업 폴더만 .orch 로 적고 그 아래의 같은 이름은 그대로 둔다", () => {
  for (const [given, key] of [
    [".orch/specs/a.md", ".orch/specs/a.md"],
    [".foreman/specs/a.md", ".orch/specs/a.md"],
    [".foreman", ".orch"],
    [".foreman/specs/.foreman/a.md", ".orch/specs/.foreman/a.md"],
    ["docs/.foreman/a.md", "docs/.foreman/a.md"],
    [".foreman-last-used", ".foreman-last-used"],
    ["/repo/.foreman/specs/a.md", "/repo/.foreman/specs/a.md"],
    ["spec.md", "spec.md"],
  ])
    assert.equal(workFolderKey(given), key, given)
})
