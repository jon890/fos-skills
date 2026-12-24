#!/usr/bin/env node
// 기준 커밋부터 HEAD 까지의 커밋에 허용하지 않은 메일이 있으면 실패한다. 공개 저장소의 이력에 남은 메일은 나중에 지우기 어렵다.
//
// 사용: node scripts/repo-checks/author-mail.ts <기준> <HEAD>
//       node scripts/repo-checks/author-mail.ts origin/main HEAD
//
// 보는 것: 기준에 없고 HEAD 에 있는 커밋(머지 커밋도 든다)의 작성자, 커미터, 커밋 메시지의 Co-authored-by 줄 메일.
//          도메인이 ALLOWED_DOMAINS 와 똑같아야 한다. 하위 도메인은 허용하지 않는다.
//
// 출력: `MAIL <커밋의 짧은 번호> <칸>`. CI 로그도 공개이므로 메일, 도메인, 이름은 출력하지 않는다. git 의 오류 글도 옮기지 않는다.
// 종료 코드: 0 없다, 1 있다, 2 범위의 커밋을 읽지 못했다

import { isMain } from "../../modules/kit/is-main.ts"
import { spawnSync } from "../lib/spawn.ts"

const ALLOWED_DOMAINS = new Set([
  "gmail.com", // 저장소 주인의 공개 메일
  "users.noreply.github.com", // GitHub 가 계정마다 주는 비공개용 메일과 봇
  "github.com", // GitHub 웹에서 만든 커밋의 커미터
  "anthropic.com", // Claude 로 만든 커밋의 작성자와 공동 작성자
  "openai.com", // Codex 로 만든 커밋의 공동 작성자
])

export type Commit = { short: string; author: string; committer: string; message: string }
// git 의 인자를 받아 표준 출력을 돌려준다. 실패하면 null 이다
export type Git = (args: string[]) => string | null

const FIELDS = ["%h", "%ae", "%ce", "%B"]
// 다음 줄을 들여 써 이어 적은 꼴도 한 줄로 읽는다
const CO_AUTHOR = /^[ \t]*co-authored-by[ \t]*:(.*(?:\r?\n[ \t]+\S.*)*)/gim

function isAllowed(address: string): boolean {
  const parts = address.trim().toLowerCase().split("@")
  return parts.length === 2 && parts[0] !== "" && ALLOWED_DOMAINS.has(parts[1])
}

function coAuthorMails(message: string): string[] {
  return [...message.matchAll(CO_AUTHOR)].flatMap(([, value]) => [...value.matchAll(/[^\s<>]+@[^\s<>]*/g)].map(([address]) => address.replace(/[),.;:'"]+$/, "")))
}

export function findMails(commits: Commit[]): string[] {
  return commits.flatMap(({ short, author, committer, message }) => {
    const places: string[] = []
    if (!isAllowed(author)) places.push("작성자")
    if (!isAllowed(committer)) places.push("커미터")
    if (coAuthorMails(message).some((address) => !isAllowed(address))) places.push("공동 작성자")
    return places.map((place) => `MAIL ${short} ${place}`)
  })
}

// 범위의 커밋을 읽는다. 빠짐없이 읽었다고 볼 수 없으면 null 이다
export function readCommits(git: Git, base: string, head: string): Commit[] | null {
  // 얕은 복제는 끊긴 곳 뒤의 커밋을 빼고도 성공으로 끝난다
  if (git(["rev-parse", "--is-shallow-repository"])?.trim() !== "false") return null
  const [from, to] = [base, head].map((name) => git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`])?.trim())
  if (!from || !to) return null
  const output = git(["rev-list", "--no-commit-header", `--format=${FIELDS.join("%x00")}%x00`, to, `^${from}`])
  if (output === null) return null
  const values = output.split("\0")
  if (values.pop()?.trim() !== "" || values.length % FIELDS.length !== 0) return null
  const commits: Commit[] = []
  for (let i = 0; i < values.length; i += FIELDS.length) {
    const [short, author, committer, message] = values.slice(i, i + FIELDS.length)
    if (!/^[0-9a-f]+$/.test(short.trim())) return null
    commits.push({ short: short.trim(), author, committer, message })
  }
  return commits
}

function realGit(args: string[]): string | null {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  return result.error || result.status !== 0 ? null : result.stdout
}

export function check(args: string[], git: Git = realGit): { code: number; output: string } {
  if (args.length !== 2 || args.includes("")) return { code: 2, output: "사용: node scripts/repo-checks/author-mail.ts <기준> <HEAD>\n" }
  const commits = readCommits(git, args[0], args[1])
  if (!commits) return { code: 2, output: "범위의 커밋을 읽지 못했다. 두 커밋이 있는지 확인하고, 얕은 복제면 git fetch --unshallow 로 이력을 받는다\n" }
  const lines = findMails(commits)
  if (lines.length === 0) return { code: 0, output: `OK 커밋 ${commits.length}개\n` }
  const guide = "git config user.email 을 허용한 메일로 바꾸고 커밋을 다시 만든다. 공동 작성자는 커밋 메시지의 Co-authored-by 줄을 고친다. 허용 목록은 scripts/repo-checks/author-mail.ts 에 있다"
  return { code: 1, output: `${lines.join("\n")}\n${guide}\n` }
}

if (isMain(import.meta.url, import.meta.main)) {
  const { code, output } = check(process.argv.slice(2))
  ;(code === 0 ? process.stdout : process.stderr).write(output)
  process.exitCode = code
}
