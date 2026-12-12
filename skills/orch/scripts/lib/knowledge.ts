// 지식 후보 폴더(<orch 루트>/knowledge/)를 읽고, 잠금 안에서 후보를 적고 상태를 바꾼다.
// 파일 꼴과 판정은 core/knowledge.ts, 명령 인자와 출력 줄은 knowledge/knowledge-candidates.ts, 적는 기준은 references/knowledge-candidates.md 가 소유한다.
//
// 자리: pathOf('knowledge') 다. 워크트리에서 불러도 주 checkout 의 orch 폴더라, worker 와 코디네이터가 적은 후보가 같은 자리에 같은 꼴로 남는다(스펙 REQ3).
// 잠금: 후보 파일을 고치는 모든 길은 <orch 루트>/knowledge/.lock 하나(modules/file-lock.ts) 안에서 읽고 판정하고 쓴다.
//       쓰기는 임시 파일 뒤 rename 이다. 여러 worker 가 같은 주제를 함께 적어도 사실 줄이 차례로 더해진다.
// 설정: knowledge.layers 가 있으면 층 값이 그 안에 있어야 한다. 설정이 없거나 설정 파일을 읽지 못하면 층 값을 보지 않는다(스펙 DECISION12, REQ12).

import { readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { withFileLock } from '../../../../modules/file-lock.ts'
import { ConfigError, KNOWLEDGE_KEYS, section } from '../core/config.ts'
import {
  type Candidate,
  canSet,
  decideAdd,
  type Fact,
  freeId,
  idBase,
  type Kind,
  OPEN,
  parse,
  render,
  statusAfterMerge,
  withFact,
  withField,
} from '../core/knowledge.ts'
import { loadConfig } from './config.ts'
import { real } from './fs.ts'
import { git, mainCheckout } from './git.ts'
import { ensure, pathOf } from './paths.ts'
import { localDate } from './study.ts'

export type Scan = { candidates: Candidate[]; broken: string[] }

export function knowledgeDir(repo: string): string {
  return pathOf('knowledge', repo)
}

// 폴더가 없으면 빈 결과다. README.md 와 `.` 으로 시작하는 파일은 후보가 아니다
export function scan(dir: string): Scan {
  const out: Scan = { candidates: [], broken: [] }
  let names: string[]
  try {
    names = readdirSync(dir).sort()
  } catch {
    return out
  }
  for (const name of names) {
    if (!name.endsWith('.md') || name === 'README.md' || name.startsWith('.')) continue
    const file = join(dir, name)
    try {
      if (!statSync(file).isFile()) continue
    } catch {
      continue
    }
    const found = parse(readFileSync(file, 'utf8'), name.slice(0, -3))
    if (found && found.values['주제']) out.candidates.push(found)
    else out.broken.push(file)
  }
  return out
}

export function isOpen(candidate: Candidate): boolean {
  return candidate.status !== null && OPEN.has(candidate.status)
}

// 설정의 층 목록. 설정이 없으면 null 이다. 설정 파일을 읽지 못하면 warn 으로 알리고 null 이다(후보를 잃지 않는다)
export function configuredLayers(repo: string, warn: (line: string) => void): string[] | null {
  let body: { layers?: unknown }
  try {
    body = section<{ layers?: unknown }>(loadConfig(repo), 'knowledge', KNOWLEDGE_KEYS)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    warn(`설정을 읽지 못해 층 값을 보지 않는다: ${e.message}`)
    return null
  }
  if (body.layers === undefined) return null
  if (!Array.isArray(body.layers) || !body.layers.every((x) => typeof x === 'string')) {
    warn('knowledge.layers 가 문자열 목록이 아니라 층 값을 보지 않는다. orch doctor 로 설정을 확인한다')
    return null
  }
  return body.layers.map((x) => x.trim())
}

// 적은 곳 칸. 주 checkout 이 아닌 워크트리에서 부르면 `worker <워크트리 이름>`, 아니면 `코디네이터` 다
export function writerOf(repo: string): string {
  const top = git(repo, ['rev-parse', '--show-toplevel'])
  const dir = top.code === 0 ? top.stdout.trim() : ''
  if (dir === '' || real(dir) === mainCheckout(repo)) return '코디네이터'
  return `worker ${basename(dir)}`
}

function save(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function underLock<T>(repo: string, work: (dir: string) => T): T {
  const dir = ensure('knowledge', repo)
  return withFileLock(`${dir}${sep}`, () => work(dir))
}

export type AddInput = { layer: string; topic: string; fact: string; source: string; kind: Kind; repoDoc?: string; from: string; date?: string }

export type AddResult =
  | { action: 'added'; id: string; status: string; file: string }
  | { action: 'merged'; id: string; status: string; file: string }
  | { action: 'dropped'; id: string; reason: string }

// 같은 후보를 찾아 사실을 더하거나 새 파일을 만든다. 판정은 core/knowledge.ts 의 decideAdd 다
export function addCandidate(repo: string, input: AddInput): AddResult {
  const date = input.date ?? localDate()
  const fact: Fact = { date, fact: input.fact, source: input.source, from: input.from }
  return underLock(repo, (dir) => {
    const { candidates } = scan(dir)
    const decision = decideAdd(candidates, { layer: input.layer, topic: input.topic, kind: input.kind, repoDoc: input.repoDoc })
    if (decision.action === 'dropped') {
      const value = decision.target.values['상태'] ?? '뺌'
      return { action: 'dropped', id: decision.target.id, reason: value.replace(/^뺌\s*[:：]?\s*/, '') || '이유 없음' }
    }
    if (decision.action === 'merge') {
      const target = decision.target
      const before = target.status ?? '후보'
      const after = statusAfterMerge(before as '보류' | '후보', input.source)
      const file = join(dir, `${target.id}.md`)
      save(file, withFact(target, fact, after !== before ? after : undefined))
      return { action: 'merged', id: target.id, status: after, file }
    }
    const status = input.source.trim() === '' ? '보류' : '후보'
    const taken = new Set(readdirSafe(dir))
    const id = freeId(idBase(date, input.layer, input.topic), (x) => taken.has(`${x}.md`))
    const file = join(dir, `${id}.md`)
    save(
      file,
      render(
        {
          종류: input.kind,
          층: input.layer,
          주제: input.topic,
          상태: status,
          '적은 날': date,
          '원본 문서': input.repoDoc ?? '',
          이전: decision.previous?.id ?? '',
        },
        [fact],
      ),
    )
    return { action: 'added', id, status, file }
  })
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export type SetResult = { ok: true; id: string; value: string } | { ok: false; reason: string }

// 코디네이터가 사용자 결정이나 문서 PR 뒤에 상태를 바꾼다. 바꿀 수 있는 전이는 core/knowledge.ts 의 canSet 이다
export function setStatus(repo: string, id: string, next: '뺌' | '넘김', note: string): SetResult {
  return underLock(repo, (dir) => {
    const c = scan(dir).candidates.find((x) => x.id === id)
    if (!c) return { ok: false, reason: `${id} 후보가 없다. orch knowledge list 로 id 를 본다` }
    if (c.status === null) return { ok: false, reason: `${id} 의 상태를 모른다: ${c.values['상태'] ?? ''}` }
    if (!canSet(c, next)) return { ok: false, reason: `${id} 는 ${c.values['상태']} 에서 ${next} 로 바꿀 수 없다` }
    const value = `${next}: ${note}`
    save(join(dir, `${c.id}.md`), `${withField(c.lines, c, '상태', value).join('\n')}`)
    return { ok: true, id: c.id, value }
  })
}
