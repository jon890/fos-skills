// GitHub 포트. orch 가 PR, PR 체크, 이슈, 저장소 사실을 GitHub 에서 읽고 쓰는 일을 영역별 메서드로 받는다
// (설계 docs/features/orch/github-port/design.md, ADR 046). 메서드 하나는 옛 gh 호출 한 곳과 같다.
// 구현은 둘이다. gh-port.ts 는 옛 호출과 같은 인자로 gh() 를 부르고, 메모리 모델(tests/fixtures/github-memory-model.ts)은 테스트가 꾸민 상태에서 답한다.
// 캐시, 틱 건너뛰기, 연결 실패와 한도 처리, 호스트 고르기는 모두 gh() 안에 남는다. 포트는 그 위에서 명령줄과 응답 해석만 맡는다.
//
// 포트 메서드로 두지 않는 직접 호출은 outside.ts 에 모은다.
// 메서드를 더하거나 바꾸면 두 구현을 함께 고친다. 메모리 모델이 따라오지 못하면 tsc 가 잡는다(루트 tsconfig.json 이 그 파일을 넣는다).
// 고르는 자리는 withRun(lib/proc.ts)처럼 AsyncLocalStorage 다. withGitHub 밖이면 gh 구현이다.

import { AsyncLocalStorage } from "node:async_hooks"
import { ghPort } from "./gh-port.ts"
import type { GhFailure, GitHub, Got, PrFacts, PrShape } from "./types.ts"

export type * from "./types.ts"

const ports = new AsyncLocalStorage<GitHub>()

export function withGitHub<T>(port: GitHub, action: () => T): T {
  return ports.run(port, action)
}

export function github(): GitHub {
  return ports.getStore() ?? ghPort
}

// lib/github/gh.ts 의 ghJson 이 내던 실패 글과 같다
export function failureText(f: GhFailure): string {
  if (f.kind === "parse") return `${f.command} 의 출력이 JSON 이 아니다`
  return `${f.command} 가 종료 코드 ${f.code} 로 끝났다: ${(f.stderr || f.stdout).trim()}`
}

// pr view --jq 의 옛 꼴 글. 머지 큐의 field() 가 끝 줄바꿈을 뗀 뒤 돌려주던 값과 같다
export function renderShape(shape: PrShape, facts: PrFacts): string {
  if (shape === ".") return JSON.stringify(facts)
  if (shape === '.mergeCommit.oid // ""') {
    const commit = facts.mergeCommit as { oid?: unknown } | null | undefined
    return typeof commit?.oid === "string" ? commit.oid : ""
  }
  if (shape === "{title, author: .author.login, isDraft} | tojson") {
    const author = facts.author as { login?: unknown } | null | undefined
    return JSON.stringify({ title: facts.title ?? null, author: author?.login ?? null, isDraft: facts.isDraft ?? null })
  }
  const name = simpleField(shape)
  if (name === null) throw new Error(`알 수 없는 PR 필드 꼴: ${shape}`)
  const value = facts[name]
  if (typeof value === "string") return value
  return value === undefined ? "null" : JSON.stringify(value)
}

// '.<필드>' 꼴이면 필드 이름이다
export function simpleField(shape: PrShape): string | null {
  return /^\.([A-Za-z]\w*)$/.exec(shape)?.[1] ?? null
}

// 포트 결과를 옛 ghJson 의 꼴로 바꾼다. 실패 글은 failureText 라 ghJson 과 같다. 옛 ghJson 호출부가 갈래를 그대로 두게 한다
export function jsonResult<T>(got: Got<unknown>): { ok: true; data: T } | { ok: false; error: string } {
  return got.ok ? { ok: true, data: got.value as T } : { ok: false, error: failureText(got.failure) }
}
