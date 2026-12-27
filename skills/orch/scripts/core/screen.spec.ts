// core/screen.ts 의 마지막 메시지 묶음과 멈춤 해시, 오류 줄과 끊김 줄, 작업 줄의 판정을 본다. 나머지 화면 판정은 nudge-worker.spec.ts 가 본다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { CODEX_APPROVAL, CODEX_LIMIT_REQUEST } from "../../tests/fixtures/worker-screens.ts"
import { backgroundWork, choicePrompt, grokPermission, otherAccountPrompt, readScreen, stallHash } from "./screen.ts"

function claudeScreen(status: string): string[] {
  return `⏺ 검사를 다시 돌린다.
❯ 계속 진행해
  ⎿  API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}
✻ Cooked for ${status}
───────────────────────────────────────────────
❯
───────────────────────────────────────────────
   Model: Opus 5.5  Context: ${status} · 5h 41%
  ⏵⏵ bypass permissions on · ← 1 agent ${status}`.split("\n")
}

function codexScreen(footer: string): string[] {
  return `• 테스트를 고쳤다.
■ Selected model is at capacity. Please try a different model.

› Ask Codex to do anything
  ~/work/repo · user/branch · GPT-6.1-Sol medium · ${footer}
  ? for shortcuts`.split("\n")
}

describe("마지막 메시지 묶음", () => {
  test("입력란 아래와 묶음 밖의 상태 줄만 바뀐 두 화면은 해시가 같다", () => {
    const before = readScreen(claudeScreen("3m 2s"))
    const after = readScreen(claudeScreen("8m 40s"))
    assert.equal(before.state, "error")
    assert.equal(after.state, "error")
    assert.equal(stallHash(before), stallHash(after))
  })

  test("Codex 하단 안내 줄만 바뀐 두 화면은 해시가 같다", () => {
    const before = readScreen(codexScreen("Context 47% used"))
    const after = readScreen(codexScreen("Context 52% used"))
    assert.equal(before.state, "error")
    assert.deepEqual(before.block, ["■ Selected model is at capacity. Please try a different model."])
    assert.equal(stallHash(before), stallHash(after))
  })

  test("묶음은 지난 입력 줄에서 시작한다", () => {
    const { block } = readScreen(claudeScreen("1s"))
    assert.deepEqual(block, ["❯ 계속 진행해", '  ⎿  API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}'])
  })

  test("묶음 내용이 바뀌면 해시가 다르다", () => {
    const other = codexScreen("Context 47% used").map((line) => line.replace("at capacity", "overloaded"))
    assert.notEqual(stallHash(readScreen(codexScreen("Context 47% used"))), stallHash(readScreen(other)))
  })

  test("이어 가게 한 worker 가 같은 오류로 다시 끝나면 묶음은 같아도 오류 줄이 늘어 해시가 다르다", () => {
    const first = readScreen(codexScreen("Context 47% used"))
    const again = readScreen(codexScreen("Context 47% used").flatMap((line) => (line.startsWith("■") ? [line, "› 계속 진행해", line] : [line])))
    assert.equal(again.state, "error")
    assert.deepEqual(again.block, first.block)
    assert.deepEqual([first.errors, again.errors], [1, 2])
    assert.notEqual(stallHash(first), stallHash(again))
  })

  test("입력란이 없으면 묶음이 비어 있다", () => {
    assert.deepEqual(readScreen(["$ ls", "a b"]), { state: "unknown", block: [], errors: 0 })
  })
})

describe("오류 줄과 끊김 줄", () => {
  const claude = (body: string) =>
    `❯ 결과를 정리해
${body}
───────────────
❯
───────────────
  ⏵⏵ bypass permissions on`.split("\n")

  test("Codex 의 끊김 줄은 error 가 아니라 interrupted 다", () => {
    // Codex 0.164 의 on_interrupted_turn 이 그리는 줄이다
    const screen = `• 파일을 고친다.
■ Conversation interrupted - use /feedback if something went wrong
› Ask Codex to do anything
  ? for shortcuts`.split("\n")
    const read = readScreen(screen)
    assert.equal(read.state, "interrupted")
    assert.equal(read.errors, 0)
  })

  test("옛 Codex 의 끊김 문구도 interrupted 다", () => {
    const screen = ["■ Conversation interrupted - tell the model what to do differently.", "› Ask Codex to do anything"]
    assert.equal(readScreen(screen).state, "interrupted")
  })

  test("Claude 는 ⎿ 뒤의 API Error: 와 API Error ( 만 오류 줄이다", () => {
    assert.equal(readScreen(claude('  ⎿  API Error: 500 {"type":"error"}')).state, "error")
    assert.equal(readScreen(claude("  ⎿  API Error (500 Internal) · 다시 시도하지 않는다")).state, "error")
  })

  test("API Error 로 시작하는 답 본문은 오류 줄이 아니다", () => {
    for (const body of [
      "⏺ API Error 판정을 core/screen.ts 로 옮겼다. 테스트는 모두 통과했다.",
      "● API Error: 라는 문구를 찾는 정규식을 고쳤다.",
      "⏺ 오류 처리 경로를 정리했다.\n  API Error 문자열을 그대로 쓰는 곳은 없다.",
      "  ⎿  API Errors 는 없다",
    ]) {
      assert.equal(readScreen(claude(body)).state, "idle", body)
    }
  })
})

describe("백그라운드 작업", () => {
  const claude = (footer: string) =>
    `⏺ 빌드를 백그라운드로 돌렸다. 끝나면 이어 간다.
───────────────────────────────────────────────
❯
───────────────────────────────────────────────
  ${footer}`.split("\n")

  test("Claude 바닥 모드 줄의 셸, 모니터, 백그라운드 작업 칸을 찾는다(실제 화면 문구)", () => {
    assert.equal(backgroundWork(claude("⏵⏵ auto mode on · 7 shells · ← 1 agent")), "7 shells")
    assert.equal(backgroundWork(claude("⏵⏵ auto mode on · 1 shell · ← 1 agent")), "1 shell")
    assert.equal(backgroundWork(claude("⏵⏵ bypass permissions on · 1 shell, 2 monitors")), "1 shell, 2 monitors")
    assert.equal(backgroundWork(claude("⏵⏵ auto mode on · 3 background tasks")), "3 background tasks")
    // 화면 상태는 그대로 idle 이다. nudge-worker 의 판정과 출력을 바꾸지 않는다
    assert.equal(readScreen(claude("⏵⏵ auto mode on · 1 shell · ← 1 agent")).state, "idle")
  })

  test("에이전트 보기 안내와 답 본문의 같은 낱말은 백그라운드 작업이 아니다", () => {
    assert.equal(backgroundWork(claude("⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent")), null)
    assert.equal(backgroundWork(["⏺ 3 shells 를 열어 확인했다", "❯", "  ⏵⏵ auto mode on"]), null)
  })

  test("Codex 의 백그라운드 터미널 표시를 찾는다", () => {
    const lines = ["• Working (13m 09s • esc to interrupt) · 2 background terminals running · /ps to view · /stop to close", "› Ask Codex to do anything", "  ? for shortcuts"]
    assert.equal(backgroundWork(lines), "2 background terminals running")
    assert.equal(backgroundWork(["• 끝났다.", "› Ask Codex to do anything", "  ? for shortcuts"]), null)
  })

  test("답변 본문에 같은 문구가 있어도 상태 표시줄에 없으면 백그라운드 작업이 아니다", () => {
    assert.equal(backgroundWork(["• 상태 문구는 2 background terminals running 입니다.", "› Ask Codex to do anything", "  ? for shortcuts"]), null)
    assert.equal(backgroundWork(["⏺ 1 shell", "───────────────", "❯", "───────────────", "  ⏵⏵ auto mode on"]), null)
  })
})

describe("선택 창", () => {
  const CODEX_INPUT = "› Ask Codex to do anything\n  ? for shortcuts"
  const CLAUDE_INPUT = "───────────────\n❯\n───────────────\n  ⏵⏵ auto mode on"
  const found: Array<[string, string]> = [
    ["Codex 의 한도 증액 요청 창", CODEX_LIMIT_REQUEST],
    ["한도 안내 메시지 아래에 뜬 한도 증액 요청 창", `■ You've hit your usage limit.\n\n${CODEX_LIMIT_REQUEST}\n\n  Press enter to confirm or esc to go back`],
    ["Codex 의 명령 승인 창", CODEX_APPROVAL],
    ["Claude 의 권한 확인 창", "⏺ Bash(rm -rf build)\n Do you want to proceed?\n ❯ 1. Yes\n   2. No, and tell Claude what to do differently (esc)"],
    ["아는 문구가 없고 커서가 앞에 있는 번호 선택지", "  You hit your weekly limit\n  ❯ 1. Upgrade tier\n    2. Buy more credits\n    3. Try Again"],
    ["커서 없이 (y), (n) 으로 끝나는 번호 선택지", "Switch model?\n  1. Yes (y)\n  2. No (n)"],
    ["설명 줄이 붙어 첫 번호가 화면 위쪽에 있는 긴 선택지", `저장 형식을 고른다\n❯ 1. JSON\n${"     설명\n".repeat(12)}  2. YAML\n     설명\nEnter to select`],
  ]
  for (const [label, screen] of found) {
    test(`선택 창으로 본다: ${label}`, () => {
      assert.notEqual(choicePrompt(screen.split("\n")), null)
    })
  }

  const ignored: Array<[string, string]> = [
    ["Codex 답변에 쓴 평범한 번호 목록", `• 남은 일이다.\n  1. 테스트를 고친다\n  2. PR 을 연다\n\n${CODEX_INPUT}`],
    ["Claude 답변에 쓴 평범한 번호 목록", `⏺ 남은 일이다.\n  1. 테스트를 고친다\n  2. PR 을 연다\n${CLAUDE_INPUT}`],
    ["입력란에 다른 글이 있는 번호 목록", "⏺ 남은 일이다.\n  1. 테스트를 고친다\n  2. PR 을 연다\n───────────────\n❯ 1번부터 해"],
    ["작업 중에 출력한 번호 목록", "• 순서를 정했다.\n  1. 테스트를 고친다\n  2. PR 을 연다\n• Working (3s • esc to interrupt)"],
    ["번호 목록으로 보낸 지난 입력", `› 1. 테스트를 고친다\n  2. PR 을 연다\n• 둘 다 끝냈다.\n${CODEX_INPUT}`],
    ["대화 위쪽에 지나간 한도 증액 요청 창", `${CODEX_LIMIT_REQUEST}\n• Limit increase requested.\n${CODEX_INPUT}`],
    ["대화 위쪽에 지나간 명령 승인 창", `${CODEX_APPROVAL}\n• 브랜치를 올렸다.\n${CODEX_INPUT}`],
    ["답변 본문이 인용한 선택 창", `⏺ 화면에 이렇게 떴다.\n${CODEX_LIMIT_REQUEST}\n${CLAUDE_INPUT}`],
    ["빈 입력란", `⏺ 끝났다.\n${CLAUDE_INPUT}`],
    ["빈 화면", ""],
  ]
  for (const [label, screen] of ignored) {
    test(`선택 창이 아니다: ${label}`, () => {
      assert.equal(choicePrompt(screen.split("\n")), null)
    })
  }
})

describe("Grok 의 허락 창", () => {
  const PROMPT = "  A permission rule may apply to this action, so always-approve leaves it to you.\n  Yes, proceed\n  No, reject"
  for (const [label, screen, expected] of [
    ["안내 문구와 번호 없는 선택지", PROMPT, true],
    ["첫 줄이 Always allow 이고 안내 문구가 없다", "  Always allow: example-tool\n  Yes, proceed\n  No, reject", true],
    ["커서와 번호가 붙은 선택지", "  ❯ 1. Yes, proceed\n    2. No, reject", true],
    ["답변 본문이 인용했다", `⏺ 화면에 이렇게 떴다.\n${PROMPT}\n───────────────\n❯\n───────────────`, false],
    ["빈 화면이다", "", false],
  ] as const) {
    test(`${expected ? "알아본다" : "아니다"}: ${label}`, () => {
      assert.equal(grokPermission(screen.split("\n")), expected)
    })
  }
})

describe("다른 계정의 세션이라는 선택 창", () => {
  const PHRASE = "This session belongs to another account"
  // 확인한 문구는 PHRASE 하나다. 선택지 글은 자리만 채운 가짜다
  const PROMPT = ` ${PHRASE}\n\n ❯ 1. 가\n   2. 나`
  const CLAUDE_INPUT = "───────────────\n❯\n───────────────\n  ⏵⏵ auto mode on"
  for (const [label, screen] of [
    ["화면에 창만 있다", PROMPT],
    ["다시 그린 앞 대화 아래에 떴다", `❯ 계속\n⏺ 고쳤다.\n✻ Cooked for 3s\n${PROMPT}`],
    ["좁은 화면에서 문구가 두 줄로 나뉘었다", PROMPT.replace("another account", "another\n account")],
    ["선택지에 번호가 없다", ` ${PHRASE}\n ❯ 가\n   나`],
  ]) {
    test(`알아본다: ${label}`, () => {
      assert.equal(otherAccountPrompt(screen.split("\n")), true)
    })
  }
  for (const [label, screen] of [
    ["답변 본문이 문구를 인용했다", `⏺ 화면에 이렇게 떴다.\n  ${PHRASE}\n${CLAUDE_INPUT}`],
    ["창이 지나가고 작업 중이다", `${PROMPT}\n⏺ 이어 간다.\n✳ Thinking… (4s · esc to interrupt)`],
    ["입력란에 쓰다 만 글이다", "⏺ 끝났다.\n───────────────\n❯ 이어서 고쳐"],
    ["다른 선택 창이다", "  You hit your weekly limit\n  ❯ 1. Upgrade tier\n    2. Buy more credits"],
    ["빈 화면이다", ""],
  ]) {
    test(`아니다: ${label}`, () => {
      assert.equal(otherAccountPrompt(screen.split("\n")), false)
    })
  }
})

test("Claude 의 도는 줄은 한 낱말이 아니어도 작업 중이고, 끝난 줄과 답변 글은 작업 중이 아니다", () => {
  const screen = (line: string) => readScreen(["⏺ 검사를 다시 돌린다.", line, "───", "❯ ", "───"]).state
  for (const text of [
    "Flambéing…",
    "Dilly-dallying…",
    "Beboppin'… (3s · ↓ 1k tokens)",
    "Fixing parser tests… (1m 2s · ↓ 9k tokens)",
    "파서 테스트 고치는 중… (4s)",
    "Lollygagging… (3m 0s)",
    "Waiting for 2 agents… (4s · ↓ 1k tokens)",
  ])
    for (const mark of ["·", "✢", "✳", "✶", "✻", "✽"]) assert.equal(screen(`${mark} ${text}`), "working", `${mark} ${text}`)
  assert.equal(screen("● Thinking… (3s · ↓ 1k tokens)"), "working", "도는 기호 대신 고정된 점으로 그린 작업 줄")
  for (const line of [
    "✻ Cooked for 3s · done 오후 11:19",
    "✻ Baked for 41m 26s · 1 shell still running",
    "✻ Cooked for 41m 26s · 1 shell still runn…",
    "※ recap: 고치는 중… 이라고 적었다",
    "⏺ Loading… 문구를 고쳤다.",
    "● Loading… 문구를 고쳤다.",
  ])
    assert.equal(screen(line), "idle", line)
})

test("줄임표가 든 지난 입력과 쓰다 만 글은 작업 중이 아니다", () => {
  const claude = (past: string, input: string) => readScreen([past, "⏺ 검사를 끝냈다.", "✻ Cooked for 10s", "───", input, "───"]).state
  assert.equal(claude("❯ Wait… 테스트부터 고쳐", "❯ "), "idle")
  assert.equal(claude("> Wait… 테스트부터 고쳐", "❯ "), "idle")
  assert.equal(claude("❯ 계속해", "❯ Wait… 테스트부터 고쳐"), "draft")
  assert.equal(readScreen(["› Wait… 테스트부터 고쳐", "• 테스트를 고쳤다.", "› Ask Codex to do anything", "  ? for shortcuts"]).state, "idle")
})

describe("작업 줄과 입력란이 멀리 떨어진 화면", () => {
  const SPINNER = "✳ Thinking… (4m 2s · ↓ 9k tokens)"
  const todos = (count: number) => Array.from({ length: count }, (_, i) => (i === 0 ? "  ⎿  ◼ 할 일 1" : `     ◻ 할 일 ${i + 1}`))
  const agents = (count: number) => Array.from({ length: count }, (_, i) => `  ◯ Explore  화면 ${i + 1} 을 조사한다`)
  const claude = (above: string[], below: string[] = []) => ["❯ 화면 판정을 고쳐", ...above, "───", "❯ ", "───", "  ⏵⏵ auto mode on", ...below]
  const state = (lines: string[]) => readScreen(lines).state

  test("작업 줄과 입력란 사이의 할 일 목록이 길어도 작업 중이다", () => {
    for (const count of [0, 7, 8, 9, 10, 12, 30]) assert.equal(state(claude(["⏺ 고친다.", SPINNER, ...todos(count)])), "working", `${count}줄`)
    assert.equal(state(claude(["⏺ 고친다.", "● Thinking… (3s · ↓ 1k tokens)", ...todos(12)])), "working", "고정된 점으로 그린 작업 줄")
    assert.equal(state(["• 고친다.", "• Working (3s • esc to interrupt)", ...todos(12), "› Ask Codex to do anything", "  ? for shortcuts"]), "working", "Codex")
  })

  test("입력란 아래의 하위 에이전트 목록이 길면 작업 중이고, 입력란이 끝 줄 밖으로 밀리면 unknown 이다", () => {
    for (const count of [7, 8, 9]) assert.equal(state(claude(["⏺ 고친다.", SPINNER], agents(count))), "working", `${count}줄`)
    for (const count of [10, 12]) assert.equal(state(claude(["⏺ 고친다.", SPINNER], agents(count))), "unknown", `${count}줄`)
  })

  test("입력란에서 40줄까지만 찾는다", () => {
    // 입력란 바로 위에 테두리 한 줄이 있어 목록이 38줄이면 작업 줄이 40줄째다
    assert.equal(state(claude(["⏺ 고친다.", SPINNER, ...todos(38)])), "working")
    assert.equal(state(claude(["⏺ 고친다.", SPINNER, ...todos(39)])), "idle")
  })

  test("두 줄로 나뉜 작업 줄도 찾는다", () => {
    assert.equal(state(claude(["⏺ 고친다.", "✳ Thinking… (4m 2s · ↓ 9k tokens", "· thought for 3s)", ...todos(12)])), "working")
  })

  test("끝난 작업 줄 위와 마지막 메시지 묶음 밖의 작업 줄은 세지 않는다", () => {
    assert.equal(state(claude(["⏺ 고쳤다.", "✻ Cooked for 2s", ...todos(12)])), "idle", "끝난 작업 줄")
    assert.equal(state(claude([SPINNER, "✻ Cooked for 2s", ...todos(12)])), "idle", "끝난 작업 줄 위")
    assert.equal(state(claude([SPINNER, "⏺ 고쳤다.", ...todos(12)])), "idle", "앞 묶음")
    assert.equal(state(claude([SPINNER, "❯ 계속해", ...todos(12)])), "idle", "지난 입력 위")
  })

  test("답변 본문과 지난 입력에 있는 비슷한 글은 세지 않는다", () => {
    for (const line of [
      "⏺ Loading… 문구를 고쳤다.",
      "  ✳ Thinking… (3s · esc to interrupt)",
      "  • Working (3s • esc to interrupt)",
      "  화면에 esc to interrupt 가 있다.",
      "❯ Wait… 테스트부터 고쳐",
      "❯ esc to interrupt 를 찾아",
    ])
      assert.equal(state(claude([line, ...todos(12)])), "idle", line)
  })
})

describe("입력란 가까이에 있는 작업 줄과 비슷한 글", () => {
  const claude = (above: string[], input = "❯ ") => readScreen([...above, "───", input, "───", "  ⏵⏵ auto mode on"]).state

  test("문장 속의 「esc to interrupt」 는 작업 중이 아니다", () => {
    for (const line of ["⏺ 화면에 esc to interrupt 가 보이면 작업 중이다.", "⏺ 고쳤다.\n  화면에 esc to interrupt 가 있다.", "❯ esc to interrupt 를 찾아", "> 화면의 (esc to interrupt) 를 찾아"])
      assert.equal(claude(line.split("\n")), "idle", line)
    assert.equal(claude(["⏺ 고쳤다."], "❯ esc to interrupt 를 찾아"), "draft")
    assert.equal(readScreen(["• 화면에 esc to interrupt 가 있다.", "› Ask Codex to do anything", "  ? for shortcuts"]).state, "idle")
  })

  test("끝난 작업 줄 위에 인용한 작업 줄은 작업 중이 아니다", () => {
    for (const line of ["  ✳ Thinking… (3s · esc to interrupt)", "  • Working (3s • esc to interrupt)"]) assert.equal(claude(["⏺ 화면은 이렇다.", line, "✻ Cooked for 2s"]), "idle", line)
    assert.equal(claude(["✻ Cooked for 2s", "❯ 계속해", "✳ Thinking… (3s · esc to interrupt)"]), "working", "끝난 뒤 다시 시작했다")
  })

  test("도는 작업 줄에 든 「for 3s」 꼴은 끝난 작업 줄이 아니다", () => {
    for (const lines of [
      ["✳ Thinking… (4m 2s · ↓ 9k tokens", "· thought for 3s)"],
      ["✳ Thinking… (4m 2s · ↓ 9k tokens", "· thought for 3s · esc to interrupt)"],
      ["✳ Waiting for 30s to pass… (12s · esc to interrupt)"],
      ["✻ Waiting for 30s to pass… (12s · esc to interrupt)"],
      ["✳ Thinking… (4m 2s · ↓ 9k tokens)", "* Slept for 5s"],
    ])
      assert.equal(claude(["⏺ a", ...lines]), "working", lines.join(" / "))
  })

  test("긴 공백이 든 줄도 바로 판정한다", () => {
    const started = performance.now()
    assert.equal(claude([`⏺ a${" ".repeat(100_000)}b`]), "idle")
    assert.ok(performance.now() - started < 1_000)
  })

  test("에이전트가 그린 「esc to interrupt」 는 그대로 작업 중이다", () => {
    for (const line of ["✻ Thinking… (esc to interrupt)", "  Compacting (esc to interrupt)", "  • Working (3s)", "• Investigating code (12s • esc to interrupt)", "  esc to interrupt)"])
      assert.equal(claude([line]), "working", line)
    for (const line of ["  ⏵⏵ auto mode on · esc to interrupt", "  ⏵⏵ auto mode on (shift+tab to cycle)     esc to interrupt", "  esc to interrupt"])
      assert.equal(readScreen(["⏺ 고친다.", "✻ Cooked for 2s", "───", "❯ ", "───", line]).state, "working", line)
  })
})
