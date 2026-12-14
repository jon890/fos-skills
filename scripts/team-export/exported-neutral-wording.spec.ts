// 팀 저장소로 내보내는 공용 스킬의 파일에 이 저장소의 개인 도구 이름이 들어오지 못하게 막는다.
// 규칙은 neutral-wording.ts 가 소유하고, 커밋 전 검사(githooks/pre-commit.ts)도 같은 규칙을 쓴다.

import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { tempDir } from '../../modules/testkit/temp.ts'
import { excluded } from './team-skill-content.ts'
import { exportedList, forbiddenPatterns, textViolations } from './neutral-wording.ts'

const REPO_ROOT = join(import.meta.dirname, '..', '..')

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
  return folders.flatMap((folder) => filesOf(join(root, folder)).flatMap((rel) => textViolations(`${folder}/${rel}`, readFileSync(join(root, folder, rel)), patterns)))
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
