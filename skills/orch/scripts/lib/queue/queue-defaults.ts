// 설정의 queue 절에서 명령줄에 없는 머지 큐 옵션을 만든다. 머지 큐 래퍼(merge-with-finish.ts)와 `orch queue gate` 가 함께 쓴다.
// 키와 옵션의 대응은 core/queue-options.ts 가, 값 꼴은 키 정의 표가 소유하고, 여기는 값을 옵션 인자로 바꾸는 규칙만 갖는다.

import { rawSection, readKeys } from "../../core/config-zone.ts"
import type { QUEUE } from "../../core/config-keys.ts"
import type { Config } from "../config.ts"
import { QUEUE_FLAGS, QUEUE_GROUPS, QUEUE_NAMED, QUEUE_NUMBERS, QUEUE_REPEATED, QUEUE_VALUE_OPTIONS, QUEUE_VALUES } from "../../core/queue-options.ts"

type QueueKey = keyof typeof QUEUE

// 머지 큐 인자 가운데 명령줄에 준 옵션 이름. 값 자리는 세지 않는다
function givenOptions(queue: string[]): Set<string> {
  const given = new Set<string>()
  let skip = false
  for (const arg of queue) {
    if (skip) skip = false
    else if (arg.startsWith("-")) {
      given.add(arg)
      skip = QUEUE_VALUE_OPTIONS.includes(arg)
    }
  }
  return given
}

// 값 꼴(공통 꼴)은 키 정의 표(core/config-keys.ts 의 QUEUE)가 판정한다. 틀리면 ConfigError 다.
// 설정에 있는 키만 옵션으로 바꾸고, 명령줄에 그 옵션이 있으면 값을 보지 않는다. sweep_args 와 unit_groups 는 옵션이 있어도 값을 본다.
// 읽는 순서는 VALUES, FLAGS, REPEATED, GROUPS, NAMED 묶음 순서다. 출력 인자 순서와 먼저 나는 오류가 이 순서를 따른다
export function queueDefaults(queue: string[], config: Config): string[] {
  const body = rawSection(config, "queue")
  const given = givenOptions(queue)
  const present = (key: string) => key in body
  const wanted = [
    ...Object.entries(QUEUE_VALUES).filter(([key, option]) => present(key) && !given.has(option)),
    ...Object.entries(QUEUE_FLAGS).filter(([key, option]) => present(key) && !given.has(option)),
    ...Object.entries(QUEUE_REPEATED).filter(([key]) => present(key)),
    ...Object.entries(QUEUE_GROUPS).filter(([key]) => present(key)),
    ...Object.entries(QUEUE_NAMED).filter(([key, option]) => present(key) && !given.has(option)),
  ].map(([key]) => key as QueueKey)
  const values = readKeys(config, "queue", wanted) as Record<string, unknown>
  const extra: string[] = []
  for (const key of wanted) {
    const value = values[key]
    if (Object.hasOwn(QUEUE_VALUES, key)) {
      // 필수 체크 이름에는 쉼표가 들 수 있어 목록은 이름마다 --required-check 로 넘긴다
      if (key === "required" && Array.isArray(value)) {
        if (!given.has("--required-check")) for (const name of value as string[]) extra.push("--required-check", name)
      } else {
        extra.push(QUEUE_VALUES[key], QUEUE_NUMBERS.includes(key) ? String(value) : (value as string))
      }
    } else if (Object.hasOwn(QUEUE_FLAGS, key)) {
      if (value) extra.push(QUEUE_FLAGS[key])
    } else if (Object.hasOwn(QUEUE_REPEATED, key)) {
      if (!given.has(QUEUE_REPEATED[key])) for (const arg of value as string[]) extra.push(QUEUE_REPEATED[key], arg)
    } else if (Object.hasOwn(QUEUE_GROUPS, key)) {
      if (!given.has(QUEUE_GROUPS[key])) for (const members of value as string[][]) extra.push(QUEUE_GROUPS[key], members.join(","))
    } else {
      for (const group of value as { name: string; pattern: string }[]) extra.push(QUEUE_NAMED[key], `${group.name}=${group.pattern}`)
    }
  }
  return extra
}
