// skills/orch 의 scripts 와 hooks 운영 파일이 허용 목록(ALLOWED) 밖에서 gh 를 직접 부르지 않는지 본다(스펙 REQ1).
// 운영 파일은 lib/github/gh.ts 와 gh-call.ts 의 gh, ghJson, ghBin 을 import 하지 않고 gh 실행 파일 이름도 쓰지 않는다.
// 메모리 모델은 테스트 fixture 에 있으며, 운영 코드가 import 하지 않는다.

import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "../../scripts")

// 포트 밖에서 gh 를 직접 부르도록 남긴 파일과 까닭. 설계 docs/features/orch/github-port/design.md 의 "범위 밖으로 남는 직접 호출" 표가 원본이다.
// 경로는 scripts 기준이고 훅은 ../hooks/ 로 적는다. 나머지 scripts 와 hooks 의 운영 파일은 모두 포트(github(), outside())로만 GitHub 를 부른다
const ALLOWED: Record<string, string> = {
  "lib/github/outside.ts": "포트 밖 직접 호출(배포 실행 목록, base workflow 실패 조회, Project 넣기)을 모은 곳",
  "ci/ci-log.ts": "CI 로그 보기 명령 전체가 범위 밖",
  "lib/records/test-times.ts": "머지 전 검사 밖의 Actions 사용(테스트 시간 모으기)",
  "lib/setup/init-evidence.ts": "판단에 쓰지 않는 저장소 규칙 조회(설정 근거)",
  "lib/private-words.ts": "판정 맥락 없이 부르는 훅의 공개 여부",
  "lib/distribution/multi-mac-policy.ts": "판정 맥락 없이 부르는 훅의 공개 여부(quickVisibility)",
  "core/step-check.ts": "보드 작성자가 단계 검사로 적은 명령을 그대로 실행한다",
  "lib/guard/guard.ts": "핸들러 PATH 의 gh 를 막는 가드",
  "lib/coordinator/events.ts": "핸들러 PATH 의 gh 가드와 진짜 gh 경로",
  "cleanup/steps/state.ts": "상태 폴더 state/gh 의 이름이다. 실행 파일이 아니다",
  "lib/state-folders.ts": "상태 폴더 gh 의 이름이다. 실행 파일이 아니다",
  "lib/github/gh-call.ts": "포트 아래 gh() 한 벌",
  "lib/github/gh-budget.ts": "포트 아래 gh() 한 벌",
  "lib/github/gh-port.ts": "포트의 gh 구현",
  "lib/github/gh-rate-limit.ts": "gh 설정 폴더의 이름이다. 실행 파일이 아니다",
}
const FORBIDDEN = new Set(["gh", "ghJson", "ghBin"])

// 소스 하나에서 직접 호출의 흔적을 찾는다. 줄 번호와 까닭을 돌려준다
export function directGhUses(source: string): string[] {
  const found: string[] = []
  const lines = source.split("\n")
  const lineOf = (index: number) => source.slice(0, index).split("\n").length
  for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    if (!/(?:^|\/)gh(?:-call)?\.ts$/.test(match[2])) continue
    const names = match[1]
      .split(",")
      .map(
        (name) =>
          name
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)[0],
      )
      .filter(Boolean)
    for (const name of names) if (FORBIDDEN.has(name)) found.push(`${lineOf(match.index)}: ${match[2].split("/").at(-1)} 의 ${name} 을 import 한다`)
  }
  lines.forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return
    if (/(['"`])gh\1/.test(line)) found.push(`${i + 1}: gh 실행 파일 이름을 쓴다`)
  })
  return found
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = join(dir, name)
    if (statSync(file).isDirectory()) return name === "node_modules" ? [] : tsFiles(file)
    return file.endsWith(".ts") && !file.endsWith(".spec.ts") ? [file] : []
  })
}

describe("GitHub 포트 영역의 정적 검사", () => {
  test("허용 목록 밖의 scripts 와 hooks 운영 파일은 gh, ghJson, ghBin 을 import 하지 않고 gh 실행 파일 이름을 쓰지 않는다", () => {
    const files = [...tsFiles(SCRIPTS), ...tsFiles(join(SCRIPTS, "../hooks"))].map((file) => relative(SCRIPTS, file)).filter((file) => !Object.hasOwn(ALLOWED, file))
    const problems = files.flatMap((file) => directGhUses(readFileSync(join(SCRIPTS, file), "utf8")).map((found) => `${file}:${found}`))
    assert.deepEqual(problems, [])
  })

  test("허용 목록의 파일은 있고 지금도 직접 호출이 있다(옮긴 뒤 목록에서 빼지 않은 줄을 잡는다)", () => {
    const stale = Object.keys(ALLOWED).filter((file) => {
      try {
        return directGhUses(readFileSync(join(SCRIPTS, file), "utf8")).length === 0
      } catch {
        return true
      }
    })
    assert.deepEqual(stale, [])
  })

  test("검사는 영역 파일에 넣은 직접 호출(gh import, ghJson 별칭, 실행 파일 이름)을 줄 번호와 함께 잡는다", () => {
    const source = [
      "import { apiTarget, gh } from './gh.ts'",
      "import { ghJson as read } from '../../lib/gh.ts'",
      "// 주석의 'gh' 는 보지 않는다",
      "const done = run(['gh', 'pr', 'view'])",
      "import { checkSnapshot } from './gh.ts'",
      "import { gh as call } from './gh-call.ts'",
    ].join("\n")
    assert.deepEqual(directGhUses(source), ["1: gh.ts 의 gh 을 import 한다", "2: gh.ts 의 ghJson 을 import 한다", "6: gh-call.ts 의 gh 을 import 한다", "4: gh 실행 파일 이름을 쓴다"])
  })

  test("운영 스크립트와 훅은 테스트의 메모리 모델을 import 하지 않는다", () => {
    const memory = fileURLToPath(new URL("../fixtures/github-memory-model.ts", import.meta.url))
    const importers = [...tsFiles(SCRIPTS), ...tsFiles(join(SCRIPTS, "../hooks"))].filter((file) =>
      [...readFileSync(file, "utf8").matchAll(/(?:import|export)[^'"]*from\s*['"](\.[^'"]+)['"]/g)].some((match) => resolve(dirname(file), match[1]) === memory),
    )
    assert.deepEqual(
      importers.map((file) => relative(SCRIPTS, file)),
      [],
    )
  })
})
