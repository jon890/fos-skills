// 별칭과 사용자 지정 명령이 없는 컴퓨터의 `ssh -G`, core.sshCommand, git 설정 전체의 답과, `git remote` 의 답. 회사 저장소 판정(lib/machine/work-repo.ts)을 거치는 테스트가 쓴다
import { basename } from "node:path"
import type { RunResult } from "../../scripts/lib/proc.ts"

const answer = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

export function sshAnswer(argv: string[]): RunResult | null {
  if (basename(argv[0]) === "ssh" && argv[1] === "-G") return answer(`hostname ${argv.at(-1)}\n`)
  // 보내기 직전의 확인은 원격을 읽기 전후의 설정 전체를 비교한다. 바뀌지 않는 설정이다
  if (argv.includes("config") && argv.includes("--list")) return answer("")
  return argv.includes("core.sshCommand") ? answer("", 1) : null
}

// 원격 이름마다 주소 하나이거나, 받는 주소와 올리는 주소를 따로 적은 것이다
export type Remotes = Record<string, string | { fetch: string[]; push: string[] }>

// `git remote` 와 `git remote get-url [--push] --all -- <이름>` 의 답
export function remoteAnswer(argv: string[], remotes: Remotes): RunResult {
  if (!argv.includes("get-url")) return answer(Object.keys(remotes).join("\n"))
  const name = argv.at(-1)!
  // 실제 git 은 `--` 가 없으면 하이픈으로 시작하는 이름을 모르는 옵션으로 보고 129 로 끝난다
  if (name.startsWith("-") && argv.at(-2) !== "--") return answer("", 129)
  const urls = remotes[name]
  if (urls === undefined) return answer("", 2)
  const all = typeof urls === "string" ? [urls] : urls[argv.includes("--push") ? "push" : "fetch"]
  // 실제 git 처럼 --all 이 없으면 첫 주소만 낸다
  return answer((argv.includes("--all") ? all : all.slice(0, 1)).map((url) => `${url}\n`).join(""))
}
