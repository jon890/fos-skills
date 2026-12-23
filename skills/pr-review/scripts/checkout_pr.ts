#!/usr/bin/env node
// PR 작성자가 내 계정인지 확인하고, 작업 트리를 그 PR 의 head 브랜치로 맞춘다.
//
// 사용법:
//   node checkout_pr.ts <PR번호>
//   node checkout_pr.ts --check <PR번호 또는 PR 주소>   작성자만 확인한다. 작업 트리를 보지도 바꾸지도 않는다
//
// 종료 코드:
//   0  현재 브랜치가 PR 의 head 브랜치다. --check 면 내 PR 이다
//   1  작업 트리가 dirty 하다. 다른 작업 중일 수 있으므로 체크아웃하지 않는다
//   2  사용법이 틀렸다
//   3  PR 의 head 브랜치 이름이 비었거나 체크아웃하지 못했다
//   4  다른 계정의 PR 이다. 코드를 고치지 않고 리뷰만 쓴다
//   5  작성자나 로그인 계정을 확인하지 못했다. 코드를 바꾸지 않고 사용자에게 묻는다
//
// 작성자를 가장 먼저 확인한다. 코드를 고치기 전에 반드시 지나는 명령이라 여기서 막는다.
// 호스트마다 로그인 계정이 다를 수 있어, 계정은 PR 주소의 호스트에서 읽는다.
// 봇이 연 PR 은 다른 계정의 PR 이다.
//
// 정렬하지 않으면 뒤 단계가 다른 브랜치의 파일을 고친다.
// conflict 여부와 무관하게 항상 수행한다.
//
// 진입 시점의 현재 브랜치가 base 브랜치인 경우가 정상이다.
// 구현 스킬이 워크트리를 정리하면 거기로 돌아오기 때문이다 (실측).

import { capture, isMain, write } from "./io.ts"
import { pyStrip } from "./kit/py.ts"

const USAGE = `사용법:
    checkout_pr.ts <PR번호>
    checkout_pr.ts --check <PR번호 또는 PR 주소>   작성자만 확인한다

종료 코드:
    0  현재 브랜치가 PR 의 head 브랜치다. --check 면 내 PR 이다
    1  작업 트리가 dirty 하다. 다른 작업 중일 수 있으므로 체크아웃하지 않는다
    2  사용법이 틀렸다
    3  PR 의 head 브랜치 이름이 비었거나 체크아웃하지 못했다
    4  다른 계정의 PR 이다. 코드를 고치지 않고 리뷰만 쓴다
    5  작성자나 로그인 계정을 확인하지 못했다. 코드를 바꾸지 않고 사용자에게 묻는다
`

const git = (...args: string[]) => capture(["git", ...args])

type Pull = { author?: { login?: string; is_bot?: boolean } | null; headRefName?: string; url?: string }

function readPull(json: string): { pull: Pull; host: string } | null {
  try {
    const pull = JSON.parse(json) as Pull
    return { pull, host: new URL(pull.url ?? "").hostname }
  } catch {
    return null
  }
}

function unknown(num: string, what: string, detail: string): number {
  write(2, `PR ${num} 의 ${what} 확인하지 못했다. 코드를 바꾸지 않고 사용자에게 묻는다\n`)
  if (pyStrip(detail)) write(2, `${pyStrip(detail)}\n`)
  return 5
}

// 내 PR 이면 로그인 계정과 head 브랜치, 아니면 종료 코드를 낸다. 이유는 stderr 에 쓴다
function ownPull(num: string): { me: string; headRef: string } | number {
  const view = capture(["gh", "pr", "view", num, "--json", "author,headRefName,url"])
  const read = view.code === 0 ? readPull(view.stdout) : null
  const author = read?.pull.author?.login
  if (!read || !author) return unknown(num, "작성자를", view.stderr)

  const user = capture(["gh", "api", "--hostname", read.host, "user", "--jq", ".login"])
  const me = pyStrip(user.stdout)
  if (user.code !== 0 || !me) return unknown(num, "로그인 계정을", user.stderr)

  if (read.pull.author?.is_bot || author.toLowerCase() !== me.toLowerCase()) {
    write(2, `PR ${num} 은 다른 계정(${author})의 PR 이다. 내 계정은 ${me} 다. 코드를 고치지 않고 리뷰만 쓴다\n`)
    return 4
  }
  return { me, headRef: pyStrip(read.pull.headRefName ?? "") }
}

export function main(args: string[]): number {
  const checkOnly = args[0] === "--check"
  const rest = checkOnly ? args.slice(1) : args
  if (rest.length !== 1 || rest[0].startsWith("-")) {
    write(2, USAGE)
    return 2
  }
  const num = rest[0]

  const own = ownPull(num)
  if (typeof own === "number") return own
  if (checkOnly) {
    write(1, `내 PR 이다: ${own.me}\n`)
    return 0
  }

  if (pyStrip(git("status", "--porcelain").stdout)) {
    write(2, "작업 트리가 dirty 하다. 사용자에게 확인받는다 (stash·커밋·중단).\n")
    write(2, git("status", "--short").stdout)
    return 1
  }

  if (!own.headRef) {
    write(2, `PR #${num} 의 head 브랜치를 읽지 못했다\n`)
    return 3
  }

  let current = pyStrip(git("branch", "--show-current").stdout)
  if (current !== own.headRef) {
    const out = capture(["gh", "pr", "checkout", num])
    if (out.code !== 0) {
      write(2, `${pyStrip(out.stderr)}\n`)
      return 3
    }
    current = pyStrip(git("branch", "--show-current").stdout)
  }

  write(1, `${current}\n`)
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
