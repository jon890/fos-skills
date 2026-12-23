// 이벤트 이름의 원본(lib/coordinator/events.ts 의 EVENTS)이 이름을 적은 세 곳과 같은지 본다.
// 세 곳은 docs/features/orch/orch-events/flow.md 「이벤트 목록」 표의 첫 열, lib/coordinator/events.ts 머리 주석 「이벤트별 필드」 블록, skills/orch/templates/hook.ts 「이벤트 고르기」 목록이다.

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { EVENTS } from "../../scripts/lib/coordinator/events.ts"

const ORCH = fileURLToPath(new URL("../..", import.meta.url))
const FLOW = join(ORCH, "..", "..", "docs", "features", "orch", "orch-events", "flow.md")
const EVENTS_TS = join(ORCH, "scripts", "lib", "coordinator", "events.ts")
const HOOK = join(ORCH, "templates", "hook.ts")

const NAME = /`([a-z][a-z-]*)`/g

// 제목 줄 바로 아래부터 다음 제목 전까지의 줄. 제목은 `## 이벤트 목록` 처럼 그대로 준다.
function section(text: string, heading: string): string[] {
  const lines = text.split("\n")
  const start = lines.indexOf(heading)
  assert.notEqual(start, -1, `${heading} 절이 없다`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^#{1,6} /.test(line))
  return end === -1 ? rest : rest.slice(0, end)
}

// 표의 데이터 행에서 cell 번째 칸(0 부터)의 백틱 낱말을 모은다. 머리와 구분 행은 백틱 낱말이 없어 저절로 빠진다.
function tableNames(lines: string[], cell: number): string[] {
  const names: string[] = []
  for (const line of lines) {
    if (!line.startsWith("|")) continue
    const cells = line.split("|").slice(1, -1)
    for (const match of (cells[cell] ?? "").matchAll(NAME)) names.push(match[1])
  }
  return names
}

export function flowNames(file: string): string[] {
  return tableNames(section(readFileSync(file, "utf8"), "## 이벤트 목록"), 0)
}

// 「이벤트 고르기」 아래 다섯 칸 들여 쓴 행의 첫 칸에서 이름을 모은다. 더 깊은 줄은 앞 행의 설명이다
export function hookNames(file: string): string[] {
  const lines = readFileSync(file, "utf8").split("\n")
  const start = lines.indexOf("// 이벤트 고르기")
  assert.notEqual(start, -1, `${file} 에 「이벤트 고르기」 가 없다`)
  const names: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "//") break
    const row = /^\/\/ {5}([a-z][a-z-]*(?:, [a-z][a-z-]*)*)(?: {2}|$)/.exec(line)
    if (row) names.push(...row[1].split(", "))
  }
  return names
}

// `// 이벤트별 필드` 줄 다음부터 빈 `//` 줄 전까지의 행에서 첫 칸의 이름을 모은다.
// 행은 `//` 뒤 세 칸으로 시작하고, 더 깊게 들여 쓴 줄은 앞 행의 이어지는 줄이라 건너뛴다.
export function headerNames(file: string): string[] {
  const lines = readFileSync(file, "utf8").split("\n")
  const start = lines.indexOf("// 이벤트별 필드")
  assert.notEqual(start, -1, `${file} 에 「이벤트별 필드」 블록이 없다`)
  const names: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "//" || !line.startsWith("//")) break
    const row = /^\/\/ {3}(\S.*)$/.exec(line)
    if (!row) continue
    const first = row[1].split(/ {2,}/)[0]
    for (const name of first.split(", ")) names.push(name.trim())
  }
  return names
}

// 원본에 있는데 문서에 없는 이름(missing)과, 문서에만 있는 이름(extra)을 정렬해 돌려준다.
export function compare(source: Iterable<string>, documented: string[]): { missing: string[]; extra: string[] } {
  const want = new Set(source)
  const have = new Set(documented)
  return {
    missing: [...want].filter((name) => !have.has(name)).sort(),
    extra: [...have].filter((name) => !want.has(name)).sort(),
  }
}

let tmp: string
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "events-doc-"))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function copyWith(file: string, edit: (text: string) => string): string {
  const out = join(tmp, "copy.txt")
  writeFileSync(out, edit(readFileSync(file, "utf8")))
  return out
}

describe("이벤트 이름 대조", () => {
  test("docs/features/orch/orch-events/flow.md 「이벤트 목록」 표가 EVENTS 와 같다", () => {
    assert.deepEqual(compare(Object.keys(EVENTS), flowNames(FLOW)), { missing: [], extra: [] })
  })

  test("lib/coordinator/events.ts 머리 주석 「이벤트별 필드」 가 EVENTS 와 같다", () => {
    assert.deepEqual(compare(Object.keys(EVENTS), headerNames(EVENTS_TS)), { missing: [], extra: [] })
  })

  test("templates/hook.ts 의 「이벤트 고르기」 목록이 EVENTS 와 같고 막을 수 있는 이벤트를 맞게 나눈다", () => {
    const names = hookNames(HOOK)
    assert.deepEqual(compare(Object.keys(EVENTS), names), { missing: [], extra: [] })
    const rejectable = Object.keys(EVENTS).filter((name) => EVENTS[name].rejectable)
    assert.deepEqual(names.slice(0, rejectable.length).sort(), rejectable.sort())
  })

  test("hook.ts 목록에서 ci-missing 을 지우면 빠진 이름으로 낸다", () => {
    const file = copyWith(HOOK, (text) =>
      text
        .split("\n")
        .filter((line) => !line.includes("ci-missing"))
        .join("\n"),
    )
    assert.deepEqual(compare(Object.keys(EVENTS), hookNames(file)), { missing: ["ci-missing"], extra: [] })
  })

  test("이벤트 목록 표에 없는 이름을 더하면 남는 이름으로 낸다", () => {
    const file = copyWith(FLOW, (text) => text.replace(/^(\| `tick` .*)$/m, "$1\n| `not-an-event` | `orch-loop` | 시점 | 아니오 | 없음 | 없음 |"))
    assert.deepEqual(compare(Object.keys(EVENTS), flowNames(file)), { missing: [], extra: ["not-an-event"] })
  })

  test("머리 주석의 이어지는 줄에 있는 이벤트 이름 같은 낱말은 이름으로 읽지 않는다", () => {
    const file = join(tmp, "header.ts")
    writeFileSync(
      file,
      [
        "// 앞 설명",
        "//",
        "// 이벤트별 필드",
        "//   tick  tick, open_prs",
        "//       pr 은 번호이고 session-resume 과 무관하다",
        "//   worker-lost, worker-done  worker",
        "//",
        "//   after-merge  이 행은 블록 밖이다",
        "",
      ].join("\n"),
    )
    assert.deepEqual(headerNames(file), ["tick", "worker-lost", "worker-done"])
  })
})
