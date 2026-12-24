import assert from "node:assert/strict"
import { test } from "node:test"
import { taskAdapterOf, normalizeRef, urlFromLine, templateUrl, doorayParts } from "./task-adapters.ts"
const dooray = taskAdapterOf({ board: { task: { adapter: "dooray", web_url: "https://x.dooray.com/", project: "P" } } })!
const template = taskAdapterOf({ board: { task: { adapter: "url-template", url: "https://x/browse/{number}" } } })!
test("어댑터 설정과 번호·주소 변환", () => {
  assert.equal(taskAdapterOf({}), null)
  assert.equal(dooray.name, "두레이")
  assert.equal(normalizeRef(dooray, "458"), "P/458")
  for (const adapter of [dooray, template, null]) assert.equal(normalizeRef(adapter, "X/458"), "X/458")
  assert.equal(normalizeRef(template, "458"), "458")
  assert.equal(urlFromLine(dooray, "두레이 업무: X/458 https://x.dooray.com/project/tasks/1. https://x.dooray.com/wiki/2"), "https://x.dooray.com/project/tasks/1")
  assert.equal(urlFromLine(dooray, "https://other/x"), null)
  assert.equal(urlFromLine(null, "https://x.dooray.com/x"), null)
  assert.equal(template.kind, "url-template")
  if (template.kind === "url-template") {
    assert.equal(templateUrl(template, "PROJ-12"), "https://x/browse/PROJ-12")
    assert.equal(templateUrl(template, "X/458"), "https://x/browse/X/458")
  }
  assert.deepEqual(doorayParts("한글-프로젝트/458"), { project: "한글-프로젝트", number: "458" })
  for (const ref of ["458", "/1", "X/abc"]) assert.equal(doorayParts(ref), null)
})
test("틀린 설정은 거절한다", () => {
  for (const task of [
    {},
    "dooray",
    { adapter: "jira" },
    { adapter: "dooray", web_url: "https://x" },
    { adapter: "url-template", url: "https://x" },
    { adapter: "dooray", web_url: "https://x", project: "P", url: "https://x" },
    { adapter: "dooray", web_url: "ftp://x", project: "P" },
  ])
    assert.throws(() => taskAdapterOf({ board: { task } }), /board.task/)
})

test("주소 뒤에 붙은 마크다운 표시와 조사는 주소에 넣지 않는다", () => {
  const url = "https://x.dooray.com/project/tasks/1"
  for (const line of [`**업무: ${url}**`, `[업무 ${url}]`, `업무: ${url};`, `| ${url}|`, `${url}에 적었다`, `${url}을 본다`, `${url}에서 이어 간다`, `**${url}**에 적었다`, `${url}을.`])
    assert.equal(urlFromLine(dooray, line), url, line)
  assert.equal(urlFromLine(dooray, `[${url}?tag=[bug]]`), `${url}?tag=[bug]`, "짝이 있는 괄호는 주소다")
  assert.equal(urlFromLine(dooray, "https://x.dooray.com/wiki/2분기 를 본다"), "https://x.dooray.com/wiki/2분기")
  assert.equal(urlFromLine(dooray, "https://x.dooray.com/wiki/회의 를 본다"), "https://x.dooray.com/wiki/회의")
})
