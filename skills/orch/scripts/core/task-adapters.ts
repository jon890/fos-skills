// 업무 도구의 번호·주소 값 변환. 어댑터를 더할 때 키 정의 표(config-keys.ts)의 taskAdapter 꼴과 lib 의 주소 만들기를 더한다.
import type { TaskAdapter } from "./config-keys.ts"
import { readKeys } from "./config-zone.ts"
import type { Config } from "./config.ts"

// 어댑터의 설정 판정(TaskAdapter, TASK_ADAPTER_KEYS, 주소 판정)은 키 정의 표(config-keys.ts 의 BOARD.task)가 값 꼴로 갖는다
export { TASK_ADAPTER_KEYS, type TaskAdapter } from "./config-keys.ts"

export function taskAdapterOf(config: Config): TaskAdapter | null {
  return readKeys(config, "board", ["task"]).task ?? null
}

export function normalizeRef(adapter: TaskAdapter | null, ref: string): string {
  return adapter?.kind === "dooray" && !ref.includes("/") ? `${adapter.project}/${ref}` : ref
}

// 주소 뒤에 붙은 문장 부호와 마크다운 표시, 그 뒤나 영문자와 숫자 바로 뒤의 조사는 주소가 아니다. 닫는 괄호는 주소 안에 짝이 없을 때만 뗀다
const PARTICLE = /(?<=[A-Za-z0-9.,;:!?*|\]}])(?:에서|으로|까지|부터|이나|을|를|이|가|은|는|에|의|로|와|과|도)$/

function trimTail(url: string): string {
  let text = url
  for (let before = ""; before !== text;) {
    before = text
    text = text.replace(PARTICLE, "").replace(/[.,;:!?*|[{]$/, "")
    for (const [open, close] of ["[]", "{}"]) if (text.endsWith(close) && text.split(open).length < text.split(close).length) text = text.slice(0, -1)
  }
  return text
}

export function urlFromLine(adapter: TaskAdapter | null, line: string): string | null {
  if (!adapter) return null
  for (const match of line.matchAll(/https?:\/\/[^\s<>()「」`'"]+/g)) {
    const value = trimTail(match[0])
    try {
      if (new URL(value).host === adapter.host) return value
    } catch {}
  }
  return null
}

export function templateUrl(adapter: Extract<TaskAdapter, { kind: "url-template" }>, ref: string): string {
  return adapter.url.replaceAll("{number}", encodeURIComponent(ref).replaceAll("%2F", "/"))
}

export function doorayParts(ref: string): { project: string; number: string } | null {
  const at = ref.lastIndexOf("/")
  const project = ref.slice(0, at),
    number = ref.slice(at + 1)
  return at > 0 && /^\d+$/.test(number) ? { project, number } : null
}
