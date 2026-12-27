// worker 를 이어 띄우거나 다른 Run 으로 옮겨 dispatch 가 바뀐 기록(state/dispatch-links.jsonl). 형식은 dispatch-links.schema.ts 가 정의한다.
// 새 dispatch 는 띄우기 이력에 없고 띄우기 기록(launched-workers)은 며칠 뒤 정리된다. 그 뒤에도 보드 줄이 이 저장소의 것인지 알려고 따로 남긴다.
// 띄우기 이력에 적지 않는 것은 그 이력이 모델 배정 통계의 시작 횟수로 쓰이기 때문이다.
import { appendFileSync } from "node:fs"
import { stateFile, type StatePlace } from "../state-layout.ts"
import { savedText } from "../fs.ts"
import { parseDispatchLink, type DispatchLink } from "./dispatch-links.schema.ts"

const FILE = "dispatch-links.jsonl"

// 보드 줄이 있는지와 상관없이 남긴다. 임시 워크트리의 판정(lib/cleanup/temp-judge.ts)이 이 기록으로 이어 띄운 dispatch 를 찾는다.
// 이미 같은 연결이 있거나 앞 dispatch 를 모르면 적지 않는다. kind 가 message 면 지시서 없이 보낸 글이다
export function recordDispatchLink(repo: string, before: string, after: string, kind?: DispatchLink["kind"]): void {
  if (!before || !after || before === after || linksOf(savedText(stateFile(repo, FILE)) ?? "").links.some((link) => link.before === before && link.after === after)) return
  const link: DispatchLink = { at: new Date().toISOString(), before, after, ...(kind === "message" ? { kind } : {}) }
  // 앞 쓰기가 줄 중간에서 끊겼어도 이 줄은 읽히게 줄바꿈으로 시작한다
  stateFile(repo, FILE).write((file) => appendFileSync(file, `\n${JSON.stringify(link)}\n`, "utf8"))
}

type Links = { links: Partial<DispatchLink>[]; broken: string[] }

const BROKEN_BEFORE = /"before":"([^"]*)"/

// 기록의 연결과 손상된 줄. 손상된 줄(한쪽 dispatch 가 없는 줄 포함)은 앞 dispatch 만 내고, 그것도 읽지 못했으면 null 이다. 파일을 읽지 못하면 던진다.
// 띄우기 이력과 함께 따라가는 worker/send-to-worker.ts 가 쓴다
export function dispatchLinks(repo: string): { links: { before: string; after: string; kind?: "message" }[]; broken: (string | null)[] } {
  const { links, broken } = linksOf(savedText(stateFile(repo, FILE)) ?? "")
  return {
    links: links.flatMap(({ before, after, kind }) => (before === undefined || after === undefined ? [] : [{ before, after, ...(kind === "message" ? { kind } : {}) }])),
    broken: [...broken.map((line) => BROKEN_BEFORE.exec(line)?.[1] ?? null), ...links.flatMap(({ before, after }) => (before === undefined || after === undefined ? [before ?? null] : []))],
  }
}

function linksOf(text: string): Links {
  const found: Links = { links: [], broken: [] }
  for (const line of text.split("\n")) {
    if (!line) continue
    try {
      found.links.push(parseDispatchLink(JSON.parse(line)))
    } catch {
      found.broken.push(line)
    }
  }
  return found
}

// start 에서 이어 띄운 dispatch 를 차례로 따라간 목록. 첫 값은 start 이고 마지막 값은 가장 나중에 이어 띄운 것이다.
// 파일을 읽지 못하거나 이 목록에 이어질 수 있는 줄이 손상됐으면 던진다. 이어진 것이 없다고 읽으면 도는 worker 의 워크트리를 주인 없음으로 본다
export function followDispatch(repo: string, start: string): string[] {
  const { links, broken } = linksOf(savedText(stateFile(repo, FILE)) ?? "")
  const chain = [start]
  for (let size = 0; size !== chain.length;) {
    size = chain.length
    for (const { before, after } of links) {
      if (before === undefined || after === undefined || !chain.includes(before) || chain.includes(after)) continue
      chain.push(after)
    }
  }
  for (const line of broken) {
    const before = BROKEN_BEFORE.exec(line)?.[1]
    if (before === undefined || chain.includes(before)) throw new Error(`이어 띄운 기록에 손상된 줄이 있다: ${stateFile(repo, FILE)}`)
  }
  return chain
}

// dispatch 를 이어 띄우기 전의 dispatch. 여럿이면 먼저 적은 것이고, 모르면 null 이다. 손상된 줄은 건너뛴다.
// 새로 띄운 연결(다시 띄우기, 후속 지시)도 들어 있어 같은 일을 이어받았다는 뜻은 아니다
export function previousDispatch(repo: string, dispatch: string): string | null {
  return linksOf(savedText(stateFile(repo, FILE)) ?? "").links.find((link) => link.after === dispatch && link.before !== undefined)?.before ?? null
}

// 기록의 dispatch 모두. 그 저장소가 worker 를 다시 띄울 때만 쓰는 파일이라 옛것과 새것이 모두 그 저장소의 dispatch 다. 손상된 줄은 건너뛴다
export function linkedDispatches(place: StatePlace): Set<string> {
  const dispatches = new Set<string>()
  for (const { before, after } of linksOf(savedText(stateFile(place, FILE)) ?? "").links) {
    for (const dispatch of [before, after]) if (dispatch !== undefined) dispatches.add(dispatch)
  }
  return dispatches
}

export function addLinkedDispatches(repo: string, dispatches: Set<string>): void {
  for (const dispatch of linkedDispatches(repo)) dispatches.add(dispatch)
}
