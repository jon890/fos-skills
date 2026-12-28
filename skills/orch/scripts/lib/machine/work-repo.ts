// 저장소가 회사 것인지, 클라우드로 보내도 되는 개인 저장소인지 판정하는 한 곳. 두 물음의 답은 서로 반대가 아니다.
//
//   repoKind        맥의 자리와 차례를 나눈다. 머신 설정 work.hosts(git 원격의 호스트)와 work.paths(폴더)에 맞으면 회사 저장소다
//   workRepoBlock   클라우드로 보내지 않을 이유. git 이 쓰는 원격 주소가 모두 정확히 github.com 이라고 확인한 저장소만 보낸다.
//                   회사 목록에 없다는 것은 근거가 아니다. 다르게 적힌 이름과 풀지 못한 별칭은 하나씩 맞히지 않고 맥에 남긴다
//
// 자리(lib/machine/machine-capacity.ts), 대기 목록의 차례(lib/launch/launch-queue.ts), 클라우드의 확인(lib/cloud/records.ts 의 cloudOff, lib/cloud/gate.ts 의 cloudRepo)이 쓴다.
// 설계: docs/features/orch/machine-load/design.md 의 「출근 모드」.
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { ConfigError } from "../../core/config.ts"
import { real } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { expandUser } from "../paths.ts"
import { run } from "../proc.ts"
import { workSettings, type WorkSettings } from "./machine-config.ts"

// unknown 은 원격이나 ssh 별칭을 읽지 못한 것이다
export type RepoKind = "work" | "personal" | "unknown"
type Rules = Pick<WorkSettings, "hosts" | "paths">

const CLOUD_HOST = "github.com"

const inside = (path: string, folder: string): boolean => {
  const root = real(expandUser(folder)).replace(/\/+$/, "")
  return path === root || path.startsWith(`${root}/`)
}

// ---- 원격 -------------------------------------------------------------------------------------------------------

// 저장소의 활성 워크트리(부른 곳과 주 checkout 포함). 대기열은 주 checkout 으로 부르므로, 모두 보아야 띄울 때와 시작할 때의 판정이 같다.
// `.git` 이 없는 것은 치우다 남은 폴더라 뺀다.
// lost 는 어디인지 읽지 못한 워크트리가 있는 것이다. git 이 만들거나 지우는 순간에도 그렇다. hidden 은 `.git` 이 폴더가 아니라(서브모듈 등) 연결 워크트리를 찾을 수 없는 것이다
type Worktrees = { places: Set<string>; lost: boolean; hidden: boolean }

function worktreesOf(given: string): Worktrees {
  const main = mainCheckout(given)
  const places = new Set([main, real(given)])
  const hidden = statSync(join(main, ".git"), { throwIfNoEntry: false })?.isDirectory() !== true
  const dir = join(main, ".git", "worktrees")
  let lost = false
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch (error) {
    // 연결 워크트리가 없으면 폴더도 없다
    lost = !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
  }
  for (const name of names) {
    try {
      // 상대 경로로 적는 git 설정도 있다
      const link = resolve(dir, name, readFileSync(join(dir, name, "gitdir"), "utf8").trim())
      // 없는 것과 권한 등으로 볼 수 없는 것은 다르다. 볼 수 없으면 예외라 lost 다
      if (statSync(link, { throwIfNoEntry: false })) places.add(real(dirname(link)))
    } catch {
      lost = true
    }
  }
  return { places, lost, hidden }
}

type Remotes = Worktrees & { urls: { url: string; dir: string }[]; read: boolean }

// 워크트리마다 원격 이름을 읽고, 이름마다 받는 주소와 올리는 주소를 모두 읽는다. insteadOf, config.worktree, includeIf 는 git 이 이미 적용한 값이다.
// `git remote -v` 는 쓰지 않는다. 받는 주소가 여럿이고 올리는 주소가 따로 있으면 첫 받는 주소만 낸다.
// 이름 앞의 `--` 는 하이픈으로 시작하는 이름을 옵션으로 읽지 않게 한다
function remotesOf(given: string): Remotes {
  const found: Remotes = { ...worktreesOf(given), urls: [], read: true }
  for (const dir of found.places) {
    const listed = git(dir, ["remote"])
    if (listed.code !== 0) found.read = false
    for (const name of listed.code === 0 ? listed.stdout.split("\n").filter(Boolean) : []) {
      for (const push of [[], ["--push"]]) {
        const all = git(dir, ["remote", "get-url", ...push, "--all", "--", name])
        const urls = all.code === 0 ? all.stdout.split("\n").filter(Boolean) : []
        if (urls.length === 0) found.read = false
        found.urls.push(...urls.map((url) => ({ url, dir })))
      }
    }
  }
  return found
}

// ---- 주소의 호스트 ----------------------------------------------------------------------------------------------

type Address = { host: string; user?: string; port?: string; ssh: boolean }

// 네트워크 주소를 나눈다. 드문 꼴은 풀지 않고 null 이다
function addressOf(url: string): Address | null {
  const [, scheme, user, host, port] = /^(https|(?:git\+)?ssh):\/\/(?:([\w.:%+-]*)@)?([\w.-]+)(?::(\d+))?\//i.exec(url) ?? []
  if (scheme) return { host, user, port, ssh: scheme.toLowerCase() !== "https" }
  const scp = /^(?:([\w.-]+)@)?([\w.-]+):(?!\/\/|:)/.exec(url)
  return scp ? { user: scp[1], host: scp[2], ssh: true } : null
}

type Resolve = (address: Address) => string | null

// ssh 설정의 별칭을 실제 호스트로 푼다. `Match` 는 사용자와 포트에 따라 다른 호스트를 고를 수 있어 함께 준다. 풀지 못하면 null 이다.
// 상주 루프는 오래 돌아 그 사이 ssh 설정이 바뀔 수 있다. 답은 한 번의 판정 안에서만 다시 쓴다
function resolver(): Resolve {
  const answers = new Map<string, string | null>()
  return ({ host, user, port }) => {
    if (host.startsWith("-") || user?.startsWith("-")) return null
    const argv = ["ssh", "-G", ...(port ? ["-p", port] : []), ...(user ? ["-l", user] : []), host]
    const key = argv.join(" ")
    let name = answers.get(key)
    if (name === undefined) {
      const done = run(argv)
      name = (done.code === 0 && done.stdout.match(/^hostname (\S+)$/m)?.[1]) || null
      answers.set(key, name)
    }
    return name
  }
}

// ---- 맥의 자리 --------------------------------------------------------------------------------------------------

function kindOf({ places, urls, read }: Remotes, settings: Rules, hostOf: Resolve): RepoKind {
  if (settings.paths.some((folder) => [...places].some((place) => inside(place, folder)))) return "work"
  if (settings.hosts.length === 0) return "personal"
  const hosts = new Set(settings.hosts.map((host) => host.toLowerCase()))
  const isWork = (host: string) => hosts.has(host.toLowerCase().replace(/\.+$/, ""))
  let known = read
  for (const { url } of urls) {
    const address = addressOf(url)
    // 풀지 않은 꼴은 글에 회사 호스트의 이름이 있는지만 본다
    if (address ? isWork(address.host) : url.split(/[^\w.-]+/).some(isWork)) return "work"
    if (!address?.ssh) continue
    const host = hostOf(address)
    if (host === null) known = false
    else if (isWork(host)) return "work"
  }
  return known ? "personal" : "unknown"
}

// 원격 가운데 하나라도 회사 호스트면 회사 저장소다. 개인 복사본의 upstream 이 회사 저장소여도 코드는 회사의 것이다
export const repoKind = (repo: string, settings: Rules): RepoKind => kindOf(remotesOf(repo), settings, resolver())

// ---- 클라우드 ---------------------------------------------------------------------------------------------------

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

// 원격이 모두 정확히 github.com 이면 null 이다. settled 는 원격을 다 읽고 정한 답이라 기다려도 풀리지 않는 것이다
function notGithub({ urls, read, lost, hidden }: Remotes, hostOf: Resolve): { settled: boolean } | null {
  const hosts = urls.map(({ url, dir }) => {
    const address = addressOf(url)
    if (!address?.ssh) return address?.port === undefined ? (address?.host ?? "") : ""
    const host = hostOf(address)
    return host === null || plainSsh(dir) ? host : ""
  })
  if (read && !lost && !hidden && hosts.length > 0 && hosts.every((host) => host === CLOUD_HOST)) return null
  return { settled: read && !lost && !hosts.includes(null) }
}

const CONFIG_FIX = "머신 설정의 work 절을 고친다(`orch config show work --machine`)"

// 회사 저장소이거나 개인 저장소라고 확인하지 못해 클라우드로 보내지 않는 이유. 출근 모드가 꺼져 있어도 본다. 회사 목록이 비어 있으면 나누지 않아 null 이다.
// 설정이 틀렸으면 막고 고칠 방법(fix)을 준다. settled 면 기다려도 풀리지 않는다
export function workRepoBlock(repo: string): { reason: string; work?: true; settled?: true; fix?: string } | null {
  let settings: WorkSettings
  try {
    settings = workSettings()
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return { reason: `회사 저장소인지 확인하지 못했다: ${error.message}`, fix: CONFIG_FIX }
  }
  if (!settings.split) return null
  const remotes = remotesOf(repo)
  const hostOf = resolver()
  if (kindOf(remotes, settings, hostOf) === "work") return { reason: "회사 저장소라 클라우드로 보내지 않는다(머신 설정 work.hosts, work.paths)", work: true, settled: true }
  const other = notGithub(remotes, hostOf)
  if (!other) return null
  const reason = `개인 저장소라고 확인하지 못해 클라우드로 보내지 않는다(워크트리마다 git 원격이 모두 ${CLOUD_HOST} 여야 한다)`
  return { reason, ...(other.settled ? { settled: true } : {}) }
}
