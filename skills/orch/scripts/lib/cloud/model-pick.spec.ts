// 클라우드에서 시작하는 일의 모델 기준과, 그 기준을 적용하지 않는 지시서를 본다. 출근 모드에서의 자리는 work-place.spec.ts 가 본다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach } from "node:test"
import { cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { CURRENT_FAMILY_IDS } from "../../core/model-names.ts"
import { CLOUD_CLAUDE, MODEL_ROWS } from "../../core/model-table.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { claudeAdvice, pickClaude, swapCodex } from "./model-pick.ts"

let world: CloudWorld
beforeEach(() => void (world = cloudWorld()))
afterEach(() => world.close())

const SONNET = { agent: "claude", model: "claude-sonnet-5-6", effort: "high" }
const OPUS = { agent: "claude", model: "claude-opus-5-6", effort: "high" }
const CODEX = "worker: { agent: codex, model: gpt-6.2-sol, effort: low, row: small-fix, reason: 작은 변경 }"
const todos = (count: number) => "- 한 줄을 더 고친다.\n".repeat(count - 1)

const read = (lines: string[], body = "") => {
  const spec = readSpecFrontmatter(readFileSync(cloudSpec(world.repo, "a", { lines, body }), "utf8"))
  assert.ok(spec.format === "frontmatter", JSON.stringify(spec))
  return spec
}

const swap = (lines: string[], body = "") => swapCodex(world.repo, read(lines, body))

const pickedFor = (lines: string[], body = "") => {
  const found = swap(lines, body)
  return "swap" in found ? [found.swap.to, found.swap.reason] : found.kept
}

test("할 일이 6개까지면 Sonnet, 7개부터 Opus 다", () => {
  assert.deepEqual(pickedFor([CODEX]), [SONNET, "할 일이 1개다"])
  assert.deepEqual(pickedFor([CODEX], todos(6)), [SONNET, "할 일이 6개다"])
  assert.deepEqual(pickedFor([CODEX], todos(7)), [OPUS, "할 일이 7개다"])
})

test("담당 파일이 많아도 할 일이 적으면 Sonnet 이다", () => {
  const paths = `paths: [ ${Array.from({ length: 20 }, (_, at) => `src/${at}.ts`).join(", ")} ]`
  assert.deepEqual(pickedFor([CODEX, paths]), [SONNET, "할 일이 1개다"])
})

test("삭제처럼 독립 검증이 필요하다고 적은 일은 할 일이 하나여도 Opus 다", () => {
  const [worker, why] = pickedFor([CODEX, "merge: { verification: 사용자 데이터를 지운다 }"])
  assert.deepEqual(worker, OPUS)
  assert.match(String(why), /merge\.verification/)
})

test("독립 검증 칸이 없는 옛 지시서도 제목이나 본문에 위험한 일의 낱말이 있으면 Opus 이고, 이유에 그 낱말을 적는다", () => {
  for (const [body, word] of [
    ["계정 삭제 API 가 사용자 데이터를 영구 삭제하게 구현한다.", "삭제"],
    ["회원 정보를 제거한다.", "제거"],
    ["오래된 기록을 지웠다.", "지웠"],
    ["결제 금액을 다시 계산한다.", "결제"],
    ["로그인 화면을 고친다.", "로그인"],
    ["log in 화면을 고친다.", "log in"],
    ["인증을 고친다.", "인증"],
    ["unauthorized 응답을 고친다.", "auth"],
    ["관리자 권한을 본다.", "권한"],
    ["`userPermissions` 를 고친다.", "Permission"],
    ["사용자 데이터를 바꾼다.", "데이터를 바꾼"],
    ["데이터 구조 변경", "데이터 구조 변경"],
    ["change user data", "change user data"],
    ["마이그레이션을 더한다.", "마이그레이션"],
    ["`dbMigration` 을 고친다.", "Migration"],
    ["`isDeleted` 를 고친다.", "Delete"],
    ["낡은 문서를 삭제한다.", "삭제"],
  ])
    assert.deepEqual(pickedFor([CODEX], `\n${body}\n`), [OPUS, `제목이나 본문에 위험한 일의 낱말(${word})이 있다`], body)
  const { meta, body } = read([CODEX])
  const titled = swapCodex(world.repo, { meta, title: "회원 삭제", body })
  assert.deepEqual("swap" in titled && titled.swap.to, OPUS, "제목")
  for (const other of ["author 이름을 고친다.", "signing 과 design in 을 고친다.", "데이터를 읽는다. 버튼 색을 바꾼다."])
    assert.deepEqual(pickedFor([CODEX], `\n${other}\n`), [SONNET, "할 일이 1개다"], other)
})

test("위험한 일의 낱말이 없어도 다른 기준으로 정한 Opus 를 Sonnet 으로 내리지 않는다", () => {
  assert.deepEqual(pickedFor([CODEX], todos(7))[0], OPUS)
  assert.deepEqual(pickedFor([CODEX.replace("small-fix", "impl-hard")])[0], OPUS)
})

test("어려운 행이거나, 행이나 할 일 수를 알 수 없으면 Opus 다", () => {
  const known = { risk: null, size: { todo_count: 1 } }
  for (const row of ["hard-design", "impl-hard", "brand-new-row"]) assert.deepEqual(pickClaude({ ...known, row }).worker, OPUS, row)
  for (const size of [null, { todo_count: null }, { todo_count: 0 }, { todo_count: 1, reason: "plan_ambiguous" }])
    assert.deepEqual(pickClaude({ row: "small-fix", risk: null, size }).worker, OPUS, JSON.stringify(size))
  const heading = read([CODEX])
  const found = swapCodex(world.repo, { meta: heading.meta, title: null, body: "# 일\n\n## 해야 하는 일\n\n- 고친다.\n" })
  assert.deepEqual("swap" in found && found.swap.to, OPUS, "할 일 절이 없다")
})

test("리뷰와 검증, 사용자가 에이전트를 정한 지시서는 바꾸지 않는다", () => {
  const review = "worker: { agent: codex, model: gpt-6.2-sol, effort: medium, row: review, reason: 숨긴 리뷰 }"
  assert.match(String(pickedFor([review])), /다른 제공자/)
  assert.match(String(pickedFor(["kind: review", "pr: 3", CODEX])), /다른 제공자/)
  assert.match(String(pickedFor(["kind: verify", "pr: 3", CODEX])), /다른 제공자/)
  assert.match(String(pickedFor([CODEX.replace(" }", ", outside: 사용자가 Codex 로 정했다 }")])), /worker\.outside/)
  world.config({ cloud: { enabled: true }, routing: { pins: { "small-fix": { agent: "codex", model: "gpt-6.2-sol", effort: "low" } } } })
  assert.match(String(pickedFor([CODEX])), /routing\.pins/)
  assert.deepEqual(pickedFor([CODEX.replace("effort: low", "effort: medium")])[0], SONNET, "고정한 조합이 아니다")
})

test("Claude 지시서에는 기준과 다를 때만 권장 모델을 알린다", () => {
  const worker = (model: string, effort: string, row = "small-fix") => [`worker: { agent: claude, model: ${model}, effort: ${effort}, row: ${row}, reason: 작은 변경, outside: 클라우드 }`]
  assert.equal(claudeAdvice(world.repo, read(worker("claude-sonnet-5-6", "high"))), null)
  assert.match(claudeAdvice(world.repo, read(worker("claude-opus-5-6", "high"))) ?? "", /claude-opus-5-6 high 로 시작한다\. 권장 모델은 claude-sonnet-5-6 high 다\(할 일이 1개다\)/)
  assert.match(claudeAdvice(world.repo, read(worker("claude-sonnet-5-6", "high"), todos(7))) ?? "", /권장 모델은 claude-opus-5-6 high/)
  assert.equal(claudeAdvice(world.repo, read(worker("claude-opus-5-6", "high", "review"))), null)
  assert.equal(claudeAdvice(world.repo, read([CODEX])), null)
})

test("기준의 모델은 지금 세대이고 어려운 행은 모델 표에 있다", () => {
  assert.deepEqual([CLOUD_CLAUDE.easy.model, CLOUD_CLAUDE.hard.model], [CURRENT_FAMILY_IDS.sonnet, CURRENT_FAMILY_IDS.opus])
  for (const row of CLOUD_CLAUDE.hardRows)
    assert.ok(
      MODEL_ROWS.some(({ id }) => id === row),
      row,
    )
})
