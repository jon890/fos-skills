// 설정 명령 안내, 공유 설정의 worker 금지와 키 설명 누락을 확인한다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { FINISH_KEYS } from "../../scripts/core/finish-options.ts"
import { CLEANUP_KEYS, QUEUE_LOOP_KEYS } from "../../scripts/core/config.ts"
import type { Section } from "../../scripts/core/config.ts"
import { CONFIG_DETAILS } from "../../scripts/core/config-details.ts"
import { CONFIG_KEYS } from "../../scripts/core/config-keys.ts"
import { docOf, KEYS } from "../../scripts/core/config-schema.ts"
import { showAllRows } from "../../scripts/lib/setup/config-reference.ts"
import { ruleBodies } from "../../scripts/lib/spec/common-rules.ts"

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8")

test("설정을 바꾸라는 안내는 config 명령으로 이어진다", () => {
  for (const name of ["overlay", "replying", "heavy-checks", "board", "hooks", "cleanup", "spec-writing"]) {
    assert.match(read(`../../references/${name}.md`), /orch config set/, name)
  }
  const overlay = read("../../references/overlay.md")
  for (const command of ["show", "get", "set", "unset"]) assert.ok(overlay.includes(`orch config ${command}`), command)
  assert.match(overlay, /--json/)
  assert.match(overlay, /--run/)
})

test("공통 지시서는 worker 의 설정 변경 명령 호출을 금지한다", () => {
  const template = read("../../templates/spec-common.md")
  // 표지 줄과 그 아래 하위 bullet 이 한 규칙이다
  const line = ruleBodies(template).get("no-config-edit")?.body
  assert.ok(line)
  for (const text of ["worker", "orch config set", "orch config unset", "부르지 않는다", "코디네이터"]) assert.ok(line.includes(text), text)
})

test("마무리와 정리의 키는 코드의 설명이 모두 있고 타입이나 조건을 설명한다", () => {
  for (const [section, keys] of [
    ["finish", FINISH_KEYS],
    ["cleanup", CLEANUP_KEYS],
  ] as const) {
    assert.deepEqual(Object.keys(CONFIG_KEYS[section]).sort(), [...keys].sort(), section)
    for (const key of keys) assert.ok(docOf(section, key)?.text.trim(), `${section}.${key}`)
  }
})

test("개발 의존 설치와 core 의 zod 예외를 안내한다", () => {
  assert.match(read("../../../../README.md"), /npm ci --ignore-scripts/)
  assert.match(read("../../../../docs/features/orch-lib-layers/design.md"), /core\/config-schema.ts.*zod/)
})

test("검사표의 모든 설정 키는 설명을 갖고 긴 설명은 있는 키에만 붙는다", () => {
  const known = new Set(Object.entries(KEYS).flatMap(([section, keys]) => Object.keys(keys).map((key) => `${section}.${key}`)))
  for (const name of known) {
    const [section, key] = name.split(".")
    assert.ok(docOf(section as Section, key)?.text.trim(), `${name} 설명이 없다`)
  }
  assert.deepEqual(
    Object.keys(CONFIG_DETAILS).filter((name) => !known.has(name)),
    [],
    "config-details.ts 의 키가 검사표에 없다",
  )
})

test("문서 표에서 옮긴 타입, 타이머 상한, 잠금 파일 설명이 남아 있다", () => {
  for (const key of ["tick_sec", "digest_sec"]) assert.match(CONFIG_DETAILS[`pipeline.${key}`], /양수.*타이머 상한/, key)
  assert.ok(read("../../../../docs/data-schema.md").includes("`config.json.lock`"))
})

test("상주 루프가 읽는 큐 설정과 업무 도구 설정은 키 하나의 조회로 설명이 나온다", () => {
  for (const key of QUEUE_LOOP_KEYS) assert.ok(showAllRows({}, "queue", key)[0]?.text.length > 0, key)
  assert.match(showAllRows({}, "board", "task")[0].text, /dooray.*url-template/)
})
