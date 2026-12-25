// cd 가 실패해도 원래 폴더에 git 쓰기를 하는 명령 가운데 `time cd`, `if ! cd` 의 then, case 갈래의 꼴을 본다.
// 그 밖의 꼴은 coordinator-hooks.spec.ts 가 본다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { inProcess } from "../tests/helpers/in-process.ts"
import { main } from "./block-git-after-cd.ts"

async function reasonOf(command: string): Promise<string> {
  const { code, stdout } = await inProcess(() => main(() => JSON.stringify({ tool_name: "Bash", tool_input: { command } })))
  assert.equal(code, 0, command)
  return stdout === "" ? "" : JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason
}

const denied = async (command: string) => (await reasonOf(command)) !== ""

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
      [
        "if ! cd /r; then git push; fi",
        "if ! cd /r\nthen\n  echo no\n  git push\n  exit 1\nfi",
        "if ! cd /r 2>/dev/null; then git push; else ls; fi",
        "if ! time cd /r; then git push; fi",
        "if ! cd /r; then cd /s; git push; fi",
        "if ! cd /r; then (git push); fi",
        "if ! cd /r; then (mkdir a; git push; cd a); fi",
        "if ! cd /r; then { git push; } | cat; fi",
      ],
      [
        "if ! cd /r; then exit 1; fi; git push",
        "git push; if cd /r; then ls; fi; if cd /s; then ls; else exit 1; fi | cat",
        "for d in a b; do if ! cd $d; then continue; fi; git push; done",
        "if ! cd /r; then die no; fi; git push",
        "if ! cd /r; then echo no; else git push; fi",
        "if ! cd /r; then cd /s && git push; fi",
        "if ! cd /r; then (cd /s && git push); fi",
        "if ! cd /r; then mkdir /r; cd /r || exit 1; git push; fi",
        "set -e; if ! cd /r; then cd /s; git push; fi",
        "if ! cd /r; then cd /s && { git add .; git commit -m x; }; fi",
        'if ! cd "$wt"; then git worktree add "$wt" && cd "$wt" && { git add -A; git commit -m "x"; }; fi',
        "if ! cd /r; then cd /s && for f in 1 2; do ls; git push; done; fi",
        "if ! cd /r; then (mkdir -p /r && cd /r && git init && git commit -m x); fi",
        "if ! cd /r; then (mkdir -p /r && cd /r || exit 1; git push); fi",
        "if ! cd /r; then (time cd /s && git push); fi",
        "if ! cd /r; then (if cd /s; then git push; fi); fi",
        "if ! cd /r; then { mkdir /s && cd /s && git push; } | cat; fi",
        "if ! cd /r; then until cd /r; do sleep 1; done; git push; fi",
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

  test("if ! cd 의 then 을 막을 때만 그 까닭을 거절 문구에 더한다", async () => {
    assert.match(await reasonOf("if ! cd /r; then git push; fi"), /then 은 cd 가 실패했을 때 돈다/)
    assert.doesNotMatch(await reasonOf("cd /r; git push"), /then 은/)
  })

  test("되풀이한 긴 명령도 제한 시간 안에 판정한다", async () => {
    // 되풀이 수는 처리 시간이 길이의 제곱으로 늘면 1초를 넘고, 지금 구현은 0.2초 안팎에 끝나는 크기다. 짧은 `continue` 는 그만큼 더 되풀이한다.
    // 다른 프로세스 때문에 잠깐 느려진 것은 다시 재어 거른다. 제곱으로 느는 구현은 세 번 모두 넘는다
    const units: [string, number][] = [
      ["continue ", 40_000],
      ["a || { b; continue; }; ", 4_000],
      ["for x in $(ls) cd; do a; done; ", 4_000],
      ["case x in a) cd /r && b;; esac; ", 4_000],
    ]
    for (const [unit, times] of units) {
      const command = `${unit.repeat(times)}; cd /r && git push`
      const spent: number[] = []
      do {
        const started = performance.now()
        await reasonOf(command)
        spent.push(performance.now() - started)
      } while (spent.at(-1)! >= 1_000 && spent.length < 3)
      assert.ok(spent.at(-1)! < 1_000, `${unit}: ${spent.map(Math.round).join(", ")}ms`)
    }
  })
})
