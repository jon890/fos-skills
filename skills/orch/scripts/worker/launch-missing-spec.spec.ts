// 지시서 파일이 없을 때 launch-worker 의 거부 문구(missingSpecMessage)를 본다. 정리가 옮긴 휴지통에서 같은 이름을 찾는다.
// launch 가 `허락:` 줄 검사 전에 거부하는 흐름은 launch-worker.spec.ts 의 「거부와 사용법」 이 본다.

import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tempDir } from '../../../modules/testkit/temp.ts'
import { missingSpecMessage } from '../scripts/worker/launch-worker.ts'

test('지시서가 없으면 휴지통에 남은 같은 이름을 최근 것부터 알린다', () => {
  const root = tempDir('missing-spec-')
  const older = join(root, 'orch-cleanup-20261201', 'orch', 'specs', 'spec-a.md')
  const newer = join(root, 'orch-cleanup-20261202', 'orch', 'specs', 'spec-a.md.2')
  for (const file of [older, newer, join(root, 'orch-cleanup-20261202', 'orch', 'specs', 'spec-ab.md'), join(root, 'other', 'spec-a.md')]) {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, '')
  }
  utimesSync(older, new Date(1_000_000), new Date(1_000_000))
  const message = missingSpecMessage('/repo/.orch/specs/spec-a.md', root)
  assert.equal(message, `거부: 지시서 파일이 없다: /repo/.orch/specs/spec-a.md. 휴지통에 같은 이름이 있다: ${newer}, ${older}. 그 파일을 원래 자리로 되돌려 다시 띄운다`)
})

test('휴지통에 없으면 찾을 자리를 알린다', () => {
  const root = tempDir('missing-spec-')
  assert.equal(missingSpecMessage('/repo/spec-z.md', root), `거부: 지시서 파일이 없다: /repo/spec-z.md. 정리가 옮겼다면 ${join(root, 'orch-cleanup-<날짜>')} 아래를 찾아 되돌린다`)
})
