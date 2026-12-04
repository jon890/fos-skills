// browser 스킬 문서가 부르는 말, 소유 경계, 드라이버 경로를 잃지 않았는지 본다.

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'

const SKILL = join(import.meta.dirname, '..')
const TEXT = readFileSync(join(SKILL, 'SKILL.md'), 'utf8')

function splitSkill(text: string) {
  const [, frontmatter, body] = text.match(/^---\r?\n([\s\S]*?\r?\n)---\r?\n([\s\S]*)/) ?? []
  assert.ok(frontmatter && body, 'SKILL.md 머리말과 본문이 있어야 한다')
  const description = frontmatter.match(/^description:[ \t]*\|\r?\n((?:[ \t]+[^\r\n]*\r?\n)+)/m)?.[1]
  assert.ok(description, '머리말에 여러 줄로 쓴 description 이 있어야 한다')
  return { description: description.trim().replace(/\s+/g, ' '), body }
}

const { description, body } = splitSkill(TEXT)

// browser-driver 의 진입점. 스킬 폴더 안에 있다. 구현 언어를 바꾸면 이 경로만 고친다
const DRIVER_ENTRY = join(SKILL, 'browser-driver', 'browser_driver.ts')

describe('browser SKILL.md', () => {
  test('최상위 version 을 쓰는 사본에서도 description 만 읽는다', () => {
    const exported = TEXT.replace(/^metadata:\n  version:/m, 'version:')
    assert.equal(splitSkill(`${exported}\n본문에만 있는 문장`).description, description)
  })

  test('description 이 부르는 말을 갖는다', () => {
    for (const phrase of ['브라우저로', '콘솔에서', '웹 화면에서 확인', '화면으로 해야 하는 작업', 'CLI 나 API 로 안 되는 작업']) {
      assert.ok(description.includes(phrase), phrase)
    }
  })

  test('description 이 호출 경계를 안내하고 본문이 드라이버 사용법을 가리킨다', () => {
    for (const phrase of ['사람이 할 일', '사내 시스템 전용 스킬(APMS, GRM 등)이 있으면 그 스킬을 먼저 쓴다']) {
      assert.ok(description.includes(phrase), phrase)
    }
    assert.match(body, /명령 목록, 반환값, 종료 코드는 `help`/)
    assert.ok(body.includes('browser-driver/README.md'))
  })

  test('플러그인 래퍼를 스킬 안의 진입점보다 먼저 찾는다', () => {
    const wrapper = TEXT.indexOf('"$SKILL_DIR/../../bin/browser-driver"')
    const entry = TEXT.indexOf('"$SKILL_DIR/browser-driver/browser_driver.ts"')
    assert.ok(wrapper >= 0 && entry > wrapper)
    assert.ok(existsSync(DRIVER_ENTRY))
  })

  test('본문이 공간 분리와 로그인 규칙을 지킨다', () => {
    for (const rule of ['BROWSER_EGO_SPACE', 'BROWSER_EGO_PURPOSE=personal', 'reset', '자격 증명을 넣지 않는다', '.claude/browser-overlay.md']) {
      assert.ok(body.includes(rule), rule)
    }
  })
})
