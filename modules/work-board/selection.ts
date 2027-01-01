// 창마다 하나씩 만든다. 화면에는 저장소 키와 카드의 불투명한 식별자만 남긴다.
export type Choice = { key: string; version: string; label: string; main: boolean; readable: boolean; approvalScope: string | null; preferred?: boolean }
export type SelectionError = "missing" | "changed" | "denied" | "unavailable"
type Failure = { ok: false; kind: SelectionError }
type List = { ok: true; repos: Choice[]; generation?: string | null } | Failure
export type Submission = Ref & { id: string; body: string }
type Ref = Pick<Choice, "key" | "version">
export type Card = { kind: "approval"; id: string; version: number } | { kind: "question"; origin: string; id: string; version: number }
export type Question = Extract<Card, { kind: "question" }>
export type Reply = Submission & { card: Question; attempt: string }
export type ReplyReceipt = Pick<Reply, "card" | "id" | "attempt"> & { state: "checking" | "delivered" | "failed"; reason?: string }
type Page<T> = { ok: true; version: string; rows: T[]; next: string | null } | Failure
type Reader<T> = (repo: Ref, cursor: string | null, version: string | null) => Promise<Page<T>>

export function boardWindow<T>() {
  const pending = new Map<string, Submission>()
  const replies = new Map<string, Reply>()
  let receipts: ReplyReceipt[] = []
  const drafts = new Map<string, Map<string, string>>()
  let choices: Choice[] = []
  let selected: Choice | undefined
  let error: SelectionError | undefined
  let rows: T[] = []
  let confirmation: { key: string; until: number } | undefined
  let selection = 0
  let request = 0
  let listing = 0
  let view = 0
  let closed = false
  let ready = false
  let lost = false
  let generation: string | null | undefined

  function workspaceChanged() {
    listing++
    generation = undefined
    choices = []
    lost = false
    reset()
  }

  function cardKey(card: Card) {
    return JSON.stringify([card.kind, card.kind === "question" ? card.origin : selected?.approvalScope, card.id, card.version])
  }

  function reset(choice?: Choice, reason?: SelectionError) {
    selection++
    view++
    selected = choice
    error = reason ?? (choice && !choice.readable ? "denied" : undefined)
    rows = []
    receipts = []
    ready = false
    confirmation = undefined
  }

  function select(key: string) {
    if (closed) return
    listing++
    const choice = choices.find((row) => row.key === key)
    lost = !choice
    reset(choice, choice ? undefined : "missing")
  }

  async function refresh(load: () => Promise<List>) {
    if (closed) return
    const id = ++listing
    const result = await Promise.resolve()
      .then(load)
      .catch((): Failure => ({ ok: false, kind: "unavailable" }))
    if (id !== listing || closed) return
    if (!result.ok) {
      choices = []
      reset(selected, result.kind)
      return
    }
    if (generation !== result.generation) workspaceChanged()
    generation = result.generation
    choices = result.repos
    const same = choices.find((row) => row.key === selected?.key)
    if (selected && !same) lost = true
    if (lost) return reset(undefined, "missing")
    // 작업 공간을 모르는 호스트의 단일 후보 규칙은 Orca에 적용하지 않는다.
    const preferred = choices.filter((row) => row.preferred && row.main && row.readable)
    const next = same ?? (preferred.length === 1 ? preferred[0] : !("generation" in result) && choices.length === 1 ? choices[0] : undefined)
    if (error || next?.key !== selected?.key || next?.version !== selected?.version || next?.readable !== selected?.readable || next?.approvalScope !== selected?.approvalScope) reset(next)
    else selected = next
  }

  function reconnect() {
    if (closed) return
    listing++
    choices = []
    reset(selected, "unavailable")
  }

  // 결과 대조와 모든 조각이 끝날 때까지 이전 선택의 자료를 화면에 넣지 않는다.
  async function read(page: Reader<T>, results: (repo: Ref) => Promise<{ ok: true; replies?: ReplyReceipt[] } | Failure>) {
    if (closed || !selected?.readable || error) return
    const repo = { key: selected.key, version: selected.version }
    const epoch = selection
    const id = ++request
    const current = () => epoch === selection && id === request
    try {
      // 다른 창이 보낸 답도 반영해야 하므로 일반 갱신에서도 이력을 먼저 읽는다.
      const result = await results(repo)
      if (!current()) return
      if (!result.ok) return reset(selected, result.kind)
      if (result.replies) {
        receipts = result.replies
        for (const receipt of receipts) settleReply(repo.key, receipt)
      }
      // 계속 바뀌는 원본은 한 번만 다시 읽고 다음 갱신을 기다린다.
      for (let attempt = 0; attempt < 2; attempt++) {
        let cursor: string | null = null
        let version: string | null = null
        const pending: T[] = []
        const seen = new Set<string>()
        for (;;) {
          const part: Page<T> = await page(repo, cursor, version)
          if (!current()) return
          if (!part.ok && part.kind === "changed" && cursor !== null) break
          if (!part.ok) return reset(selected, part.kind)
          if (!part.version || (version !== null && version !== part.version)) break
          version = part.version
          pending.push(...part.rows)
          if (part.next === null) {
            view++
            rows = pending
            ready = true
            return
          }
          if (seen.has(part.next)) break
          cursor = part.next
          seen.add(cursor)
        }
      }
      reset(selected, "changed")
    } catch {
      if (current()) reset(selected, "unavailable")
    }
  }

  function replyKey(key: string, card: Question) {
    return JSON.stringify([key, cardKey(card)])
  }

  function settleReply(key: string, receipt: ReplyReceipt) {
    const slot = replyKey(key, receipt.card)
    const input = replies.get(slot)
    if (!input || receipt.state === "checking" || (receipt.state === "failed" && receipt.attempt !== input.attempt)) return
    replies.delete(slot)
    const saved = drafts.get(key)
    const name = cardKey(receipt.card)
    if (receipt.id === input.id && receipt.attempt === input.attempt && receipt.state === "delivered" && saved?.get(name) === input.body) saved.delete(name)
  }

  function state() {
    const epoch = view
    // 같은 조회로 확인한 종료는 모두 반영한다. 선택이나 조회 결과가 바뀌면 rows도 교체된다.
    const snapshot = rows
    return {
      choices: choices.map((row) => ({ ...row })),
      selected: selected && { ...selected },
      error,
      rows: [...rows],
      receipts: receipts.map((r) => ({ ...r, card: { ...r.card } })),
      reply: (card: Card) => {
        if (epoch !== view || !ready || !selected?.main || card.kind !== "question") return
        const prior = receipts.find((r) => r.card.origin === card.origin && r.card.id === card.id)
        if (prior && prior.state !== "failed") return
        const { key, version } = selected
        const slot = replyKey(key, card)
        const current = replies.get(slot)
        if (current) return { ...current, version, card: { ...current.card } }
        const body = draft(card)
        if (!body?.trim() || body.includes("\0")) return
        const input = { key, version, card: { ...card }, body, attempt: crypto.randomUUID(), id: prior?.id ?? crypto.randomUUID() }
        replies.set(slot, input)
        return { ...input, card: { ...card } }
      },
      receive: (receipt: ReplyReceipt) => {
        if (epoch !== view || !selected || !ready || replies.get(replyKey(selected.key, receipt.card))?.attempt !== receipt.attempt) return
        request++
        settleReply(selected.key, receipt)
        receipts = [...receipts.filter((r) => r.card.origin !== receipt.card.origin || r.card.id !== receipt.card.id), receipt]
        view++
      },
      ready,
      current: () => epoch === view && ready && !closed,
      release: (card: Question, attempt: string) => {
        if (!selected || epoch !== view) return
        const slot = replyKey(selected.key, card)
        if (replies.get(slot)?.attempt === attempt) replies.delete(slot)
      },
      submit: () => {
        if (epoch !== view || !selected || !ready) return
        const { key, version } = selected
        const current = pending.get(key)
        if (current) return { ...current }
        const body = draft()
        if (!body?.trim()) return
        const input = { key, version, body, id: `panel-${key}-${crypto.randomUUID()}` }
        pending.set(key, input)
        return { ...input }
      },
      canSend: ready && !!selected?.main,
      edit: (text: string, card?: Card) => {
        if (epoch === view) edit(text, card)
      },
      retire: (card: Card) => {
        if (snapshot === rows && ready) retire(card)
      },
      confirm: (card: Card, now: number) => epoch === view && confirm(card, now),
    }
  }

  function draft(card?: Card) {
    return selected ? drafts.get(selected.key)?.get(card ? cardKey(card) : "") : undefined
  }

  function edit(text: string, card?: Card) {
    if (!selected || !ready) return
    const saved = drafts.get(selected.key) ?? new Map<string, string>()
    saved.set(card ? cardKey(card) : "", text)
    drafts.set(selected.key, saved)
  }

  // 닫힘이나 교체가 확인된 버전만 잊는다. 일부 조회에서 누락된 카드는 지우지 않는다.
  function retire(card: Card) {
    if (!selected) return
    const key = cardKey(card)
    drafts.get(selected.key)?.delete(key)
    if (card.kind === "question") replies.delete(replyKey(selected.key, card))
    view++
    if (confirmation?.key === key) confirmation = undefined
  }

  function confirm(card: Card, now: number) {
    if (!ready || !selected?.main || card.kind !== "approval") return false
    const key = cardKey(card)
    if (confirmation?.key === key && now < confirmation.until) {
      confirmation = undefined
      return true
    }
    confirmation = { key, until: now + 10000 }
    return false
  }

  // 다른 저장소를 보는 사이 접수돼도 원래 글만 지운다. 응답이 유실되면 번호를 계속 보관한다.
  function settle(key: string, id: string, accepted: boolean) {
    const input = pending.get(key)
    if (!input || input.id !== id) return
    pending.delete(key)
    const saved = drafts.get(key)
    if (accepted && saved?.get("") === input.body) saved.delete("")
  }

  function close() {
    closed = true
    choices = []
    drafts.clear()
    pending.clear()
    replies.clear()
    reset()
  }

  return { state, select, refresh, reconnect, workspaceChanged, read, draft, settle, close }
}
