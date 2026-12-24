// 두 접속 이름이 같은 서버를 가리키는지 본다. 별칭 대신 IP 로 접속해도 설정을 찾기 위해서다.
//
// 1. 이름이 같거나 `ssh -G` 가 푼 주소, 포트, 경유지가 같으면 같은 서버다.
// 2. 아니면 접속한 서버의 호스트 공개 키와 이 컴퓨터의 known_hosts 에 있는 상대 이름의 키를 비교한다.
// 3. 비교할 키가 없으면 "모름" 이다. "다름" 으로 넘기면 설정이 지키는 것이 정리 후보가 된다.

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

function knownKeys(e: Endpoint): Map<string, Set<string>> {
  const name = e.keyAlias ?? (e.port === "22" ? e.host : `[${e.host}]:${e.port}`)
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
  if (reached.host === null) {
    if (theirs.port === "22" && theirs.via === "|" && (LOCAL_NAMES.has(theirs.host) || theirs.host === reached.hostname.toLowerCase())) return "same"
  } else {
    const ours = endpointOf(reached.host)
    if (ours && ours.host === theirs.host && ours.port === theirs.port && ours.via === theirs.via) return "same"
  }
  return compareKeys(reached.keys, knownKeys(theirs))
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
