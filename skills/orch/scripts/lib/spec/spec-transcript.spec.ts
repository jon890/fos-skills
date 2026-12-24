// lib/spec/spec-transcript.ts 가 검토 호출을 스펙에 잇는 규칙과 글에서 스펙 경로를 읽는 규칙을 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { specActivity, specMentions } from "./spec-transcript.ts"

const use = (id: string, name: string, input: object) => JSON.stringify({ cwd: "/r", message: { content: [{ type: "tool_use", id, name, input }] } })
const done = (id: string) => JSON.stringify({ cwd: "/r", message: { content: [{ type: "tool_result", tool_use_id: id, content: "지적 없음" }] } })
const write = (id: string, file: string) => use(id, "Write", { file_path: file, content: "x" })
const reviewed = (file: string, prompt: string) => specActivity([write("w1", file), use("a1", "Agent", { subagent_type: "critic", prompt }), done("a1")], "/r").get(file)

test("이름 끝이나 마지막 폴더만 같은 다른 스펙의 검토를 자기 검토로 세지 않는다", () => {
  assert.equal(reviewed("/r/docs/features/login/spec.md", "스펙: docs/features/social-login/spec.md"), "none")
  assert.equal(reviewed("/r/docs/features/board/login/spec.md", "스펙: docs/features/routing/login/spec.md"), "none")
})

test("같은 스펙은 상대 경로, 다른 워크트리의 절대경로, 폴더와 파일 이름으로 적어도 검토로 센다", () => {
  for (const prompt of [
    "docs/features/login/spec.md 를 본다",
    "스펙:`./docs/features/login/spec.md`",
    "/other/tree/docs/features/login/spec.md",
    "login/spec.md 를 검토한다",
    "스펙=docs/features/login/spec.md",
    "스펙→docs/features/login/spec.md",
    "‘docs/features/login/spec.md’",
    "《docs/features/login/spec.md》",
    "_docs/features/login/spec.md_",
    "/work/docs/w/docs/features/login/spec.md",
    "/r/docs/features/x/../login/spec.md",
  ])
    assert.equal(reviewed("/r/docs/features/login/spec.md", prompt), "done", prompt)
})

test("강조, 따옴표, 콜론 바로 뒤의 스펙 경로도 경로만 읽는다", () => {
  for (const text of ["**docs/features/a/spec.md** 를", "「docs/features/a/spec.md」", "스펙 확인:docs/features/a/spec.md", "**스펙:**docs/features/a/spec.md", "docs/features/a/spec.md"])
    assert.deepEqual(specMentions(text), ["docs/features/a/spec.md"], text)
})
