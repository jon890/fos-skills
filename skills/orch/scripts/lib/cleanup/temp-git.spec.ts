import assert from "node:assert/strict"
import { symlinkSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withRun } from "../proc.ts"
import { preservedCopy } from "./temp-git.ts"

const commit = "a".repeat(40) + "\n"
const blob = "b".repeat(40) + "\n"
const orphan = "c".repeat(40) + "\n"

function fixture() {
  const root = tempDir("retention-")
  const parent = join(root, "private")
  const use = join(parent, "copy")
  const archive = join(root, "saved")
  for (const dir of [use, archive]) mkdirSync(join(dir, ".git", "objects", "info"), { recursive: true })
  const answers: Record<string, string> = {
    "config --local --name-only --list": "core.repositoryformatversion\n",
    "fsck --full --no-dangling": "",
    "-c core.fsmonitor=false status --porcelain=v1 -z --ignored --untracked-files=all --ignore-submodules=none": "",
    "ls-files -v -z": "H file\0",
    "cat-file --batch-all-objects --batch-check=%(objectname)": commit + blob,
    "rev-list --objects --no-object-names --branches --tags": commit + blob,
  }
  function check() {
    return withRun(
      (argv) => {
        const cmd = argv.slice(3).join(" ")
        const stdout = cmd === "rev-parse --show-toplevel --is-shallow-repository" ? argv[2] + "\nfalse\n" : answers[cmd]
        return { stdout: stdout ?? "", code: stdout === undefined ? 1 : 0, timedOut: false, stderr: "" }
      },
      () => preservedCopy(use, parent, archive),
    )
  }
  return { use, archive, answers, check }
}

test("보관 저장소의 지속 참조로 모든 객체를 찾고 미커밋, 미추적, 무시 파일은 각각 보류한다", () => {
  const w = fixture()
  assert.equal(w.check(), true)
  const status = Object.keys(w.answers).find((key) => key.includes(" status "))!
  for (const change of [" M", "M ", "??", "!!"]) {
    w.answers[status] = change + " file\0"
    assert.equal(w.check(), false)
  }
  w.answers[status] = ""
  w.answers["ls-files -v -z"] = "h file\0"
  assert.equal(w.check(), false)
})

test("인덱스에서 뺀 blob과 지운 브랜치의 유일한 커밋도 전체 객체에서 찾아 남긴다", () => {
  const w = fixture()
  const refs = "rev-list --objects --no-object-names --branches --tags"
  w.answers[refs] = commit
  assert.equal(w.check(), false)
  w.answers[refs] = commit + blob
  w.answers["cat-file --batch-all-objects --batch-check=%(objectname)"] += orphan
  assert.equal(w.check(), false)
  w.answers[refs] += orphan
  assert.equal(w.check(), true)
  w.answers[refs] = ""
  assert.throws(w.check)
  delete w.answers[refs]
  assert.throws(w.check)
})

test("얕은 저장소와 외부 객체 의존, 진행 중인 병합과 무결성 오류를 보류한다", () => {
  for (const name of ["shallow", "objects/info/alternates", "MERGE_HEAD"]) {
    const w = fixture()
    writeFileSync(join(w.use, ".git", name), "외부")
    assert.equal(w.check(), false)
  }
  const w = fixture()
  w.answers["fsck --full --no-dangling"] = "missing blob"
  assert.equal(w.check(), false)
})

test("보관 저장소의 팩 폴더가 복사본을 가리키면 별도 보관으로 인정하지 않는다", () => {
  const w = fixture()
  const pack = join(w.use, ".git", "objects", "pack")
  mkdirSync(pack)
  symlinkSync(pack, join(w.archive, ".git", "objects", "pack"))
  assert.equal(w.check(), false)
})

test("브랜치 이름에 worktree가 있어도 허용하되 실제 작업 경로와 외부 객체 설정은 막는다", () => {
  const w = fixture()
  const config = "config --local --name-only --list"
  w.answers[config] = "branch.fix-worktree.remote\nbranch.include.merge\n"
  assert.equal(w.check(), true)
  for (const key of ["core.worktree", "extensions.worktreeConfig", "remote.origin.promisor", "extensions.partialclone", "includeif.gitdir:test.path", "core.fsmonitor", "filter.test.clean"]) {
    w.answers[config] = key + "\n"
    assert.equal(w.check(), false, key)
  }
})
