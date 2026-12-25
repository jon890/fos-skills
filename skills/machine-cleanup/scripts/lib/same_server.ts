// 두 접속 이름이 같은 서버를 가리키는지 본다. 별칭 대신 IP 로 접속해도 설정을 찾기 위해서다.
//
// 1. 이름이 같거나 `ssh -G` 가 푼 주소, 포트, 경유지가 같으면 같은 서버다.
// 2. 아니면 접속한 서버의 호스트 키를 이 컴퓨터의 known_hosts 에 있는 상대 이름의 키와 비교한다. 접속한 서버의 키는 두 곳에서 얻는다.
//    서버의 공개 키 파일과, 접속한 이름으로 known_hosts 에 있는 키다. 둘이 서로 다르면 어느 쪽도 믿지 않는다.
// 3. 비교할 키가 없거나 근거가 어긋나면 "모름" 이다. "다름" 으로 넘기면 설정이 지키는 것이 정리 후보가 된다.

import { homedir } from "node:os"
import { runText } from "../io.ts"

export type Answer = "same" | "different" | "unknown"
export type Endpoint = { host: string; port: string; user: string; via: string; keyAlias: string | null; knownHosts: string[] }

const LOCAL_NAMES = new Set(["localhost", "127.0.0.1", "::1"])

export function parseEndpoint(text: string, home: string): Endpoint | null {
  const values = new Map<string, string>()
  for (const line of text.split("\n")) {
    const sp = line.indexOf(" ")
    if (sp > 0 && !values.has(line.slice(0, sp))) values.set(line.slice(0, sp), line.slice(sp + 1).trim())
  }
  const get = (key: string) => {
    const v = values.get(key)
    return v === undefined || v === "none" ? "" : v
  }
  if (!get("hostname")) return null
  return {
    host: get("hostname").toLowerCase(),
    port: get("port") || "22",
    user: get("user"),
    via: [get("proxyjump"), get("proxycommand")].join("|"),
    keyAlias: get("hostkeyalias") || null,
    knownHosts: `${get("userknownhostsfile")} ${get("globalknownhostsfile")}`
      .split(/\s+/)
      .filter(Boolean)
      .map((f) => (f.startsWith("~/") ? `${home}/${f.slice(2)}` : f)),
  }
}

// ssh 설정을 풀기만 한다. 접속하지 않는다
export function endpointOf(name: string): Endpoint | null {
  const done = runText(["ssh", "-G", name], { timeoutSec: 20, closeStdin: true })
  return done.failure || done.code !== 0 ? null : parseEndpoint(done.stdout, process.env.HOME || homedir())
}

// 공개 키 파일이나 known_hosts 줄에서 [종류, 키] 를 모은다. @revoked, @cert-authority 줄은 서버의 키가 아니다
export function parseKeys(text: string): Map<string, Set<string>> {
  const keys = new Map<string, Set<string>>()
  for (const line of text.split("\n")) {
    if (line.startsWith("#") || line.startsWith("@")) continue
    const m = /(?:^|\s)((?:ssh|ecdsa|sk)-[A-Za-z0-9@.-]+)\s+([A-Za-z0-9+/]{40,}={0,3})(?:\s|$)/.exec(line)
    if (m) keys.set(m[1], (keys.get(m[1]) ?? new Set()).add(m[2]))
  }
  return keys
}

// known_hosts 에서 찾는 이름
const knownName = (e: Endpoint): string => e.keyAlias ?? (e.port === "22" ? e.host : `[${e.host}]:${e.port}`)

function knownKeys(e: Endpoint): Map<string, Set<string>> {
  const name = knownName(e)
  return parseKeys(e.knownHosts.map((file) => runText(["ssh-keygen", "-F", name, "-f", file], { timeoutSec: 20, closeStdin: true }).stdout).join("\n"))
}

export function compareKeys(a: Map<string, Set<string>>, b: Map<string, Set<string>>): Answer {
  let shared = false
  for (const [type, keys] of a) {
    const other = b.get(type)
    if (!other) continue
    shared = true
    for (const k of keys) if (other.has(k)) return "same"
  }
  return shared ? "different" : "unknown"
}

// 접속한 컴퓨터. keys 는 그 컴퓨터에서 읽은 호스트 공개 키다
export type Reached = { host: string | null; hostname: string; keys: Map<string, Set<string>> }

function compareName(reached: Reached, name: string): Answer {
  if (reached.host === name) return "same"
  const theirs = endpointOf(name)
  if (!theirs) return "unknown"
  const known = knownKeys(theirs)
  const byFile = compareKeys(reached.keys, known)
  if (reached.host === null) {
    const direct = theirs.port === "22" && theirs.via === "|"
    if (direct && LOCAL_NAMES.has(theirs.host)) return "same"
    // 호스트 이름은 여러 서버가 같을 수 있다. 키가 다르면 믿지 않는다
    if (direct && theirs.host === reached.hostname.toLowerCase()) return byFile === "different" ? "unknown" : "same"
    return byFile
  }
  const ours = endpointOf(reached.host)
  if (!ours) return byFile
  if (ours.host === theirs.host && ours.port === theirs.port) {
    if (ours.via === theirs.via) return "same"
    // 경유지만 다르면 서로 다른 망의 같은 사설 주소일 수 있다. known_hosts 도 한 이름으로 섞여 있어 가리지 못한다
    if (knownName(ours) === knownName(theirs)) return "unknown"
  }
  const oursKnown = knownKeys(ours)
  const byKnown = compareKeys(oursKnown, known)
  if (byFile === "same" || byKnown === "same") return "same"
  if (compareKeys(reached.keys, oursKnown) === "different") return "unknown"
  return byFile === "different" || byKnown === "different" ? "different" : "unknown"
}

// 이름 하나라도 같으면 같은 서버다. 호스트 키가 하나라도 다르다고 확인됐으면 다른 서버다
export function sameServer(reached: Reached, names: string[]): Answer {
  const answers = new Set<Answer>()
  for (const name of names) {
    const answer = compareName(reached, name)
    if (answer === "same") return "same"
    answers.add(answer)
  }
  return answers.has("different") ? "different" : "unknown"
}
