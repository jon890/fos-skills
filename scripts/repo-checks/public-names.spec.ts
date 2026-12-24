// 공개 저장소에 두지 않을 형식(메일 주소, 토큰 모양, 실제 홈 폴더 경로)을 찾는지 본다.
// 걸려야 하는 표본은 이 파일이 스스로 걸리지 않게 조각을 이어 만든다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { checkFile, checkRepository, findNames } from "./public-names.ts"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const at = (user: string, domain: string) => [user, domain].join("@")
const home = (base: string, name: string) => ["", base, name, "work/a.md"].join("/")
const BODY = "Zk3Rq9Vb7Lx2Tn8Wc4Hd6Jf5"

function kinds(text: string, owner = ""): string[] {
  return findNames(text, owner).map(({ kind }) => kind)
}

describe("걸리는 표본", () => {
  test("예시 도메인이 아닌 메일 주소를 찾는다", () => {
    for (const address of [at("hong.gildong", "corp-mail.net"), at("dev", "mail.company.co.kr"), at("someone", "myexample.com")]) assert.deepEqual(kinds(`담당: ${address}`), ["email"], address)
  })

  test("빈칸 없이 앞에 주소가 있어도 메일 주소를 찾는다", () => {
    const address = at("gildong", "corp-mail.net")
    for (const text of [
      `{"url":"https://a.test","mail":"${address}"}`,
      `{'url':'https://a.test','mail':'${address}'}`,
      `|https://a.test|${address}|`,
      `https://a.test,${address}`,
      `[글](https://a.test)${address}`,
      `\`https://a.test\`${address}`,
    ])
      assert.deepEqual(kinds(text), ["email"], text)
  })

  test("저장소 주인이 아닌 계정의 GitHub noreply 주소를 찾는다", () => {
    assert.deepEqual(kinds(at("123+other", "users.noreply.github.com"), "owner"), ["email"])
  })

  test("알려진 토큰 모양을 종류와 함께 찾는다", () => {
    const cases: [string, string][] = [
      [`gh${"p_"}${BODY}`, "github-token"],
      [`github_${"pat_"}${BODY}`, "github-token"],
      [`xox${"b-"}${BODY}`, "slack-token"],
      [`AK${"IA"}Q7RT2MZX9KLW4VBN`, "aws-access-key"],
      [`s${"k-"}${BODY}`, "api-key"],
      [["ey" + "J" + BODY, BODY, BODY].join("."), "jwt"],
    ]
    for (const [value, kind] of cases) assert.deepEqual(kinds(`값 ${value}`), [kind], kind)
  })

  test("본문이 이어지는 비밀키를 찾는다", () => {
    for (const gap of ["\n", "\\n", "\r\n", "\\r\\n"]) assert.deepEqual(kinds(`-----BEGIN ${"PRIVATE KEY"}-----${gap}${BODY}`), ["private-key"])
  })

  test("예시 이름이 아닌 macOS 와 Linux 의 홈 폴더 경로를 찾는다", () => {
    for (const path of [home("Users", "gildong"), home("home", "gildong")]) {
      for (const text of [path, `\`${path}\``, `[글](${path})`, `"${path}"`, `첫 줄\\n${path}`, `칸\\t${path}`]) assert.deepEqual(kinds(text), ["home-path"], text)
    }
  })
})

describe("걸리지 않는 표본", () => {
  test("예시 도메인, git 원격, noreply, 저장소 주인의 공개 계정은 통과한다", () => {
    for (const text of ["owner@example.com", "deploy@prod.example.com", "git@github.com:o/r.git", "noreply@anthropic.com", "a@b.test", "oxlint@1.97.0", "@types/node"])
      assert.deepEqual(kinds(text), [], text)
    assert.deepEqual(kinds(at("123+Owner", "users.noreply.github.com"), "owner"), [])
  })

  test("줄바꿈 표기 뒤의 @ 와 주소 안의 계정 칸은 메일 주소로 보지 않는다", () => {
    for (const text of ["첫 줄\\n@missing.md", "https://me:token@github.com/O/R"]) assert.deepEqual(kinds(text), [], text)
  })

  test("지어낸 토큰과 본문 없는 비밀키 머리 줄은 통과한다", () => {
    for (const text of [
      `ghp_${"a".repeat(36)}`,
      `github_pat_${"A1_".repeat(10)}`,
      "xoxb-1234567890-abcdef",
      "AKIAABCDEFGHIJKLMNOP",
      "eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl",
      "sk-fake-key-for-the-test",
      "-----BEGIN PRIVATE KEY-----",
    ])
      assert.deepEqual(kinds(text), [], text)
  })

  test("예시 홈 폴더와 다른 경로 안의 home 폴더는 통과한다", () => {
    for (const text of ["/Users/me/projects/a", "/home/me/a", "홈은 /Users/me. 다음", "/home/user.", "/Users/<계정>/a", "/home/$USER/a", "~/a", "/var/lib/home/plugins", "app/home/README.md"])
      assert.deepEqual(kinds(text), [], text)
  })
})

describe("출력과 범위", () => {
  test("줄 번호와 종류만 내고 찾은 값은 내지 않는다", () => {
    const lines = checkFile("a.md", `첫 줄\n${home("Users", "gildong")}\n${at("gildong", "corp-mail.net")}`)
    assert.deepEqual(lines, ["NAME a.md:2 home-path", "NAME a.md:3 email"])
  })

  test("넘겨받은 목록의 파일만 읽고, 없는 파일과 링크와 이진 파일은 넘긴다", () => {
    const root = mkdtempSync(join(tmpdir(), "public-names-"))
    try {
      const bad = home("Users", "gildong")
      mkdirSync(join(root, ".claude-plugin"))
      writeFileSync(join(root, ".claude-plugin/plugin.json"), "{}")
      for (const name of ["listed.md", "ignored.md"]) writeFileSync(join(root, name), bad)
      writeFileSync(join(root, "image.bin"), `\0${bad}`)
      symlinkSync("listed.md", join(root, "link.md"))
      assert.deepEqual(checkRepository(root, ["listed.md", "listed.md", "image.bin", "link.md", "deleted.md", ""]), ["NAME listed.md:1 home-path"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test("저장소 전체에 공개하지 않을 형식이 없다", (t) => {
  const inventory = process.env.RUN_TESTS_PUBLIC_FILES
  if (!inventory) return t.skip("저장소 파일 목록은 scripts/run-tests.ts 가 넘긴다")
  const files = readFileSync(inventory, "utf8").split("\0")
  assert.ok(files.includes("scripts/repo-checks/public-names.ts"), "검사할 저장소 파일 목록이 없다")
  assert.deepEqual(checkRepository(ROOT, files), [])
})
