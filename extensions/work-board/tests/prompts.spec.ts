// 창 버튼이 입력란에 채우는 요청문, 그 요청문이 가리키는 절차(`orch board routine`), 매니페스트를 본다.
//
// 실행: node --test extensions/work-board/tests/prompts.spec.ts

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { renderHelp } from "../../../skills/orch/scripts/lib/help/format.ts"
import { QUESTION_GUIDE, SESSION_WRAPUP } from "../../../skills/orch/scripts/lib/help/tools.ts"
import { ROUTINE_NAMES, routineText } from "../../../skills/orch/scripts/lib/help/routines.ts"
import { BOARD_HELP } from "../../../skills/orch/scripts/lib/help/board.ts"
import { resolveNew } from "../../../skills/orch/scripts/lib/commands.ts"
import { START_PROMPT, DECIDE_PROMPT, NIGHT_PROMPT, FEEDBACK_PROMPT, WRAPUP_PROMPT, checkPrompt, resumePrompt } from "../hooks/register.js"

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
    assert.ok(routineText("feedback")!.includes(text), text)
  }
  assert.doesNotMatch(FEEDBACK_PROMPT + routineText("feedback"), /prompt\.submit/)
})

test("피드백 버튼은 개수가 있을 때만 보이고 f가 요청문을 채운다", () => {
  const hook = read("extensions/work-board/hooks/register.js")
  assert.match(hook, /feedbackCount\s*>\s*0\s*\?\s*\[\s*Button\(\{/)
  assert.match(hook, /label: "피드백 반영 \(" \+ feedbackCount \+ "\)"/)
  assert.match(hook, /key: "feedback",[\s\S]*?hotkey: "f",[\s\S]*?fillPrompt\(\$, FEEDBACK_PROMPT\)/)
  assert.match(hook, /every: FEEDBACK_MS, read: \(\) => loadFeedbackCount\(\$\)/)
})

const read = (path: string) => readFileSync(new URL("../../../" + path, import.meta.url), "utf8")

const START = routineText("start")!
const DECIDE = routineText("decide")!
const NIGHT = routineText("night")!
const WORKER = routineText("worker")!
const prompts = [START_PROMPT, DECIDE_PROMPT, NIGHT_PROMPT, WRAPUP_PROMPT, FEEDBACK_PROMPT]
const itemPrompts = [checkPrompt({ id: "a", status: "doing", details: ["1. 일"] }, null, null), resumePrompt({ id: "b", status: "wait" }, null, null)]

const has = (text: string, words: string[]) => {
  for (const word of words) assert.ok(text.includes(word), word)
}

test("보드 요청문은 여섯 줄 이하이고 줄마다 200자를 넘지 않는다", () => {
  for (const prompt of [...prompts, ...itemPrompts]) {
    const lines = prompt.split("\n")
    assert.ok(lines.length <= 6, prompt)
    for (const line of lines) assert.ok([...line].length <= 200, line)
  }
})

test("요청문이 가리키는 orch 명령과 절차 이름은 실제로 있다", () => {
  const named: string[] = []
  for (const prompt of [...prompts, ...itemPrompts]) {
    for (const [, command] of prompt.matchAll(/`orch ([^`]+)`/g)) {
      const words = command.split(" ")
      assert.ok(!("error" in resolveNew(words)), command)
      if (words[1] === "routine") {
        assert.ok(routineText(words[2]), command)
        named.push(words[2])
      }
    }
  }
  assert.deepEqual([...new Set(named)].sort(), ["check", "decide", "feedback", "night", "resume", "start", "wrapup"])
})

test("절차 도움말은 절차 이름을 빠짐없이 안내한다", () => {
  const doc = BOARD_HELP["board routine"]
  assert.equal(doc.args, "<" + ROUTINE_NAMES.join("|") + ">")
  for (const name of ROUTINE_NAMES) assert.ok(doc.purpose.includes(name), name)
  assert.ok(BOARD_HELP["board refresh"].options.some(([name]) => name === "--ask"))
})

test("오늘 시작 절차는 보드 갱신, 정리, 감시, 보고, 확인 단계 확인을 담는다", () => {
  has(START, [
    "orch cleanup handoff --apply",
    "orch board audit --apply 로 보드 상태를",
    "보드의 끝나지 않은 단계 가운데 확인 단계",
    "done 항목은 orch board del --done 으로 비운다",
    "cleanup-sweep 이 맡는다",
    "orch loop status 로 상주 루프가 도는지 확인",
    "쌓인 worker 보고",
    "정할 것은 바로 묻는다",
    "사람이 할 확인만",
  ])
  has(START_PROMPT, ["미뤄 둔 결정", "아침 확인 목록", "보드를 실제 상태에 맞추고", "확인 단계", "orch board routine start"])
})

test("요청문과 절차는 없어진 대기 명령을 시키지 않는다", () => {
  for (const text of [...prompts, ...ROUTINE_NAMES.map((name) => routineText(name)!)]) assert.doesNotMatch(text, /wait-important|orch wait|orch worker nudge/)
})

test("오늘 시작 절차는 전날 미룬 결정과 아침 확인 목록을 맨 앞 단계로 둔다", () => {
  const lines = START.split("\n")
  assert.match(lines[1], /^1\. .*미룬 결정.*아침에 확인/)
  // 결정 묻기가 정리보다 앞이다
  const cleanup = lines.findIndex((line) => line.includes("orch cleanup handoff --apply"))
  assert.ok(cleanup > lines.findIndex((line) => line.includes("orch board answer")), START)
})

test("오늘 시작은 새로 고침 후보를 묻지 않고 정할 것 묻기에서만 묻는다", () => {
  assert.match(START.split("\n")[1], /새로 고침 후보와 `새로 고침:` 으로 시작하는 줄은 여기서 묻지 않는다\. 정할 것 묻기\(q\)에서만/)
  assert.doesNotMatch(START, /orch board refresh/)
  has(DECIDE, ["orch board refresh --ask", "`후보` 줄 가운데 사용자가 정할 것", "`새로 고침:` 으로 시작하는 줄로 남긴다"])
})

test("오늘 시작은 남은 결정을 네 개씩 끝까지 묻고 답마다 바로 비우며, 묻지 않을 것은 결정 필요에서 뺀다", () => {
  has(START_PROMPT, ["직접 할 것은 빼고", "같은 주제끼리 네 개씩 끝까지", "받는 대로 보드에서 비워"])
  has(START, [
    "이미 정했거나 사용자가 직접 할 일은 묻지 않고",
    "orch board mark <항목> <줄>",
    "orch board set <항목> wait",
    "orch question --help 에 따라 같은 주제끼리 묶어",
    '답을 받을 때마다 orch board answer <항목> [<줄>...] --text "<사용자의 답>"',
    "다음 날로 넘기지 말고 오늘 다시",
  ])
})

test("정할 것 묻기도 같은 주제끼리 네 개씩 끝까지 묻고 답마다 바로 비운다", () => {
  has(DECIDE_PROMPT, ["같은 주제끼리 네 개씩 남은 것이 없을 때까지", "받는 대로 보드에서 비워"])
  has(DECIDE, ["남은 것이 없을 때까지", "orch board answer <항목>"])
})

test("오늘 마무리는 지금대로 둘 것은 대신 정한 결정으로 적고, 덧붙이는 질문은 있는 항목에 넣게 한다", () => {
  has(NIGHT_PROMPT, ["권장안이 「지금대로 두기」 인 것도 묻지 말고"])
  has(NIGHT, ["권장안이 「지금대로 두기」 인 것은 묻는 목록에 올리지 말고", "새 항목을 만들지 말고 그 항목에 넣는다"])
})

test("요청문과 절차는 보드를 고치려고 플러그인의 board.ts 경로를 찾게 하지 않는다", () => {
  for (const text of [...prompts, ...ROUTINE_NAMES.map((name) => routineText(name)!)]) assert.doesNotMatch(text, /board\.ts/)
})

test("정할 것 묻기 절차는 결정 모으기, 질문, 보드와 worker 반영을 담는다", () => {
  has(DECIDE, ["결정 필요(decide)", "orch board answer <항목>", "orch worker send", "orch question --help"])
  for (const routine of [START, DECIDE, WORKER]) {
    assert.match(routine, /orch question --help/)
    assert.doesNotMatch(routine, /AskUserQuestion|request_user_input/)
  }
})

test("결정 질문은 현재 세션의 도구를 확인하고 쓸 수 없을 때만 대화로 묻는다", () => {
  assert.match(QUESTION_GUIDE, /Claude Code.*AskUserQuestion/)
  assert.match(QUESTION_GUIDE, /Codex.*현재 세션.*예.*functions\.request_user_input_async/)
  assert.match(QUESTION_GUIDE, /다른 환경.*기본 질문 도구/)
  assert.match(QUESTION_GUIDE, /쓸 수 없을 때만.*대화/)
})

test("질문을 한 번만 보내고 사용자가 답한 뒤 보드와 원래 질문에 반영한다", () => {
  assert.match(QUESTION_GUIDE, /비동기.*실제 답을 기다린다.*기본 선택을 답으로 기록하거나 다시 묻지 않는다/)
  has(QUESTION_GUIDE, [
    "배경, 선택지, 권장안과 이유를 먼저",
    "4개씩",
    "(Recommended)",
    "답을 기다리는 결정은 다시 묻지 않는다",
    "orch board answer",
    "orch worker send --reply-to",
    "orch board approval",
  ])
})

test("정할 것 묻기 절차는 새로 고침, 후보 대조, 네 묶음 보고, 사용자가 정할 것만 묻기를 차례로 시킨다", () => {
  const lines = DECIDE.split("\n\n")[0].split("\n")
  assert.match(lines[1], /^1\. orch board refresh --ask 를 부른다/)
  assert.match(lines[2], /^2\. .*이유와 마지막 상태.*질문에서 뺀다/)
  assert.match(lines[3], /^3\. .*후보로만 낸 것.*대조해 orch board 명령으로 고친다/)
  assert.match(lines[4], /^4\. 명령이 낸 사용자가 할 것, 막고 있는 것, 진행 중, 이번에 정리한 것.*표 하나로/)
  assert.match(lines[5], /^5\. .*사용자가 정할 것만.*이미 정했거나 외부 답을 기다리는 것은 빼고/)
  assert.match(lines[6], /^6\. .*orch question --help/)
  has(DECIDE_PROMPT, ["내가 정할 것만", "이번에도 못 읽으면", "질문에서 빼", "표 하나로"])
})

test("여러 절차에 되풀이되는 worker 규칙은 한 벌이고 시작, 결정, 마무리 절차 뒤에 붙는다", () => {
  for (const text of [START, DECIDE, NIGHT]) {
    assert.ok(text.endsWith("\n\n" + WORKER))
    assert.equal(text.split("orch worker send --dispatch").length, 2)
  }
})

test("worker 규칙은 질문 스레드 답장을 안내하고 별도 지시를 구분한다", () => {
  assert.match(WORKER, /orch worker send --dispatch <id> --reply-to <질문 id>/)
  assert.match(WORKER, /보드가.*스레드.*답함/)
  assert.match(WORKER, /--reply-to 없는 send.*질문이 없는 새 지시/)
  assert.match(WORKER, /--no-reply/)
  assert.match(WORKER, /사용자가 정할 질문은 대신 답하지 말고/)
})

test("worker 규칙은 직접 올린 막힘과 Orca 자동 알림을 다루는 방법을 담는다 (docs/features/board/board-decision-box R7)", () => {
  has(WORKER, ["직접 올린 막힘", "사람이 정할 것만", "자동 알림", "한 줄로", "계정 한도", "터미널이 종료", "같은 워크트리", "필요하면 깨운다", "해제로 닫는다", "끝난 worker 를 다시 깨운다"])
})

test("오늘 마무리 절차는 밤새 이어 가기, 대신 결정과 기록, 사람 결정 미루기, 승인 필요한 일 보류, 막힘 처리를 담는다", () => {
  has(NIGHT, [
    "병렬로",
    "오늘 사용자가 정한 원칙과 결정",
    "근거와 함께 기록",
    "사람만 정할 수 있는 결정",
    "결정 필요(decide)",
    "배경, 선택지, 권장안",
    "오늘 시작",
    "머지, 정리, 다음 PR 띄우기",
    "운영 쓰기와 외부 게시",
    "아침 목록",
    "오늘 마무리(night) 중이면 묻지 않고",
  ])
  has(NIGHT_PROMPT, ["자러 갈게", "되돌리기 어렵거나 돈, 권한, 공개 범위, 제품 방향", "운영 쓰기, 외부 게시는 하지 말고", "아침 목록", "아침에 보여"])
})

test("오늘 마무리 버튼은 n 이 요청문을 채운다", () => {
  assert.match(read("extensions/work-board/hooks/register.js"), /key: "wrap-up-night",[\s\S]*?hotkey: "n",[\s\S]*?fillPrompt\(\$, NIGHT_PROMPT\)/)
})

const WRAPUP = routineText("wrapup")!

test("세션 끝내기는 마무리 명령을 부르고, 보고 전에 대화의 지식을 점검하고, 한 번 보고하고, BUSY 면 묻고, 강제 종료는 사용자가 고른 뒤에만 한다", () => {
  has(WRAPUP, [
    "보드를 연 이 저장소에서 orch session wrapup",
    "처음에는 --force 를 붙이지 않는다",
    "출력에 나온 묶음을 빠짐없이",
    "짧게 한 번만 보고",
    "BUSY",
    "기다렸다 다시 부를지",
    "사용자에게 묻는다",
    "--force 는 사용자가 강제로 끄기를 고른 뒤에만",
    "orch knowledge add",
    "적을 것이 없다고",
  ])
  has(WRAPUP_PROMPT, ["orch session wrapup", "orch knowledge add", "없다고 밝히고", "루프를 강제로 끄는 것은 내가 고른 뒤에만"])
  // 묶음 이름을 나열하지 않는다. 마무리 명령이 묶음을 더해도 글이 낡지 않게 하려는 것이다
  assert.doesNotMatch(WRAPUP_PROMPT + WRAPUP, /정리 결과|다른 Run 의 남은 일/)
  // 오늘 마무리처럼 밤새 일을 이어 가라고 하지 않는다
  assert.doesNotMatch(WRAPUP_PROMPT + WRAPUP, /아침까지|대신 결정/)
})

test("보드와 채팅 마무리는 대화에서 적은 후보로 승인 카드를 준비하고 루프 판정을 보존한다", () => {
  assert.ok(WRAPUP_PROMPT.indexOf("orch knowledge add") < WRAPUP_PROMPT.indexOf("orch knowledge bundle"))
  const chat = renderHelp(SESSION_WRAPUP)
  for (const text of [WRAPUP, chat]) {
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

test("시작 절차는 직접 JSON 수정 대신 보드 명령을 안내한다", () => {
  assert.ok(START.includes("orch board"))
  assert.match(START, /orch board audit --apply.*orch board del --done.*orch board tidy/, "끝난 항목을 비운 다음에 정리한다")
  assert.match(START, /tidy propose 로 묶어 사용자에게 한 번에 묻고, 사용자가 고른 것만 pick/, "묶기는 사용자가 고른 것만 한다")
  assert.ok(!START.includes("board.ts del"))
  assert.ok(START.includes("board.json 은 직접 고치지 않는다"))
})
