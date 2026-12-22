// worker 가 커밋할 때 보는 한국어 검사 안내를 같은 프로세스에서 이어 본다. git, 검사기, 훅을 띄우지 않는다.
// 검사기의 판단(check-readability.ts 의 checkLines)이 낸 줄을 검사기 출력으로 삼아 훅 본체(githooks/dispatch.mjs 의 runHook)에 넘긴다.
// git 이 커밋 때 훅을 부르는 것은 git 의 동작으로 본다. 훅을 거는 일은 commit-check.spec.ts, 스테이징한 더한 줄만 보는 것은
// korean-check 의 check-diff 테스트, 훅의 거절과 통과 규칙 전체는 githooks/dispatch.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { checkLines, findingRows, isFailure } from "../../../../../export-only-skills/korean-check/scripts/check-readability.ts"
import { runHook } from "../../../githooks/dispatch.mjs"

type Done = { status: number | null; stdout?: string; stderr?: string }

// 검사기가 doc.md 를 읽고 낼 출력과 종료 코드
function checkerOutput(content: string): Done {
  const found = checkLines("doc.md", content.split("\n"))
  return { status: found.some(isFailure) ? 1 : 0, stdout: found.flatMap((f) => findingRows(f)).join("\n") + (found.length ? "\n" : ""), stderr: "" }
}

// 워크트리의 pre-commit 훅을 부른다. git 은 doc.md 하나를 스테이징한 저장소처럼 답한다
function preCommit(root: string, content: string): { code: number; stderr: string } {
  const hooks = join(root, "admin", "orch-hooks")
  const common = join(root, "proj", ".git")
  const checker = join(hooks, "korean-check", "scripts", "check.ts")
  for (const file of [checker, join(hooks, "private-words.ts")]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "")
  }
  mkdirSync(join(common, "hooks"), { recursive: true })
  let stderr = ""
  const exec = (command: string, args: string[]): Done => {
    if (command === "/node" && args[0] === checker) return checkerOutput(content)
    if (command !== "git") throw new Error(`모르는 실행: ${command} ${args.join(" ")}`)
    const line = args.join(" ")
    if (line === "rev-parse --absolute-git-dir") return { status: 0, stdout: `${join(root, "admin")}\n` }
    if (line === "rev-parse --path-format=absolute --git-common-dir") return { status: 0, stdout: `${common}\n` }
    if (line.startsWith("diff --cached --name-only -z")) return { status: 0, stdout: "doc.md\0" }
    if (line === "config --show-scope --type=path --get-all core.hooksPath") return { status: 1, stdout: "" }
    throw new Error(`모르는 git 호출: ${line}`)
  }
  const code = runHook({
    hooks,
    name: "pre-commit",
    args: [],
    env: { ORCH_PRIVATE_WORDS: "/dev/null", ORCH_MULTI_MAC_POLICY: join(root, "no-policy.json") },
    cwd: join(root, "wt"),
    execPath: "/node",
    nodeVersion: "24.11.0",
    home: join(root, "home"),
    userHome: join(root, "home"),
    exec,
    write: (text: string) => {
      stderr += text
    },
  })
  return { code, stderr }
}

test("가독성 문제의 줄을 안내하고 고쳐서 스테이징하면 커밋한다", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fb-commit-hook-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const refused = preCommit(root, "범위 1~2 와 3~4 다.\n새 문장이다 — 부연 설명이다.\n「설정」을 읽는다.\n서버·클라이언트를 설정한다.\n")
  assert.equal(refused.code, 1, refused.stderr)
  assert.match(refused.stderr, /doc\.md:1  실패 \[TILDE\]/)
  assert.match(refused.stderr, /doc\.md:2  실패 \[DASH\]/)
  assert.match(refused.stderr, /doc\.md:3  실패 \[QUOTE\]/)
  assert.match(refused.stderr, /doc\.md:4  실패 \[DOT\]/)
  assert.match(refused.stderr, /고쳐 다시 스테이징/)
  assert.doesNotMatch(refused.stderr, /돌지 못했다|korean-check-allow/)

  const accepted = preCommit(root, '범위 1-2 와 3-4 다.\n새 문장이다.\n"설정"을 읽는다.\n서버와 클라이언트를 설정한다.\n')
  assert.equal(accepted.code, 0, accepted.stderr)
  assert.equal(accepted.stderr, "")
})
