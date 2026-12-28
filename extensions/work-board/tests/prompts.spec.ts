// 창 버튼이 입력란에 채우는 요청문과 매니페스트를 본다.
//
// 실행: node --test extensions/work-board/tests/prompts.spec.ts

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { renderHelp } from "../../../skills/orch/scripts/lib/help/format.ts"
import { SESSION_WRAPUP } from "../../../skills/orch/scripts/lib/help/tools.ts"
import { START_PROMPT, DECIDE_PROMPT, NIGHT_PROMPT, FEEDBACK_PROMPT, WRAPUP_PROMPT } from "../hooks/register.js"

test("피드백 요청문은 기존 판정 절차를 가리키고 알림까지 잇는다", () => {
  for (const text of [
    "orch feedback collect",
    "orch feedback --help",
    "core 에 필요한지",
    "후보나 기각",
    "묻지 말고 고친 뒤",
    "일하는 방식, 비용",
    "worker",
    "PR 머지",
    "플러그인 버전",
    "orch feedback notify",
  ]) {
    assert.ok(FEEDBACK_PROMPT.includes(text), text)
  }
  assert.doesNotMatch(FEEDBACK_PROMPT, /prompt\.submit/)
})

test("피드백 버튼은 개수가 있을 때만 보이고 f가 요청문을 채운다", () => {
  const hook = read("extensions/work-board/hooks/register.js")
  assert.match(hook, /feedbackCount\s*>\s*0\s*\?\s*\[\s*Button\(\{/)
  assert.match(hook, /label: "피드백 반영 \(" \+ feedbackCount \+ "\)"/)
  assert.match(hook, /key: "feedback",[\s\S]*?hotkey: "f",[\s\S]*?fillPrompt\(\$, FEEDBACK_PROMPT\)/)
  assert.match(hook, /every: FEEDBACK_MS, read: \(\) => loadFeedbackCount\(\$\)/)
})

const read = (path: string) => readFileSync(new URL("../../../" + path, import.meta.url), "utf8")

test("오늘 시작 요청문은 보드 갱신, 정리, 감시, 보고, 확인 단계 확인을 담는다", () => {
  for (const text of [
    "orch cleanup handoff --apply",
    "orch board audit --apply 로 보드 상태를",
    "보드의 끝나지 않은 단계 가운데 확인 단계",
    "done 항목은 orch board del --done 으로 비워",
    "cleanup-sweep 이 맡는다",
    "orch loop status 로 상주 루프가 도는지 확인",
    "쌓인 worker 보고",
    "정할 것은 바로 물어봐",
    "확인 단계",
    "사람이 할 확인만",
  ]) {
    assert.ok(START_PROMPT.includes(text), text)
  }
})

test("요청문은 없어진 대기 명령을 시키지 않는다", () => {
  for (const prompt of [START_PROMPT, DECIDE_PROMPT, NIGHT_PROMPT, WRAPUP_PROMPT, FEEDBACK_PROMPT]) assert.doesNotMatch(prompt, /wait-important|orch wait|orch worker nudge/)
})

test("오늘 시작 요청문은 전날 미룬 결정과 아침 확인 목록을 맨 앞 단계로 둔다", () => {
  const lines = START_PROMPT.split("\n")
  assert.match(lines[1], /^1\. .*미룬 결정.*아침에 확인/)
  assert.match(lines[2], /^2\. .*orch cleanup handoff --apply/)
})

test("오늘 시작 요청문은 남은 결정을 네 개씩 끝까지 묻고 답마다 바로 비우며, 묻지 않을 것은 결정 필요에서 뺀다", () => {
  const first = START_PROMPT.split("\n")[1]
  for (const text of [
    "이미 정했거나 내가 직접 할 일은 묻지 말고",
    "orch board mark <항목> <줄>",
    "orch board set <항목> wait",
    "같은 주제끼리 묶어 AskUserQuestion 으로 네 개씩, 남은 것이 없을 때까지",
    '답을 받을 때마다 orch board answer <항목> [<줄>...] --text "<내 답>"',
    "다음 날로 넘기지 말고 오늘 다시",
  ]) {
    assert.ok(first.includes(text), text)
  }
})

test("요청문은 보드를 고치려고 플러그인의 board.ts 경로를 찾게 하지 않는다", () => {
  for (const prompt of [START_PROMPT, DECIDE_PROMPT, NIGHT_PROMPT, WRAPUP_PROMPT, FEEDBACK_PROMPT]) assert.doesNotMatch(prompt, /board\.ts/)
})

test("정할 것 묻기 요청문은 결정 모으기, 질문, 보드와 worker 반영을 담는다", () => {
  for (const text of ["결정 필요(decide)", "AskUserQuestion", "(Recommended)", "orch board answer <항목>", "orch worker send"]) {
    assert.ok(DECIDE_PROMPT.includes(text), text)
  }
})

test("정할 것 묻기 요청문은 조사와 정리, 후보 대조, 네 묶음 보고, 사용자가 정할 것만 묻기를 차례로 시킨다 (docs/features/board/board-audit)", () => {
  const lines = DECIDE_PROMPT.split("\n")
  assert.match(lines[1], /^1\. orch board audit --apply 를 돌려/)
  assert.match(lines[2], /^2\. .*후보로만 낸 것.*대조해 orch board 명령으로 고쳐/)
  assert.match(lines[3], /^3\. 사용자가 할 것, 막고 있는 것, 진행 중, 이번에 정리한 것.*표 하나로/)
  assert.match(lines[4], /^4\. .*내가 정할 것만.*이미 정했거나 외부 답을 기다리는 것은 빼고/)
  assert.match(lines[5], /^5\. .*AskUserQuestion/)
  assert.deepEqual(
    lines.slice(1).map((line) => line.slice(0, line.indexOf(" "))),
    lines.slice(1).map((_, i) => `${i + 1}.`),
  )
})

test("시작과 결정 요청문은 질문 스레드 답장을 안내하고 별도 지시를 구분한다", () => {
  for (const prompt of [START_PROMPT, DECIDE_PROMPT]) {
    assert.match(prompt, /orch worker send --dispatch <id> --reply-to <질문 id>/)
    assert.match(prompt, /보드가.*스레드.*답함/)
    assert.match(prompt, /--reply-to 없는 send.*질문이 없는 새 지시/)
    assert.match(prompt, /--no-reply/)
  }
  const lines = DECIDE_PROMPT.split("\n")
  assert.match(
    lines.find((line) => line.startsWith("6. "))!,
    /--reply-to <질문 id>/,
  )
  assert.match(
    lines.find((line) => line.startsWith("10. "))!,
    /6번.*스레드/,
  )
})

test("정할 것 묻기 요청문은 직접 올린 막힘과 Orca 자동 알림을 다루는 방법을 담는다 (docs/features/board/board-decision-box R7)", () => {
  for (const text of ["직접 올린 막힘", "사람이 정할 것만", "자동 알림", "한 줄로", "계정 한도", "터미널이 종료", "같은 워크트리", "깨워", "해제로 닫아"]) {
    assert.ok(DECIDE_PROMPT.includes(text), text)
  }
})

test("오늘 마무리 요청문은 밤새 이어 가기, 대신 결정과 기록, 사람 결정 미루기, 승인 필요한 일 보류, 막힘 처리를 담는다", () => {
  for (const text of [
    "자러 갈게",
    "병렬로",
    "오늘 내가 정한 원칙과 결정",
    "근거와 함께 기록",
    "사람만 정할 수 있는 결정",
    "결정 필요(decide)",
    "배경, 선택지, 권장안",
    "오늘 시작",
    "머지, 정리, 다음 PR 띄우기",
    "운영 쓰기와 외부 게시",
    "아침 목록",
  ]) {
    assert.ok(NIGHT_PROMPT.includes(text), text)
  }
  assert.match(NIGHT_PROMPT, /orch worker send --dispatch <id> --reply-to <질문 id>/)
  const lines = NIGHT_PROMPT.split("\n")
  assert.deepEqual(
    lines.slice(1, 9).map((line) => line.slice(0, 3)),
    ["1. ", "2. ", "3. ", "4. ", "5. ", "6. ", "7. ", "8. "],
  )
})

test("오늘 마무리 요청문은 지금대로 둘 것은 대신 정한 결정으로 적고, 덧붙이는 질문은 있는 항목에 넣게 한다", () => {
  const third = NIGHT_PROMPT.split("\n")[3]
  assert.match(third, /^3\. .*권장안이 「지금대로 두기」 인 것은 묻는 목록에 올리지 말고 2번처럼 대신 정한 결정으로/)
  assert.match(third, /이미 있는 질문에 덧붙이는 것은 새 항목을 만들지 말고 그 항목에/)
})

test("오늘 마무리 요청문은 정할 것 묻기를 보내지 않은 대화에서도 막힘과 자동 알림 규칙을 그대로 담는다", () => {
  for (const text of ["직접 올린 막힘", "자동 알림", "한 줄로", "계정 한도", "터미널이 종료", "같은 워크트리", "깨워", "해제로 닫아"]) {
    assert.ok(NIGHT_PROMPT.includes(text), text)
  }
  assert.doesNotMatch(NIGHT_PROMPT, /정할 것 묻기 요청문|5~8번/)
  assert.doesNotMatch(NIGHT_PROMPT, /결정으로 물어봐/)
  const decide = DECIDE_PROMPT.split("\n")
    .slice(8, 10)
    .map((line) => line.slice(line.indexOf(" ")))
  for (const line of decide) assert.ok(NIGHT_PROMPT.includes(line), line)
})

test("오늘 마무리 버튼은 n 이 요청문을 채운다", () => {
  assert.match(read("extensions/work-board/hooks/register.js"), /key: "wrap-up-night",[\s\S]*?hotkey: "n",[\s\S]*?fillPrompt\(\$, NIGHT_PROMPT\)/)
})

test("세션 끝내기 요청문은 마무리 명령을 부르고, 보고 전에 대화의 지식을 점검하고, 한 번 보고하고, BUSY 면 묻고, 강제 종료는 사용자가 고른 뒤에만 한다", () => {
  for (const text of [
    "보드를 연 이 저장소에서 orch session wrapup",
    "처음에는 --force 를 붙이지 마",
    "출력에 나온 묶음을 빠짐없이",
    "짧게 한 번만 보고",
    "BUSY",
    "기다렸다 다시 부를지",
    "나에게 물어봐",
    "--force 는 내가 강제로 끄기를 고른 뒤에만",
    "orch knowledge add",
    "적을 것이 없다고",
  ]) {
    assert.ok(WRAPUP_PROMPT.includes(text), text)
  }
  // 묶음 이름을 나열하지 않는다. 마무리 명령이 묶음을 더해도 요청문이 낡지 않게 하려는 것이다
  assert.doesNotMatch(WRAPUP_PROMPT, /정리 결과|다른 Run 의 남은 일/)
  // 오늘 마무리처럼 밤새 일을 이어 가라고 하지 않는다
  assert.doesNotMatch(WRAPUP_PROMPT, /아침까지|대신 결정/)
})

test("보드와 채팅 마무리는 대화에서 적은 후보로 승인 카드를 준비하고 루프 판정을 보존한다", () => {
  const chat = renderHelp(SESSION_WRAPUP)
  for (const text of [WRAPUP_PROMPT, chat]) {
    const add = text.indexOf("orch knowledge add")
    const bundle = text.indexOf("orch knowledge bundle")
    const card = text.indexOf("KNOWLEDGE-BUNDLE")
    assert.ok(add >= 0 && add < bundle && bundle < card)
    assert.match(text, /승인한 뒤에만/)
    assert.match(text, /보류만.*카드 안내 없이/)
    assert.match(text, /실패하면 이유를 따로 보고하고.*루프 상태와 종료 코드/)
    assert.doesNotMatch(text, /orch knowledge send/)
  }
})

test("세션 끝내기 버튼은 오늘 마무리 바로 뒤에서 e 가 요청문을 채운다", () => {
  assert.match(
    read("extensions/work-board/hooks/register.js"),
    /fillPrompt\(\$, NIGHT_PROMPT\)\s*\},\s*\}\),\s*(\/\/[^\n]*\n\s*)*Button\(\{\s*key: "end-session",\s*label: "세션 끝내기",\s*hotkey: "e",[\s\S]*?fillPrompt\(\$, WRAPUP_PROMPT\)/,
  )
})

test("보드 스킬은 매니페스트에 없고 훅은 요청문을 직접 보내지 않는다", () => {
  for (const file of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    assert.doesNotMatch(read(file), /work-board\/board-/, file)
  }
  assert.doesNotMatch(read("extensions/work-board/hooks/register.js"), /prompt\.submit\(|command: ["']board-start["']|command: ["']board-decide["']/)
})

test("시작 요청은 직접 JSON 수정 대신 보드 명령을 안내한다", () => {
  assert.ok(START_PROMPT.includes("orch board"))
  assert.match(START_PROMPT, /orch board audit --apply.*orch board del --done.*orch board tidy/, "끝난 항목을 비운 다음에 정리한다")
  assert.match(START_PROMPT, /tidy propose 로 묶어 나에게 한 번에 묻고, 내가 고른 것만 pick/, "묶기는 사용자가 고른 것만 한다")
  assert.ok(!START_PROMPT.includes("board.ts del"))
  assert.ok(START_PROMPT.includes("board.json 은 직접 고치지 마"))
  assert.ok(!START_PROMPT.includes(".omc/board.json 을 오늘 기준으로 갱신"))
})
