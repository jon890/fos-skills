import assert from "node:assert/strict"
import { test } from "node:test"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { ROUTINE_NAMES, routineText } from "../lib/help/routines.ts"
import { main } from "./board-routine.ts"

test("절차 명령은 이름마다 그 절차를 내고 모르는 이름이나 빈 이름은 사용법 오류다", async () => {
  for (const name of ROUTINE_NAMES) {
    const result = await inProcess(() => main([name]))
    assert.equal(result.code, 0, name)
    assert.equal(result.stdout.trimEnd(), routineText(name))
  }
  for (const argv of [[], ["nope"], ["constructor"], ["start", "night"], ["--bogus"]]) {
    const result = await inProcess(() => main(argv))
    assert.equal(result.code, 2, argv.join(" "))
    assert.match(result.stderr, /orch board routine/)
  }
})

test("모든 루틴 안내에 며칠 뒤 확인 단계를 만들지 않는 규칙이 한 번 있다", () => {
  for (const name of ROUTINE_NAMES) assert.equal(routineText(name).split("「며칠 뒤 확인」 단계를 새로 만들지 않는다").length, 2, name)
})
