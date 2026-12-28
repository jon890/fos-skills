// 보드 창에서 쓰는 읽기 전용 PR 상태. 훅이 이 파일을 불러오므로 Node 내장 모듈은 쓰지 않는다.
export type PrRef = { repo: string; number: number; merged?: boolean }
export type PrSnapshot = { at?: number; state?: "OPEN" | "MERGED" | "CLOSED"; draft?: boolean; status: "ok" | "failed" | "deferred" }
export type PrRefresh = { results: Record<number, PrSnapshot>; failed?: boolean }
type Label = { label: string; color?: string; dim?: boolean; lead?: string }

export function uniquePrRefs(refs: PrRef[]): PrRef[] {
  const unique = new Map<string, PrRef>()
  for (const ref of refs) {
    if (!Number.isSafeInteger(ref.number) || ref.number <= 0) continue
    const key = JSON.stringify([ref.repo, ref.number])
    if (!unique.has(key) || ref.merged) unique.set(key, ref)
  }
  return [...unique.values()]
}

export function linkedPrStatus(ref: PrRef, done: boolean, now: number, saved: PrRefresh | undefined, open: (Label & { at: number; draft: boolean }) | undefined, listFailed: boolean) {
  const last = saved?.results[ref.number]
  const liveIsNewer = open && open.at >= (last?.at ?? 0)
  const merged = ref.merged || last?.state === "MERGED"
  const useLive = !merged && open && (liveIsNewer || (last?.state === "OPEN" && last.draft === open.draft))
  const state: Label | undefined = merged
    ? { label: "머지됨", color: "green" }
    : useLive
      ? open
      : last?.state === "CLOSED"
        ? { label: "닫힘", color: "red" }
        : last?.state === "OPEN"
          ? { label: last.draft ? "초안" : "열림" }
          : undefined
  const at = useLive ? open.at : last?.at
  const stale = !ref.merged && at !== undefined && now - at >= 60 * 60 * 1000
  const failed = saved?.failed || last?.status === "failed" || (listFailed && (useLive || !state))
  const notice = failed ? "조회 실패" : last?.status === "deferred" ? "조회 대기" : ""
  if (done && merged && !notice) return null
  return {
    known: Boolean(state),
    label: state?.label ?? (notice || "확인 전"),
    color: state?.color ?? (notice ? "yellow" : undefined),
    dim: state?.dim,
    lead: state?.lead,
    note: [state && notice, stale && "오래됨"].filter(Boolean).join(" · "),
  }
}
