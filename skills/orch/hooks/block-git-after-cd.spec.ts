// cd 가 실패해도 원래 폴더에 git 쓰기를 하는 명령 가운데 `time cd`, `if ! cd` 의 then, case 갈래의 꼴을 본다.
// 그 밖의 꼴은 coordinator-hooks.spec.ts 가 본다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { inProcess } from "../tests/helpers/in-process.ts"
import { main } from "./block-git-after-cd.ts"

async function denied(command: string): Promise<boolean> {
  const { code, stdout } = await inProcess(() => main(() => JSON.stringify({ tool_name: "Bash", tool_input: { command } })))
  assert.equal(code, 0, command)
  return stdout !== ""
}

async function check(deny: string[], pass: string[]) {
  for (const command of deny) assert.equal(await denied(command), true, `막아야 한다: ${command}`)
  for (const command of pass) assert.equal(await denied(command), false, `통과해야 한다: ${command}`)
}

describe("block-git-after-cd 의 time, if !, case", () => {
  test("time cd 는 cd 와 같게 본다", () =>
    check(
      ["time cd /r; git push", "time -p cd /r\ngit commit -m x", "(time cd /r; git push)", "time cd /r || true; git push"],
      [
        "time cd /r && git push",
        "time cd /r || exit 1; git push",
        "set -e; time cd /r; git push",
        "for d in a b; do time cd $d || continue; git push; done",
        "time cd /r; (cd /s && git push)",
        "echo time cd /r; git push",
      ],
    ))

  test("if ! cd 의 then 은 cd 가 실패했을 때 돌아 그 안의 git 쓰기를 거부한다", () =>
    check(
      ["if ! cd /r; then git push; fi", "if ! cd /r\nthen\n  echo no\n  git push\n  exit 1\nfi", "if ! cd /r 2>/dev/null; then git push; else ls; fi", "if ! time cd /r; then git push; fi"],
      [
        "if ! cd /r; then exit 1; fi; git push",
        "for d in a b; do if ! cd $d; then continue; fi; git push; done",
        "if ! cd /r; then die no; fi; git push",
        "if ! cd /r; then echo no; else git push; fi",
        "if ! cd /r; then cd /s && git push; fi",
        "if ! cd /r; then (cd /s && git push); fi",
        "if ! cd /r; then mkdir /r; cd /r || exit 1; git push; fi",
        "set -e; if ! cd /r; then cd /s; git push; fi",
        "if ! cd /r; then case $x in a) cd /s && git push;; esac; fi",
      ],
    ))

  test("case 이름표 바로 뒤의 cd 는 같은 갈래의 git 쓰기만 막는다", () =>
    check(
      [
        "case $x in a) cd /s; git push;; esac",
        "case $x in (a) cd /s; git push;; esac",
        'case $x in a) ls;; "b c"|d) cd /s\ngit push\nesac',
        "case $x in a) { cd /s; git push; };; esac",
        "case $x in a) time cd /s; git push;; esac",
      ],
      [
        "case $x in a) cd X && git push;; esac",
        "case $x in a|b) cd X && git push;; esac",
        "case $x in a) cd X || exit 1; git push;; esac",
        "for d in a b; do case $d in a) cd $d || { echo no; continue; }; git push;; esac; done",
        "case $x in a) cd X;; b) git push;; esac",
        "set -e; case $x in a) cd X; git push;; esac",
        "case $x in a) cd X; (cd Y && git push);; esac",
        "case $x in a) cd X && case $y in b) ls; git push;; esac;; esac",
      ],
    ))
})
