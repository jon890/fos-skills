import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { findPreviewGenerators, POST_PREVIEW_FALLBACK, postPreviewHint } from "./preview-generators.ts"

// 가짜 플러그인 폴더에 content-preview 생성기 파일을 만든다
function plugin(files: string[]) {
  const root = mkdtempSync(join(tmpdir(), "preview-gen-"))
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), "")
  }
  return { root, clean: () => rmSync(root, { recursive: true, force: true }) }
}

const both = (dir: string) => [`${dir}/scripts/github-preview/generate.ts`, `${dir}/scripts/dooray-preview/generate.ts`]

test("이 저장소 꼴(export-only-skills)의 설치본이면 두 생성기의 절대 경로로 명령 한 줄을 안내한다", () => {
  const p = plugin(both("export-only-skills/content-preview"))
  try {
    const hint = postPreviewHint(p.root)
    assert.equal(hint.split("\n").length, 1)
    assert.ok(hint.includes(`node '${join(p.root, "export-only-skills/content-preview/scripts/github-preview/generate.ts")}'`), hint)
    assert.ok(hint.includes(`node '${join(p.root, "export-only-skills/content-preview/scripts/dooray-preview/generate.ts")}'`), hint)
    assert.match(hint, /다른 플러그인 설치본의 content-preview 는 표지를 넣지 않을 수 있/)
  } finally {
    p.clean()
  }
})
test("skills 아래에 content-preview 를 둔 설치본에서도 생성기를 찾는다", () => {
  const p = plugin(both("skills/content-preview"))
  try {
    assert.deepEqual(findPreviewGenerators(p.root), {
      github: join(p.root, "skills/content-preview/scripts/github-preview/generate.ts"),
      dooray: join(p.root, "skills/content-preview/scripts/dooray-preview/generate.ts"),
    })
  } finally {
    p.clean()
  }
})
test("생성기가 하나라도 없으면 지금까지의 일반 안내를 낸다", () => {
  const p = plugin(["export-only-skills/content-preview/scripts/github-preview/generate.ts"])
  try {
    assert.equal(findPreviewGenerators(p.root), null)
    assert.equal(postPreviewHint(p.root), POST_PREVIEW_FALLBACK)
  } finally {
    p.clean()
  }
})
test("경로에 작은따옴표가 있어도 셸에 그대로 붙여 쓸 수 있게 감싼다", () => {
  const p = plugin(both("it's/export-only-skills/content-preview"))
  try {
    const hint = postPreviewHint(join(p.root, "it's"))
    assert.ok(hint.includes(`'${p.root}/it'\\''s/export-only-skills/content-preview/scripts/github-preview/generate.ts'`), hint)
  } finally {
    p.clean()
  }
})
