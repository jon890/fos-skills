import { confirmation } from "../../../../../../modules/work-board/approval/confirmation.ts"
import { isDeclined, isPending, validateAdd, type Approval } from "../../../core/approvals.ts"
import { readApprovals, readPressSignal, recordPress, RUNTIME_ORIGIN, type PressRequest } from "../../board/approvals.ts"
import { approvalRoot } from "../../board/board-file.ts"
import { orchDir } from "../../paths.ts"
import { checked } from "../../../dashboard/board-data/plan.ts"
import { localPreviewPath, previewRoot, sameRoot, verifiedPreview } from "../preview/archive.ts"
import { readPreview } from "../preview/read.ts"
import type { runtimeRepos } from "../runtime-repos.ts"
import { runtimeAccess, runtimeSource } from "../runtime-source.ts"

type Ref = { key: string; version: string }
type Card = { id: string; version: number }
type Input = Omit<PressRequest, "origin"> & { click: string }
type Repos = ReturnType<typeof runtimeRepos>

// 보드 소유자와 시안 소유자는 다를 수 있다. 같은 메인도 여러 저장소를 열 수 있다.
// 파일 내용이 바뀌어도 소속이 분명하면 수정을 요청할 수 있다. 내용 검사는 승인 직전에 따로 한다.
export function belongsToRepo(repo: string, entry: Approval) {
  const preview = entry.preview
  if (!preview) return false
  try {
    const root = previewRoot(repo)
    const local = (saved: string, directory = false) => {
      const path = localPreviewPath(root, saved)
      const stat = checked(root, path, directory)
      return !!stat && (directory || stat.nlink === 1n)
    }
    if (!local(preview.path) || (preview.source && !local(preview.source.path))) return false
    const archive = preview.archive
    return !archive || (sameRoot(approvalRoot(repo), archive.home) && local(archive.current.directory, true))
  } catch {
    return false
  }
}

// 승인 근거는 요약하거나 일부를 가리면 다른 대상으로 읽힐 수 있다.
export function unsafeDetails(entry: Approval) {
  const fields = [entry.title, entry.then, entry.command, ...entry.links, ...(entry.thenRun ?? []), ...Object.values(entry.real ?? {})]
  return fields.some((value) => value && /[\p{Bidi_Control}\p{Cc}]/u.test(value.replaceAll("\n", "").replaceAll("\t", "")))
}

export function approvalRefusal(root: string, entry: Approval, preview = readPreview(root, entry.id, entry.version)) {
  if (unsafeDetails(entry)) return "승인 대상에 표시할 수 없는 문자가 있어요"
  if (!validateAdd(entry).ok) return "승인에 필요한 정보가 없어요"
  if (!preview.canApprove) return preview.reason
  // 사본을 비교한 경우 실행에 쓰는 파일도 링크와 해시를 검사한다. 구형 카드는 readPreview에서 확인했다.
  if (entry.preview?.archive) {
    try {
      verifiedPreview(previewRoot(root), entry.preview)
    } catch {
      return "실행할 원문이 바뀌었어요"
    }
  }
  return null
}

// 끝난 카드의 상태는 전달 증거가 아니다. 결과만 보여 주고 수신함은 다시 읽지 않는다.
export function pressDelivery(entry: Approval): "confirmed" | "pending" | null {
  if (!entry.press || !(isPending(entry) || (isDeclined(entry) && !entry.declineHandledAt))) return null
  return readPressSignal(entry) ? "confirmed" : "pending"
}

// 호스트가 창마다 하나를 두고 전환과 재접속 때 reset한다. 실제 버튼에서 온 입력인지 호스트가 검사한다.
export function runtimeApprovals(
  repos: Repos,
  authorize: (ref: Ref, input: Input) => boolean,
  inspect: () => ReturnType<typeof runtimeSource> = runtimeSource,
  clock = () => performance.now(),
  first?: number,
) {
  const clicks = confirmation()
  let generation = 0

  function reset() {
    generation++
    clicks.reset()
  }

  function current(root: string, scope: string) {
    for (const dir of [root, approvalRoot(root)]) if (orchDir(dir) !== orchDir(dir, "")) return false
    return JSON.stringify(runtimeAccess(root)) === scope
  }

  // 응답을 잃거나 다른 창이 먼저 눌렀어도 저장된 답을 읽는다. 신호를 재발송하거나 승인을 쓰지 않는다.
  async function read(ref: Ref, { id, version }: Card) {
    const epoch = generation
    const result = await repos.query(ref, async ({ root, scope, runs }) => {
      if (!current(root, scope)) throw new Error("승인 저장소를 확인할 수 없어요")
      const entry = readApprovals(root).entries.find((row) => row.id === id && row.version === version)
      if (!entry || !belongsToRepo(root, entry) || !runs.includes(entry.run)) return null
      const delivery = pressDelivery(entry)
      return { state: entry.state, note: entry.note, delivery } as const
    })
    return generation === epoch ? result : ({ ok: false, kind: "changed" } as const)
  }

  async function press(ref: Ref, input: Input) {
    const epoch = generation
    const at = clock()
    if (!ref || !input || Object.keys(ref).length !== 2 || Object.keys(input).length !== 5) return { ok: false, reason: "승인 요청을 확인해 주세요" } as const
    const { id, version, action, note, click } = input
    if (
      typeof ref.key !== "string" ||
      typeof ref.version !== "string" ||
      typeof id !== "string" ||
      !Number.isSafeInteger(version) ||
      (note !== null && typeof note !== "string") ||
      typeof click !== "string" ||
      !click.trim() ||
      !["approve", "revise", "decline"].includes(action) ||
      authorize(ref, input) !== true
    )
      return { ok: false, reason: "창에서 직접 눌러 주세요" } as const
    if (!clicks.claim(click)) return { ok: false, reason: "이미 받은 클릭이에요" } as const
    const selection = { key: ref.key, version: ref.version }
    const resolved = await repos.resolve(selection)
    if (!resolved.ok || epoch !== generation) return { ok: false, reason: "저장소를 다시 선택해 주세요" } as const
    const { root, scope, runs } = resolved.target
    if (!current(root, scope)) return { ok: false, reason: "승인 저장소를 확인할 수 없어요" } as const
    let confirm = false
    const outcome = await recordPress(
      root,
      { id, version, action, note, origin: RUNTIME_ORIGIN },
      {
        beforeLock: () => {
          const source = inspect()
          const row = source.ok && source.repos.find((r) => r.root === root)
          return epoch === generation && !!row && JSON.stringify(row.access) === scope && JSON.stringify(row.runs) === JSON.stringify(runs)
        },
        locked: (entry) => {
          if (epoch !== generation || !current(root, scope) || !runs.includes(entry.run)) return "처음 요청한 반장을 확인할 수 없어요"
          if (!belongsToRepo(root, entry)) return "시안의 소속 저장소를 확인할 수 없어요"
          if (action === "approve") {
            const refusal = approvalRefusal(root, entry)
            if (refusal) return refusal
          }
          const card = JSON.stringify([selection.key, selection.version, id, version])
          // 패널은 누를 때마다 새 스레드를 쓴다. 같은 창과 카드에서 확인한 첫 누름만 복원한다.
          if (first !== undefined) {
            clicks.press(card, first, true)
            first = undefined
          }
          const result = clicks.press(card, at, entry.kind === "real" && action === "approve")
          confirm = result === "confirm"
          return confirm ? "10초 안에 한 번 더 눌러 주세요" : null
        },
      },
    )
    if (epoch !== generation) return { ok: false, reason: "선택이 바뀌었어요" } as const
    if (confirm) return { ...outcome, confirm }
    const result = await read(selection, { id, version })
    if (epoch !== generation || !result.ok) return { ok: false, reason: "승인 결과를 다시 조회해 주세요" } as const
    return { ...outcome, confirm, card: result.data }
  }

  return { reset, read, press: (ref: Ref, input: Input) => press(ref, input).catch(() => ({ ok: false, reason: "승인 결과를 다시 조회해 주세요" }) as const) }
}
