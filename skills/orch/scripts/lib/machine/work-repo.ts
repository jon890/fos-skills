// 저장소가 회사 것인지, 클라우드로 보내도 되는 개인 저장소인지 판정하는 한 곳. 두 물음의 답은 서로 반대가 아니다.
//
//   repoKind        맥의 자리와 차례를 나눈다. 머신 설정 work.hosts(git 원격의 호스트)와 work.paths(폴더)에 맞으면 회사 저장소다
//   workRepoBlock   클라우드로 보내지 않을 이유. git 이 쓰는 원격 주소가 모두 정확히 github.com 이라고 확인한 저장소만 보낸다.
//                   회사 목록에 없다는 것은 근거가 아니다. 다르게 적힌 이름과 풀지 못한 별칭은 하나씩 맞히지 않고 맥에 남긴다
//
// 같은 구간(withRepoReads) 안에서는 한 번 읽은 워크트리를 다시 읽지 않는다. 구간은 루프의 틱 하나나 명령 하나다.
// 자리(lib/machine/machine-capacity.ts), 대기 목록의 차례(lib/launch/launch-queue.ts), 클라우드의 확인(lib/cloud/records.ts 의 cloudOff, lib/cloud/gate.ts 의 cloudRepo)이 쓴다.
// 설계: docs/features/orch/machine-load/design.md 의 「출근 모드」.
import { AsyncLocalStorage } from "node:async_hooks"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { ConfigError } from "../../core/config.ts"
import { real } from "../fs.ts"
import { git, gitMemoKey, mainCheckout } from "../git.ts"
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

// ---- 읽은 것의 기억 ---------------------------------------------------------------------------------------------

// 워크트리 하나에서 읽은 원격 주소. read 가 false 면 읽지 못한 것이 있다. sshCommand 는 core.sshCommand 의 값이고, null 은 정하지 않은 것, 없으면 아직 읽지 않은 것이다
type Read = { urls: string[]; read: boolean; sshCommand?: string | null }

// 다 읽은 답만 넣는다. dirs 는 워크트리마다, configs 는 git 설정 전체가 같은 워크트리끼리(readChecked), hosts 는 ssh 별칭마다의 답이다.
// 워크트리의 목록은 판정할 때마다 새로 본다. 그 사이 만든 워크트리도 빠지지 않는다.
// direct 가 있으면 보내기 직전의 확인이다. 다른 워크트리의 답을 쓰지 않고 워크트리마다 읽으며, 읽는 사이 설정이 바뀌었는지도 모두 본다. 처음 읽은 설정을 워크트리마다 담아 마지막에 비교한다
type Memory = { dirs: Map<string, Read>; configs: Map<string, Read>; hosts: Map<string, string>; direct: Map<string, string> | null }

const memories = new AsyncLocalStorage<Memory>()
const emptyMemory = (): Memory => ({ dirs: new Map(), configs: new Map(), hosts: new Map(), direct: null })
// 구간 밖에서는 판정 하나가 끝나면 버린다. 상주 루프의 부모처럼 오래 도는 프로세스에 옛 답이 남지 않는다
const memoryNow = (): Memory => memories.getStore() ?? emptyMemory()

// action 과 거기서 이어진 비동기 흐름이 읽은 답을 함께 쓴다. 안에서 다시 열면 새로 읽는다
export const withRepoReads = <T>(action: () => T): T => memories.run(emptyMemory(), action)

// 이 구간이 읽은 것을 버리고, action 안에서는 워크트리마다 직접 읽는다. 클라우드로 보내기 직전의 확인(lib/cloud/work-place.ts 의 sendRefusal)이 쓴다.
// 새로 읽은 답은 구간에 남아 뒤의 판정이 쓴다
export function withDirectReads<T>(action: () => T): T {
  const memory = memoryNow()
  for (const answers of [memory.dirs, memory.configs, memory.hosts]) answers.clear()
  return memories.run({ ...memory, direct: new Map() }, action)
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

type Remotes = Worktrees & { urls: { url: string; dir: string; from: Read }[]; read: boolean }

// 원격 이름을 읽고, 이름마다 받는 주소와 올리는 주소를 모두 읽는다. insteadOf, config.worktree, includeIf 는 git 이 이미 적용한 값이다.
// `git remote -v` 는 쓰지 않는다. 받는 주소가 여럿이고 올리는 주소가 따로 있으면 첫 받는 주소만 낸다.
// 이름 앞의 `--` 는 하이픈으로 시작하는 이름을 옵션으로 읽지 않게 한다
function readRemotes(dir: string): Read {
  const listed = git(dir, ["remote"])
  const found: Read = { urls: [], read: listed.code === 0 }
  for (const name of listed.code === 0 ? listed.stdout.split("\n").filter(Boolean) : []) {
    for (const push of [[], ["--push"]]) {
      const all = git(dir, ["remote", "get-url", ...push, "--all", "--", name])
      const urls = all.code === 0 ? all.stdout.split("\n").filter(Boolean) : []
      if (urls.length === 0) found.read = false
      found.urls.push(...urls)
    }
  }
  return found
}

// 이 워크트리에서 git 이 쓰는 설정 전체. git 이 그 워크트리에서 찾고 적용한 값이라 config.worktree 와 includeIf 의 차이가 여기에 드러난다.
// 읽지 못하면 null 이다. 비밀값이 들 수 있어 어디에도 내지 않는다
function configOf(dir: string): string | null {
  const all = git(dir, ["config", "--list", "--show-scope", "--show-origin", "-z"])
  return all.code === 0 ? all.stdout : null
}

// 같은 저장소의 두 연결 워크트리에서 이 글이 같으면 원격 주소와 core.sshCommand 의 답도 같다. 옛 방식의 원격 파일(.git/remotes)은 공용 폴더에 있다.
// null 이면 다른 워크트리와 답을 나누지 않는다. `git config` 는 저장소를 찾지 못해도 성공하므로, 저장소의 첫 설정 파일이 주 checkout 의 것이 아닌 출력(깨진 워크트리, 다른 저장소로 바뀐 폴더)이 그렇다.
// 있는지만 보면 주 checkout 의 설정을 include 한 다른 저장소를 놓친다. git 은 include 한 파일을 부른 파일보다 뒤에 낸다.
// UTF-8 이 아닌 바이트는 읽으면서 모두 같은 글자가 되어 다른 설정이 같아 보인다. 그 글자가 있어도 null 이다.
// config.worktree 의 자리는 워크트리마다 달라 빼고 내용만 비교한다
function shareKey(config: string, main: string): string | null {
  const [, own] = /(?:^|\0)local\0file:([^\0]*)\0/.exec(config) ?? []
  if (own !== join(main, ".git", "config") || config.includes("\uFFFD")) return null
  return `${main}\0${config.replace(/(^|\0)worktree\0file:[^\0]*\0/g, "$1worktree\0\0")}`
}

// 설정이 같은 다른 워크트리의 답을 쓰거나, 읽어서 그 답으로 남긴다. direct 면 나누지 않고 읽기만 한다.
// 읽는 사이 브랜치나 설정이 바뀌면 읽은 주소가 지금의 것이 아닐 수 있다. 앞뒤의 설정이 다르면(하나만 읽은 것도) 원격을 읽지 못한 것으로 답하고, 다음 판정이 다시 읽는다. direct 면 둘 다 읽지 못해도 그렇다.
// 주 checkout 의 설정 파일은 상대 경로로 나와 나눌 수는 없지만, 같은 폴더의 앞뒤는 비교할 수 있다
function readChecked(dir: string, main: string, memory: Memory): Read {
  const config = configOf(dir)
  const key = config === null || memory.direct ? null : shareKey(config, main)
  const known = key === null ? undefined : memory.configs.get(key)
  if (known) return known
  const from = readRemotes(dir)
  if (configOf(dir) !== config || (config === null && memory.direct)) return { ...from, read: false }
  if (config === null) return from
  memory.direct?.set(dir, config)
  // 같은 키가 여럿이면 마지막 값이 `git config --get` 의 답이다. 값 없이 키만 적은 것은 빈 값이다
  const command = [...config.matchAll(/\0core\.sshcommand(?:\n([^\0]*))?(?=\0)/g)].at(-1)
  from.sshCommand = command ? (command[1] ?? "").trim() : null
  if (key !== null && from.read) memory.configs.set(key, from)
  return from
}

// 모든 워크트리를 읽은 뒤에도 워크트리의 목록과 설정이 처음 읽은 것과 같은지. 나중 워크트리를 읽는 동안 앞의 것이 바뀐 것을 잡는다.
// readChecked 의 앞뒤 비교를 이것으로 합치지 않는다. 원격을 읽는 동안만 다른 브랜치였다가 돌아온 워크트리는 여기서는 같아 보인다
function unchanged(given: string, { places }: Worktrees, configs: Map<string, string>): boolean {
  for (const [dir, config] of configs) if (configOf(dir) !== config) return false
  const now = worktreesOf(given)
  return !now.lost && now.places.size === places.size && [...now.places].every((dir) => places.has(dir))
}

function remotesOf(given: string, memory: Memory): Remotes {
  const found: Remotes = { ...worktreesOf(given), urls: [], read: true }
  const [main] = found.places
  for (const dir of found.places) {
    const key = gitMemoKey(dir)
    let from = memory.dirs.get(key)
    if (!from) {
      // 답을 나눌 연결 워크트리가 둘은 있어야 줄어든다. 보내기 직전에는 주 checkout 까지 모두 앞뒤를 비교한다
      from = memory.direct || (dir !== main && found.places.size > 2) ? readChecked(dir, main, memory) : readRemotes(dir)
      if (from.read) memory.dirs.set(key, from)
    }
    found.read &&= from.read
    for (const url of from.urls) found.urls.push({ url, dir, from })
  }
  if (memory.direct && found.read && !unchanged(given, found, memory.direct)) {
    found.read = false
    memory.dirs.clear()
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
// 풀지 못한 답은 이 판정 안에서만 다시 쓴다
function resolver(memory: Memory): Resolve {
  const failed = new Set<string>()
  return ({ host, user, port }) => {
    if (host.startsWith("-") || user?.startsWith("-")) return null
    const argv = ["ssh", "-G", ...(port ? ["-p", port] : []), ...(user ? ["-l", user] : []), host]
    const key = argv.join(" ")
    const known = memory.hosts.get(key)
    if (known !== undefined || failed.has(key)) return known ?? null
    const done = run(argv)
    const name = (done.code === 0 && done.stdout.match(/^hostname (\S+)$/m)?.[1]) || null
    if (name === null) failed.add(key)
    else memory.hosts.set(key, name)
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
export function repoKind(repo: string, settings: Rules): RepoKind {
  const memory = memoryNow()
  return kindOf(remotesOf(repo, memory), settings, resolver(memory))
}

// ---- 클라우드 ---------------------------------------------------------------------------------------------------

// ssh 를 다른 설정으로 부르게 했으면 `ssh -G` 의 답이 실제와 다를 수 있다. 열쇠만 고른 명령은 호스트를 바꾸지 않는다.
// Codex worker 의 워크트리에는 orch 가 IdentityAgent 를 적는다(lib/launch/ssh-agent.ts)
const WORD = "(?:'[^'\\n]*'|\"[^\"$`\\\\\\n]*\"|[^\\s'\"$`\\\\;&|<>()])+"
const PLAIN_SSH = new RegExp(`^(?:[^\\s'"$]*/)?ssh(?:\\s+(?:-i\\s*${WORD}|-o\\s*(?=['"]?(?:IdentitiesOnly|IdentityAgent)=)${WORD}))*$`)

function plainSsh(dir: string, from: Read): boolean {
  if (process.env.GIT_SSH_COMMAND === undefined && process.env.GIT_SSH !== undefined) return PLAIN_SSH.test(process.env.GIT_SSH)
  if (process.env.GIT_SSH_COMMAND !== undefined) return PLAIN_SSH.test(process.env.GIT_SSH_COMMAND.trim())
  if (from.sshCommand === undefined) {
    const set = git(dir, ["config", "--get", "core.sshCommand"])
    // 1 은 값이 없다는 답이다. 다른 코드는 읽지 못한 것이라 기억하지 않는다
    if (set.code !== 0 && set.code !== 1) return false
    from.sshCommand = set.code === 0 ? set.stdout.trim() : null
  }
  return from.sshCommand === null || PLAIN_SSH.test(from.sshCommand)
}

// 원격이 모두 정확히 github.com 이면 null 이다. settled 는 원격을 다 읽고 정한 답이라 기다려도 풀리지 않는 것이다
function notGithub({ urls, read, lost, hidden }: Remotes, hostOf: Resolve): { settled: boolean } | null {
  const hosts = urls.map(({ url, dir, from }) => {
    const address = addressOf(url)
    if (!address?.ssh) return address?.port === undefined ? (address?.host ?? "") : ""
    const host = hostOf(address)
    return host === null || plainSsh(dir, from) ? host : ""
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
  const memory = memoryNow()
  const remotes = remotesOf(repo, memory)
  const hostOf = resolver(memory)
  if (kindOf(remotes, settings, hostOf) === "work") return { reason: "회사 저장소라 클라우드로 보내지 않는다(머신 설정 work.hosts, work.paths)", work: true, settled: true }
  const other = notGithub(remotes, hostOf)
  if (!other) return null
  const reason = `개인 저장소라고 확인하지 못해 클라우드로 보내지 않는다(워크트리마다 git 원격이 모두 ${CLOUD_HOST} 여야 한다)`
  return { reason, ...(other.settled ? { settled: true } : {}) }
}
