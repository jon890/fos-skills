// 봇이 여는 버전 PR 을 상주 루프가 머지 큐에 넣는 판정(loop/steps/bot-prs.ts 머리 주석의 「봇 PR」)이 쓰는 순수 함수다.
//
// 함수는 gh, git, 파일 시스템을 부르지 않는다. 입력은 부르는 쪽이 이미 읽은 값(PR 행, 큐 로그 본문)이다.
//
//   - botPrRules   queue.bot_prs 를 읽는다. 키 뜻은 docs/data-schema.md 「config.json 에 더하는 절」 이 소유한다. 틀리면 ConfigError 다
//   - matchesRule  작성자와 브랜치가 규칙 하나에 맞는지. 작성자는 앞의 `app/` 와 뒤의 `[bot]` 을 떼고 비교한다.
//                  gh pr list 는 GitHub App 작성자를 `app/<이름>` 으로, REST 는 `<이름>[bot]` 으로 내기 때문이다
//   - dueBotPrs    규칙에 맞고 draft 가 아니며 after_min 분 넘게 열린 PR. 열린 시각(createdAt)을 읽지 못한 PR 은 넣지 않는다
//   - heldReason   끝난 큐 로그에서 그 PR 이 머지되지 않은 이유. 머지했으면 null 이다

import { isObject } from './json.ts'
import { ConfigError, QUEUE_KEYS, section } from './config.ts'
import type { Config } from './config.ts'

export type BotPrRule = { author: string; head: RegExp; headText: string; afterMin: number }

// 규칙과 맞춰 볼 PR 행. createdAt 이 비었으면 열린 시각을 모른다
export type BotPrRow = { number: number; author: string; branch: string; draft: boolean; createdAt: string }

const RULE_KEYS = ['author', 'head', 'after_min']

// `*` 만 아무 글자로 읽고 나머지 글자는 그대로 비교한다
function globRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
}

export function botPrRules(config: Config): BotPrRule[] {
  const { bot_prs } = section<{ bot_prs?: unknown }>(config, 'queue', QUEUE_KEYS)
  if (bot_prs === undefined) return []
  if (!Array.isArray(bot_prs) || bot_prs.length === 0) throw new ConfigError('설정 파일의 queue.bot_prs 는 비지 않은 목록이어야 한다')
  return bot_prs.map((entry, i) => {
    const at = `queue.bot_prs[${i}]`
    if (!isObject(entry)) throw new ConfigError(`설정 파일의 ${at} 는 객체여야 한다`)
    const unknown = Object.keys(entry).filter((key) => !RULE_KEYS.includes(key))
    if (unknown.length > 0) throw new ConfigError(`설정 파일의 ${at} 에 모르는 키가 있다: ${unknown.join(', ')}`)
    const { author, head, after_min } = entry
    if (typeof author !== 'string' || !author.trim()) throw new ConfigError(`설정 파일의 ${at}.author 는 비지 않은 문자열이어야 한다`)
    if (typeof head !== 'string' || !head.trim()) throw new ConfigError(`설정 파일의 ${at}.head 는 비지 않은 문자열이어야 한다`)
    const afterMin = after_min ?? 60
    if (typeof afterMin !== 'number' || !Number.isInteger(afterMin) || afterMin < 0) {
      throw new ConfigError(`설정 파일의 ${at}.after_min 은 0 이상의 정수여야 한다`)
    }
    return { author: botLogin(author), head: globRegExp(head), headText: head, afterMin }
  })
}

export function botLogin(login: string): string {
  return login.trim().replace(/^app\//, '').replace(/\[bot\]$/, '')
}

export function matchesRule(row: Pick<BotPrRow, 'author' | 'branch'>, rule: BotPrRule): boolean {
  return botLogin(row.author) === rule.author && rule.head.test(row.branch)
}

// 머지 큐에 넣을 PR 과 그 PR 이 열린 지 몇 분인지. 맞는 규칙 가운데 첫 규칙의 after_min 을 쓴다
export function dueBotPrs<T extends BotPrRow>(rows: T[], rules: BotPrRule[], now: number): { row: T; openMin: number }[] {
  const due: { row: T; openMin: number }[] = []
  for (const row of rows) {
    const rule = rules.find((one) => matchesRule(row, one))
    if (!rule || row.draft) continue
    const created = Date.parse(row.createdAt)
    if (!Number.isFinite(created)) continue
    const openMin = Math.floor((now - created) / 60_000)
    if (openMin >= rule.afterMin) due.push({ row, openMin })
  }
  return due.sort((a, b) => a.row.number - b.row.number)
}

// 끝난 큐 로그에서 PR 하나가 머지되지 않은 이유. 그 PR 의 STOP, CONFLICT, SKIP 줄이 먼저고, 없으면 그 PR 이 든 QUEUE-HELD 줄이다.
// QUEUE-DONE 도 보류 줄도 없으면 큐가 끝 줄 없이 끝난 것이라 `끝 줄 없음` 이다. 머지했으면 null 이다
export function heldReason(log: string, pr: number): string | null {
  const rows = log.split(/\r?\n/)
  const own = rows.findLast((line) => new RegExp(`^(STOP|CONFLICT|SKIP) ${pr}\\b`).test(line))
  if (own) return own
  const held = rows.findLast((line) => line.startsWith('QUEUE-HELD'))
  if (held && held.split(/\s+/).slice(1).includes(String(pr))) return held
  if (held || rows.some((line) => line.startsWith('QUEUE-DONE'))) return null
  return rows.findLast((line) => line.startsWith('STOP ')) ?? '끝 줄 없음'
}
