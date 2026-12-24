// 주석과 코드 블록을 가르는 규칙을 본다. 스펙, 계획, 설정 검사가 모두 이 판정을 쓴다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { bodyText, withoutComments } from "./visible_text.ts"

const lines = (text: string) => bodyText(text).split("\n")

test("코드 안의 주석 기호는 주석이 아니다", () => {
  for (const kept of ["`` <!-- `` 글 `` --> ``", "`<!--` 글 `-->`", "````\n```sh\n<!-- a\n````\n글\n-->", "- ```\n  <!--\n  ```\n글 -->", "여는 `백틱 하나 <!-- 닫지 않음"])
    assert.equal(withoutComments(kept), kept)
  assert.equal(withoutComments("앞 <!-- `a -->뒤 `b`\n<!--\n\n글\n--> 끝"), "앞 뒤 `b`\n\n\n\n 끝")
})

test("주석 안의 코드 블록 표시는 코드 블록을 열지 않는다", () => {
  assert.equal(withoutComments("<!--\n```\n-->\n글 <!-- x -->"), "\n\n\n글 ")
})

test("인라인 코드 뒤의 주석 속 설정도 주석이다", () => {
  assert.deepEqual(lines("```foo``` 를 쓴다.\n<!--\n| a | b |\n-->\n```bash\nx\n```"), ["```foo``` 를 쓴다.", "", "", "", "", "", ""])
})

test("목록이나 인용과 같은 줄에서 연 코드 블록 뒤의 글은 본문이다", () => {
  for (const block of ["1. ```sh\n   npm ci\n   ```", "> ```sh\n> npm ci\n> ```"]) assert.deepEqual(lines(`${block}\n| a | b |`), ["", "", "", "| a | b |"])
})

test("목록에서 연 코드 블록은 그 항목이 끝나면 끝난다", () => {
  assert.deepEqual(lines("- ```sh\n  npm ci\n\n글"), ["", "", "", "글"])
  // 탭은 4칸 자리까지다. 한 칸으로 세면 블록이 일찍 끝나고 닫는 줄이 새 블록을 연다
  for (const open of ["- ```sh", "1. ```sh", "1.\t```sh"]) assert.deepEqual(lines(`${open}\n\tnpm ci\n\t\`\`\`\n글`), ["", "", "", "글"], open)
})
