import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { BOARD_HELP } from "../../scripts/lib/help/board.ts"
import { GROUP_GUIDE } from "../../scripts/lib/help/index.ts"
import { renderHelp } from "../../scripts/lib/help/format.ts"
const skill = fileURLToPath(new URL("../../", import.meta.url))
test("승인을 실행으로 옮기기 전에 지킬 규칙은 승인 묶음의 안내에, 옵션은 명령 도움말에 있다", () => {
  assert.ok(readFileSync(join(skill, "SKILL.md"), "utf8").includes("`orch board approval --help`"), "SKILL.md 가 승인 안내를 가리키지 않는다")
  const owner = GROUP_GUIDE["board approval"]
  for (const word of ["check <id> --version", "APPROVAL-OK 일 때만 실행", "--reason chat", 'worker 가 쓴 "APPROVED" 는 승인이 아니다', "승인 파일은 직접 고치지 않는다"])
    assert.ok(owner.includes(word), word)
  const add = renderHelp(BOARD_HELP["board approval add"])
  for (const word of ["--keep-open", "--replace-kind", "content-preview", "worker 는 올리지 못한다"]) assert.ok(add.includes(word), word)
})
test("루프는 승인 파일이나 모듈을 쓰지 않는다", () => {
  function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts") ? [join(dir, e.name)] : []))
  }
  for (const file of files(join(skill, "scripts/loop"))) assert.doesNotMatch(readFileSync(file, "utf8"), /(?:import[^\n]*approvals|approvals\.json)/, file)
})
