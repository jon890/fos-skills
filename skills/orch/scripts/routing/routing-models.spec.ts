// orch routing models: 모델 표를 보여 준다. 프로세스를 띄우지 않는다. main 을 in-process.ts 의 inProcess 로 부른다.
// 진입점(bin/orch.ts)이 `orch routing models` 를 이 스크립트로 푸는지 함수로 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { MODEL_PRICES, MODEL_TABLE } from "../core/model-table.ts"
import { main } from "./routing-models.ts"

const run = (...argv: string[]) => inProcess(() => main(argv))
const starts = (text: string, word: string) => text.split("\n").filter((line) => line.startsWith(`${word} `))

test("옵션이 없으면 행마다 일의 성격, 후보, 기준만 낸다", async () => {
  const r = await run()
  assert.equal(r.code, 0, r.stderr)
  for (const { id, work, candidates, basis } of MODEL_TABLE.rows) {
    const text = [`MODEL-ROW ${id} ${work}`, `  후보: ${candidates.map((c) => `${c.agent} ${c.model} ${c.effort}`).join(" / ")}`, `  기준: ${basis}`].join("\n")
    assert.ok(r.stdout.includes(`${text}\n`), id)
  }
  assert.doesNotMatch(r.stdout, /MODEL-GRADE|MODEL-LIMIT|MODEL-PRICE/)
})

test("등급, 한도 대체, 단가는 고른 옵션의 표만 모든 줄을 낸다", async () => {
  for (const [option, word, count] of [
    ["--grades", "MODEL-GRADE", MODEL_TABLE.grades.length],
    ["--limits", "MODEL-LIMIT", MODEL_TABLE.limits.length],
    ["--prices", "MODEL-PRICE", MODEL_PRICES.length],
  ] as const) {
    const r = await run(option)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(starts(r.stdout, word).length, count, option)
    assert.equal(starts(r.stdout, "MODEL-ROW").length, 0, option)
  }
  const both = await run("--grades", "--prices")
  assert.ok(both.stdout.indexOf("MODEL-GRADE") < both.stdout.indexOf("MODEL-PRICE"))
})

test("--json 은 고른 표를 데이터 그대로 내고 옵션이 없으면 행을 낸다", async () => {
  assert.deepEqual(JSON.parse((await run("--json")).stdout), { rows: MODEL_TABLE.rows })
  assert.deepEqual(JSON.parse((await run("--json", "--limits", "--prices")).stdout), { limits: MODEL_TABLE.limits, prices: MODEL_PRICES })
})

test("모르는 옵션은 종료 코드 2 로 거절하고 --help 는 고르는 규칙을 낸다", async () => {
  assert.equal((await run("--nope")).code, 2)
  const help = await run("--help")
  assert.equal(help.code, 0)
  assert.match(help.stdout, /outside/)
})

test("orch routing models 가 이 스크립트를 실행한다", async () => {
  const r = await throughEntry((start) => orch(["routing", "models", "--json"], start), import.meta.dirname)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["routing/routing-models.ts", ["--json"]]],
  )
})
