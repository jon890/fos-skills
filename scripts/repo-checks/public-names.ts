#!/usr/bin/env node
// 공개 저장소의 파일에 예시가 아닌 메일 주소, 토큰 모양, 실제 홈 폴더 경로가 있으면 실패한다.
// 이름을 적어 두고 찾지 않고 형식으로만 찾는다. 여기에 실제 이름을 적으면 그 이름이 이 파일로 공개된다.
// CI 에서는 public-names.spec.ts 가 저장소 전체에 같은 판정을 돌린다.
//
// 사용: node scripts/repo-checks/public-names.ts
//
// 대상: git 이 추적하거나, 추적하지 않았어도 무시하지 않는 글 파일. 테스트에는 scripts/run-tests.ts 가 목록을 넘긴다.
//
// 찾는 것과 허용하는 것:
//   email       메일 주소. 예시 도메인(example 이 든 도메인, .test, .invalid), git@ 원격 주소, noreply@ 는 허용한다.
//               저장소 주인의 공개 계정이 쓰는 GitHub noreply 주소도 허용한다. 계정은 plugin.json 의 repository 에서 읽는다
//   토큰 이름   knowledge-secrets.ts 의 토큰 꼴. 지어낸 값(isFakeToken)은 허용한다. 비밀키는 머리 줄 뒤에 본문이 있을 때만 센다
//   home-path   /Users/<이름>, /home/<이름>. 예시 이름(PLACEHOLDER_HOMES)은 허용한다
//
// 출력: `NAME <경로>:<줄> <종류>`. 찾은 값은 로그에 남지 않게 출력하지 않는다.
// 종료 코드: 0 없다, 1 있다, 2 git 파일 목록을 읽지 못했다

import { spawnSync } from "node:child_process"
import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isMain } from "../../modules/kit/is-main.ts"
import { SECRET_PATTERNS } from "../../skills/orch/scripts/core/knowledge-secrets.ts"

export type Finding = { line: number; kind: string }

// 파일 단위 예외. 다른 작업이 고치고 있어 여기서 함께 고치지 못하는 파일만 둔다. 파일을 고치면 줄을 지운다.
// 두 작업이 어느 순서로 머지돼도 깨지지 않게, 이미 고친 파일이 남아 있어도 실패하지 않는다
export const FILE_EXCEPTIONS: Readonly<Record<string, readonly string[]>> = {
  "docs/features/repo/node-runtime/spec.md": ["home-path"],
}

// 문서와 테스트가 지어낸 홈 폴더 이름. runner 는 GitHub Actions 의 계정, projects 는 /home 자체를 홈으로 쓰는 테스트의 폴더다
const PLACEHOLDER_HOMES = new Set(["me", "a", "u", "x", "user", "someone", "nobody", "sender", "example-user", "nonexistent-orch-lint", "runner", "projects"])
// 줄바꿈과 탭 표기(\n, \r, \t) 바로 뒤도 경로의 시작으로 본다. 이름 끝의 마침표는 문장 부호라 뺀다
const HOME_PATH = /(?:(?<![\w.~*<>{}$-])|(?<=\\[nrt]))\/(?:Users|home)\/([A-Za-z0-9](?:[\w.-]*[\w-])?)/g

// password 꼴은 평범한 설정 예시에도 걸려 쓰지 않는다. email 과 private-key 는 아래에서 따로 판정한다
// 줄바꿈 표기(\n) 바로 뒤의 @ 와 주소 안의 계정 칸(https://계정:값@호스트)은 메일 주소가 아니다
const EMAIL = new RegExp(`(?<!\\\\|://[^\\s/?]*)${patternOf("email").source}`, "g")
const TOKENS = SECRET_PATTERNS.filter(({ name }) => !["email", "password", "private-key"].includes(name)).map(({ name }) => ({ name, pattern: globalPattern(name) }))
const PRIVATE_KEY = new RegExp(`${patternOf("private-key").source}(?:\\s|\\\\n)*[A-Za-z0-9+/=]{20,}`, "g")

function patternOf(name: string): RegExp {
  const found = SECRET_PATTERNS.find((entry) => entry.name === name)
  if (!found) throw new Error(`knowledge-secrets.ts 에 ${name} 꼴이 없다`)
  return found.pattern
}

function globalPattern(name: string): RegExp {
  return new RegExp(patternOf(name).source, "g")
}

function isAllowedEmail(address: string, owner: string): boolean {
  const [user, domain] = address.toLowerCase().split("@")
  if (user === "git" || user === "noreply") return true
  if (domain === "users.noreply.github.com") return owner !== "" && user.replace(/^\d+\+/, "") === owner.toLowerCase()
  const labels = domain.split(".")
  return labels.includes("example") || ["test", "invalid"].includes(labels.at(-1)!)
}

// 지어낸 값인지. 같은 글자가 여섯 번 이어지거나, 순서대로 센 글자가 있거나, 지어냈다고 적은 값이다. JWT 는 칸이 짧으면 지어낸 값이다
export function isFakeToken(kind: string, value: string): boolean {
  if (/(.)\1{5}|(.{2,4})\2{3}|12345678|abcdefgh|fake|dummy|example|sample/i.test(value)) return true
  return kind === "jwt" && value.split(".").some((part) => part.length < 16)
}

export function findNames(text: string, owner = ""): Finding[] {
  const found: { index: number; kind: string }[] = []
  for (const m of text.matchAll(EMAIL)) if (!isAllowedEmail(m[0], owner)) found.push({ index: m.index, kind: "email" })
  for (const { name, pattern } of TOKENS) for (const m of text.matchAll(pattern)) if (!isFakeToken(name, m[0])) found.push({ index: m.index, kind: name })
  for (const m of text.matchAll(PRIVATE_KEY)) found.push({ index: m.index, kind: "private-key" })
  for (const m of text.matchAll(HOME_PATH)) if (!PLACEHOLDER_HOMES.has(m[1])) found.push({ index: m.index, kind: "home-path" })
  return found.sort((a, b) => a.index - b.index).map(({ index, kind }) => ({ line: text.slice(0, index).split("\n").length, kind }))
}

export function checkFile(path: string, text: string, owner = ""): string[] {
  const allowed = FILE_EXCEPTIONS[path] ?? []
  return findNames(text, owner)
    .filter(({ kind }) => !allowed.includes(kind))
    .map(({ line, kind }) => `NAME ${path}:${line} ${kind}`)
}

export function checkRepository(root: string, files: string[]): string[] {
  const manifest = JSON.parse(readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8")) as { repository?: string }
  const owner = /github\.com\/([^/]+)\//.exec(manifest.repository ?? "")?.[1] ?? ""
  // 지웠지만 아직 커밋하지 않은 파일과 심볼릭 링크는 뺀다
  const paths = [...new Set(files)].filter((path) => path && lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile())
  return paths.flatMap((path) => {
    const text = readFileSync(join(root, path), "utf8")
    return text.includes("\0") ? [] : checkFile(path, text, owner)
  })
}

function main(): number {
  const root = fileURLToPath(new URL("../..", import.meta.url))
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (listed.error || listed.status !== 0) {
    process.stderr.write("git ls-files 가 실패했다\n")
    return 2
  }
  const lines = checkRepository(root, listed.stdout.split("\0"))
  if (lines.length === 0) {
    process.stdout.write("OK\n")
    return 0
  }
  process.stdout.write(`${lines.join("\n")}\n예시 값(/Users/me, example.com, 지어낸 토큰)으로 바꾼다\n`)
  return 1
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main()
