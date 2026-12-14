// 팀 저장소로 내보내는 공용 스킬의 파일에 이 저장소의 개인 도구 이름이 들어오지 못하게 막는다.
// 팀 사본은 그 이름을 뺀 문구로 고쳐 두었으므로, 원본에 이름이 남으면 다시 내보낼 때 되살아난다.
// 대상은 내보내는 모든 파일이다(SKILL.md, references, README, scripts, tests). 내보내지 않는 파일은 excluded() 가 정한다.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { tempDir } from '../../modules/testkit/temp.ts'
import { sharedSkills } from './export-lists.ts'
import { excluded } from './team-skill-content.ts'
import { SKILL_ROOTS } from '../lib/skill_paths.ts'

const REPO_ROOT = join(import.meta.dirname, '..', '..')

// 이름이 하이픈을 갖거나 이 저장소에만 있는 낱말이면 어디서든 막는다. report, refactor 처럼 평범한 낱말은 백틱으로 감싼 스킬 이름만 막는다
const ANYWHERE = new Set(['orch'])

function forbiddenPatterns(root: string, shared: string[]): { name: string; pattern: RegExp }[] {
  const names = new Set<string>(['fos-skills'])
  for (const skillRoot of SKILL_ROOTS) {
    const base = join(root, skillRoot)
    if (!existsSync(base)) continue
    for (const name of readdirSync(base)) {
      if (!shared.includes(name) && statSync(join(base, name)).isDirectory()) names.add(name)
    }
  }
  return [...names]
    .map((name) => {
      const anywhere = name.includes('-') || ANYWHERE.has(name)
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const edge = name.includes('-') ? '[\\w-]' : '\\w'
      return { name, pattern: new RegExp(anywhere ? `(?<!${edge})${escaped}(?!${edge})` : `\`${escaped}\``) }
    })
    .concat([
      { name: '.orch', pattern: /\.orch\b/ },
      { name: 'CLAUDE_PLUGIN_ROOT', pattern: /\bCLAUDE_PLUGIN_ROOT\b/ },
    ])
}

function filesOf(dir: string, rel = ''): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const sub = rel ? `${rel}/${entry.name}` : entry.name
    if (excluded(sub) || entry.name === 'node_modules') continue
    if (entry.isDirectory()) found.push(...filesOf(join(dir, entry.name), sub))
    else if (entry.isFile()) found.push(sub)
  }
  return found
}

// `<저장소 상대 파일>:<줄>: <이름>` 을 모은다
function neutralViolations(root: string, folders: string[], shared: string[]): string[] {
  const patterns = forbiddenPatterns(root, shared)
  const found: string[] = []
  for (const folder of folders) {
    for (const rel of filesOf(join(root, folder))) {
      const buffer = readFileSync(join(root, folder, rel))
      if (buffer.includes(0)) continue
      buffer
        .toString('utf8')
        .split('\n')
        .forEach((line, index) => {
          for (const { name, pattern } of patterns) if (pattern.test(line)) found.push(`${folder}/${rel}:${index + 1}: ${name}`)
        })
    }
  }
  return found
}

function exportedList(root: string): { shared: string[]; folders: string[] } {
  const shared = sharedSkills(readFileSync(join(root, 'scripts/team-export/export-to-team.ts'), 'utf8'))
  if (!shared) throw new Error('export-to-team.ts 에서 SHARED_SKILLS 를 찾지 못했다')
  const folders = shared.map((name) => {
    const found = SKILL_ROOTS.map((r) => `${r}/${name}`).find((p) => existsSync(join(root, p)))
    if (!found) throw new Error(`내보내는 스킬 폴더가 없다: ${name}`)
    return found
  })
  return { shared, folders }
}

function write(root: string, file: string, text: string): void {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

describe('내보내는 공용 스킬의 중립 문구', () => {
  it('저장소의 내보내는 파일에 개인 도구 이름이 없다', () => {
    const { shared, folders } = exportedList(REPO_ROOT)
    assert.deepEqual(neutralViolations(REPO_ROOT, folders, shared), [])
  })

  function demo(): string {
    const root = tempDir()
    mkdirSync(join(root, 'skills/shared'), { recursive: true })
    mkdirSync(join(root, 'skills/orch'), { recursive: true })
    mkdirSync(join(root, 'skills/machine-cleanup'), { recursive: true })
    mkdirSync(join(root, 'skills/report'), { recursive: true })
    return root
  }

  it('orch 낱말은 README 와 스크립트 주석과 테스트 입력에서도 잡는다', () => {
    const root = demo()
    write(root, 'skills/shared/README.md', '- `orch`: 조율한다\n')
    write(root, 'skills/shared/scripts/a.ts', '// orch 의 검사\n')
    write(root, 'skills/shared/tests/a.spec.ts', "run('orch slot heavy')\n")
    assert.deepEqual(neutralViolations(root, ['skills/shared'], ['shared']), ['skills/shared/README.md:1: orch', 'skills/shared/scripts/a.ts:1: orch', 'skills/shared/tests/a.spec.ts:1: orch'])
  })

  it('하이픈이 있는 개인 스킬 이름과 .orch 경로와 fos-skills 를 잡는다', () => {
    const root = demo()
    write(root, 'skills/shared/a.md', 'machine-cleanup 과 같다\n.orch/state\nfos-skills 플러그인\n')
    assert.deepEqual(neutralViolations(root, ['skills/shared'], ['shared']), [
      'skills/shared/a.md:1: machine-cleanup',
      'skills/shared/a.md:2: orch',
      'skills/shared/a.md:2: .orch',
      'skills/shared/a.md:3: fos-skills',
    ])
  })

  it('report 같은 평범한 낱말은 백틱으로 감싼 스킬 이름만 잡는다', () => {
    const root = demo()
    write(root, 'skills/shared/a.md', 'report 를 쓴다\n보고서는 `report` 가 맡는다\n')
    assert.deepEqual(neutralViolations(root, ['skills/shared'], ['shared']), ['skills/shared/a.md:2: report'])
  })

  it('orchestration 과 orca 는 개인 도구 이름이 아니라 잡지 않는다', () => {
    const root = demo()
    write(root, 'skills/shared/a.md', '`orca orchestration ask` 로 묻는다. orchestrate 도 같다.\n')
    assert.deepEqual(neutralViolations(root, ['skills/shared'], ['shared']), [])
  })

  it('팀 사본으로 내보내지 않는 changes 와 CHANGELOG.md 는 보지 않는다', () => {
    const root = demo()
    write(root, 'skills/shared/changes/x.patch.md', '- orch 안내를 뺀다\n')
    write(root, 'skills/shared/CHANGELOG.md', '- orch 안내를 뺐다\n')
    assert.deepEqual(neutralViolations(root, ['skills/shared'], ['shared']), [])
  })

  it('내보내는 목록에 든 스킬 이름은 개인 도구 이름이 아니다', () => {
    const root = demo()
    mkdirSync(join(root, 'skills/plan'), { recursive: true })
    write(root, 'skills/shared/a.md', '`plan` 이 맡는다\n')
    assert.deepEqual(neutralViolations(root, ['skills/shared'], ['shared', 'plan']), [])
  })
})
