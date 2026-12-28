// 회사 저장소인지 판정하는 한 곳. 머신 설정 work.hosts(git 원격의 호스트)와 work.paths(폴더)로 본다.
// worker 자리를 나누는 곳(lib/machine/machine-capacity.ts), 차례(lib/machine/launch-turn.ts), 클라우드에 보내지 않는 확인(lib/cloud/records.ts 의 cloudOff, lib/cloud/gate.ts 의 cloudRepo)이 모두 이 판정을 쓴다.
// 설계: docs/features/orch/machine-load/design.md 의 「출근 모드」.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { ConfigError } from "../../core/config.ts"
import { real } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { expandUser } from "../paths.ts"
import { run } from "../proc.ts"
import { workSettings, type WorkSettings } from "./machine-config.ts"

// unknown 은 원격이나 별칭을 읽지 못한 것이다. unsure 는 읽었지만 그 주소가 회사 호스트가 아니라고 확신할 수 없는 것이다(IP 주소, 점 없는 이름, 다른 설정을 쓰는 ssh 명령).
// 둘 다 클라우드로 보내지 않는다. 맥의 자리에서는 unsure 만 개인으로 센다. 흔한 개인 저장소가 여기 들어, 회사로 보면 개인 상한이 풀린다
export type RepoKind = "work" | "personal" | "unsure" | "unknown"

const inside = (path: string, folder: string): boolean => {
  const root = real(expandUser(folder)).replace(/\/+$/, "")
  return path === root || path.startsWith(`${root}/`)
}

type Address = { host: string; user?: string; port?: string; ssh: boolean }

// 원격 주소를 나눈다. gh 를 부를 주소를 읽는 remoteHost 와 달리 git 이 받는 꼴을 모두 읽고, 모르는 꼴은 null 이다
function addressOf(url: string): Address | "local" | null {
  if (/^file:/i.test(url) || /^[./~]/.test(url) || !url.includes(":")) return "local"
  const [, scheme, user, host, port] = /^([a-z][a-z\d+.-]*):\/\/(?:([^@/]*)@)?([^/:@]+)(?::(\d+))?(?:\/|$)/i.exec(url) ?? []
  if (scheme) return { host, port, user, ssh: /ssh/i.test(scheme) }
  if (url.includes("://")) return null
  const scp = /^(?:([^@/:]+)@)?([^/:@]+):(?!:)/.exec(url)
  return scp ? { user: scp[1], host: scp[2], ssh: true } : null
}

// ssh 를 다른 설정으로 부르게 했으면 `ssh -G` 의 답이 실제와 다를 수 있다. 열쇠만 고른 명령은 호스트를 바꾸지 않는다.
// Codex worker 의 워크트리에는 orch 가 IdentityAgent 를 적는다(lib/launch/ssh-agent.ts)
const WORD = "(?:'[^'\\n]*'|\"[^\"$`\\\\\\n]*\"|[^\\s'\"$`\\\\;&|<>()])+"
const PLAIN_SSH = new RegExp(`^(?:[^\\s'"$]*/)?ssh(?:\\s+(?:-i\\s*${WORD}|-o\\s*(?=['"]?(?:IdentitiesOnly|IdentityAgent)=)${WORD}))*$`)

function plainSsh(dir: string): boolean {
  if (process.env.GIT_SSH_COMMAND === undefined && process.env.GIT_SSH !== undefined) return PLAIN_SSH.test(process.env.GIT_SSH)
  if (process.env.GIT_SSH_COMMAND !== undefined) return PLAIN_SSH.test(process.env.GIT_SSH_COMMAND.trim())
  const set = git(dir, ["config", "--get", "core.sshCommand"])
  return set.code === 1 || (set.code === 0 && PLAIN_SSH.test(set.stdout.trim()))
}

// `ssh -G` 에 그대로 넘겨도 되는 글자만 든 주소인지
const askable = ({ host, user }: Address): boolean => /^[a-z\d][\w.-]*$/i.test(host) && (user === undefined || /^[a-z\d_][\w.-]*$/i.test(user))

// ssh 설정의 별칭을 실제 호스트로 푼다. `Match` 는 사용자와 포트에 따라 다른 호스트를 고를 수 있어 함께 준다. 풀지 못하면 null 이다.
// 상주 루프는 오래 돌아 그 사이 ssh 설정이 바뀔 수 있다. 답은 한 번의 판정 안에서만 다시 쓴다
function sshHost({ host, user, port }: Address, dir: string, resolved: Map<string, string | null>): string | null {
  const argv = ["ssh", "-G", ...(port ? ["-p", port] : []), ...(user ? ["-l", user] : []), host]
  const key = [dir, ...argv].join(" ")
  let name = resolved.get(key)
  if (name === undefined) {
    const done = run(argv, { cwd: dir })
    name = (done.code === 0 && done.stdout.match(/^hostname (\S+)$/m)?.[1]) || null
    resolved.set(key, name)
  }
  return name
}

// 주소 하나의 판정
function addressKind(url: string, hosts: Set<string>, dir: string, resolved: Map<string, string | null>): RepoKind {
  const address = addressOf(url)
  if (address === "local") return "personal"
  // 읽지 못하는 꼴은 풀어 보지 않는다. 글에 회사 호스트의 이름이 있으면 회사 저장소다
  if (address === null || (address.ssh && !askable(address)))
    return url
      .toLowerCase()
      .split(/[^\w.-]+/)
      .some((word) => hosts.has(word))
      ? "work"
      : "unsure"
  if (hosts.has(address.host.toLowerCase())) return "work"
  const name = (address.ssh ? sshHost(address, dir, resolved) : address.host)?.toLowerCase()
  if (name === undefined) return "unknown"
  if (hosts.has(name)) return "work"
  return name.includes(".") && !/^[\d.]+$/.test(name) && (!address.ssh || plainSsh(dir)) ? "personal" : "unsure"
}

// 저장소의 폴더. 부른 워크트리, 주 checkout, 연결 워크트리다. 대기열은 주 checkout 으로 부르므로, 모두 보아야 띄울 때와 시작할 때의 판정이 같다.
// remotes 는 그 가운데 원격을 읽을 곳이다. 자기 git 설정(config.worktree)이 없는 연결 워크트리는 주 checkout 과 원격이 같다.
// `.git` 파일이 없는 워크트리는 치우다 남은 폴더라 건너뛴다. 위치를 적은 기록이 없는 것도 git 이 치울 것으로 보는 워크트리라 건너뛰지만,
// 자기 git 설정이 있으면 원격을 확인할 수 없어 broken 이다
function placesOf(given: string): { places: Set<string>; remotes: Set<string>; broken: boolean } {
  const main = mainCheckout(given)
  const places = new Set([real(given), main])
  const remotes = new Set(places)
  let broken = false
  const dir = join(main, ".git", "worktrees")
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const own = existsSync(join(dir, name, "config.worktree"))
    try {
      // 상대 경로로 적는 git 설정도 있다
      const link = resolve(dir, name, readFileSync(join(dir, name, "gitdir"), "utf8").trim())
      if (!existsSync(link)) continue
      const place = real(dirname(link))
      places.add(place)
      if (own) remotes.add(place)
    } catch {
      broken ||= own
    }
  }
  return { places, remotes, broken }
}

// 원격 가운데 하나라도 회사 호스트면 회사 저장소다. 개인 복사본의 upstream 이 회사 저장소여도 코드는 회사의 것이다.
// 하나라도 확인하지 못했으면 나머지를 마저 본 뒤 unknown 이나 unsure 다
export function repoKind(given: string, settings: Pick<WorkSettings, "hosts" | "paths">): RepoKind {
  const { places, remotes, broken } = placesOf(given)
  if (settings.paths.some((folder) => [...places].some((place) => inside(place, folder)))) return "work"
  if (settings.hosts.length === 0) return broken ? "unknown" : "personal"
  const hosts = new Set(settings.hosts.map((host) => host.toLowerCase()))
  const resolved = new Map<string, string | null>()
  const kinds = new Set<RepoKind>(broken ? ["unknown"] : [])
  for (const place of remotes) {
    const listed = git(place, ["remote"])
    if (listed.code !== 0) kinds.add("unknown")
    for (const name of listed.code === 0 ? listed.stdout.split("\n").filter(Boolean) : []) {
      // 한 이름에 주소가 여럿일 수 있고, 올리는 주소는 받는 주소와 다를 수 있다
      for (const push of [[], ["--push"]]) {
        const read = git(place, ["remote", "get-url", ...push, "--all", name])
        const urls = read.code === 0 ? read.stdout.split("\n").filter(Boolean) : []
        if (urls.length === 0) kinds.add("unknown")
        for (const url of urls) kinds.add(addressKind(url, hosts, place, resolved))
        if (kinds.has("work")) return "work"
      }
    }
  }
  return kinds.has("unknown") ? "unknown" : kinds.has("unsure") ? "unsure" : "personal"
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
  if (kind !== "work") return { reason: "git 원격의 호스트를 확인하지 못해 회사 저장소일 수 있다" }
  return { reason: "회사 저장소라 클라우드로 보내지 않는다(머신 설정 work.hosts, work.paths)", work: true }
}
