// 원격 주소에서 GitHub 호스트를 읽는다. gh() 한 벌(gh-call.ts)과 REST 로 먼저 읽는 조회(gh-rest.ts, rest-pr.ts)가 함께 쓴다.
import { run } from "../proc.ts"

// `gh api --hostname` 에 줄 실제 호스트. pr view 는 origin 의 SSH 별칭(github-personal 같은 점 없는 이름)을 해석하지만 api --hostname 은 실제 호스트를 받는다.
// 별칭은 `ssh -G` 로 한 번 풀어 프로세스 안에 기억한다
const hostnames = new Map<string, string | null>()

export function apiHostname(host: string, cwd?: string): string {
  return host.includes(".") || !/^[a-z\d][a-z\d-]*$/i.test(host) ? host : sshHostname(host, cwd)
}

// ssh 설정의 Host 이름을 실제 호스트로 푼다. 점이나 밑줄이 든 별칭도 푼다. 별칭이 아니면 받은 이름 그대로다
export function sshHostname(host: string, cwd?: string): string {
  return resolvedHost(host, cwd) ?? host
}

// 위와 같되, ssh 설정을 읽지 못했으면 null 이다
export function resolvedHost(host: string, cwd?: string): string | null {
  if (!/^[a-z\d][\w.-]*$/i.test(host)) return null
  let name = hostnames.get(host)
  if (name === undefined) {
    name = run(["ssh", "-G", host], { cwd }).stdout.match(/^hostname (\S+)$/m)?.[1] ?? null
    hostnames.set(host, name)
  }
  return name
}

// 원격 URL(https://<호스트>/... 또는 git@<호스트>:...)의 호스트. 읽지 못하면 undefined 다.
export function remoteHost(origin: string): string | undefined {
  return origin.match(/^\w+:\/\/(?:[^@/]+@)?([^/:]+)/)?.[1] ?? origin.match(/^(?:[^@/:]+@)?([^/:]+):[^/]/)?.[1]
}
