// 작업 폴더 이름의 함수를 본다. 값은 지금 폴더 이름이다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { isWorkFolderName, workFolderKey, workFolderKeyName, workFolderName, workFolderNamePattern, workFolderRel } from "./work-folder.ts"

test("폴더 이름은 .orch 이다", () => {
  assert.equal(workFolderName(), ".orch")
})

test("상대 경로는 이름 뒤에 조각을 슬래시로 붙인다", () => {
  assert.equal(workFolderRel("board.json"), ".orch/board.json")
  assert.equal(workFolderRel("worker-specs"), ".orch/worker-specs")
})

test("조각 비교는 같은 이름만 참으로 본다", () => {
  assert.equal(isWorkFolderName(".orch"), true)
  assert.equal(isWorkFolderName(".orch-old"), false)
  assert.equal(isWorkFolderName(".foreman"), false)
})

test("패턴 문자열은 점 이스케이프이고 조각 끝에서는 더 긴 이름을 맞지 않는다", () => {
  assert.equal(workFolderNamePattern(), "\\.orch")
  const segment = new RegExp(`^${workFolderNamePattern()}$`)
  assert.equal(segment.test(".orch"), true)
  assert.equal(segment.test(".orch-old"), false)
  assert.equal(segment.test(".foreman"), false)
})

test("키 이름은 지금 폴더 이름과 같고, 다른 폴더 구간만 키로 바꾼다", () => {
  assert.equal(workFolderKeyName(), workFolderName())
  assert.equal(workFolderKey(".orch/specs/a.md"), ".orch/specs/a.md")
  assert.equal(workFolderKey("/repo/.orch"), "/repo/.orch")
  assert.equal(workFolderKey("spec.md"), "spec.md")
  assert.equal(workFolderKey(".foreman/specs/a.md", ".foreman"), ".orch/specs/a.md")
  assert.equal(workFolderKey("/repo/.foreman/specs/a.md", ".foreman"), "/repo/.orch/specs/a.md")
  assert.equal(workFolderKey("/repo/.foreman", ".foreman"), "/repo/.orch")
  assert.equal(workFolderKey(".foreman-last-used", ".foreman"), ".foreman-last-used")
  assert.equal(workFolderKey("dir.foreman/a.md", ".foreman"), "dir.foreman/a.md")
  assert.equal(workFolderKey(".orch/specs/a.md", ".foreman"), ".orch/specs/a.md")
  assert.equal(workFolderKey("/repo/.foreman/nested/.foreman/a.md", ".foreman"), "/repo/.orch/nested/.orch/a.md")
})
