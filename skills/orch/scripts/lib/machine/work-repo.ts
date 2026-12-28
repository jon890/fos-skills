// 회사 저장소인지 판정하는 한 곳. 머신 설정 work.hosts(git 원격의 호스트)와 work.paths(폴더)로 본다.
// worker 자리를 나누는 곳(lib/machine/machine-capacity.ts), 차례(lib/machine/launch-turn.ts), 클라우드에 보내지 않는 확인(lib/cloud/records.ts 의 cloudOff, lib/cloud/gate.ts 의 cloudRepo)이 모두 이 판정을 쓴다.
// 설계: docs/features/orch/machine-load/design.md 의 「출근 모드」.
import { ConfigError } from "../../core/config.ts"
import { real } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { resolvedHost } from "../github/gh-host.ts"
import { expandUser } from "../paths.ts"
import { workSettings, type WorkSettings } from "./machine-config.ts"

// unknown 은 git 원격을 읽지 못해 모르는 것이다
export type RepoKind = "work" | "personal" | "unknown"

const inside = (path: string, folder: string): boolean => {
  const root = real(expandUser(folder)).replace(/\/+$/, "")
  return path === root || path.startsWith(`${root}/`)
}

// 원격 주소의 호스트. gh 를 부를 주소를 읽는 remoteHost 와 달리 git 이 받는 꼴을 모두 읽고, 모르는 꼴은 null 이다. ssh 는 ssh 설정의 별칭일 수 있는 주소다
function hostOf(url: string): { name: string; ssh: boolean } | "local" | null {
  if (/^file:/i.test(url) || /^[./~]/.test(url) || !url.includes(":")) return "local"
  const [, scheme, named] = /^([a-z][a-z\d+.-]*):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:]+)/i.exec(url) ?? []
  if (scheme) return { name: named, ssh: /ssh/i.test(scheme) }
  const scp = /^(?:[^@/:]+@)?([^/:]+):(?!:)/.exec(url)
  return scp ? { name: scp[1], ssh: true } : null
}

// 원격이 여럿이면 하나라도 회사 호스트일 때 회사 저장소다. 개인 복사본의 upstream 이 회사 저장소여도 코드는 회사의 것이다.
// ssh 설정의 별칭은 실제 호스트로 풀어 본다
export function repoKind(given: string, settings: Pick<WorkSettings, "hosts" | "paths">): RepoKind {
  const repo = mainCheckout(given)
  if (settings.paths.some((folder) => inside(repo, folder))) return "work"
  if (settings.hosts.length === 0) return "personal"
  const listed = git(repo, ["remote"])
  if (listed.code !== 0) return "unknown"
  const hosts = new Set(settings.hosts.map((host) => host.toLowerCase()))
  // null 은 어느 호스트인지 모르는 것이다
  const isWork = (url: string): boolean | null => {
    const found = hostOf(url)
    if (found === "local") return false
    if (found === null) return null
    // ssh 설정의 별칭은 대소문자를 가려, 풀 때는 받은 글자 그대로 준다
    const lower = found.name.toLowerCase()
    if (hosts.has(lower)) return true
    if (!found.ssh || lower === "github.com") return false
    const name = resolvedHost(found.name, repo)
    return name === null ? null : hosts.has(name.toLowerCase())
  }
  let unread = false
  for (const name of listed.stdout.split("\n").filter(Boolean)) {
    // 한 이름에 주소가 여럿일 수 있고, 올리는 주소는 받는 주소와 다를 수 있다. 하나라도 읽지 못하면 나머지를 마저 본 뒤 unknown 이다
    for (const push of [[], ["--push"]]) {
      const listed = git(repo, ["remote", "get-url", ...push, "--all", name])
      const urls = listed.code === 0 ? listed.stdout.split("\n").filter(Boolean) : []
      const found = urls.map(isWork)
      if (found.includes(true)) return "work"
      if (found.length === 0 || found.includes(null)) unread = true
    }
  }
  if (unread) return "unknown"
  return "personal"
}

const CONFIG_FIX = "머신 설정의 work 절을 고친다(`orch config show work --machine`)"

// 회사 저장소라 클라우드로 보내지 않는 이유. 출근 모드가 꺼져 있어도 본다. 목록이 비어 있으면 회사 저장소를 알 수 없어 null 이다.
// 설정이나 원격을 읽지 못하면 보내지 않는 쪽으로 막는다. 기다리면 풀릴 수 있는 이유에는 fix 가 없다
export function workRepoBlock(repo: string): { reason: string; work?: true; fix?: string } | null {
  let settings: WorkSettings
  try {
    settings = workSettings()
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return { reason: `회사 저장소인지 확인하지 못했다: ${error.message}`, fix: CONFIG_FIX }
  }
  if (!settings.split) return null
  const kind = repoKind(repo, settings)
  if (kind === "personal") return null
  if (kind === "unknown") return { reason: "git 원격을 읽지 못해 회사 저장소인지 확인하지 못했다" }
  return { reason: "회사 저장소라 클라우드로 보내지 않는다(머신 설정 work.hosts, work.paths)", work: true }
}
