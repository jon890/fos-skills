// cleanup/handoff-cleanup.ts 가 설정 파일의 cleanup 절에서 읽는 값. 그 명령은 불러오면 바로 돌아서, 테스트가 부를 수 있게 따로 둔다
import { readKeys } from '../../core/config-zone.ts'
import type { Config } from '../../core/config.ts'

// 명령줄 값이 있으면 설정 값을 보지 않는 cleanup 키. 지금처럼 명령줄 값이 이긴다
const OVERRIDDEN_KEYS = ['repo', 'gh_host', 'run', 'orch_dir', 'previews', 'board', 'trash', 'queue_days', 'folder_days', 'data_days', 'data_ext'] as const

// 설정 파일의 cleanup 절에서 명령이 쓸 값. given 은 명령줄로 받은 키(설정 이름 꼴)이고 그 키의 설정 값은 읽지 않는다.
// handoff_days 와 apply 는 명령줄 옵션이 없거나 합치므로 늘 읽는다. 일수는 이 명령의 꼴(음수도 받는다)로 읽는다.
// 값 꼴과 기본값은 키 정의 표(core/config-keys.ts 의 CLEANUP)가 정한다
export function cleanupSettings(config: Config, given: ReadonlySet<string> = new Set()) {
  return readKeys(config, 'cleanup', [...OVERRIDDEN_KEYS.filter((key) => !given.has(key)), 'handoff_days', 'apply'], { reader: 'handoff-cleanup' })
}
