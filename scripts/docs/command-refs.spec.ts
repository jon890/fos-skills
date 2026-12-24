// 변경 조각의 명령 참조 검사(command-refs.ts)가 인덱스에 든 파일을 고르는 판단. 조각의 내용 검사는 githooks/pre-commit-checks.spec.ts 가 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { captureOutput } from "../../modules/testkit/capture.ts"
import { main, VIOLATION } from "./command-refs.ts"

const FRAGMENT = "skills/demo/changes/rename.minor.md"
const TABLE = "skills/orch/scripts/lib/commands.ts"

test("이름을 바꾸고 git add -N 만 한 스크립트는 인덱스에 없는 것으로 본다", () => {
  // 옛 파일이 작업 트리에 없으면 git 은 add -N 한 새 파일을 이름 변경(R)으로 보아, --no-renames 가 없는 --diff-filter=A 에는 내지 않는다
  const git = (_command: string, args: string[]) => {
    if (args[0] === "ls-files") return { status: 0, stdout: [TABLE, "skills/demo/SKILL.md", "skills/demo/scripts/old.ts", "skills/demo/scripts/new.ts", FRAGMENT].join("\0") }
    if (args[0] === "diff" && args.includes("--diff-filter=A")) return { status: 0, stdout: args.includes("--no-renames") ? "skills/demo/scripts/new.ts\0" : "" }
    if (args[0] === "diff") return { status: 0, stdout: "" }
    assert.deepEqual(args, ["show", `:${FRAGMENT}`])
    return { status: 0, stdout: "- `$SKILL_DIR/scripts/new.ts` 로 만들어요.\n" }
  }
  const { result, stderr } = captureOutput(() => main([FRAGMENT], "/repo", git as never))
  assert.equal(stderr, `MISSING ${FRAGMENT}:1 scripts/new.ts\n`)
  assert.equal(result, VIOLATION)
})
