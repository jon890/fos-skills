// 레포 설정(오버레이)의 표를 읽는 규칙을 본다. 주석과 코드 예시는 설정이 아니고, 칸 안의 `\|` 는 글자 `|` 다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { OVERLAY, Repo } from "../tests/fixtures.ts"
import { readOverlayDefaults } from "./adr-docs.ts"
import { cell, codes } from "./overlay_values.ts"

const NAME = "문서 검사 명령"

test("주석과 코드 블록 안의 행은 설정으로 읽지 않는다", () => {
  assert.equal(cell(`<!--\n| ${NAME} | \`false\` |\n-->\n`, NAME), null)
  assert.equal(cell(`\`\`\`markdown\n| ${NAME} | \`false\` |\n\`\`\`\n`, NAME), null)
  assert.equal(cell(`<!-- | ${NAME} | \`old\` | -->\n~~~\n| ${NAME} | \`example\` |\n~~~\n| ${NAME} | \`real\` |\n`, NAME), "`real`")
  // 인라인 코드의 여는 기호는 주석이 아니다
  assert.equal(cell(`\`<!--\` 를 지운다.\n| ${NAME} | \`real\` |\n<!-- 끝 -->\n`, NAME), "`real`")
})

test("칸 안의 이스케이프한 파이프는 명령의 파이프다", () => {
  assert.deepEqual(codes(cell(`| ${NAME} | \`echo 위반 \\| grep -c 없는글자\` |`, NAME)!), ["echo 위반 | grep -c 없는글자"])
  assert.deepEqual(codes(cell(`| ${NAME} | \`a || exit 1\` |`, NAME)!), ["a || exit 1"])
})

test("칸이 더 있는 행은 둘째 칸만 값이다", () => {
  assert.equal(cell("| PR 줄 수 상한 | `1000` | 예전 값은 `400` |", "PR 줄 수 상한"), "`1000`")
  assert.equal(cell("| PR 줄 수 상한 | |", "PR 줄 수 상한"), "")
})

test("plan 접두사도 주석 안의 행을 읽지 않는다", () => {
  const repo = new Repo("overlay-prefix-", true)
  repo.file("web/.claude/plan-overlay.md", "<!--\n| plan 접두사 | `be-` |\n-->\n| plan 접두사 | `fe-` |\n")
  const done = repo.run(OVERLAY, ["--skill", "plan", "--plan", "fe-plan3-x"])
  assert.equal(done.code, 0, done.stdout)
  assert.deepEqual(JSON.parse(done.stdout).targets, ["web"])
})

test("git 이 따옴표로 감싸 낸 한글 경로도 하위 프로젝트로 읽는다", () => {
  const repo = new Repo("overlay-quoted-", true)
  repo.file("frontend/.claude/plan-overlay.md", "| plan 접두사 | `fe-` |\n")
  repo.file("화면/.claude/plan-overlay.md", "| plan 접두사 | `ui-` |\n")
  // git diff --name-only 의 기본 출력이다. frontend/docs/가.md 와 화면/a.ts
  const input = '"frontend/docs/\\352\\260\\200.md"\n"\\355\\231\\224\\353\\251\\264/a.ts"\n'
  const done = repo.run(OVERLAY, ["--skill", "plan", "-"], { input })
  assert.equal(done.code, 0, done.stdout)
  assert.deepEqual(JSON.parse(done.stdout).targets, ["frontend", "화면"])
})

test("ADR 폴더 값에 인라인 코드 없이 폴더를 여럿 적으면 형식 오류다", () => {
  const repo = new Repo("overlay-adr-", true)
  repo.file(".claude/plan-overlay.md", "| ADR 폴더 | docs/adr, modules/*/docs/adr |\n")
  assert.throws(() => readOverlayDefaults(repo.root), /ADR 폴더는 폴더마다 백틱으로 감싸 적는다/)
  repo.file(".claude/plan-overlay.md", "| ADR 폴더 | docs/adr |\n")
  assert.deepEqual(readOverlayDefaults(repo.root).adrDirs, ["docs/adr"])
  repo.file(".claude/plan-overlay.md", "| ADR 폴더 | `docs/adr`, `modules/*/docs/adr` |\n")
  assert.deepEqual(readOverlayDefaults(repo.root).adrDirs, ["docs/adr", "modules/*/docs/adr"])
})

test("코드 블록이 앞에 있어도 뒤의 설정을 읽는다", () => {
  for (const before of ["1. ```sh\n   npm ci\n   ```\n", "````\n```sh\n<!-- a\n````\n", "`` <!-- `` 를 지운다.\n"])
    assert.equal(cell(`${before}\n| ${NAME} | \`real\` |\n\n글 -->\n`, NAME), "`real`", before)
})
