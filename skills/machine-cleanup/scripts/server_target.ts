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
// 다른 꼴로 적힌 것은 읽지 않는다. 설정일 수 있는 줄이 있으면 state 는 error 다(lib/config_pointers.ts).
// 설정 파일 안의 ```json 코드 블록 하나가 값이다. JSON 이 더 있으면 어느 것이 설정인지 몰라 state 는 error 다. 항목은 lib/server_config.ts 가 검사한다.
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
import { configFiles } from "./lib/config_pointers.ts"
import { lineAt, oddAt, ODD_SPACE } from "./lib/plain_text.ts"
import { endpointOf, parseKeys, sameServer, type Reached } from "./lib/same_server.ts"
import { ConfigError, duplicateKey, isHostName, isObj, namesReadable, validate, type Json } from "./lib/server_config.ts"
import { probe, type Probe } from "./lib/server_probe.ts"
import { digest, type Target } from "./lib/server_state.ts"
import { openSession, SessionError } from "./lib/session.ts"

const USAGE = "usage: server_target.ts (--host NAME | --local) [--overlay FILE] --json-out FILE\n       server_target.ts --list\n"

// 설정으로 읽을 블록이 하나로 정해지지 않았다
class BlockError extends ConfigError {}

// JSON 으로 보이는 글. json 이라고 적은 코드 블록, 따옴표로 감싼 항목 이름, 중괄호 뒤의 항목 이름이다. 여는 줄의 꼴은 따지지 않는다
const JSON_LIKE = /^(?:[^\S\n]|[>*+\-\d.)])*(?:`{3,}|~{3,})[^\n]*json|["'“‘][\w-]+["'”’]\s*[:：]|\{\s*[\w-]+\s*[:：]/im

// ```json 블록 하나를 읽는다. 그 밖에 JSON 으로 보이는 글이 있으면 어느 것이 설정인지 모르므로 읽지 않는다
export function jsonBlock(text: string): unknown {
  const m = /^```json[ \t]*\r?\n([\s\S]*?)^```/m.exec(text)
  if (!m) {
    const none = "```json 코드 블록이 없다. 설정은 줄 맨 앞의 ```json 으로 여는 코드 블록 하나에 적는다"
    throw JSON_LIKE.test(text) ? new BlockError(none) : new ConfigError(none)
  }
  const rest = text.slice(0, m.index) + m[0].replace(/[^\n]/g, "") + text.slice(m.index + m[0].length)
  const other = JSON_LIKE.exec(rest)
  if (other) {
    // 두 자리를 모두 알린다. 한쪽만 알리면 그쪽이 진짜 설정일 때 그것을 지우게 된다
    const [first, second] = [lineAt(text, m.index), lineAt(rest, other.index + other[0].search(/\S/))].sort((a, b) => a - b)
    throw new BlockError(
      `JSON 이 ${first}번째 줄과 ${second}번째 줄에 있어 어느 것이 설정인지 모른다. 두 곳을 비교해 지금 쓰는 설정만 \`\`\`json 코드 블록 하나로 남긴다. 설명 글이면 항목 이름의 따옴표, 중괄호, 콜론을 뺀다`,
    )
  }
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

// 설정 파일 하나. names 가 없으면 어느 서버의 설정인지 모른다. 이름을 읽는 항목이 틀렸으면 namesError 가 있다.
// unsafe 면 이상한 글자가 있거나 설정 블록이 하나로 정해지지 않아, 이름도 지킬 경로도 믿을 수 없는 파일이다
type Entry = { path: string; names: string[] | null; value?: unknown; error?: string; namesError?: string; unsafe?: boolean }

const problemOf = (value: Json): string => {
  try {
    validate(value)
    return ""
  } catch (error) {
    return (error as Error).message.split("\n").join(" / ")
  }
}

const unsureLine = (line: string): Entry => ({
  path: "개인 오버레이",
  names: null,
  error: `설정인지 확인하지 못한 곳이 있다(${line}). 설정이면 "서버 설정: <절대 경로>" 한 줄로 새로 적는다. 경로는 / 나 ~/ 로 시작해야 읽는다. 설정이 아니면 줄을 지우거나, U+ 로 알린 글자와 파일 이름, 경로를 빼고 새로 적는다("서버 설정:" 으로 시작하는 줄은 지운다)`,
})

function readEntry(path: string): Entry {
  try {
    const text = readFileSync(path, "utf8")
    const odd = oddAt(text) ?? oddAt(text, ODD_SPACE)
    if (odd) return { path, names: null, error: odd, unsafe: true }
    const value = jsonBlock(text)
    if (!isObj(value) || !isHostName(value.host)) return { path, names: null, error: "host 가 없거나 ssh 접속 이름이 아니다" }
    const aliases: unknown[] = Array.isArray(value.aliases) ? value.aliases : []
    const entry: Entry = { path, names: [value.host, ...aliases.filter(isHostName)], value }
    return namesReadable(value) ? entry : { ...entry, namesError: problemOf(value) }
  } catch (error) {
    return { path, names: null, unsafe: error instanceof BlockError, error: error instanceof ConfigError ? error.message : `파일을 읽지 못했다(${(error as NodeJS.ErrnoException).code ?? error})` }
  }
}

// 등록된 설정 파일. 개인 오버레이 자리를 확인하지 못하면 이유를 돌려준다
type Registered = { paths: string[]; unsure: string[] } | { error: string }

export function registered(home: string): Registered {
  const found = findOverlay(home)
  if (!found) return { paths: [], unsure: [] }
  if ("error" in found) return { error: `개인 오버레이 자리를 확인하지 못했다: ${found.path} (${found.error})` }
  if ("moveTo" in found) return { error: moveHint(found) }
  const text = readFileSync(found.path, "utf8")
  // 저장 방식이 다르면 어느 줄도 설정 줄로 보이지 않는다
  const broken = oddAt(text, /[\0\uFFFD]/)
  if (broken) return { error: `개인 오버레이를 읽지 못했다: ${found.path}. ${broken}` }
  return configFiles(text, home)
}

// 등록된 설정의 목록과 내용의 해시. 읽지 못한 파일도 그 사실이 들어간다
export function sourcesDigest(home: string, overlay: string | null): string {
  const list: Registered = overlay ? { paths: [overlay], unsure: [] } : registered(home)
  if ("error" in list) return digest(list.error)
  const read = (path: string): string => {
    try {
      return readFileSync(path, "utf8")
    } catch (error) {
      return String((error as NodeJS.ErrnoException).code ?? error)
    }
  }
  return digest(JSON.stringify([list.unsure, list.paths.map((path) => [path, read(path)])]))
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
  // 어느 서버의 설정이든 막는다. 다른 서버의 것으로 보여도 이 서버의 설정일 수 있다
  const unsafe = entries.filter((e) => e.unsafe)
  if (unsafe.length) return problem(unsafe.map((e) => `${e.path}: ${e.error}`))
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
  const list: Registered = values.overlay ? { paths: [values.overlay], unsure: [] } : registered(home)
  const entries = "error" in list ? [] : [...list.paths.map(readEntry), ...list.unsure.map(unsureLine)]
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
