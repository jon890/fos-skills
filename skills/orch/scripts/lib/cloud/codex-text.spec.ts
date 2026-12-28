import assert from "node:assert/strict"
import { test } from "node:test"
import { answerText } from "./codex-text.ts"

// 가짜 값은 비밀값 검사가 실제 토큰으로 읽지 않게 실행할 때 이어 붙인다
const join = (...parts: string[]) => parts.join("")
const BODY = "abcdefgh".repeat(4)

for (const [name, secret] of [
  ["GitHub 토큰", join("gh", "p_", BODY)],
  ["GitHub 세분화 토큰", join("github", "_pat_", BODY)],
  ["Slack 토큰", join("xo", "xb-", "1234567890-abcdef")],
  ["AWS 접근 키", join("AK", "IA", "0123456789ABCDEF")],
  ["개인 키 머리", join("-----BEGIN RSA ", "PRIVATE KEY-----")],
  ["JWT", join("ey", "Jhbgci.", "eyJzdWIi.", "c2lnbmF0dXJl")],
  ["sk-proj 키", join("s", "k-proj-", BODY)],
  ["환경 변수 토큰", join("GITHUB_", "TOKEN", "=", "fixture-value")],
  ["환경 변수 비밀번호", join("DB_", "PASSWORD", "=", "fixture-value")],
  ["JSON 비밀번호", join('{"pass', 'word": "fixture-value"}')],
  ["Bearer 값", join("Bea", "rer ", BODY)],
  ["인증 헤더", join("Author", "ization: Basic ", "Zml4dHVyZQ==")],
  ["API 키", join("X-API", "-Key: ", "fixture-value")],
  ["줄바꿈으로 나뉜 GitHub 토큰", join("값\ngh", "p_abcdefgh\nijklmnop\nqrstuvwx 다")],
  ["줄바꿈으로 나뉜 AWS 키 뒤에 낱말이 이어진 것", join("AK", "IA01234567\n89ABCDEF\nok")],
  ["보이지 않는 글자로 끊은 토큰", join("gh", "p_\u200b", BODY.slice(0, 8), "\u034f", BODY.slice(8))],
] as const)
  test(`답의 설명에 ${name} 꼴이 있으면 그 칸을 통째로 싣지 않는다`, () => {
    for (const field of ["title", "summary", "checks"]) {
      const answer = { title: "제목", summary: "변경 설명", checks: "확인한 방법", [field]: `앞의 글 ${secret}` }
      const got = answerText(answer, []) ?? {}
      assert.deepEqual(
        Object.keys(got).sort(),
        ["checks", "summary", "title"].filter((key) => key !== field),
        field,
      )
    }
  })

test("길이를 잘라 낼 뒤쪽에 있는 토큰도 그 칸을 버리게 한다", () => {
  const summary = `${"가".repeat(5000)} ${join("gh", "p_", BODY)}`
  assert.equal(answerText({ summary }, []), undefined)
})

test("절대 경로와 줄바꿈으로 나뉜 세션 주소의 뒤 조각이 남지 않는다", () => {
  const checks = [
    join("/", "root/work/a, /private/tmp/b, /var/folders/x/y, /Volumes/disk/c, /workspace/app/d 를 봤다."),
    "주소 https://chatgpt.com/codex/tasks/task_e_\nabc123def456 이다.",
    "src/private/a.ts 는 저장소 경로다.",
  ].join("\n")
  assert.equal(answerText({ checks }, [])?.checks, ["[경로] [경로] [경로] [경로] [경로] 를 봤다.", "주소 [주소] 이다.", "src/private/a.ts 는 저장소 경로다."].join("\n"))
})
