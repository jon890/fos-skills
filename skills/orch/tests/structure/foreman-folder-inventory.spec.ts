// 설계의 저장된 경로 표가 다음 PR 이 따라갈 필드와 함수를 빠뜨리면 실패한다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const design = join(fileURLToPath(new URL(".", import.meta.url)), "../../../../docs/features/orch/foreman-folder/design.md")
const HEADERS = ["파일", "필드", "절대 경로인지", "키인지", "쓰는 함수", "읽는 함수"]

type Row = Record<(typeof HEADERS)[number], string>

function cells(line: string): string[] {
  return line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.replaceAll("`", "").trim())
}

function inventory(text: string): Row[] {
  const lines = text.split("\n")
  const header = lines.findIndex((line) => HEADERS.every((name) => cells(line).includes(name)))
  assert.notEqual(header, -1, "저장된 경로 표의 머리가 없다")
  const rows: Row[] = []
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) break
    const values = cells(line)
    assert.equal(values.length, HEADERS.length, `칸 수가 머리와 다르다: ${line}`)
    rows.push(Object.fromEntries(HEADERS.map((name, index) => [name, values[index]])) as Row)
  }
  return rows
}

function rowOf(rows: Row[], field: string): Row {
  const found = rows.find((row) => row.필드.includes(field))
  assert.ok(found, `필드 행이 없다: ${field}`)
  return found!
}

test("저장된 경로 표가 필수 필드와 함수를 그 파일에 적는다", () => {
  const text = readFileSync(design, "utf8")
  const rows = inventory(text)
  assert.ok(rows.length > 1, "표에 데이터 행이 하나뿐이다")

  const finish = rowOf(rows, "finish.board")
  assert.match(finish.파일, /board-file\.ts/)
  assert.match(finish["읽는 함수"], /boardPath/)
  assert.doesNotMatch(finish["읽는 함수"], /cleanupSettings/)

  const cleanup = rowOf(rows, "cleanup.board")
  assert.match(cleanup.파일, /cleanup-settings\.ts/)
  assert.match(cleanup.파일, /handoff-cleanup\.ts/)
  assert.match(cleanup["읽는 함수"], /cleanupSettings/)
  assert.doesNotMatch(cleanup.파일, /board-file\.ts/)

  const wait = rowOf(rows, "LaunchRequest.spec")
  assert.match(wait.파일, /launch-wait-row\.ts/)

  const cloud = rowOf(rows, "CloudRecord.spec")
  assert.match(cloud.파일, /cloud-sessions\.schema\.ts/)
  assert.match(cloud["쓰는 함수"], /newCloudRecord/)
  assert.match(cloud["읽는 함수"], /cloudRecords/)

  const active = rowOf(rows, "CloudActive.root")
  assert.match(active.파일, /cloud-active\.schema\.ts/)
  assert.match(active["쓰는 함수"], /noteActive/)
  assert.match(active["읽는 함수"], /untrackedClouds/)
  assert.doesNotMatch(active.필드, /폴더 이름으로 끝/)

  const preview = rowOf(rows, "Preview.path")
  assert.match(preview.파일, /approvals\.schema\.ts/)
  assert.match(preview["읽는 함수"], /cardRoot/)
  assert.match(preview["쓰는 함수"], /keepPreview/)
  assert.match(preview["쓰는 함수"], /htmlPreview/)
  assert.match(preview["쓰는 함수"], /saveCardPreview/)

  const pending = rowOf(rows, "undelivered.spec")
  assert.match(pending.파일, /launched-workers\.schema\.ts/)
  assert.match(pending["쓰는 함수"], /saveUndelivered/)
  assert.match(pending["읽는 함수"], /readLaunch/)

  const ready = rowOf(rows, "boardKey")
  assert.match(ready.파일, /step-ready\.ts/)
  assert.match(ready.필드, /realpathSync/)
  assert.match(ready.필드, /resolve/)

  const copy = rows.find((row) => row.파일.includes("worker-spec-copy.ts"))
  assert.ok(copy, "worker-spec-copy.ts 행이 없다")
  assert.match(copy.필드, /copyWorkerSpec/)
})

test("ORCH_DIR 로 정한 위치와 링크는 옮기지 않는다는 문단이 있다", () => {
  const text = readFileSync(design, "utf8")
  const kept = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes("ORCH_DIR") && paragraph.includes("링크") && paragraph.includes("옮기지 않는다"))
  assert.ok(kept, "ORCH_DIR, 링크, 옮기지 않는다 가 한 문단에 없다")
  const skipped = text.split(/\n\s*\n/).find((paragraph) => paragraph.includes("finish.repo") && paragraph.includes("행으로 두지 않았다"))
  assert.ok(skipped, "작업 폴더 조각이 없는 경로 키를 행으로 두지 않았다는 문단이 없다")
})
