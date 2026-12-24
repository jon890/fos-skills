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
import { ConfigError, isHostName, isObj, validate, type Json } from "./lib/server_config.ts"
import { probe, type Probe } from "./lib/server_probe.ts"
import { digest, type Target } from "./lib/server_state.ts"
import { openSession, SessionError } from "./lib/session.ts"

const USAGE = "usage: server_target.ts (--host NAME | --local) [--overlay FILE] --json-out FILE\n       server_target.ts --list\n"

const POINTER = /(?:서버\s*설정|오버레이)\s*[:：]\s*`?([^`\n]*?)`?\s*$/

// 개인 오버레이 본문에서 설정 파일 경로를 모두 찾는다. `~/` 는 이 컴퓨터의 홈으로 푼다. 경로 꼴이 아닌 줄은 설정 줄이 아니다
export function pointerPaths(text: string, home: string): string[] {
  const out: string[] = []
  for (const line of text.split("\n")) {
    const value = POINTER.exec(line)?.[1]
    if (value && /^(?:\/|~\/)/.test(value)) out.push(value.startsWith("~/") ? `${home}/${value.slice(2)}` : value)
  }
  return [...new Set(out)]
}

// 첫 ```json 블록을 읽는다
export function jsonBlock(text: string): unknown {
  const m = /^```json[ \t]*\r?\n([\s\S]*?)^```/m.exec(text)
  if (!m) throw new ConfigError("```json 코드 블록이 없다")
  try {
    return JSON.parse(m[1])
  } catch (error) {
    throw new ConfigError(`JSON 을 읽지 못했다: ${(error as Error).message}`)
  }
}

// 설정 파일 하나. names 가 없으면 어느 서버의 설정인지 모른다
type Entry = { path: string; names: string[] | null; value?: unknown; error?: string }

function readEntry(path: string): Entry {
  try {
    const value = jsonBlock(readFileSync(path, "utf8"))
    if (!isObj(value) || !isHostName(value.host)) return { path, names: null, error: "host 가 없거나 ssh 접속 이름이 아니다" }
    const aliases: unknown[] = Array.isArray(value.aliases) ? value.aliases : []
    return { path, names: [value.host, ...aliases.filter(isHostName)], value }
  } catch (error) {
    return { path, names: null, error: error instanceof ConfigError ? error.message : `파일을 읽지 못했다(${(error as NodeJS.ErrnoException).code ?? error})` }
  }
}

// 등록된 설정 파일. 개인 오버레이 자리를 확인하지 못하면 이유를 돌려준다
export function registered(home: string): { paths: string[] } | { error: string } {
  const found = findOverlay(home)
  if (!found) return { paths: [] }
  if ("error" in found) return { error: `개인 오버레이 자리를 확인하지 못했다: ${found.path} (${found.error})` }
  if ("moveTo" in found) return { error: moveHint(found) }
  return { paths: pointerPaths(readFileSync(found.path, "utf8"), home) }
}

// 등록된 설정의 목록과 내용의 해시. 읽지 못한 파일도 그 사실이 들어간다
export function sourcesDigest(home: string, overlay: string | null): string {
  const list = overlay ? { paths: [overlay] } : registered(home)
  if ("error" in list) return digest(list.error)
  const read = (path: string): string => {
    try {
      return readFileSync(path, "utf8")
    } catch (error) {
      return String((error as NodeJS.ErrnoException).code ?? error)
    }
  }
  return digest(JSON.stringify(list.paths.map((path) => [path, read(path)])))
}

export type Resolved = { state: Target["state"]; problems: string[]; path: string | null; config: Json | null; notes: string[] }

// 접속한 컴퓨터의 설정을 고른다
export function resolveConfig(entries: Entry[], reached: Reached): Resolved {
  const answers = entries.map((e) => ({ ...e, answer: e.names ? sameServer(reached, e.names) : ("unknown" as const) }))
  const mine = answers.filter((e) => e.answer === "same")
  const problem = (problems: string[], path: string | null = null): Resolved => ({ state: "error", problems, path, config: null, notes: [] })
  if (mine.length > 1) return problem([`이 서버를 가리키는 설정이 여럿이다: ${mine.map((e) => e.path).join(", ")}. 하나만 남긴다`])
  if (mine.length === 1) {
    try {
      return { state: "ok", problems: [], path: mine[0].path, config: validate(mine[0].value), notes: [] }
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
        e.names
          ? `${e.path}: 이 서버의 설정인지 확인하지 못했다. 이 서버의 설정이면 aliases 에 지금 접속한 이름을 적는다. 다른 서버의 설정이면 그 서버(${e.names[0]})에 한 번 접속해 known_hosts 에 키를 남긴다`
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
  const list = values.overlay ? { paths: [values.overlay] } : registered(home)
  if (values.list) {
    if ("error" in list) {
      write(2, `${list.error}\n`)
      return 3
    }
    for (const e of list.paths.map(readEntry)) write(1, `${e.names ? e.names.join(",") : "?"}\t${e.path}${e.error ? `\t${e.error}` : ""}\n`)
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
      "error" in list
        ? { state: "error", problems: [list.error], path: null, config: null, notes: [] }
        : resolveConfig(list.paths.map(readEntry), { host, hostname: seen.hostname, keys: parseKeys(seen.hostKeys) })
    if (values.overlay && resolved.state === "none") resolved = { ...resolved, state: "error", problems: [`${values.overlay} 는 다른 서버의 설정이다`] }
    const configured = resolved.config?.host as string | undefined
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
