// 테스트용 가짜 실행 파일. 본체는 modules/testkit/fake-bin.ts 에 있다(규칙의 뜻, 하드 링크 재사용).

// 아래 값을 실행한 셸의 변수를 지운 뒤에 넣는다
import '../helpers/session-env.ts'

// 상태를 즉시 바꾸는 기존 가짜 호출은 캐시를 끈다. 캐시 전용 테스트가 명시적으로 켠다.
process.env.ORCH_GH_CACHE = '0'

import { fakeBin as plainBin, type FakeBin, type FakeRule } from '../../../../modules/testkit/fake-bin.ts'
import { unknownFlag } from '../helpers/orca-flags.ts'

export type { FakeRule, FakeCall, FakeBin } from '../../../../modules/testkit/fake-bin.ts'

// 규칙은 인자가 들어 있는지만 보므로 `--from` 하나만 거절한다. 실제 Orca 의 run-list 는 이 옵션을 받지 않는다
const refused = unknownFlag(['orchestration', 'run-list', '--from'])!
const REFUSE_FROM: FakeRule = { args: ['run-list', '--from'], code: refused.code, stdout: refused.stdout, stderr: refused.stderr }

export function fakeBin(dir: string, name: string, rules: FakeRule[], opts: { recordEnv?: string[] } = {}): FakeBin {
  if (name !== 'orca') return plainBin(dir, name, rules, opts)
  const bin = plainBin(dir, name, [REFUSE_FROM, ...rules], opts)
  return { ...bin, setRules: (next) => bin.setRules([REFUSE_FROM, ...next]) }
}
export { fakeCommandRules } from '../helpers/command-test.ts'
