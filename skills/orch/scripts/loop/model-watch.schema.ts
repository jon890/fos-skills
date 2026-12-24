// 머신 폴더의 model-watch.json 의 형식. 읽고 쓰는 곳은 loop/model-watch.ts 이고, 무엇을 언제 알리는지는 그 머리 주석이 정한다.
// Codex CLI 와 계정이 머신에 하나라 기록도 머신에 하나다. 파일 옆 잠금 안에서 읽고, 옆 파일에 쓴 뒤 rename 한다.
import { objectOr } from "../core/json.ts"
import type { CodexModel } from "../lib/accounts/model-generation.ts"

export const STORED = {
  path: "~/.cache/orch/model-watch.json",
  summary: "루프가 하루 한 번 읽은 Codex 모델 목록과 새 모델, 모델 표의 낡은 행을 저장소마다 어디까지 알렸는지 적는다.",
  cleanup: "지우지 않는다. 지우면 다음 감지가 그때 목록을 기준점으로 새로 잡는다.",
}

export type RepoWatch = {
  // 이 저장소가 저장된 목록으로 자기 일(알림, 보드, 표)을 마지막으로 한 시각(ms). 머신의 checked_at 보다 이르면 다시 한다
  checked_at: number | null
  // MODEL-NEW 로 알린 모델. 보내지 못한 것도 넣는다. 이미 결정한 모델은 알리지 않고 넣는다
  announced: string[]
  // 보드 쓰기에 성공한 모델. 없는 모델은 목록을 읽을 때마다 보드 쓰기만 다시 한다. 이 칸이 없는 옛 기록은 announced 와 같은 것으로 읽는다
  boarded: string[]
  // 모델 표에서 다룬 바꿈. at 은 그 일을 한 시각(ms)이다. 열쇠는 아래 넷이고, 옛 루프가 쓴 다른 열쇠가 남아 있을 수 있다
  //   stale:<행>:<옛>><새>   옛 세대를 가리키는 Codex 행을 알렸다
  //   stale:claude:<새>      Claude 새 세대를 알렸다
  //   board:<새>             그 세대의 보드 항목을 더했다
  //   claude-checked         Claude 새 세대를 마지막으로 본 시각
  tables: Record<string, { at: number }>
}

export type WatchState = {
  // 목록을 마지막으로 읽은 시각(ms). 읽지 못해도 적는다. 읽은 적이 없으면 null 이다
  checked_at: number | null
  // 첫 목록에 보이던 모델에서 loop/model-watch.ts 의 FIRST_COMPARE 를 뺀 것. 기준점이다. 아직 없으면 null 이다
  baseline: string[] | null
  // 마지막으로 읽은 목록. 새로 읽은 목록이 이미 본 세대보다 낡았으면 덮지 않는다
  models: CodexModel[] | null
  // 기준점 뒤에 나타난 현재 세대 모델
  found: string[]
  // 보드에서 닫은 새 모델 결정. 열쇠는 모델이다. at 은 적은 시각(ms), via 는 닫힌 항목을 본 보드 경로다. 여기 든 모델은 어느 저장소에도 다시 알리지 않는다
  decided: Record<string, { at: number; via: string }>
  // 열쇠는 저장소 경로다
  repos: Record<string, RepoWatch>
}

const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null)

// 꼴이 다른 칸은 그 칸만 처음 상태로 본다. 객체가 아니면 한 번도 읽지 않은 기록이다. models 의 항목과 tables 의 값은 확인하지 않는다
export function parseWatch(value: unknown): WatchState {
  const raw = objectOr(value)
  const repos: Record<string, RepoWatch> = {}
  for (const [repo, one] of Object.entries(objectOr(raw.repos))) {
    const r = objectOr(one)
    repos[repo] = {
      checked_at: typeof r.checked_at === "number" ? r.checked_at : null,
      announced: list(r.announced) ?? [],
      boarded: list(r.boarded) ?? list(r.announced) ?? [],
      tables: objectOr(r.tables),
    }
  }
  return {
    checked_at: typeof raw.checked_at === "number" ? raw.checked_at : null,
    baseline: list(raw.baseline),
    models: Array.isArray(raw.models) ? (raw.models as CodexModel[]) : null,
    found: list(raw.found) ?? [],
    decided: Object.fromEntries(
      Object.entries(objectOr(raw.decided)).flatMap(([slug, one]) => {
        const d = objectOr(one)
        return typeof d.at === "number" ? [[slug, { at: d.at, via: typeof d.via === "string" ? d.via : "" }]] : []
      }),
    ),
    repos,
  }
}
