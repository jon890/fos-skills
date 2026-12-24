// run_doc_snippets 가 코드 블록의 경계를 잘못 읽던 결함의 회귀 테스트. 예시로 적은 블록을 실행하거나 블록을 중간에서 자른다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fakeBin, Repo } from "../tests/helpers.ts"

function snippets(text: string, ...args: string[]) {
  const r = new Repo("hc-snip-")
  const path = r.file("doc.md", text)
  const bodies: string[] = []
  const shell = (call: { args: string[] }) => {
    if (call.args[0] !== "-n") bodies.push(readFileSync(call.args.at(-1)!, "utf8"))
    return { code: 0 }
  }
  const done = r.run("run_doc_snippets", [path, ...args], { env: { ...process.env, PATH: fakeBin(["bash"]) }, shell })
  return { ...done, bodies }
}

const EXAMPLE = "# 양식\n\n````markdown\n```bash\necho EXAMPLE\n```\n````\n\n실제 명령\n\n```bash\necho REAL\n```\n"

test("더 긴 바깥 펜스 안의 예시 블록은 세지도 실행하지도 않는다", () => {
  assert.ok(!snippets(EXAMPLE, "--list").stdout.includes("EXAMPLE"))
  assert.deepEqual(snippets(EXAMPLE).bodies, ["echo REAL\n"])
  assert.deepEqual(snippets(EXAMPLE, "--block", "1").bodies, ["echo REAL\n"])
  assert.deepEqual(snippets(EXAMPLE, "양식").bodies, ["echo REAL\n"])
})

test("본문 줄 가운데의 백틱 셋은 블록을 닫지 않는다", () => {
  const body = "printf '%s\\n' '```'\necho END\n"
  assert.deepEqual(snippets(`머리말\n\n\`\`\`bash\n${body}\`\`\`\n`, "머리말").bodies, [body])
})

test("목록 표시 바로 뒤에서 여는 블록도 블록이다", () => {
  const text = "- ```bash\n  echo ONE\n  ```\n\n```bash\necho TWO\n```\n"
  assert.deepEqual(snippets(text).bodies, ["  echo ONE\n", "echo TWO\n"])
})
