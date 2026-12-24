// lib/spec/temp-path.ts 의 세션 임시 폴더 경로 판정.

import assert from "node:assert/strict"
import { test } from "node:test"
import { sessionTempPaths } from "./temp-path.ts"

// TMPDIR 이 없는 경우다. undefined 를 넘기면 기본값이 process.env.TMPDIR 을 읽어 결과가 바깥 셸에 따라 달라진다
const NO_TMPDIR = ""

const TEXT = [
  "평가 본문은 /var/folders/ab/cd/T/a.json 과 `/private/tmp/claude-501/b.md`, (/tmp/claude-1/c.txt).",
  "일반 /tmp/shared/d.txt 는 세션 임시 폴더가 아니다",
  "저장소 /Users/me/repo/.orch/handoff/e.json",
].join("\n")
const SESSION_PATHS = ["/var/folders/ab/cd/T/a.json", "/private/tmp/claude-501/b.md", "/tmp/claude-1/c.txt"]

test("세션 임시 폴더 경로만 낸다", () => {
  assert.deepEqual(sessionTempPaths(TEXT, NO_TMPDIR), SESSION_PATHS)
})

test("바깥 셸의 TMPDIR 이 /tmp 여도 TMPDIR 없음을 넘긴 결과는 같다", () => {
  const original = process.env.TMPDIR
  process.env.TMPDIR = "/tmp"
  try {
    assert.ok(sessionTempPaths(TEXT).includes("/tmp/shared/d.txt"), "인자를 빼면 바깥 TMPDIR 을 읽는다")
    assert.deepEqual(sessionTempPaths(TEXT, NO_TMPDIR), SESSION_PATHS)
  } finally {
    if (original === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = original
  }
})

test("TMPDIR 값 아래는 /private 접두와 끝 점을 무시하고 잡는다", () => {
  assert.deepEqual(sessionTempPaths("파일 /private/tmp/sess/x.json.", "/tmp/sess/"), ["/private/tmp/sess/x.json"])
  assert.deepEqual(sessionTempPaths("파일 /tmp/other/x.json", "/tmp/sess"), [])
  assert.deepEqual(sessionTempPaths("파일 /tmp/other/x.json", "/"), [])
})

test("글자 그대로의 $TMPDIR 경로를 잡는다", () => {
  assert.deepEqual(sessionTempPaths("cat $TMPDIR/x.json 와 ${TMPDIR}/y.json", NO_TMPDIR), ["$TMPDIR/x.json", "${TMPDIR}/y.json"])
})

test("콜론, 강조, 표, 괄호 바로 뒤에 적은 세션 임시 경로도 잡고 뒤 표시는 뗀다", () => {
  for (const text of ["보고서:/tmp/claude-0/s/a.md 를 본다", "**/tmp/claude-0/s/a.md** 를 본다", "|/tmp/claude-0/s/a.md|", "「/tmp/claude-0/s/a.md」", "[/tmp/claude-0/s/a.md]"])
    assert.deepEqual(sessionTempPaths(text, NO_TMPDIR), ["/tmp/claude-0/s/a.md"], text)
  for (const text of [
    "src/tmp/claude-0/a.md",
    "문서/tmp/claude-0/a.md",
    "~/tmp/claude-0/a.md",
    "<repo>/tmp/claude-0/a.md",
    "$(pwd)/tmp/claude-0/a.md",
    "packages/*/tmp/claude-0/a.md",
    "app/[id]/tmp/claude-0/a.md",
    "@/tmp/claude-0/a.md",
    "web:/tmp/claude-0/a.log",
    "**/tmp/claude-0/a.md 를",
  ])
    assert.deepEqual(sessionTempPaths(text, NO_TMPDIR), [], text)
})

test("임시 폴더 이름만 말한 글은 넘긴 파일이 아니다", () => {
  assert.deepEqual(sessionTempPaths("$TMPDIR/ 아래는 지워도 되나", NO_TMPDIR), [])
})
