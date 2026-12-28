// 출근 모드가 바뀐 것을 이 컴퓨터에서 상주 루프가 도는 저장소의 메인 세션마다 한 줄로 알린다.
// 켜고 끄는 명령(work/work-mode.ts)과 저절로 꺼진 것을 보는 루프 단계(loop/steps/work-mode.ts)가 함께 쓴다. 할 일은 lib/help/notices.ts 가 붙인다.
import { basename } from "node:path"
import { atDefaultRoot } from "../cloud/gate.ts"
import { cloudEnabled } from "../cloud/records.ts"
import { visitOther } from "../folder-place.ts"
import { real } from "../fs.ts"
import { ConfigError } from "../../core/config.ts"
import { workSettings, type WorkSettings } from "../machine/machine-config.ts"
import { clockText, type WorkMode } from "../machine/work-mode.ts"
import { repoKind, type RepoKind } from "../machine/work-repo.ts"
import { loopStatus } from "./loop.ts"
import { findReachableMain, registeredCheckouts } from "./main-coordinator.ts"
import { notifyRun, type NoticeResult } from "./notice-transport.ts"

export const WORK_ON = "WORK-MODE-ON"
export const WORK_OFF = "WORK-MODE-OFF"

type Place = { repo: string; kind: RepoKind; cloud: boolean }
// 알릴 메인 하나. 한 Run 이 여러 저장소의 메인이면 places 가 여럿이다
export type Listener = { run: string; places: Place[] }
export type Listeners = { listeners: Listener[]; failures: { repo: string; error: string }[] }

// 끌 때 쓰는 설정. 머신 설정이 틀려도 켰을 때 알린 세션에는 꺼졌다고 알린다
export function settingsForOff(): WorkSettings {
  try {
    return workSettings()
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return { offAt: "", personalMax: 0, hosts: [], paths: [], split: true }
  }
}

// 다른 저장소의 루프와 메인은 기본 자리에서 읽는다. ORCH_DIR 은 부른 저장소의 것이라, 그 값이 있으면 own 만 그 자리에서 한 번 더 본다.
// 저장소 목록을 읽지 못하면 던지지 않고 error 를 돌려준다
export function workListeners(own: string, settings: WorkSettings, now = Date.now()): Listeners | { error: string } {
  const listed = registeredCheckouts()
  if (!listed.ok) return { error: listed.error }
  const found = new Map<string, Listener>()
  const failures: Listeners["failures"] = []
  const look = (repo: string) => {
    if (!loopStatus(repo, now).alive) return
    const main = findReachableMain(repo)
    if (main.kind === "unknown") failures.push({ repo, error: main.error })
    if (main.kind !== "main") return
    const listener = found.get(main.run) ?? { run: main.run, places: [] }
    listener.places.push({ repo, kind: repoKind(repo, settings), cloud: cloudEnabled(repo) })
    found.set(main.run, listener)
  }
  if (process.env.ORCH_DIR) look(real(own))
  // 작업 폴더를 정하지 못한 저장소 하나 때문에 나머지 메인에 알리지 못하면 안 된다. 그 저장소는 확인하지 못한 것으로 남긴다
  const visit = (repo: string) =>
    visitOther(
      repo,
      () => look(repo),
      (error) => void failures.push({ repo, error }),
    )
  atDefaultRoot(() => listed.repos.forEach(visit))
  return { listeners: [...found.values()], failures }
}

// 켜졌을 때 그 저장소에서 달라지는 것. 명령 출력과 알림이 같은 글을 쓴다
export function onText(mode: WorkMode, settings: WorkSettings, places: Pick<Place, "kind" | "cloud">[]): string {
  const personal = places.filter((place) => place.kind !== "work")
  const parts = [`출근 모드를 켰다(${clockText(mode.until)} 까지). 이 맥에 새로 뜨는 개인 저장소 worker 는 모두 합쳐 ${settings.personalMax}개까지다`]
  if (personal.length < places.length) parts.push("회사 저장소는 나머지 자리를 쓰고 클라우드로 보내지 않는다")
  if (personal.some((place) => place.cloud)) parts.push("개인 저장소의 cloud 칸이 없는 지시서는 클라우드에서 먼저 시작한다")
  return `${parts.join(". ")}. 이미 도는 worker 는 그대로 둔다`
}

export const offText = (why: string): string => `출근 모드가 꺼졌다(${why}). 개인 저장소 worker 의 자리 제한이 없어지고, cloud 칸이 없는 지시서는 다시 맥에서 띄운다`

// 앞서 알리지 못한 저장소만 남긴다. repos 가 없으면 모두다
export const onlyLeft = (found: Listeners, repos: string[] | undefined): Listeners =>
  repos === undefined
    ? found
    : { listeners: found.listeners.filter(({ places }) => places.some(({ repo }) => repos.includes(repo))), failures: found.failures.filter(({ repo }) => repos.includes(repo)) }

// 메인마다 한 번 보낸다. except 는 알리지 않을 Run(명령을 부른 세션)이다. 보내지 못한 것과 확인하지 못한 저장소의 줄을 돌려주고, left 에 그 저장소를, unsure 에 전달됐을 수도 있는 저장소를 적는다
export function tellListeners(
  { listeners, failures }: Listeners,
  kind: typeof WORK_ON | typeof WORK_OFF,
  text: (listener: Listener) => string,
  { except = null, send = notifyRun }: { except?: string | null; send?: (run: string, kind: string, text: string) => NoticeResult } = {},
): { told: string[]; failed: string[]; left: string[]; unsure: string[] } {
  const told: string[] = []
  const left = failures.map(({ repo }) => repo)
  const unsure: string[] = []
  const failed = failures.map(({ repo, error }) => `${basename(repo)} 의 메인 세션을 확인하지 못했다: ${error}`)
  for (const listener of listeners.filter(({ run }) => run !== except)) {
    const names = listener.places.map(({ repo }) => basename(repo)).join(", ")
    const sent = send(listener.run, kind, text(listener))
    if (sent.ok) told.push(names)
    else {
      failed.push(`${names} 의 메인 세션(${listener.run})에 보내지 못했다: ${sent.error}`)
      ;(sent.unconfirmed ? unsure : left).push(...listener.places.map(({ repo }) => repo))
    }
  }
  return { told, failed, left, unsure }
}
