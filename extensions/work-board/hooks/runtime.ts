import { detachedInquiries, inquiryWindow } from "../../../modules/work-board/view/inquiry.ts"
import type { paneCommand } from "../bin/runtime.ts"
import type { Reply, Submission } from "../../../modules/work-board/selection.ts"

type Snapshot = Extract<Awaited<ReturnType<typeof paneCommand>>, { choice: unknown }>
const states = { sent: "보냄", accepted: "접수", held: "보류", rejected: "거절", done: "완료", failed: "실패" }
const reasons = {
  missing: "등록된 메인을 확인해 주세요",
  changed: "대상이 바뀌었어요. 다시 확인해 주세요",
  denied: "저장소나 터미널 권한을 확인해 주세요",
  closed: "질문이 닫혔어요",
  conflict: "먼저 보낸 답이 있어요",
  openFailed: "메인 열기를 완료하지 못해 작업을 등록하지 않았어요. 열린 메인을 확인하고 다시 요청해 주세요",
  invalid: "입력 내용을 확인해 주세요",
}

// 창을 닫으면 이 객체를 버린다. 명령 응답을 잃어도 같은 입력은 같은 번호로만 재시도한다.
export function runtimePane(call, invalidate, toast) {
  let inquiries = inquiryWindow()
  let data: Snapshot | undefined
  let pending: Submission | undefined
  let consent: "consent" | "agent" | undefined
  let error = ""
  let busy = false
  let awaitingNumbers = false
  let generation = 0
  let closed = false
  let suspended = false
  let run = ""
  let loadedRun = ""
  // 발송 전 거절된 글은 초안만 남기고, 전달 여부를 모르면 전송 번호까지 보존한다.
  const replies = new Map<string, Reply | string>()
  const slot = (card) => JSON.stringify([card.origin, card.id, card.version])
  const reason = (kind) => reasons[kind] || "처리 결과를 확인하지 못했어요"
  let networkPending = false
  async function refresh(current: string, network = false) {
    networkPending ||= network
    if (closed || busy || suspended) return
    run = current
    const id = ++generation
    const readingPrs = networkPending
    const result = await call({ verb: "read", run, ...(readingPrs ? { network: true } : {}) }, data?.selection || undefined).catch(() => null)
    if (id !== generation || closed) return
    if (!result?.ok) {
      error = reason(result?.kind)
      consent = undefined
    } else {
      const next: Snapshot = result
      networkPending = false
      if (!readingPrs && data?.selection && next.selection === data.selection && data.choice.version === next.choice.version) {
        for (const [key, row] of Object.entries(data.inquiries ?? {})) {
          if (!["pr", "warning"].includes(JSON.parse(key)[0])) continue
          if (!row.receipt) {
            next.inquiries[key] = row
            continue
          }
          const receiptKey = detachedInquiries(next.inquiries).find((k) => next.inquiries[k].receipt?.topic === row.receipt?.topic)
          if (!receiptKey) continue
          const current = next.inquiries[receiptKey]
          if (current.receipt?.version === row.receipt.version && current.receipt.number === row.receipt.number) {
            next.inquiries[key] = row
            delete next.inquiries[receiptKey]
          }
        }
      }
      if (data && data.choice.key !== next.choice.key) {
        error = "저장소가 바뀌었어요. 창을 다시 열어 주세요"
        invalidate()
        return
      }
      if (pending && next.history.some((r) => r.id === pending?.id)) {
        pending = undefined
        consent = undefined
      }
      if (pending && pending.version !== next.choice.version) consent = undefined
      for (const [key, input] of replies) {
        const delivered = typeof input !== "string" && next.answers.some((r) => slot(r.card) === key && r.state === "delivered" && r.id === input.id && r.attempt === input.attempt)
        if (!next.questions.some((q) => slot(q.card) === key) || delivered) replies.delete(key)
      }
      awaitingNumbers = false
      loadedRun = current
      data = next
      error = ""
    }
    invalidate()
  }

  async function send(command) {
    busy = true
    ++generation
    invalidate()
    const result = await call(command).catch(() => null)
    if (closed) return
    if (result?.ok) {
      if (command.verb !== "reply") pending = undefined
      consent = undefined
      toast("처리 결과를 확인하고 있어요")
    } else if (result?.kind === "consent" || result?.kind === "agent") {
      consent = result.kind
    } else {
      if (result && ["changed", "invalid", "denied", "closed", "conflict"].includes(result.kind)) {
        if (command.verb === "reply") replies.set(slot(command.input.card), command.input.body)
        else pending = undefined
        consent = undefined
      }
      toast(reason(result?.kind))
    }
    awaitingNumbers = true
    busy = false
    await refresh(run)
  }

  function draw({ Text, Button, Input }, origin, blockedKeys: ReadonlySet<string> = new Set()) {
    const snapshot = data
    const epoch = generation
    const active = (event) =>
      !closed && !suspended && !busy && !awaitingNumbers && !error && generation === epoch && snapshot === data && ["engine", "person"].includes(event?.origin?.kind || origin())
    const line = (key, text) => Text({ key, wrap: "wrap", children: [text] })
    const retry = () => Button({ key: "retry-runtime", label: "다시 조회", onPress: () => refresh(run) })
    if (!snapshot || error) return { request: error ? [line("runtime-error", error), retry()] : [], answer: () => [] }
    const { choice, history, answers, questions, numbers } = snapshot
    const { key, version, label } = choice
    const request = history.map((r) =>
      line(
        r.id,
        [r.request, r.title, r.delivery === "delivered" ? states[r.state] : r.delivery === "checking" ? "전달 확인 중" : "전달 대기", r.reason, r.result?.summary].filter(Boolean).join(" · "),
      ),
    )
    request.push(...detachedInquiries(snapshot.inquiries).flatMap(inquiry))
    // GitHub를 다시 읽기 전에 클라우드가 막힘을 풀면 기존 답만 남긴다. 이전 버튼은 옮기지 않는다.
    for (const [name, row] of Object.entries(snapshot.inquiries ?? {})) {
      if (!name.startsWith('["warning",') || blockedKeys.has(name) || !row.receipt || !row.text) continue
      request.push(line("receipt-" + name, row.text))
    }
    request.push(line("request-target", label + " · 새 작업"))
    if (busy || awaitingNumbers) request.push(line("request-busy", "처리 중이에요"))
    else if (consent && pending) {
      request.push(line("consent", label + " 메인을 열고 이 작업을 보낼까요? " + pending.body))
      for (const agent of consent === "agent" ? ["claude", "codex"] : [undefined]) {
        request.push(
          Button({
            key: "open-" + (agent || "main"),
            label: (agent || "메인") + " 열기",
            onPress: (event) => {
              if (active(event) && pending) void send({ verb: "open", agent, input: pending })
            },
          }),
        )
      }
      request.push(
        Button({
          key: "cancel-open",
          label: "열지 않음",
          onPress: (event) => {
            if (!active(event)) return
            pending = undefined
            consent = undefined
            void refresh(run)
          },
        }),
      )
    } else if (pending) {
      request.push(
        line("pending", pending.body),
        retry(),
        Button({
          key: "retry-send",
          label: "같은 번호로 다시 보내기",
          onPress: (event) => {
            if (active(event) && pending) void send({ verb: "send", input: pending })
          },
        }),
      )
    } else
      request.push(
        Input({
          key: "new-task-" + key,
          label: "새 작업",
          submitLabel: "보내기",
          rows: 3,
          onSubmit: (body, event) => {
            if (!active(event) || !body.trim() || pending) return
            pending = { key, version, body, id: "panel-" + key + "-" + numbers[0] }
            void send({ verb: "send", input: pending })
          },
        }),
      )
    function answer(id, text, current) {
      if (current !== loadedRun || current !== run) return []
      const row = questions.find((q) => q.card.id === id && q.text === text)
      if (!row) return []
      const { card } = row
      const name = slot(card)
      const prior = answers.find((r) => r.card.origin === card.origin && r.card.id === card.id)
      const lines = [line("reply-target", label + " · " + text)]
      if (prior) lines.push(line("reply-result", prior.state === "delivered" ? "답변 전달 완료" : prior.state === "checking" ? "답변 전달 확인 중" : prior.reason || "답변 전달 실패"))
      if (!busy && !awaitingNumbers && (!prior || prior.state === "failed")) {
        const draft = replies.get(name)
        const held = typeof draft === "string" ? undefined : draft
        lines.push(
          Input({
            key: "reply-" + name,
            label: "답변",
            rows: 3,
            submitLabel: "보내기",
            ...(draft ? { value: typeof draft === "string" ? draft : draft.body } : {}),
            onSubmit: (body, event) => {
              if (!active(event) || !body.trim()) return
              const retry = held && prior?.state === "failed" && prior.attempt === held.attempt
              if (held && !retry && held.body !== body) return toast("먼저 보낸 답변을 확인해 주세요")
              const input = held && !retry ? held : { key, version, card, id: prior?.id ?? numbers[1], attempt: numbers[2], body }
              replies.set(name, input)
              void send({ verb: "reply", input })
            },
          }),
        )
      }
      return lines
    }
    function inquiry(name: string) {
      if (!snapshot?.inquiries) return []
      const { text, label, input } = inquiries.control(name, snapshot.inquiries[name])
      const key = "inquiry-" + name
      const lines = text ? [line(key + "-status", text)] : []
      if (label && input)
        lines.push(
          Button({
            key,
            label,
            onPress: (event) => {
              if (!active(event)) return
              return inquiries.send(
                name,
                input,
                async (input) => (await call({ verb: "inquiry", input }, snapshot.selection))?.ok === true,
                () => refresh(run, input.token.startsWith("pr_")),
                invalidate,
              )
            },
          }),
        )
      return lines
    }
    return { request, answer, inquiry }
  }
  return {
    refresh,
    suspend: () => {
      suspended = true
      inquiries = inquiryWindow()
      if (data) data = { ...data, selection: "" }
      generation++
      error = "터미널 확인 중이에요"
    },
    resume: (current: string) => {
      suspended = false
      return refresh(current)
    },
    draw,
    close: () => {
      closed = true
      data = undefined
      pending = undefined
      replies.clear()
    },
  }
}
