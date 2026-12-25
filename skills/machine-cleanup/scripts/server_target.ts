#!/usr/bin/env node
// 정리할 리눅스 컴퓨터에 접속해 보고, 그 서버의 설정을 찾아 검사한 대상 파일을 쓴다. 이 컴퓨터에서 돈다. 읽기 전용이다.
//
// 사용법:
//   server_target.ts --host NAME [--overlay FILE] --json-out TARGET
//   server_target.ts --local [--overlay FILE] --json-out TARGET
//   server_target.ts --list
//
// --host 는 `ssh NAME` 으로 접속되는 이름이나 주소, --local 은 이 컴퓨터(리눅스)다. 설정이 없어도 된다.
// --list 는 등록된 설정의 접속 이름과 파일 경로만 낸다. 접속하지 않는다.
//
// 설정은 개인 오버레이(overlay_path.ts 가 고르는 파일)의 아래 꼴 줄이 가리키는 파일이다. 서버마다 한 줄씩 둔다.
//   서버 설정: <설정 파일의 절대 경로>
//   <이름> 오버레이: <설정 파일의 절대 경로>      전부터 쓰던 꼴이다. 같은 뜻으로 읽는다
// 설정 줄에서 절대 경로를 읽지 못하면 설정을 찾지 못한 것으로 본다(state 는 error 다).
// 설정 파일 안의 첫 ```json 코드 블록이 값이다. 항목은 lib/server_config.ts 가 검사한다.
// 어느 서버의 설정인지는 값의 `host` 와 `aliases` 로 정한다(lib/same_server.ts). --overlay 를 주면 그 파일만 본다.
//
// 대상 파일의 state
//   ok     이 서버의 설정을 찾았고 형식이 맞다
//   none   등록된 설정이 없거나, 모두 다른 서버의 설정이다
//   error  이 서버의 설정이 틀렸거나, 설정이 있어야 하는데 찾지 못했을 수 있다. 조사만 하고 아무것도 지우지 않는다
// 설정의 사용자와 --host 의 사용자가 다르면 설정의 접속 이름으로 바꿔 접속한다. 설정의 `~/` 가 그 사용자의 홈이다.
//
// 종료 코드: 0 대상 파일을 썼다(ok, none), 1 접속 실패, 2 사용법 오류, 3 대상 파일을 썼지만 state 가 error 다, 4 리눅스가 아니다.

import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { parseArgs } from "node:util"
import { isMain, write } from "./io.ts"
import { findOverlay, moveHint } from "./overlay_path.ts"
import { endpointOf, parseKeys, sameServer, type Reached } from "./lib/same_server.ts"
import { ConfigError, duplicateKey, isHostName, isObj, namesReadable, validate, type Json } from "./lib/server_config.ts"
import { probe, type Probe } from "./lib/server_probe.ts"
import { digest, type Target } from "./lib/server_state.ts"
import { openSession, SessionError } from "./lib/session.ts"

const USAGE = "usage: server_target.ts (--host NAME | --local) [--overlay FILE] --json-out FILE\n       server_target.ts --list\n"

// 줄 앞에 번호, 인용 기호, 서버 이름이 있어도 설정 줄로 읽는다
const SETTING = /서버\s*설정(?:\s*파일)?[*_`]*\s*[:：][*_]*\s*(.*)$/
const OLD_SETTING = /오버레이[*_`]*\s*[:：][*_]*\s*(.+)$/
// 줄이 "서버 설정" 으로 시작하면 설명 문장이 아니라 설정 줄이다
const STRICT = /^\s*(?:[-*+]\s+)?[*_`]*서버\s*설정/
const NAMED = /서버\s*설정/
// 경로로 보이는 값. `docker/npm 은 뺀다` 같은 설명은 아니다
const PATHISH = /^["'`[(<]*(?:\/|~\/|\.{1,2}\/|\$)|\.md\b|^[\w.-]+(?:\/[\w.-]+)+$/
// 줄 안의 절대 경로로 적은 Markdown 파일
const MD_PATH = /(?:^|[\s"'`(|:：<[])((?:\/(?!\/)|~\/)[^\s"'`)|<>\]]+\.md)\b/g

// 줄의 값에서 경로를 읽는다. 백틱이나 따옴표로 감쌌으면 그 안, 아니면 줄 끝까지다
const pathIn = (value: string): string | null => {
  const path = (/^(["'`])(.+?)\1/.exec(value)?.[2] ?? value).trim()
  return /^(?:\/|~\/)/.test(path) ? path : null
}

// 개인 오버레이 본문에서 설정 파일 경로를 모두 찾는다. `~/` 는 이 컴퓨터의 홈으로 푼다.
// 설정 줄인데 절대 경로를 읽지 못한 줄은 bad 다. 말없이 넘기면 설정이 있는 서버를 설정 없는 서버로 다룬다.
// "서버 설정" 으로 시작하지 않는 줄은 설명 문장일 수 있어, 값이 경로처럼 보일 때만 bad 로 본다.
// 그 밖에 적힌 Markdown 파일은 maybe 다. 설정인지는 파일을 읽어야 안다(withMaybe).
// near 는 그 파일이 설정과 얼마나 가까운 자리에 적혔는지다. named 는 "서버 설정" 을 말하는 줄,
// hinted 는 "오버레이" 를 말하는 줄이나 "서버 설정" 제목 아래, other 는 그 밖이다
export type Pointers = { paths: string[]; bad: string[]; maybe: { path: string; near: "named" | "hinted" | "other" }[] }
export function pointers(text: string, home: string): Pointers {
  const full = (path: string): string => (path.startsWith("~/") ? `${home}/${path.slice(2)}` : path)
  const paths = new Set<string>()
  const bad: string[] = []
  const maybe: Pointers["maybe"] = []
  // "서버 설정" 제목의 깊이. 그 절 안이 아니면 0 이다
  let section = 0
  for (const line of text.split(/\r?\n/)) {
    const depth = /^(#{1,6})\s/.exec(line)?.[1].length
    if (depth && NAMED.test(line)) section = depth
    else if (depth && depth <= section) section = 0
    const value = (SETTING.exec(line) ?? OLD_SETTING.exec(line))?.[1]
    const path = value === undefined ? null : pathIn(value)
    if (path) paths.add(full(path))
    else if (value !== undefined && (STRICT.test(line) || PATHISH.test(value))) {
      bad.push(line.trim())
      continue
    }
    // 감싸지 않은 값은 줄 끝까지가 한 경로다. 그 안의 경로를 또 읽지 않는다
    if (path && value!.trim() === path) continue
    for (const m of line.matchAll(MD_PATH)) maybe.push({ path: full(m[1]), near: NAMED.test(line) ? "named" : section || line.includes("오버레이") ? "hinted" : "other" })
  }
  return { paths: [...paths], bad, maybe: maybe.filter((m) => !paths.has(m.path)) }
}

// 설정을 쓰려다 틀린 흔적. json 블록, JSON 항목, host 줄이다
const DRAFT = /^\s*(?:```|~~~)\s*json|(?:^|[{,])\s*"[^"\n]+"\s*:|^\s*host\s*[:=]/im

// 설정 줄의 꼴이 아니어도 본문에 적힌 설정 파일은 등록된 것으로 본다. 등록한 파일이 틀렸으면 readEntry 가 이유를 내고 삭제가 막힌다.
// 말없이 넘기면 그 서버가 설정 없는 서버가 된다. 설정과 무관한 문서 링크만 넘긴다
function withMaybe({ paths, bad, maybe }: Pointers): { paths: string[]; bad: string[] } {
  const isConfig = ({ path, near }: Pointers["maybe"][number]): boolean => {
    if (near === "named") return true
    try {
      const text = readFileSync(path, "utf8")
      return near === "hinted" ? !text.trim() || DRAFT.test(text) : /^```json/m.test(text) && /"host"\s*:/.test(text)
    } catch {
      return near === "hinted"
    }
  }
  return { paths: [...new Set([...paths, ...maybe.filter(isConfig).map((m) => m.path)])], bad: [...new Set(bad)] }
}

// 첫 ```json 블록을 읽는다
export function jsonBlock(text: string): unknown {
  const m = /^```json[ \t]*\r?\n([\s\S]*?)^```/m.exec(text)
  if (!m) throw new ConfigError("```json 코드 블록이 없다")
  let value: unknown
  try {
    value = JSON.parse(m[1])
  } catch (error) {
    throw new ConfigError(`JSON 을 읽지 못했다: ${(error as Error).message}`)
  }
  const twice = duplicateKey(m[1])
  if (twice !== null) throw new ConfigError(`같은 항목이 두 번 있다: ${twice}`)
  return value
}

// 설정 파일 하나. names 가 없으면 어느 서버의 설정인지 모른다. 이름을 읽는 항목이 틀렸으면 namesError 가 있다
type Entry = { path: string; names: string[] | null; value?: unknown; error?: string; namesError?: string }

const problemOf = (value: Json): string => {
  try {
    validate(value)
    return ""
  } catch (error) {
    return (error as Error).message.split("\n").join(" / ")
  }
}

const badLine = (line: string): Entry => ({ path: "개인 오버레이", names: null, error: `설정 줄에서 절대 경로를 읽지 못했다(${line})` })

function readEntry(path: string): Entry {
  try {
    const value = jsonBlock(readFileSync(path, "utf8"))
    if (!isObj(value) || !isHostName(value.host)) return { path, names: null, error: "host 가 없거나 ssh 접속 이름이 아니다" }
    const aliases: unknown[] = Array.isArray(value.aliases) ? value.aliases : []
    const entry: Entry = { path, names: [value.host, ...aliases.filter(isHostName)], value }
    return namesReadable(value) ? entry : { ...entry, namesError: problemOf(value) }
  } catch (error) {
    return { path, names: null, error: error instanceof ConfigError ? error.message : `파일을 읽지 못했다(${(error as NodeJS.ErrnoException).code ?? error})` }
  }
}

// 등록된 설정 파일. 개인 오버레이 자리를 확인하지 못하면 이유를 돌려준다
type Registered = { paths: string[]; bad: string[] } | { error: string }
export function registered(home: string): Registered {
  const found = findOverlay(home)
  if (!found) return { paths: [], bad: [] }
  if ("error" in found) return { error: `개인 오버레이 자리를 확인하지 못했다: ${found.path} (${found.error})` }
  if ("moveTo" in found) return { error: moveHint(found) }
  return withMaybe(pointers(readFileSync(found.path, "utf8"), home))
}

// 등록된 설정의 목록과 내용의 해시. 읽지 못한 파일도 그 사실이 들어간다
export function sourcesDigest(home: string, overlay: string | null): string {
  const list: Registered = overlay ? { paths: [overlay], bad: [] } : registered(home)
  if ("error" in list) return digest(list.error)
  const read = (path: string): string => {
    try {
      return readFileSync(path, "utf8")
    } catch (error) {
      return String((error as NodeJS.ErrnoException).code ?? error)
    }
  }
  return digest(JSON.stringify([list.bad, list.paths.map((path) => [path, read(path)])]))
}

export type Resolved = { state: Target["state"]; problems: string[]; path: string | null; config: Json | null; notes: string[] }

// 접속한 컴퓨터의 설정을 고른다
export function resolveConfig(entries: Entry[], reached: Reached): Resolved {
  const answers = entries.map((e) => {
    const answer = e.names ? sameServer(reached, e.names) : "unknown"
    return { ...e, answer: e.namesError !== undefined && answer === "different" ? "unknown" : answer }
  })
  const mine = answers.filter((e) => e.answer === "same")
  const problem = (problems: string[], path: string | null = null): Resolved => ({ state: "error", problems, path, config: null, notes: [] })
  if (mine.length > 1) return problem([`이 서버를 가리키는 설정이 여럿이다: ${mine.map((e) => e.path).join(", ")}. 하나만 남긴다`])
  if (mine.length === 1) {
    try {
      const unread = answers.filter((e) => !e.names).map((e) => `읽지 못한 설정이 있다. 이 서버의 설정은 찾았으므로 계속한다. ${e.path}: ${e.error}`)
      return { state: "ok", problems: [], path: mine[0].path, config: validate(mine[0].value), notes: unread }
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error
      return problem(
        error.message.split("\n").map((line) => `${mine[0].path}: ${line}`),
        mine[0].path,
      )
    }
  }
  const unsure = answers.filter((e) => e.answer === "unknown")
  if (unsure.length)
    return problem(
      unsure.map((e) =>
        e.namesError
          ? `${e.path}: ${e.namesError}. 이 서버의 설정인지 확인하지 못했다`
          : e.names
            ? `${e.path}: 이 서버의 설정인지 확인하지 못했다. 이 서버의 설정이면 aliases 에 지금 접속한 이름을 적는다. 다른 서버의 설정이면 그 서버(${e.names[0]})에 한 번 접속해 known_hosts 에 키를 남긴다. 경유지만 다르고 주소가 같은 서버면 ssh 설정의 두 서버에 서로 다른 HostKeyAlias 를 적는다`
            : `${e.path}: ${e.error}. 어느 서버의 설정인지 모른다`,
      ),
    )
  return {
    state: "none",
    problems: [],
    path: null,
    config: null,
    notes: entries.length ? [`등록된 설정 ${entries.length}개는 모두 다른 서버의 것이다: ${entries.map((e) => e.names![0]).join(", ")}`] : [],
  }
}

async function reach(host: string | null): Promise<Probe | null> {
  const session = await openSession({ host })
  try {
    return await probe(session)
  } finally {
    await session.close()
  }
}

const nodeVersion = async (host: string | null): Promise<string | null> => {
  const session = await openSession({ host })
  try {
    return (await session.text(["node", "-p", "process.versions.node"]))?.trim() || null
  } finally {
    await session.close()
  }
}

export async function main(argv: string[]): Promise<number> {
  let values
  try {
    values = parseArgs({
      args: argv,
      options: { host: { type: "string" }, local: { type: "boolean" }, list: { type: "boolean" }, overlay: { type: "string" }, "json-out": { type: "string" }, help: { type: "boolean", short: "h" } },
    }).values
  } catch (error) {
    write(2, `${USAGE}${(error as Error).message}\n`)
    return 2
  }
  if (values.help) {
    write(1, USAGE)
    return 0
  }
  const home = process.env.HOME || homedir()
  // 해시를 먼저 구한다. 읽는 사이에 설정이 바뀌면 삭제할 때 다른 것으로 드러난다
  const sources = sourcesDigest(home, values.overlay ?? null)
  const list: Registered = values.overlay ? { paths: [values.overlay], bad: [] } : registered(home)
  const entries = "error" in list ? [] : [...list.paths.map(readEntry), ...list.bad.map(badLine)]
  if (values.list) {
    if ("error" in list) {
      write(2, `${list.error}\n`)
      return 3
    }
    for (const e of entries) write(1, `${e.names ? e.names.join(",") : "?"}\t${e.path}${e.error ? `\t${e.error}` : ""}\n`)
    return 0
  }
  if ((values.host === undefined) === !values.local || !values["json-out"]) {
    write(2, `${USAGE}--host 와 --local 가운데 하나와 --json-out 이 필요하다\n`)
    return 2
  }
  if (values.host !== undefined && !isHostName(values.host)) {
    write(2, `${USAGE}ssh 접속 이름이 아니다: ${values.host}\n`)
    return 2
  }
  let host = values.host ?? null
  let seen: Probe | null
  let node: string | null
  let resolved: Resolved
  const notes: string[] = []
  try {
    seen = await reach(host)
    if (!seen) {
      write(2, `접속했지만 어느 컴퓨터인지 읽지 못했다(${host ?? "이 컴퓨터"}). uname, id 명령을 확인한다\n`)
      return 1
    }
    if (seen.os !== "Linux") {
      write(2, `리눅스가 아니다(${seen.os}). 맥은 그 맥에서 스킬을 실행한다\n`)
      return 4
    }
    resolved =
      "error" in list ? { state: "error", problems: [list.error], path: null, config: null, notes: [] } : resolveConfig(entries, { host, hostname: seen.hostname, keys: parseKeys(seen.hostKeys) })
    if (values.overlay && resolved.state === "none") resolved = { ...resolved, state: "error", problems: [`${values.overlay} 는 다른 서버의 설정이다`] }
    const configured = resolved.config?.host as string | undefined
    // 설정의 `~/` 는 설정에 적은 사용자의 홈이다. 이 컴퓨터가 대상이면 사용자를 바꿀 수 없어 막는다
    const owner = host === null && configured !== undefined ? endpointOf(configured)?.user : undefined
    if (owner && owner !== seen.user)
      resolved = { ...resolved, state: "error", config: null, problems: [`${resolved.path}: 설정의 사용자(${owner})와 지금 사용자(${seen.user})가 다르다. ${owner} 로 로그인해 돌린다`] }
    if (host !== null && configured !== undefined && configured !== host && endpointOf(host)?.user !== endpointOf(configured)?.user) {
      const again = await reach(configured)
      if (!again || again.identity !== seen.identity) resolved = { ...resolved, state: "error", config: null, problems: [`${resolved.path}: 설정의 host 로 접속하면 다른 서버가 나온다`] }
      else {
        notes.push(`설정의 사용자로 접속하려고 접속 이름을 ${configured} 로 바꿨다`)
        host = configured
        seen = again
      }
    }
    node = await nodeVersion(host)
  } catch (error) {
    if (!(error instanceof SessionError)) throw error
    write(2, `${error.message}. 이 서버는 조사도 정리도 하지 않는다\n`)
    return 1
  }
  const target: Target = {
    host,
    label: host ?? (seen.hostname || "이 컴퓨터"),
    identity: seen.identity,
    stamp: seen.stamp,
    names: [seen.hostname, host === null ? "" : (endpointOf(host)?.host ?? "")].filter(Boolean).map((n) => n.toLowerCase()),
    home: seen.home,
    uid: seen.uid,
    node,
    state: resolved.state,
    problems: resolved.problems,
    config_path: resolved.path,
    sources_digest: sources,
    overlay: values.overlay ?? null,
    config: resolved.config,
  }
  writeFileSync(values["json-out"], `${JSON.stringify(target, null, 2)}\n`)
  const state = { none: "설정 없음(어느 서버에나 있는 것만 정리한다)", ok: `설정 ${resolved.path}`, error: "설정에 문제가 있다. 조사만 하고 아무것도 지우지 않는다" }[resolved.state]
  write(1, `대상: ${target.label}(호스트 이름 ${seen.hostname}, uid ${seen.uid}, Node ${node ?? "없음"})\n${state}\n${[...notes, ...resolved.notes].map((n) => `${n}\n`).join("")}`)
  for (const p of resolved.problems) write(2, `- ${p}\n`)
  return resolved.state === "error" ? 3 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = await main(process.argv.slice(2))
