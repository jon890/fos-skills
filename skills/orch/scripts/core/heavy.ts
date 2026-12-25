// heavy 절(config.json)을 읽는다. slot/heavy-slot.ts 와 slot/remote-run.ts 가 쓴다. 값의 꼴은 키 정의 표(config-keys.ts 의 HEAVY)가 소유하고 검사표도 그 표를 쓴다.
// local_only 는 원격 실행 대상이어도 맥에서만 돌릴 명령의 정규식 목록이다(spec.md REQ12). macOS 전용 검사와, 기준 브랜치나 앞 커밋을 읽는 검사를 적는다.
//     원격 복사본은 커밋이 없는 새 git 저장소라 origin/main 과 앞 커밋이 없다(slot/remote-run.ts 머리 주석의 원격 셸 3).
// require_slot 은 대기열로 감싸야 하는 명령의 정규식 목록이다. 막는 일은 Bash 훅(hooks/block-unqueued-heavy.ts)이 한다. 값이 있으면 대기열은 명령을 더 잘게 나눠 분류한다(slot/heavy-slot.ts 의 parts).
// long 은 맥 공용 대기열의 오래 걸리는 줄에 세울 명령의 정규식 목록이다(docs/features/orch/machine-load/spec.md REQ19).
// weights 는 { 정규식: 양의 정수 } 객체다. 맥 공용 대기열에서 그 명령이 쓰는 자리 수다(docs/features/orch/machine-load/spec.md REQ15).
// memory_gb 는 { 정규식: 0 이상의 수 } 객체다. 메모리 한도가 있는 Linux 서버에서 그 명령에 필요한 메모리(GB)다(같은 스펙 REQ20). 판단은 lib/machine/memory-need.ts 가 한다.

import { readKeys } from "./config-zone.ts"
import type { Config } from "./config.ts"

export type Heavy = Record<"exclusive" | "normal" | "light" | "wait_idle" | "local_only" | "require_slot" | "long", RegExp[]> & {
  slots?: number
  weights: Array<[RegExp, number]>
  memory_gb: Array<[RegExp, number]>
}

// heavy 절(설정 파일의 heavy 값)을 정규식으로 바꾼다. 값의 꼴은 키 정의 표(config-keys.ts 의 HEAVY)가 판정하고, 틀리면 ConfigError 다
export function compileHeavy(body: unknown): Heavy {
  const read = readKeys({ heavy: body } as Config, "heavy", ["slots", "weights", "memory_gb", "exclusive", "normal", "light", "wait_idle", "local_only", "require_slot", "long"])
  return {
    exclusive: read.exclusive,
    normal: read.normal,
    light: read.light,
    wait_idle: read.wait_idle,
    local_only: read.local_only,
    require_slot: read.require_slot,
    long: read.long,
    weights: Object.entries(read.weights).map(([source, value]): [RegExp, number] => [new RegExp(source), value]),
    memory_gb: Object.entries(read.memory_gb).map(([source, value]): [RegExp, number] => [new RegExp(source), value]),
    ...(read.slots === undefined ? {} : { slots: read.slots }),
  }
}
