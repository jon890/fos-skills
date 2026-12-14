// pre-commit 훅의 판단(Oxlint 실행 명령 고르기, 내보내는 스킬 파일의 개인 도구 이름)을 함수로 직접 본다. 프로세스를 띄우지 않는다.
// 실제 git commit 으로 보는 흐름은 pre-commit.spec.ts 가 맡는다.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { tempDir } from '../modules/testkit/temp.ts'
import { neutralFindings, oxlintRunner } from './pre-commit.ts'

const enoent = Object.assign(new Error('spawnSync oxlint ENOENT'), { code: 'ENOENT' })

describe('pre-commit 의 Oxlint 실행 명령', () => {
  test('전역 oxlint 가 없으면 CI 와 같은 고정 버전 npx 로 돌린다', () => {
    assert.deepEqual(oxlintRunner({ error: enoent, status: null, stdout: '', stderr: '' }), { command: 'npx', args: ['-y', 'oxlint@1.97.0'] })
  })

  test('전역 oxlint 의 버전이 다르면 고정 버전 npx 로 돌린다', () => {
    assert.deepEqual(oxlintRunner({ status: 0, stdout: 'Version: 1.10.0\n', stderr: '' }), { command: 'npx', args: ['-y', 'oxlint@1.97.0'] })
  })

  test('전역 oxlint 가 지정 버전이면 그것을 쓴다', () => {
    assert.deepEqual(oxlintRunner({ status: 0, stdout: 'Version: 1.97.0\n', stderr: '' }), { command: 'oxlint', args: [] })
  })

  test('전역 oxlint 가 버전 확인에서 실패하면 이유를 내고 막는다', () => {
    assert.deepEqual(oxlintRunner({ status: 3, stdout: '', stderr: '깨진 설치\n' }), { error: 'pre-commit: Oxlint 실행에 실패했다. 깨진 설치' })
  })
})

describe('pre-commit 의 내보내는 스킬 파일 개인 도구 이름 검사', () => {
  function repo(): string {
    const root = tempDir('pre-commit-neutral-')
    const files: Record<string, string> = {
      'scripts/team-export/export-to-team.ts': "export const SHARED_SKILLS = ['shared']\n",
      'skills/shared/SKILL.md': '공용\n',
      'skills/orch/SKILL.md': '개인\n',
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return root
  }
  const staged = (blobs: Record<string, string>) => (path: string) => (path in blobs ? Buffer.from(blobs[path]) : null)

  test('내보내는 스킬 문서의 스테이징된 내용에 orch 가 있으면 줄과 이름을 낸다', () => {
    const blobs = { 'skills/shared/SKILL.md': '첫 줄\n`orch pr reply` 로 회신한다\n' }
    assert.deepEqual(neutralFindings(repo(), Object.keys(blobs), staged(blobs)), { findings: ['skills/shared/SKILL.md:2: orch'], unreadable: [] })
  })

  test('내보내지 않는 스킬, 변경 조각, 스킬 밖 파일은 보지 않는다', () => {
    const blobs = { 'skills/orch/SKILL.md': 'orch\n', 'skills/shared/changes/a.patch.md': '- orch 안내\n', 'docs/a.md': 'orch\n' }
    assert.deepEqual(neutralFindings(repo(), Object.keys(blobs), staged(blobs)), { findings: [], unreadable: [] })
  })

  test('스테이징된 내용을 읽지 못한 내보내는 파일은 따로 알린다', () => {
    assert.deepEqual(neutralFindings(repo(), ['skills/shared/SKILL.md'], staged({})), { findings: [], unreadable: ['skills/shared/SKILL.md'] })
  })

  test('내보내기 목록 파일이 없는 저장소에서는 보지 않는다', () => {
    const root = tempDir('pre-commit-neutral-')
    assert.deepEqual(neutralFindings(root, ['skills/shared/SKILL.md'], staged({ 'skills/shared/SKILL.md': 'orch\n' })), { findings: [], unreadable: [] })
  })

  test('내보내기 목록을 읽지 못하면 검사하지 못한 이유를 돌려준다', () => {
    const root = repo()
    writeFileSync(join(root, 'scripts/team-export/export-to-team.ts'), '// 목록 없음\n')
    const result = neutralFindings(root, ['skills/shared/SKILL.md'], staged({ 'skills/shared/SKILL.md': 'orch\n' }))
    assert.match(result.skipped ?? '', /SHARED_SKILLS/)
    assert.deepEqual(result.findings, [])
  })
})
