// Grok 요금제 한도를 공식 명령 `grok usage --json` 으로 읽어 공통 한도 자료(LimitEvidence)로 바꾼다.
// 성공 응답의 꼴(Grok CLI 2.0.6 통합판 공개 실측): {"status":"ok","period":"weekly","usedPercent":26.11,"resetsAt":"2026-12-06T14:10:02Z",...}
// Grok Build 1.0.104 는 같은 명령이 종료 코드 1 과 `Run /usage inside grok instead` 안내만 낸다(2026-12-07 실측). 이때는 한도 미확인이다.
// 실행 파일: GROK_BIN(테스트와 고정용) → PATH 의 grok → Orca 가 설치한 agent-runtimes/grok 의 가장 높은 버전.
// PATH 를 먼저 보는 것은 사용자가 따로 깐 통합판이 요금제 한도를 내고, Orca 의 옛 판은 내지 못할 수 있어서다.
// 실패 이유에는 명령 출력 원문을 넣지 않는다(계정 정보가 섞일 수 있다).
import { accessSync, constants, existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { isObject } from '../core/json.ts'
import type { LimitEvidence } from '../core/model-limits.ts'
import { run } from './proc.ts'

const TIMEOUT_MS = 15_000
const PERIOD_LABEL: Record<string, string> = { weekly: '주간', daily: '일간', monthly: '월간' }

function versionKey(name: string): number[] {
  return name.split('.').map(part => Number.parseInt(part, 10) || 0)
}

function newerFirst(a: string, b: string): number {
  const [x, y] = [versionKey(a), versionKey(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
  }
  return 0
}

function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const file = join(dir, name)
    try { accessSync(file, constants.X_OK); return file } catch { /* 다음 폴더 */ }
  }
  return null
}

// Orca 가 grok 을 PATH 밖(agent-runtimes)에 두므로 PATH 에 없으면 그 자리도 본다. 둘 다 없으면 이름 `grok` 을 쓴다(127 로 미확인)
export function grokBin(home = homedir()): string {
  const fixed = process.env.GROK_BIN
  if (fixed !== undefined) return fixed
  const found = onPath('grok')
  if (found) return found
  const runtimes = join(home, 'Library', 'Application Support', 'orca', 'agent-runtimes', 'grok')
  try {
    for (const version of readdirSync(runtimes).sort(newerFirst)) {
      const bin = join(runtimes, version, 'bin', 'grok')
      if (existsSync(bin)) return bin
    }
  } catch { /* Orca 가 grok 을 설치하지 않은 머신 */ }
  return 'grok'
}

// 확인한 성공 응답만 창으로 옮긴다. 필요한 값이 빠졌거나 유효하지 않으면 미확인이다
export function parseGrokUsage(stdout: string): LimitEvidence {
  const unknown = (reason: string): LimitEvidence => ({ windows: [], unknown: reason })
  let data: unknown
  try { data = JSON.parse(stdout) } catch { return unknown('grok usage 응답이 JSON 이 아니다') }
  if (!isObject(data) || data.status !== 'ok') return unknown('grok usage 응답이 성공 상태가 아니다')
  const { period, usedPercent, resetsAt } = data
  if (typeof period !== 'string' || !period.trim()) return unknown('grok usage 응답에 한도 기간이 없다')
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return unknown('grok usage 응답에 사용률이 없다')
  const reset = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN
  if (!Number.isFinite(reset)) return unknown('grok usage 응답에 초기화 시각이 없다')
  return { windows: [{ label: PERIOD_LABEL[period] ?? period, used: usedPercent, resetsAt: reset }] }
}

// 요금제 한도는 계정 전체라 모델과 관계없이 같은 창이다. 한 판정에서 한 번만 부르도록 launch-limits 가 결과를 재사용한다
export function readGrokLimits(bin = grokBin(), timeoutMs = TIMEOUT_MS): LimitEvidence {
  if (!bin) return { windows: [], unknown: 'grok 실행 파일을 정하지 않았다' }
  const result = run([bin, 'usage', '--json'], { timeoutMs })
  if (result.timedOut) return { windows: [], unknown: `grok usage 가 ${timeoutMs / 1000}초 안에 끝나지 않았다` }
  if (result.code === 127) return { windows: [], unknown: 'grok 실행 파일을 찾지 못했다' }
  if (result.code !== 0) return { windows: [], unknown: `grok usage 가 요금제 한도를 내지 않았다(종료 코드 ${result.code})` }
  return parseGrokUsage(result.stdout)
}
