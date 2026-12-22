// 에이전트가 읽는 orch 문서가 다시 늘지 않는지 본다. 대상은 SKILL.md 와 references/*.md 다. 도움말로 알 수 있는 것은 문서에 적지 않는다.
//
// 글자 수는 코드 포인트로 센다. 긴 줄은 200자를 넘는 줄이다. 표와 코드 블록은 세지 않는다. 표의 한 행과 명령 한 줄은 나눠 쓸 수 없기 때문이다.
// 여유(ALLOW)는 다른 PR 이 문장 몇 개를 고칠 때마다 실패하지 않게 하는 값이고, 줄어든 폭(SHRINK)이 그보다 크게 남으면 상한을 내리게 한다.
// 줄인 PR 은 BASE 를 실측으로 내린다. 늘려야 하면 BASE 는 두고 RAISED 에 새 값과 이유를 적는다.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "../..")

export type Size = { chars: number; long: number }
export type Slack = { allow: Size; shrink: Size }
const DOC: Slack = { allow: { chars: 500, long: 3 }, shrink: { chars: 2000, long: 10 } }
const TOTAL: Slack = { allow: { chars: 2000, long: 5 }, shrink: { chars: 5000, long: 20 } }

// [글자 수, 긴 줄 수]
const BASE: Record<string, [number, number]> = {
  "SKILL.md": [12272, 0],
  "references/agent-selection.md": [14485, 11],
  "references/board.md": [38752, 59],
  "references/cleanup.md": [28785, 15],
  "references/doctor.md": [4334, 0],
  "references/feature-loop.md": [7877, 6],
  "references/feedback-review.md": [3696, 4],
  "references/gh-call-budget.md": [7260, 4],
  "references/heavy-checks.md": [7425, 4],
  "references/hooks.md": [11954, 8],
  "references/independent-review.md": [3029, 0],
  "references/instance-distribution.md": [9495, 4],
  "references/knowledge-candidates.md": [11602, 5],
  "references/launch.md": [28279, 23],
  "references/model-compare.md": [5295, 2],
  "references/model-prices.md": [2371, 0],
  "references/night-log.md": [2412, 1],
  "references/onboarding.md": [2646, 1],
  "references/overlay.md": [38317, 16],
  "references/replying.md": [29009, 37],
  "references/requests.md": [16230, 18],
  "references/shared-fragments.md": [1708, 1],
  "references/spec-writing.md": [22101, 17],
  "references/study-candidates.md": [4869, 0],
  "references/unattended.md": [4367, 1],
  "references/user-report.md": [2335, 0],
  "references/verification.md": [5849, 1],
  "references/waiting.md": [15480, 0],
}
const BASE_TOTAL: [number, number] = [342388, 238]
const RAISED: Record<string, { chars: number; long: number; reason: string }> = {}

export function measure(text: string): Size {
  let code = false
  let long = 0
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) code = !code
    else if (!code && !line.trimStart().startsWith("|") && [...line].length > 200) long++
  }
  return { chars: [...text].length, long }
}

export function sizeProblems(name: string, now: Size, limit: Size, slack: Slack): string[] {
  const found: string[] = []
  for (const [key, label] of [
    ["chars", "글자"],
    ["long", "긴 줄(200자 초과)"],
  ] as const) {
    if (now[key] > limit[key] + slack.allow[key]) {
      found.push(`${name}: ${label} ${now[key]} 이 상한 ${limit[key]} 을 ${now[key] - limit[key]} 넘었다. 문서를 줄이거나 도움말로 옮긴다. 꼭 늘려야 하면 RAISED 에 값과 이유를 적는다`)
    }
    if (now[key] < limit[key] - slack.shrink[key]) found.push(`${name}: ${label} ${now[key]} 이 상한 ${limit[key]} 보다 많이 작다. 상한을 ${now[key]} 으로 내린다`)
  }
  return found
}

function limitOf(name: string, base: [number, number]): Size {
  return RAISED[name] ?? { chars: base[0], long: base[1] }
}

const docs = [
  "SKILL.md",
  ...readdirSync(join(SKILL, "references"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `references/${f}`),
]

describe("orch 문서의 크기", () => {
  test("문서마다와 합계의 글자 수와 긴 줄 수가 상한 안이고 상한이 크게 남지 않는다", () => {
    const sizes = docs.map((name) => [name, measure(readFileSync(join(SKILL, name), "utf8"))] as const)
    const missing = sizes.filter(([name]) => !BASE[name] && !RAISED[name]).map(([name, s]) => `${name}: 상한이 없다. BASE 에 [0, 0], RAISED 에 [${s.chars}, ${s.long}] 과 이유를 적는다`)
    const each = sizes.flatMap(([name, size]) => (BASE[name] || RAISED[name] ? sizeProblems(name, size, limitOf(name, BASE[name] ?? [0, 0]), DOC) : []))
    const total = sizes.reduce((sum, [, s]) => ({ chars: sum.chars + s.chars, long: sum.long + s.long }), { chars: 0, long: 0 })
    assert.deepEqual([...missing, ...each, ...sizeProblems("합계", total, limitOf("합계", BASE_TOTAL), TOTAL)], [])
  })

  test("올린 상한에는 이유가 있고 지운 문서의 상한은 남지 않는다", () => {
    for (const [name, { reason }] of Object.entries(RAISED)) assert.ok(reason.trim(), `${name}: 상한을 올린 이유를 적는다`)
    assert.deepEqual(
      [...Object.keys(BASE), ...Object.keys(RAISED)].filter((name) => name !== "합계" && !docs.includes(name)),
      [],
      "없어진 문서의 상한을 뺀다",
    )
  })

  test("상한을 넘기거나 크게 남으면 걸리고 여유 안이면 걸리지 않는다", () => {
    const slack: Slack = { allow: { chars: 10, long: 1 }, shrink: { chars: 20, long: 2 } }
    const limit = { chars: 100, long: 5 }
    assert.deepEqual(sizeProblems("a.md", { chars: 110, long: 6 }, limit, slack), [])
    assert.deepEqual(sizeProblems("a.md", { chars: 80, long: 3 }, limit, slack), [])
    assert.match(sizeProblems("a.md", { chars: 111, long: 5 }, limit, slack)[0], /11 넘었다/)
    assert.match(sizeProblems("a.md", { chars: 79, long: 5 }, limit, slack)[0], /79 으로 내린다/)
    assert.equal(sizeProblems("a.md", { chars: 100, long: 7 }, limit, slack).length, 1)
  })

  test("긴 줄은 표와 코드 블록을 빼고 센다", () => {
    const long = "가".repeat(201)
    assert.equal(measure(`${long}\n| ${long} |\n\`\`\`\n${long}\n\`\`\``).long, 1)
  })
})
