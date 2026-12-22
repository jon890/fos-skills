// lib/worker/sessions.ts 의 사용 한도 화면 판정(limitedScreen)을 화면 고정본으로 본다. 파일과 프로세스에는 닿지 않는다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { CLAUDE_LIMIT_QUOTED, CLAUDE_RECOVERED, CODEX_LIMIT_QUOTED, CODEX_LIMIT_REQUEST, CODEX_RECOVERED } from "../../../tests/fixtures/worker-screens.ts"
import { limitedScreen } from "./sessions.ts"

const CODEX_INPUT = "› Ask Codex to do anything\n  ? for shortcuts"
const CLAUDE_INPUT = "───────────────\n❯\n───────────────\n  ⏵⏵ auto mode on"
const CODEX_LIMIT = "■ You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits"
const CLAUDE_LIMIT = "  ⎿  You've hit your weekly limit · resets 9am"

describe("사용 한도 화면", () => {
  const limited: Array<[string, string]> = [
    ["Codex 의 한도 안내", `• 테스트를 돌린다.\n\n${CODEX_LIMIT}\n\n${CODEX_INPUT}`],
    ["Codex 의 크레딧 소진 안내", `■ Your workspace is out of credits. Add credits to continue using Codex.\n\n${CODEX_INPUT}`],
    ["Codex 의 한도 증액 요청 창", CODEX_LIMIT_REQUEST],
    ["들여 쓴 Codex 의 크레딧 요청 창", "  Your workspace is out of credits. Ask your workspace owner to add more. Notify owner?\n  1. Yes (y)\n› 2. No (default) (n)"],
    ["증액을 요청한 뒤에도 풀리지 않은 Codex", `${CODEX_LIMIT}\n\n• Limit increase requested.\n\n${CODEX_INPUT}`],
    ["Claude 의 주간 한도 안내", `⏺ 테스트를 돌린다.\n${CLAUDE_LIMIT}\n\n✻ Churned for 3s\n${CLAUDE_INPUT}`],
    ["Claude 의 옛 한도 안내", `⏺ 테스트를 돌린다.\n  ⎿  Claude usage limit reached. Your limit will reset at 9am.\n${CLAUDE_INPUT}`],
    ["Grok 의 주간 한도 선택창", "  You hit your weekly limit\n  Weekly limit left: 0%\n  ❯ 1. Upgrade tier\n    2. Buy more credits\n    3. Try Again"],
    ["이어 하라고 했지만 답이 없는 Claude", `${CLAUDE_LIMIT}\n\n❯ 계속해\n${CLAUDE_INPUT}`],
    ["회복했다가 다시 한도에 걸린 Codex", `${CODEX_LIMIT}\n\n› 계속해\n\n• 이어서 한다.\n\n${CODEX_LIMIT}\n\n${CODEX_INPUT}`],
    ["입력란 아래에 에이전트 목록이 있는 Claude", `${CLAUDE_LIMIT}\n${CLAUDE_INPUT}\n  ⏺ main\n  ◯ Explore`],
  ]
  for (const [label, screen] of limited) {
    test(`한도로 본다: ${label}`, () => {
      assert.equal(limitedScreen(screen.split("\n")), true)
    })
  }

  const passed: Array<[string, string]> = [
    ["한도에서 회복해 새 답변을 낸 Codex", CODEX_RECOVERED],
    ["한도에서 회복해 새 답변을 낸 Claude", CLAUDE_RECOVERED],
    ["답변에 한도 문구를 인용한 Codex", CODEX_LIMIT_QUOTED],
    ["답변에 한도 문구를 인용한 Claude", CLAUDE_LIMIT_QUOTED],
    [
      "답변에 한도 문구를 인용한 뒤 명령 승인을 기다리는 Codex",
      `• 확인한 문구는 이렇다.\n  You've hit your weekly limit\n  Would you like to run the following command?\n› 1. Yes, proceed (y)\n  2. No (esc)`,
    ],
    ["한도 문구를 적은 지시를 막 받은 Claude", `⏺ 끝났다.\n\n❯ You've hit your usage limit 문구를 찾아 줘\n${CLAUDE_INPUT}`],
    ["한도와 관계없는 답변", `⏺ 끝났다.\n${CLAUDE_INPUT}`],
  ]
  for (const [label, screen] of passed) {
    test(`한도로 보지 않는다: ${label}`, () => {
      assert.equal(limitedScreen(screen.split("\n")), false)
    })
  }
})
