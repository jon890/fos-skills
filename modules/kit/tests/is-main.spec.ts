// isMain. 스킬마다 따로 있던 판정이 서로 다르게 답하던 경로를 한곳에서 확인한다.
// 이 Node 에는 import.meta.main 이 있어, 두 번째 인자를 undefined 나 false 로 넘겨 Node 24.0, 24.1 을 흉내 낸다.

import assert from "node:assert/strict"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, test } from "node:test"
import { pathToFileURL } from "node:url"
import { tempDir } from "../../testkit/temp.ts"
import { isMain } from "../is-main.ts"

type T = { after(fn: () => void): void }

// argv[1] 을 entry 로 두고 부른다
function asked(entry: string | undefined, url: string, flag?: boolean): boolean {
  const saved = process.argv[1]
  process.argv[1] = entry as string
  try {
    return isMain(url, flag)
  } finally {
    process.argv[1] = saved
  }
}

function script(t: T, ...folders: string[]): { root: string; file: string; url: string } {
  const root = realpathSync(tempDir("is-main-", t))
  mkdirSync(join(root, ...folders), { recursive: true })
  const file = join(root, ...folders, "run.ts")
  writeFileSync(file, "")
  return { root, file, url: pathToFileURL(file).href }
}

describe("isMain", () => {
  test("import.meta.main 이 참이면 경로를 보지 않고 직접 실행으로 본다", (t) => {
    assert.equal(asked(undefined, script(t).url, true), true)
  })

  test("import.meta.main 이 없는 Node 에서 실체 경로로 부르면 직접 실행이다", (t) => {
    const { file, url } = script(t)
    assert.equal(asked(file, url, undefined), true)
    assert.equal(asked(relative(process.cwd(), file), url, false), true)
  })

  test("~/.local/bin 처럼 이름이 다른 심볼릭 링크로 불러도 직접 실행이다", (t) => {
    const { root, file, url } = script(t)
    const link = join(root, "my-command")
    symlinkSync(file, link)
    assert.equal(asked(link, url), true)
  })

  test("/var 와 /private/var 처럼 위쪽 폴더가 링크여도 직접 실행이다", (t) => {
    const { root, url } = script(t, "real")
    symlinkSync(join(root, "real"), join(root, "alias"))
    assert.equal(asked(join(root, "alias", "run.ts"), url), true)
  })

  test("--preserve-symlinks-main 으로 불려 모듈 주소가 링크 경로여도 직접 실행이다", (t) => {
    const { root, file } = script(t)
    const link = join(root, "link.ts")
    symlinkSync(file, link)
    assert.equal(asked(link, pathToFileURL(link).href), true)
    assert.equal(asked(file, pathToFileURL(link).href), true)
  })

  test("경로에 한글, 공백, #, % 가 있어도 직접 실행이다", (t) => {
    const { file, url } = script(t, "내 문서 #1 100%")
    assert.notEqual(url, `file://${file}`)
    assert.equal(asked(file, url), true)
  })

  test("다른 파일이 진입이면 직접 실행이 아니다", (t) => {
    const { root, url } = script(t)
    mkdirSync(join(root, "other"))
    const other = join(root, "other", "run.ts")
    writeFileSync(other, "")
    assert.equal(asked(other, url, false), false)
  })

  test("진입 경로가 없거나 비었거나 없는 파일이면 던지지 않고 직접 실행이 아니라고 본다", (t) => {
    const { root, url } = script(t)
    for (const entry of [undefined, "", join(root, "none.ts")]) assert.equal(asked(entry, url, false), false)
  })
})
