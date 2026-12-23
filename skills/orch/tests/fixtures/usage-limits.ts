import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { AUTH_ENV } from '../../scripts/lib/accounts/claude-limits.ts'

// 테스트를 띄운 셸에 별도 인증 변수가 있으면 readClaudeLimits 가 아래 가짜 한도를 읽지 않고 모름을 낸다.
// 실행기 없이 `node --test` 로 파일 하나만 돌려도 결과가 같도록, 이 파일을 불러올 때 비운다. 이 값이 필요한 테스트는 스스로 넣는다.
for (const key of AUTH_ENV) delete process.env[key]

export const CREATOR = 'creator-codex'

export function rollout(
  home: string, name: string, events: unknown[], date = '2026/01/01',
): string {
  const file = join(home, 'sessions', date, `rollout-${name}.jsonl`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, events.map(event => JSON.stringify(event)).join('\n') + '\n')
  return file
}

export const session = (creator = CREATOR) => ({ type: 'session_meta', payload: { creator_account_id: creator } })
export const turn = (type: string) => ({ type: 'event_msg', payload: { type } })
export const token = (timestamp: string, rate_limits: unknown) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits } })
export const window = (used_percent: number, resets_at: number, window_minutes = 10080) => ({ used_percent, resets_at, window_minutes })

export function codexUsage(home: string, used: number, creator = CREATOR): string {
  const reset = Math.ceil(Date.now() / 1000) + 3600
  rollout(home, 'current', [session(creator), turn('task_started'), token(new Date().toISOString(), { limit_id: 'codex', primary: window(used, reset) })])
  return new Date(reset * 1000).toISOString()
}

// `orca account list` 의 rateLimits 한 칸. 지금 시각의 정상 값이며 overrides 로 상태를 바꾼다
export function claudeRateLimits(id: string | null, used: number, overrides: Record<string, unknown> = {}) {
  return {
    status: 'ok',
    updatedAt: Date.now(),
    session: null,
    weekly: { usedPercent: used, resetsAt: Date.now() + 3600_000 },
    usageMetadata: { readingAccount: { accountId: id, runtime: 'host', wslDistro: null } },
    ...overrides,
  }
}

// claude 계정 응답. 가짜 orca 는 rateLimits 를 응답의 result.rateLimits.claude 로 옮긴다
export function claudeProfile(root: string, used: number) {
  const id = 'claude-profile'
  const home = join(root, id, 'home')
  const shared = join(root, 'shared-plugins')
  mkdirSync(home, { recursive: true })
  mkdirSync(shared, { recursive: true })
  symlinkSync(shared, join(home, 'plugins'), 'dir')
  writeFileSync(join(home, 'settings.json'), '{}')
  writeFileSync(join(root, 'selected-host'), home)
  return { activeAccountId: id, accounts: [{ id, home, authMethod: 'subscription-oauth' }], rateLimits: claudeRateLimits(id, used) }
}
