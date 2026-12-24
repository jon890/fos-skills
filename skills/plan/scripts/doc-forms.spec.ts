// doc-forms adopt 가 쓴 표시를 다음 단계의 문서 검사가 그대로 읽는지 본다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { Repo, SCRIPTS_DIR } from "../tests/helpers.ts"

test("제목에 주석을 닫는 글자가 있어도 adopt 한 문서가 문서 검사를 통과한다", () => {
  const repo = new Repo("doc-forms-", true)
  const table = (field: string) => `| 필드 | 뜻 |\n| --- | --- |\n| ${field} | 번호 |\n`
  const old = `# 스키마\n\n## 관리 원칙\n\n코드가 원본이다.\n\n## 저장 형식 목차\n\n- [앱](../src/app.ts)\n\n## 주문 --> 결제\n\n${table("id")}\n## 사용자\n\n${table("name")}`
  repo.file("src/app.ts", "export {}\n")
  repo.file("docs/data-schema.md", old)
  repo.git("add", "-A")
  repo.git("commit", "-qm", "init")
  repo.git("checkout", "-q", "-b", "work")
  const node = (script: string, ...args: string[]) => repo.run([process.execPath, join(SCRIPTS_DIR, script)], args)
  assert.equal(node("doc-forms.ts", "adopt", "docs/data-schema.md").code, 0)
  const checked = node("adr-docs.ts", "check", "--changed-since", "main")
  assert.equal(checked.code, 0, checked.stdout)
  // 다시 불러도 남은 절을 그대로 읽는다
  assert.equal(node("doc-forms.ts", "adopt", "docs/data-schema.md").code, 0)
})
