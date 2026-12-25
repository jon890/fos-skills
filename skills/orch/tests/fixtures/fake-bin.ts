// 테스트용 가짜 실행 파일. 본체는 modules/testkit/fake-bin.ts 에 있다(규칙의 뜻, 하드 링크 재사용).

// 아래 값을 실행한 셸의 변수를 지운 뒤에 넣는다
import '../helpers/session-env.ts'

// 상태를 즉시 바꾸는 기존 가짜 호출은 캐시를 끈다. 캐시 전용 테스트가 명시적으로 켠다.
process.env.ORCH_GH_CACHE = '0'

import { fakeBin as plainBin, type FakeBin, type FakeRule } from '../../../../modules/testkit/fake-bin.ts'
import { REFUSES_FROM, unknownFlag } from '../helpers/orca-flags.ts'

export type { FakeRule, FakeCall, FakeBin } from '../../../../modules/testkit/fake-bin.ts'

// 규칙은 인자가 들어 있는지만 보므로 모르는 옵션 가운데 `--from` 만 거절한다
const REFUSALS: FakeRule[] = REFUSES_FROM.map((verb) => {
  const args = ['orchestration', verb, '--from']
  const { code, stdout, stderr } = unknownFlag(args)!
  return { args, code, stdout, stderr }
})

export function fakeBin(dir: string, name: string, rules: FakeRule[], opts: { recordEnv?: string[] } = {}): FakeBin {
  if (name !== 'orca') return plainBin(dir, name, rules, opts)
  const bin = plainBin(dir, name, [...REFUSALS, ...rules], opts)
  return { ...bin, setRules: (next) => bin.setRules([...REFUSALS, ...next]) }
}
export { fakeCommandRules } from '../helpers/command-test.ts'
