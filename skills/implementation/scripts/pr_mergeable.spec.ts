// pr_mergeable 이 묻지 않은 PR 을 통과로 내지 않는지 본다. 나머지 판정은 ../tests/pr-mergeable.spec.ts 에 있다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { runInProcess } from "../tests/inproc.ts"

for (const first of ["12", ""]) {
  test(`앞의 번호가 "${first}" 여도 둘을 주면 묻지 않고 사용법 오류 2`, () => {
    const asked: string[] = []
    const gh = (args: string[]) => {
      asked.push(args[2])
      return { status: 0, stdout: `${args[2] === "12" ? "mergeable=CONFLICTING mergeStateStatus=DIRTY" : "mergeable=MERGEABLE mergeStateStatus=CLEAN"}\n` }
    }
    const done = runInProcess([process.execPath, join(import.meta.dirname, "pr_mergeable.ts"), first, "13", "--interval", "0"], { commands: { gh } })
    assert.deepEqual([done.code, done.stdout, done.stderr, asked], [2, "", `pr_mergeable: PR 번호는 하나만 받는다: ${first} 13\n`, []])
  })
}
