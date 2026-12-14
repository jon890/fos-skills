import { test } from 'node:test'
import { runGolden } from '../fixtures/golden-run.ts'

test('고정 입력에서 출력, 종료 뒤 상태, 같은 프로세스 사례의 gh 호출 차례가 기록과 같다', () => runGolden())
