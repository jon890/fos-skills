// Codex 계정 홈의 hook 신뢰 상태를 읽는다. launch 가 codex 를 고르기 전에 부른다.
//     Codex 는 신뢰하지 않은 hook(untrusted)이나 해시가 바뀐 hook(modified)이 있으면 시작 때 「Hooks need review」 화면에서 멈춘다.
//     신뢰는 CODEX_HOME 마다 따로 저장되고, 플러그인을 갱신해 hook 명령이 바뀌면 다시 묻는다. 어느 플러그인의 hook 이든 같다.
//     읽는 방법은 docs/adr/007 의 실측과 같다: `codex app-server` 에 initialize 뒤 `hooks/list` 를 보낸다.
// app-server 는 stdin 이 닫히면 답하기 전에 끝나므로, 이 파일을 자식 프로세스로 띄워 응답 한 줄을 받는다(동기 호출 쪽 readHookTrust).
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { codexBin, type WorkerHome } from './model-generation.ts'
import { run, scriptCommand } from './proc.ts'

export type PendingHook = { status: string; source: string; plugin: string | null; command: string }
// failure 면 상태를 모른다. 그때 launch 는 codex 를 그대로 띄운다
export type HookTrust = { pending: PendingHook[]; failure: string | null }

const TIMEOUT_MS = 20_000
const PENDING = new Set(['untrusted', 'modified'])
const cache = new Map<string, HookTrust>()

// hooks/list 응답(JSON-RPC 한 줄)에서 신뢰를 기다리는 hook 을 고른다. 꺼진 hook 은 묻지 않으므로 뺀다
export function parseHookTrust(line: string): HookTrust {
  let message: { result?: { data?: unknown }; error?: { message?: string } }
  try {
    message = JSON.parse(line)
  } catch {
    return { pending: [], failure: 'hooks/list 응답이 JSON 이 아니다' }
  }
  if (message.error) return { pending: [], failure: `hooks/list 오류: ${message.error.message ?? '이유 없음'}` }
  const data = message.result?.data
  if (!Array.isArray(data)) return { pending: [], failure: 'hooks/list 응답에 data 목록이 없다' }
  const pending: PendingHook[] = []
  for (const entry of data as { hooks?: unknown }[]) {
    for (const hook of Array.isArray(entry?.hooks) ? entry.hooks as Record<string, unknown>[] : []) {
      if (hook?.enabled === false || !PENDING.has(String(hook?.trustStatus))) continue
      pending.push({
        status: String(hook.trustStatus),
        source: typeof hook.source === 'string' ? hook.source : 'unknown',
        plugin: typeof hook.pluginId === 'string' ? hook.pluginId : null,
        command: typeof hook.command === 'string' ? hook.command : '',
      })
    }
  }
  return { pending, failure: null }
}

// 신뢰를 기다리는 hook 을 사람이 읽을 한 줄로 줄인다. 예: `nhn-dev@ai-sdt-skills 2개(modified)`
export function pendingSummary(pending: PendingHook[]): string {
  const groups = new Map<string, { count: number; statuses: Set<string> }>()
  for (const hook of pending) {
    const name = hook.plugin ?? `${hook.source} hook`
    const group = groups.get(name) ?? { count: 0, statuses: new Set() }
    group.count += 1
    group.statuses.add(hook.status)
    groups.set(name, group)
  }
  return [...groups].map(([name, group]) => `${name} ${group.count}개(${[...group.statuses].join(', ')})`).join(', ')
}

// 계정 홈과 작업 폴더에서 hook 신뢰 상태를 읽는다. 같은 실행 파일, 홈, 폴더는 한 번만 읽는다
export function readHookTrust(worker: WorkerHome, cwd: string): HookTrust {
  if (worker.failure) return { pending: [], failure: worker.failure }
  const bin = codexBin()
  // 경로로 준 실행 파일이 없으면 자식 프로세스를 띄우지 않는다(테스트의 없는 codex)
  if (bin.includes('/') && !existsSync(bin)) return { pending: [], failure: `${bin} 이 없다` }
  const key = `${bin}\0${worker.home ?? ''}\0${cwd}`
  const hit = cache.get(key)
  if (hit) return hit
  const done = run(scriptCommand(fileURLToPath(import.meta.url), [cwd]), {
    timeoutMs: TIMEOUT_MS + 5_000,
    ...(worker.home ? { env: { CODEX_HOME: worker.home } } : {}),
  })
  const line = done.stdout.trim().split('\n').at(-1) ?? ''
  const trust = done.code === 0 && line ? parseHookTrust(line) : { pending: [], failure: (done.stderr.trim().split('\n').at(-1) || `종료 코드 ${done.code}`) }
  cache.set(key, trust)
  return trust
}

export function forgetHookTrust(): void {
  cache.clear()
}

// 자식 프로세스 쪽. app-server 를 띄워 hooks/list 응답 한 줄을 stdout 에 낸다. CODEX_HOME 은 부른 쪽이 준다
function probe(cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(codexBin(), ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
    let buffer = ''
    let settled = false
    const finish = (code: number, text: string, stream: NodeJS.WriteStream) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stream.write(`${text}\n`)
      child.kill('SIGKILL')
      resolve(code)
    }
    const timer = setTimeout(() => finish(1, `codex app-server 가 ${TIMEOUT_MS / 1000}초 안에 hooks/list 에 답하지 않았다`, process.stderr), TIMEOUT_MS)
    child.on('error', (e) => finish(1, `codex app-server 를 띄우지 못했다: ${e.message}`, process.stderr))
    child.on('exit', (code) => finish(1, `codex app-server 가 답하기 전에 종료 코드 ${code} 로 끝났다`, process.stderr))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let at: number
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        let id: unknown
        try { id = JSON.parse(line)?.id } catch { continue }
        if (id === 2) finish(0, line, process.stdout)
      }
    })
    child.stdin.on('error', () => {})
    for (const message of [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'orch-launch', version: '0' } } },
      { method: 'initialized' },
      { id: 2, method: 'hooks/list', params: { cwds: [cwd] } },
    ]) child.stdin.write(`${JSON.stringify(message)}\n`)
  })
}

function isEntry(): boolean {
  if (import.meta.main) return true
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntry()) process.exitCode = await probe(process.argv[2] || process.cwd())
