// 스킬 문서의 삭제와 종료 명령이 승인한 목록이나 dry-run 을 먼저 거치는지 본다. 문서 텍스트만 읽는다.

import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"

const SKILL_DIR = join(import.meta.dirname, "..")
const docs = ["SKILL.md", ...readdirSync(join(SKILL_DIR, "references")).map((n) => join("references", n))].map((name) => ({ name, text: readFileSync(join(SKILL_DIR, name), "utf8") }))
// 코드 블록 안의 명령 줄
const commands = docs.flatMap(({ text }) => [...text.matchAll(/^```bash\n([^]*?)^```/gm)].flatMap((m) => m[1].split("\n").filter(Boolean)))
const targets = docs.find((d) => d.name.endsWith("/targets.md"))!.text

describe("문서의 삭제 명령", () => {
  test("brew cleanup 은 autoremove 를 끄고 -n 으로 먼저 보인다", () => {
    const brew = commands.filter((c) => c.includes("brew cleanup"))
    assert.deepEqual(brew, ["HOMEBREW_NO_AUTOREMOVE=1 brew cleanup -n --prune=all", "HOMEBREW_NO_AUTOREMOVE=1 brew cleanup --prune=all"])
    assert.ok(!targets.includes("`brew cleanup --prune=all`"))
  })

  test("프로세스를 직접 끝내거나 find 결과를 바로 지우는 명령이 없다", () => {
    for (const { name, text } of docs) assert.doesNotMatch(text, /\b(?:pkill|killall)\b|\bkill -|-exec rm -rf|-mtime \S+ -delete\n/, name)
  })

  test("--apply 를 붙인 스크립트마다 --apply 없는 같은 스크립트가 먼저 나온다", () => {
    for (const [i, command] of commands.entries()) {
      if (!command.includes("--apply")) continue
      const script = /[a-z_]+\.ts/.exec(command.replace(/.*remote\.ts/, ""))![0]
      assert.ok(
        commands.slice(0, i).some((c) => c.includes(script) && !c.includes("--apply")),
        command,
      )
    }
  })

  test("uv 캐시는 실행 중인 uv 를 확인한 뒤 다른 코드 블록에서 --force 없이 지운다", () => {
    const at = commands.findIndex((c) => c.includes("uv cache clean"))
    assert.ok(commands[at - 1].startsWith("pgrep -fl") && !commands[at].includes("--force"))
    assert.match(targets, /^```bash\nUV_LOCK_TIMEOUT=10 uv cache clean\n```$/m)
  })

  test("워크트리를 지우는 명령보다 check_worktree 가 먼저 나온다", () => {
    const check = commands.findIndex((c) => c.includes("check_worktree.ts"))
    const removes = commands.flatMap((c, i) => (/worktree (?:rm|remove)/.test(c) ? [i] : []))
    assert.ok(check >= 0 && removes.length > 0 && removes.every((i) => check < i))
  })

  test("worktree prune 은 -n 으로 먼저 보인다", () => {
    const prune = commands.filter((c) => c.includes("worktree prune"))
    assert.ok(prune[0].endsWith("prune -n -v"))
  })
})
