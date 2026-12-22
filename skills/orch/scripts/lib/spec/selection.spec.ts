import assert from "node:assert/strict"
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { ROUTING_ROW_IDS } from "../../core/config-keys.ts"
import { candidateOverrideOf, matchesRoutingPin, modelPolicies, modelRowIds, riskyGrokChoice, selectionVerdict } from "./selection.ts"
import { readLaunch, recordLaunch } from "../launch/launched.ts"

let repo: string
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "selection-"))
})
afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})
const source = readFileSync(join(import.meta.dirname, "..", "..", "..", "references", "agent-selection.md"), "utf8")
const sol = "worker 선택: `codex` `gpt-6.1-sol` effort `medium`. 행: impl-planned. 이유: 계획서가 수정 위치를 정했다."

test("REQ2: 모델 표의 행마다 적힌 후보 조합을 표 순서대로 읽고 그 조합은 이유만으로 통과한다", () => {
  const policies = modelPolicies(source)
  const section = source.split("\n## 모델\n")[1].split("\n#")[0]
  const rows = [...section.matchAll(/^\| `([^`]+)` \|[^|]+\| (.*?) \|[^|]+\|$/gm)]
  assert.ok(rows.length > 0)
  assert.deepEqual(
    rows.map(([, id]) => id),
    [...policies.keys()],
  )
  for (const [, id, display] of rows) {
    const policy = policies.get(id)!
    assert.deepEqual(
      policy.workers.map((w) => `${w.agent} ${w.model} ${w.effort}`),
      display.split(" / ").map((c) => c.replaceAll("`", "")),
      id,
    )
    for (const worker of policy.workers) {
      const text = `worker 선택: \`${worker.agent}\` \`${worker.model}\` effort \`${worker.effort}\`. 행: ${id}. 이유: 해당 작업.`
      assert.deepEqual(selectionVerdict(text, repo), [], id)
      assert.equal(candidateOverrideOf(`${text} 후보 밖: 복사한 이유.`), null)
    }
  }
  assert.deepEqual(
    policies.get("security-review")!.workers.map((w) => w.agent),
    ["claude"],
  )
})

test("리뷰 행은 등급 표로 올린 후보를 이유만으로 받고, 보안 리뷰는 그 가운데 Claude 만 받는다", () => {
  const choose = (row: string, agent: string, model: string, effort: string) =>
    selectionVerdict(`worker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: ${row}. 이유: 구현 모델에 맞췄다.`, repo)
  for (const row of ["review", "security-review"]) assert.deepEqual(choose(row, "claude", "claude-opus-5-5", "high"), [], row)
  assert.deepEqual(choose("review", "codex", "gpt-6.2-sol", "high"), [])
  assert.match(choose("security-review", "codex", "gpt-6.2-sol", "high").join(), /후보 밖/)
  assert.match(choose("impl-planned", "codex", "gpt-6.3-astra", "medium").join(), /후보 밖/)
})

const grok = (row: string) => `worker 선택: \`grok\` \`grok-4.7\` effort \`high\`. 행: ${row}. 이유: 작은 일이다.`

test("리뷰는 제공자별 후보를 두고 나머지 행은 기본 후보가 하나씩이다", () => {
  for (const [row, { workers }] of modelPolicies(source)) {
    if (row === "review")
      assert.deepEqual(
        workers.map((w) => w.agent),
        ["claude", "codex"],
      )
    else assert.equal(workers.length, 1, row)
    assert.match(selectionVerdict(grok(row), repo).join(), /후보 밖: <이유>/, row)
    assert.deepEqual(selectionVerdict(`${grok(row)} 후보 밖: 사용자 지정.`, repo), [], row)
    assert.equal(candidateOverrideOf(`${grok(row)} 후보 밖: 사용자 지정.`)?.agent, "grok")
  }
})

const choose = (agent: string, model: string, effort: string, row: string) => `worker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: ${row}. 이유: 테스트.`

function writePins(pins: unknown): void {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ routing: { pins } }))
}

test("routing.pins 가 아는 행 id 는 모델 표의 행 id 와 순서가 같다", () => {
  assert.deepEqual([...ROUTING_ROW_IDS], modelRowIds(source))
})

test("고정한 조합은 outside 없이 통과하고 표 후보와 다른 행의 조합은 그대로 outside 가 필요하다", () => {
  writePins({ "ui-design": { agent: " codex ", model: " gpt-6.3-astra ", effort: " high " } })
  const pinned = choose("codex", "gpt-6.3-astra", "high", "ui-design")
  const yaml = [
    "---",
    "version: 1",
    "kind: work",
    "branch: feat/x",
    "common: .orch/specs/spec-common.md",
    "paths:",
    "  - skills/orch/x.ts",
    "worker:",
    "  agent: codex",
    "  model: gpt-6.3-astra",
    "  effort: high",
    "  row: ui-design",
    "  reason: 화면을 설계한다",
    "board:",
    "  id: x",
    "loop:",
    "  spec: docs/features/x/spec.md",
    "  stages: implementation 1/1",
    "permissions: [push]",
    "---",
    "# 제목",
    "",
  ].join("\n")
  assert.deepEqual(selectionVerdict(pinned, repo), [])
  assert.equal(matchesRoutingPin(pinned, repo), true)
  assert.deepEqual(selectionVerdict(yaml, repo), [])
  assert.equal(matchesRoutingPin(yaml, repo), true)
  assert.deepEqual(selectionVerdict(choose("claude", "claude-opus-5-5", "high", "ui-design"), repo), [])
  assert.equal(matchesRoutingPin(choose("claude", "claude-opus-5-5", "high", "ui-design"), repo), false)
  assert.deepEqual(selectionVerdict(choose("codex", "gpt-6.2-astra", "high", "ui-design"), repo), [])
  for (const text of [
    choose("grok", "grok-4.7", "high", "ui-design"),
    choose("codex", "gpt-6.3-astra", "medium", "ui-design"),
    choose("codex", "gpt-6.2-sol", "high", "ui-design"),
    choose("codex", "gpt-6.3-astra", "high", "design"),
  ]) {
    assert.match(selectionVerdict(text, repo).join("\n"), /후보 밖/, text)
    assert.equal(matchesRoutingPin(text, repo), false, text)
  }
})

test("고정 설정이 없거나 깨졌거나 꼴이 틀리면 고정이 없는 것과 같이 outside 를 요구한다", () => {
  const pinned = choose("codex", "gpt-6.3-astra", "high", "ui-design")
  assert.match(selectionVerdict(pinned, repo).join("\n"), /후보 밖/)
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), "{")
  assert.match(selectionVerdict(pinned, repo).join("\n"), /후보 밖/)
  writePins(null)
  assert.match(selectionVerdict(pinned, repo).join("\n"), /후보 밖/)
  writePins({ "no-such-row": { agent: "codex", model: "gpt-6.3-astra", effort: "high" } })
  assert.match(selectionVerdict(pinned, repo).join("\n"), /후보 밖/)
  writePins({})
  assert.match(selectionVerdict(pinned, repo).join("\n"), /후보 밖/)
  assert.equal(matchesRoutingPin(pinned, repo), false)
})

test("시안에 맞는 행에 고정한 모델은 허용하고 다른 행에 고정한 모델은 행 검사도 받는다", () => {
  const pin = { agent: "codex", model: "gpt-6.3-astra", effort: "high" }
  writePins({ "ui-design": pin, "impl-explore": pin })
  const mockup = (row: string) => `# 화면 시안을 만든다\n${choose(pin.agent, pin.model, pin.effort, row)}\n`
  assert.deepEqual(selectionVerdict(mockup("ui-design"), repo), [])
  const findings = selectionVerdict(mockup("impl-explore"), repo)
  assert.equal(findings.length, 1)
  assert.match(findings[0], /화면 시안.*ui-design/)
})

test("화면 구성 설계와 화면 판정에는 각각 지정된 모델을 쓴다", () => {
  const text = "worker 선택: `claude` `claude-opus-5-5` effort `high`. 행: ui-design. 이유: 화면을 설계한다."
  assert.deepEqual(selectionVerdict(text, repo), [])
  assert.match(selectionVerdict(text.replace("ui-design", "visual"), repo).join(), /후보 밖/)
})

test("같은 후보 밖 선택도 YAML 과 옛 줄 형식에 맞는 이유 칸을 안내한다", () => {
  const yaml = (agent: string, model: string, effort: string, row: string) =>
    [
      "---",
      "version: 1",
      "kind: work",
      "branch: feat/x",
      "common: .orch/specs/spec-common.md",
      "paths:",
      "  - skills/orch/x.ts",
      "worker:",
      `  agent: ${agent}`,
      `  model: ${model}`,
      `  effort: ${effort}`,
      `  row: ${row}`,
      "  reason: 작은 일이다",
      "board:",
      "  id: x",
      "loop:",
      "  spec: docs/features/x/spec.md",
      "  stages: implementation 1/1",
      "permissions: [push]",
      "---",
      "# 제목",
      "",
    ].join("\n")
  for (const [row, expectOk] of [
    ["small-fix", false],
    ["impl-planned", false],
  ] as const) {
    const fromYaml = selectionVerdict(yaml("grok", "grok-4.7", "high", row), repo)
    const fromLine = selectionVerdict(grok(row), repo)
    assert.equal(fromYaml.length === 0, expectOk, fromYaml.join())
    assert.match(fromYaml.join(), /worker\.outside: "<이유>"/)
    assert.doesNotMatch(fromYaml.join(), /worker 선택:|후보 밖:/)
    assert.match(fromLine.join(), /worker 선택:.*후보 밖: <이유>/)
  }
})

test("REQ5: Grok 을 고른 지시서 본문의 결제와 잠금 낱말은 첫 줄 번호와 낱말을 찾고 코드 블록과 다른 제공자는 보지 않는다", () => {
  const head = grok("small-fix")
  assert.deepEqual(riskyGrokChoice([head, "허락: push 를 사용자가 허락했다.", "연락처 화면을 고친다.", "결제 실패 화면의 문구를 고친다.", "Lock 순서"].join("\n")), { no: 4, word: "결제" })
  assert.deepEqual(riskyGrokChoice([head, "분산락을 건다."].join("\n")), { no: 2, word: "락" })
  assert.deepEqual(riskyGrokChoice([head, "Fix the DEADLOCK in worker."].join("\n")), { no: 2, word: "DEADLOCK" })
  for (const word of ["환불", "정산", "잠금", "교착", "트랜잭션", "payment", "refunds", "mutex", "transaction"]) {
    assert.equal(riskyGrokChoice(`${head}\n${word} 경로를 본다.`)?.word, word, word)
  }
  // 낱말 경계 밖, 코드 블록 안, 허락 같은 다른 낱말의 일부는 보지 않는다
  assert.equal(riskyGrokChoice([head, "blocker 와 clocks 를 본다. package-lock.json, yarn.lock, Cargo.lock, pnpm-lock.yaml 은 그대로다.", "```", "payment()", "```"].join("\n")), null)
  assert.equal(riskyGrokChoice([head, "맥락과 누락, 수락, 단락, 급락을 본다."].join("\n")), null)
  assert.equal(riskyGrokChoice([sol, "결제 경로를 고친다."].join("\n")), null)
})

test("에이전트·모델·effort 가 하나만 달라도 lint 와 launch 모두 이유를 요구한다", () => {
  for (const text of [
    sol.replace("`codex`", "`claude`"),
    sol.replace("gpt-6.1-sol", "gpt-6.1-terra"),
    sol.replace("`medium`", "`low`"),
    sol.replace("impl-planned", "small-fix"),
    sol.replace("`medium`", "`기본`"),
  ]) {
    for (const launch of [false, true]) {
      assert.match(selectionVerdict(text, repo, { launch }).join(), /후보 밖: <이유>/)
      assert.deepEqual(selectionVerdict(`${text} 후보 밖: 한도 Codex.`, repo, { launch }), [])
    }
    assert.ok(candidateOverrideOf(`${text} 후보 밖: 한도 Codex.`))
  }
})

test("기본 effort 는 명시한 단계와 다르고 낮은 effort 도 예외다", () => {
  const text = "worker 선택: `claude` `claude-sonnet-5-6` effort `low`. 행: simple-apply. 이유: 작업 내용."
  assert.deepEqual(selectionVerdict(text, repo), [])
  assert.match(selectionVerdict(text.replace("`low`", "`medium`"), repo).join(), /후보 밖/)
  assert.match(selectionVerdict(text.replace("`low`", "`기본`"), repo).join(), /후보 밖/)
  assert.match(selectionVerdict(sol.replace("impl-planned", "small-fix"), repo).join(), /후보 밖/)
})

test("Opus 높은 effort 와 ultra 도 후보 밖 이유 하나로 허용한다", () => {
  for (const effort of ["high", "xhigh", "max", "ultra"]) {
    const text = `worker 선택: \`claude\` \`claude-opus-5-5\` effort \`${effort}\`. 행: hard-design. 이유: 사용자 지정.`
    assert.match(selectionVerdict(text, repo).join(), /후보 밖/)
    assert.deepEqual(selectionVerdict(`${text} 후보 밖: 한도 claude.`, repo), [])
    assert.equal(candidateOverrideOf(`${text} 후보 밖: 한도 claude.`)?.effort, effort)
  }
})

test("예외 기록은 실제 선택 전체와 이유, 다른 effort 의 행 값을 남긴다", () => {
  assert.deepEqual(candidateOverrideOf(`${sol.replace("`medium`", "`low`")} 후보 밖: 재현에 필요.`), {
    row: "impl-planned",
    agent: "codex",
    model: "gpt-6.1-sol",
    effort: "low",
    effortLimit: "medium",
    reason: "재현에 필요",
  })
  assert.equal(candidateOverrideOf(`${sol} 후보 밖: 복사한 이유.`), null)
  for (const reason of ["", " .", " 이유: 정상 이유."]) {
    assert.match(selectionVerdict(`${sol.replace("`codex`", "`claude`")} 후보 밖:${reason}`, repo).join(), /후보 밖/)
  }
  assert.match(selectionVerdict(`${sol.replace("gpt-6.1-sol", "other")}\n후보 밖: 별도 이유`, repo).join(), /후보 밖/)
})

test("정리용 기록을 다시 읽어도 후보 밖 이유와 worker 가 보존된다", () => {
  const candidateOverride = candidateOverrideOf(`${sol.replace("`medium`", "`low`")} 후보 밖: 한도 Codex.`)!
  const main_guard = { version: 1 as const, main: "run_main", caller_repo: repo, target_repo: repo }
  recordLaunch(repo, { dispatch: "ctx_override", terminal: null, worktree: repo, run: null, effective: { candidateOverride }, main_guard, not_main: "테스트 예외" })
  const saved = readLaunch(repo, "ctx_override")!
  assert.deepEqual(saved.effective?.candidateOverride, candidateOverride)
  assert.deepEqual(saved.main_guard, main_guard)
  assert.equal(saved.not_main, "테스트 예외")
})

test("비교 칸과 experiment 는 새 지시서에서 금지하고 확인된 이어하기에서만 허용한다", () => {
  for (const text of [sol.replace("이유:", "비교: Sonnet. 이유:"), `${sol}\nexperiment: broken`, `${sol}\n- **experiment:** old`]) {
    assert.match(selectionVerdict(text, repo).join(), /쓰지 않는다/)
    assert.deepEqual(selectionVerdict(text, repo, { continuation: true }), [])
    assert.match(selectionVerdict(text, repo, { retry: true }).join(), /쓰지 않는다/)
  }
})

test("코드 블록·인용의 예시와 이유 문장 속 비교 낱말은 금지 항목이 아니다", () => {
  for (const fence of ["```markdown", "~~~markdown"]) {
    const close = fence.startsWith("`") ? "```" : "~~~"
    const text = [fence, `${sol} 비교: Sonnet.`, "experiment: example", close, sol].join("\n")
    assert.deepEqual(selectionVerdict(text, repo), [])
    assert.deepEqual(selectionVerdict(text.replaceAll("\n", "\r\n"), repo), [])
    assert.deepEqual(selectionVerdict(text.replaceAll("\n", "\u2028"), repo), [])
    assert.equal(candidateOverrideOf(`${text} 후보 밖: 복사한 이유.`), null)
  }
  assert.deepEqual(selectionVerdict(`${sol}\n> experiment: quoted\n> worker 선택: 예시 비교: Sonnet.`, repo), [])
  assert.deepEqual(selectionVerdict(sol.replace("이유: 계획서가 수정 위치를 정했다.", "이유: 문장의 비교: 낱말을 정리한다."), repo), [])
  assert.deepEqual(selectionVerdict(sol.replace("이유: 계획서가 수정 위치를 정했다.", "이유: 첫 문장이다. 비교: 두 번째 문장이다."), repo), [])
  assert.deepEqual(selectionVerdict(`${sol.replace("`medium`", "`high`")} 후보 밖: 이유의 비교: 예시를 고친다.`, repo), [])
  assert.match(selectionVerdict(sol.replace("이유:", "비교: Sonnet. 이유:"), repo).join(), /쓰지 않는다/)
  assert.match(selectionVerdict(sol.replace("impl-planned.", "impl-planned 비교: Sonnet."), repo).join(), /쓰지 않는다/)
  assert.equal(candidateOverrideOf(`${sol.replace("`medium`", "`high`")} 후보 밖: 첫 문장이다. 비교: 두 번째 문장이다.`)?.reason, "첫 문장이다. 비교: 두 번째 문장이다")
})

test("누락·중복·알 수 없는 행·읽지 못한 표는 예외 이유로도 통과하지 않는다", () => {
  assert.match(selectionVerdict("", repo).join(), /줄이 없다/)
  assert.match(selectionVerdict(`${sol}\n${sol}`, repo).join(), /하나만/)
  for (const text of [sol.replace("행: impl-planned.", ""), sol.replace("impl-planned", "unknown"), sol.replace("이유: 계획서가 수정 위치를 정했다.", "이유: .")])
    assert.ok(selectionVerdict(`${text} 후보 밖: 지정.`, repo).length)
  assert.match(selectionVerdict(sol, repo, { table: join(repo, "missing") }).join(), /표를 읽지 못했다/)
  const model = selectionVerdict(sol.replace("impl-planned", "gpt-6.1-sol"), repo).join()
  assert.ok(model.includes(modelRowIds(source).join(", ")))
  assert.match(model, /행에는 작업 종류 id/)
})

test("표의 값 변경은 검사에 반영되고 빈 값이나 모르는 꼴의 후보는 읽지 못한 행으로 거절한다", () => {
  const file = join(repo, "table.md")
  const table = ["## 모델", "| `impl-planned` | 구현 | `codex` `gpt-6.1-sol` `low` | 기준 |", "### 다음 절", "| `ignored` | 설명 | `codex` `gpt-6.1-sol` `low` | 기준 |"].join("\n")
  writeFileSync(file, table)
  assert.deepEqual(modelRowIds(table), ["impl-planned"])
  assert.deepEqual(selectionVerdict(sol.replace("`medium`", "`low`"), repo, { table: file }), [])
  assert.match(selectionVerdict(sol, repo, { table: file }).join(), /후보 밖/)
  for (const broken of [table.replace(" `low`", ""), table.replace("`codex`", "`unknown`"), table.replace("`low` |", "`low` / 깨진 칸 |")]) {
    writeFileSync(file, broken)
    assert.match(selectionVerdict(`${sol} 후보 밖: 지정.`, repo, { table: file }).join(), /worker 를 읽지 못했다/)
  }
})
