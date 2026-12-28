// 정리 한 번에 Docker 접속 대상을 고정한다. worktree 삭제 자식에도 같은 선택을 넘긴다.
import { AsyncLocalStorage } from "node:async_hooks"
import { lstatSync, statSync } from "node:fs"
import { isObject } from "../../core/json.ts"
import { realPath } from "../fs.ts"
import { withNext } from "../help/next.ts"
import { run, type RunResult } from "../proc.ts"

type Unavailable = { reason: string; stopped: boolean }
type DockerResult = RunResult & { unavailable?: Unavailable }
export type Runner = (args: string[]) => DockerResult

type Endpoint = { name: string; address: string; args: string[] }
type Connection = { endpoint: Endpoint } | { unavailable: Unavailable }

const PS = ["ps", "-aq", "--no-trunc"]
const PIN = "ORCH_CLEANUP_DOCKER_PIN"
const PROBE_MS = 5_000

export function dockerBin(): string {
  return process.env.DOCKER || "docker"
}

export function firstLine(result: RunResult): string {
  return (result.stderr.trim() || result.stdout.trim()).split("\n")[0] || `종료 코드 ${result.code}`
}

export function noDocker(result: RunResult): boolean {
  return result.code === 127 && /\b(?:ENOENT|command not found)\b/.test(firstLine(result))
}

export function daemonStopped(message: string): boolean {
  if (/\bdial unix\b.*\bconnect: (?:no such file or directory|connection refused)\b/i.test(message)) return true
  const socket = /Cannot connect to the Docker daemon at unix:\/\/(\/\S+?)\. Is the docker daemon running\?/i.exec(message)?.[1]
  if (!socket) return false
  try {
    statSync(socket)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
}

function label(address: string): string {
  if (address.startsWith("unix:///")) return JSON.stringify(address)
  // 원격 주소에 인증 정보가 섞여 있어도 기록에 옮기지 않는다.
  try {
    const url = new URL(address)
    return `${url.protocol}//${url.host}`
  } catch {
    return "주소를 확인하지 못함"
  }
}

function unavailable(detail: string, stopped = false, ambiguous = false): { unavailable: Unavailable } {
  const next = ambiguous ? "이 정리가 쓸 로컬 context 를 DOCKER_CONTEXT 에 지정한다" : "Docker 를 켜고 현재 context 또는 DOCKER_HOST 의 소켓을 확인한다"
  return { unavailable: { reason: withNext(`컨테이너 목록을 읽지 못했다 (${detail})`, next), stopped } }
}

function endpointDetail({ name, address }: Endpoint): string {
  return `${name} ${label(address)}`
}

// 설정된 소켓이나 끊어진 심볼릭 링크가 있으면 다른 엔진의 목록으로 대신하지 않는다.
function defaultSocketAbsent({ name, address }: Endpoint): boolean {
  if (name !== "default" || !address.startsWith("unix:///")) return false
  try {
    lstatSync(address.slice("unix://".length))
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
}

function connect(raw: Runner, env: NodeJS.ProcessEnv): Connection {
  const context = env.DOCKER_CONTEXT
  const host = env.DOCKER_HOST
  const pin = env[PIN]
  if (pin === "unavailable") return unavailable("이 정리에서 연결된 엔진이 없다")
  const tried: string[] = []
  let stopped = true
  const probe = (endpoint: Endpoint): boolean => {
    const at = endpointDetail(endpoint)
    if (!endpoint.address.startsWith("unix:///") || (pin && endpoint.address !== pin)) {
      tried.push(`${at}: 확인한 로컬 소켓과 일치하지 않는다`)
      stopped = false
      return false
    }
    const result = raw([...endpoint.args, ...PS])
    if (result.code === 0) return true
    stopped &&= !result.timedOut && daemonStopped(firstLine(result))
    tried.push(`${at}: ${firstLine(result)}`)
    return false
  }
  // Docker CLI 는 두 환경 변수가 있으면 DOCKER_HOST 를 쓰는 default context 를 고른다.
  if (host) {
    const endpoint = { name: "DOCKER_HOST", address: host, args: ["--host", host] }
    return probe(endpoint) ? { endpoint } : unavailable(tried.join(", "))
  }

  const listed = raw(["context", "ls", "--format", "{{json .}}"])
  const selection = context ? `DOCKER_CONTEXT=${context}` : "현재 context"
  if (listed.code !== 0) {
    return unavailable(`${selection} 의 주소를 확인하지 못했다: ${firstLine(listed)}`, !context && !pin && noDocker(listed))
  }
  const rows: { name: string; address: string; current: boolean }[] = []
  try {
    for (const line of listed.stdout.trim().split("\n")) {
      const row: unknown = JSON.parse(line)
      if (!isObject(row) || typeof row.Name !== "string" || typeof row.DockerEndpoint !== "string" || typeof row.Current !== "boolean") throw new Error()
      rows.push({ name: row.Name, address: row.DockerEndpoint, current: row.Current })
    }
  } catch {
    return unavailable(`${selection} 의 주소를 목록에서 읽지 못했다`)
  }

  const current = context ? rows.find((row) => row.name === context) : rows.find((row) => row.current)
  if (!current) return unavailable(`${selection} 의 주소를 목록에서 찾지 못했다`)
  const argsFor = (row: { name: string; address: string }): Endpoint => ({ ...row, args: ["--context", row.name] })
  const primary = argsFor(current)
  if (probe(primary)) return { endpoint: primary }
  if (context || pin) return unavailable(tried.join(", "))
  if (!defaultSocketAbsent(primary)) return unavailable(tried.join(", "), stopped)

  const reachable = rows
    .filter((row) => row.name !== current.name && row.address.startsWith("unix:///"))
    .map(argsFor)
    .filter(probe)
  const sockets = new Set(reachable.map((row) => realPath(row.address.slice("unix://".length))))
  if (sockets.size > 1) return unavailable(`응답하는 context 가 여럿이다: ${reachable.map(endpointDetail).join(", ")}. 먼저 시도한 주소 ${tried.join(", ")}`, false, true)
  // 권한 오류나 시간 초과는 그 소켓의 컨테이너가 없다는 근거가 아니다.
  if (reachable.length && stopped) return { endpoint: reachable[0] }
  return unavailable(tried.join(", "), stopped)
}

export function dockerSession(call?: Runner, env = process.env) {
  const bin = env.DOCKER || "docker"
  let selected: Connection | undefined
  const connection = () => (selected ??= connect(call ?? ((args) => run([bin, ...args], { timeoutMs: PROBE_MS })), env))
  const runner: Runner = (args) => {
    const found = connection()
    if ("unavailable" in found) return { code: 1, stdout: "", stderr: "", timedOut: false, unavailable: found.unavailable }
    const command = [...found.endpoint.args, ...args]
    const result = call ? call(command) : run([bin, ...command], { timeoutMs: 60_000 })
    if (args[0] !== "ps" || result.code === 0) return result
    return { ...result, ...unavailable(`${endpointDetail(found.endpoint)}: ${firstLine(result)}`) }
  }
  return { connection, runner }
}

const sessions = new AsyncLocalStorage<ReturnType<typeof dockerSession>>()
export const withCleanupDocker = <T>(action: () => T): T => sessions.run(dockerSession(), action)
export const cleanupDockerRunner = (): Runner => (sessions.getStore() ?? dockerSession()).runner

export function cleanupDockerChildEnv(): Record<string, string | undefined> | undefined {
  const session = sessions.getStore()
  if (!session) return undefined
  const found = session.connection()
  if ("unavailable" in found) return { [PIN]: "unavailable" }
  const { address, args } = found.endpoint
  return { DOCKER_HOST: args[0] === "--host" ? address : undefined, DOCKER_CONTEXT: args[0] === "--context" ? args[1] : undefined, [PIN]: address }
}
