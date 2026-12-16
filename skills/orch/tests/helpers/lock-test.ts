import type { TestContext } from 'node:test'
import { withLocker } from '../../scripts/lib/flock.ts'
import { memoryLock } from './heavy-slot-world.ts'
import { test as repoTest } from './repo-path-test.ts'

// 같은 테스트의 호출끼리 파일 경로별로 잠금을 공유한다.
export function test(name: string, body: (context: TestContext) => unknown): Promise<void> {
  return repoTest(name, (context) => withLocker(memoryLock().lock, () => body(context)))
}
