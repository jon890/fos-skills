import { atom, read, set, Stack, Row, Text, Heading, Button, Textarea, Badge, Card, Select, Separator, plugin, type PanelContext } from "orca"
import { boardWindow, type Choice, type Question, type SelectionError } from "../../../modules/work-board/selection.ts"
import type { Action, Outcome, Answer, BoardView, Results, Line, Query, Ref } from "../../../modules/work-board/panel.ts"

const errors = {
  missing: "저장소 등록이 바뀌었습니다. 다시 선택하세요.",
  denied: "이 저장소를 읽을 권한이 없습니다.",
  changed: "조회 중 내용이 바뀌었습니다. 다시 확인합니다.",
  unavailable: "연결을 확인할 수 없습니다. 다시 시도합니다.",
}
type Rendered = Pick<BoardView, "history" | "attention"> & { warnings: string[]; results: Results }
type State = { choices: Choice[]; selected?: Choice; error?: SelectionError; view?: Rendered }
const state = atom<State>({ choices: [] })
let refresh: (key?: string) => Promise<void>

const messages: Record<Outcome, string> = {
  ...errors,
  denied: "권한을 확인하세요.",
  running: "처리 중입니다.",
  saved: "처리 결과를 확인합니다.",
  failed: "실패한 답변의 전송 번호를 확인합니다.",
  invalid: "입력 내용과 길이를 확인하세요.",
  conflict: "먼저 보낸 내용이 있습니다. 내역을 확인하세요.",
  closed: "질문이 닫혔거나 반장이 바뀌었습니다.",
  openFailed: "메인 열기를 완료하지 못해 작업을 등록하지 않았습니다. 열린 메인을 확인하고 다시 요청하세요.",
  uncertain: "전달 여부를 확인 중입니다. 내역을 다시 확인하세요.",
  consent: "메인을 열고 이 요청을 보낼까요?",
  agent: "메인을 열 에이전트를 선택하세요.",
}
type Job = { action: Action; status: Outcome }
let controls: ReturnType<typeof panelControls>

function jobId(action: Action) {
  return action.verb === "reply" ? action.input.attempt : action.input.id
}

function slot(key: string, card?: Question | string) {
  return JSON.stringify([key, card ?? ""])
}

function awaitingHistory(status: Outcome) {
  return status === "running" || status === "uncertain" || status === "missing" || status === "failed" || status === "saved"
}

function panelControls(board: ReturnType<typeof boardWindow<string>>, signal: AbortSignal) {
  const jobs = new Map<string, Job>()
  const known = new Map<string, Question[]>()
  const redraw = () => {
    if (!signal.aborted) set(state, { ...read(state) })
  }
  function reconcile(repo: Choice, results: Results, data: BoardView) {
    const { key } = repo
    const snapshot = board.state()
    if (!data.sources.질문 && !data.sources.승인 && !data.sources["답변 대상"]) {
      const cards = data.attention.flatMap((row) => (row.card ? [row.card] : []))
      for (const old of known.get(key) ?? [])
        if (!cards.some((card) => slot(key, card) === slot(key, old))) {
          snapshot.retire(old)
          jobs.delete(slot(key, old))
        }
      known.set(key, cards)
    }
    for (const [name, job] of jobs) {
      const { action, status } = job
      if (action.input.key !== key) continue
      if (action.verb === "send" || action.verb === "open") {
        if (results.requests?.includes(action.input.id)) {
          board.settle(key, action.input.id, true)
          jobs.delete(name)
        } else if (action.input.version !== repo.version && (status === "consent" || status === "agent")) {
          board.settle(key, action.input.id, false)
          jobs.delete(name)
        }
      } else if (action.verb === "reply") {
        const { card, attempt } = action.input
        const receipt = results.replies?.find((r) => r.card.origin === card.origin && r.card.id === card.id)
        if (receipt?.attempt === attempt) jobs.delete(name)
        else if (status === "failed" && receipt?.state === "failed") {
          // 같은 답을 먼저 보낸 창의 확정 실패만 인계한다. 이전 실패 이력만 보고 진행 중인 시도를 풀지 않는다.
          board.state().release(card, attempt)
          jobs.delete(name)
        }
      } else if (status === "saved") jobs.delete(name)
    }
  }
  async function poll(key: string) {
    for (const job of jobs.values()) {
      if (job.action.input.key !== key || !awaitingHistory(job.status) || job.status === "saved" || job.status === "failed") continue
      const previous = job.status
      const status = await plugin.request("board.action", { verb: "status", id: jobId(job.action) })
      if (job.status === previous) job.status = status
    }
  }
  async function start(name: string, action: Action) {
    if (signal.aborted || jobs.get(name)?.status === "running") return
    const job: Job = { action, status: "running" }
    jobs.set(name, job)
    redraw()
    try {
      const largest = action.verb === "send" ? { verb: "open", input: action.input, agent: "claude" } : action
      if (new TextEncoder().encode(JSON.stringify(largest)).length > 65536) job.status = "invalid"
      else {
        const result = await plugin.request("board.action", action)
        if (job.status === "running") job.status = result
      }
    } catch {
      // 이력 조회가 끝날 때까지 전송 번호와 입력을 고정한다.
    }
    if (!signal.aborted && read(state).selected?.key === action.input.key) await refresh()
  }
  function form(repo: Choice, results: Results, card?: Question) {
    const { key } = repo
    const snapshot = board.state()
    const name = slot(key, card)
    const job = jobs.get(name)
    const receipt = card && snapshot.receipts.find((r) => r.card.origin === card.origin && r.card.id === card.id)
    if (receipt && receipt.state !== "failed") return <Text>{receipt.state === "checking" ? "답변 전달 확인 중" : "답변 전달 완료"}</Text>
    const waiting = job && awaitingHistory(job.status)
    const frozen = waiting || job?.status === "agent" || job?.status === "consent"
    const text = board.draft(card) ?? ""
    const blocked = card ? !snapshot.canSend || !!results.sources.답변 : !!results.sources.요청
    const submit = () => {
      if (!snapshot.current() || blocked || frozen || jobs.get(name) !== job) return
      if (job) {
        if (job.action.verb === "reply") snapshot.release(job.action.input.card, job.action.input.attempt)
        else board.settle(key, job.action.input.id, false)
      }
      if (card) {
        const input = snapshot.reply(card)
        if (input) return start(name, { verb: "reply", input })
      } else {
        const input = snapshot.submit()
        if (input) return start(name, { verb: "send", input })
      }
    }
    const decide = (allow: boolean, agent?: "codex" | "claude") => {
      if (!snapshot.current() || !job || jobs.get(name) !== job || (job.action.verb !== "send" && job.action.verb !== "open")) return
      const input = job.action.input
      if (allow) return start(name, { verb: "open", input, ...(agent ? { agent } : {}) })
      void plugin.request("board.action", { verb: "cancel", id: input.id }).catch(() => {})
      board.settle(key, input.id, false)
      jobs.delete(name)
      redraw()
    }
    return (
      <Stack gap="xs">
        <Textarea
          key={name}
          label={repo.label + (card ? " · 답변" : " · 새 작업")}
          rows={3}
          disabled={!!frozen || blocked}
          value={text}
          onChange={(value) => {
            if (!frozen && snapshot.current()) {
              snapshot.edit(value, card)
              redraw()
            }
          }}
        />
        {receipt?.reason ? <Text tone="danger">{receipt.reason}</Text> : null}
        {job ? <Text>{job.status === "missing" ? messages.uncertain : job.status === "invalid" ? "공백과 전송 크기(최대 64 KiB)를 확인하세요." : messages[job.status]}</Text> : null}
        {waiting ? (
          <Button variant="ghost" onPress={() => refresh()}>
            전달 내역 확인
          </Button>
        ) : job?.status === "consent" || job?.status === "agent" ? (
          <Row>
            {job.status === "consent" ? (
              <Button onPress={() => decide(true)}>열고 보내기</Button>
            ) : (
              <Row>
                <Button onPress={() => decide(true, "codex")}>Codex</Button>
                <Button onPress={() => decide(true, "claude")}>Claude</Button>
              </Row>
            )}
            <Button variant="ghost" onPress={() => decide(false)}>
              취소
            </Button>
          </Row>
        ) : (
          <Button disabled={!!frozen || blocked || !text.trim() || text.includes("\0")} onPress={submit}>
            {card ? (receipt?.state === "failed" ? "답변 다시 보내기" : "답변 보내기") : "작업 요청"}
          </Button>
        )}
      </Stack>
    )
  }
  function sync(repo: Choice, results: Results, delivery?: string) {
    const { key, version } = repo
    const name = slot(key, delivery ?? "sync")
    const job = jobs.get(name)
    const snapshot = board.state()
    const running = job?.status === "running" || (!delivery && results.sync?.running)
    return (
      <Stack gap="xs">
        {job ? <Text>{messages[job.status]}</Text> : null}
        <Button
          disabled={running}
          onPress={() => {
            if (!snapshot.current() || running) return
            const input = { key, version, id: crypto.randomUUID() }
            return start(name, delivery ? { verb: "retry", input: { ...input, delivery } } : { verb: "sync", input })
          }}
        >
          {delivery ? "전달 재시도" : running ? "동기화 중" : results.sync?.failed ? "동기화 재시도" : "동기화"}
        </Button>
      </Stack>
    )
  }
  return {
    form,
    sync,
    reconcile,
    poll,
    close: () => {
      jobs.clear()
      known.clear()
    },
    busy: () => [...jobs.values()].some((j) => j.action.input.key === read(state).selected?.key && j.status === "running"),
  }
}

export function setup(ctx: PanelContext) {
  const board = boardWindow<string>()
  controls = panelControls(board, ctx.signal)
  const successes = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let current: AbortController | undefined
  refresh = async (key) => {
    clearTimeout(timer)
    current?.abort()
    if (ctx.signal.aborted) return
    const controller = new AbortController()
    current = controller
    const { signal } = controller
    if (key) board.select(key)
    function publish(view?: Rendered) {
      if (signal.aborted) return
      const { choices, selected, error } = board.state()
      set(state, { choices, selected, error, view })
    }
    if (key) publish()
    async function load<T>(command: { part: "list" } | { part: "results"; repo: Ref }) {
      for (let attempt = 0; attempt < 2; attempt++) {
        let cursor: string | null = null
        let version: string | null = null
        let body = ""
        for (;;) {
          const answer: Answer = await plugin.request("board.read", { ...command, cursor, version }, { signal })
          if (!answer.ok) {
            if (answer.kind === "changed" && cursor) break
            return answer
          }
          if (version !== null && answer.version !== version) break
          body += answer.text
          if (!answer.next) return { ok: true as const, data: JSON.parse(body) as T }
          version = answer.version
          cursor = answer.next
        }
      }
      return { ok: false as const, kind: "changed" as const }
    }
    try {
      await board.refresh(async () => {
        const list = await load<Choice[]>({ part: "list" })
        return list.ok ? { ok: true, repos: list.data } : list
      })
      if (signal.aborted) return
      if (!board.state().ready) publish()
      let results: Results = { history: [], sources: {} }
      await board.read(
        async (repo, cursor, version) => {
          const input: Query = { part: "board", repo, cursor, version }
          const response = await plugin.request("board.read", input, { signal })
          return response.ok ? { ...response, rows: [response.text] } : response
        },
        async (repo) => {
          await controls.poll(repo.key)
          const read = await load<Results>({ part: "results", repo })
          if (read.ok) results = read.data
          return read.ok ? { ok: true, replies: read.data.replies } : read
        },
      )
      if (signal.aborted) return
      const snapshot = board.state()
      if (!snapshot.ready) return publish()
      const data = JSON.parse(snapshot.rows.join("")) as BoardView
      const warnings: string[] = []
      const now = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })
      for (const [name, reason] of Object.entries({ ...data.sources, ...results.sources })) {
        const id = JSON.stringify([snapshot.selected?.key, snapshot.selected?.version, name])
        if (reason) warnings.push(name + " · " + reason + " 마지막 성공 " + (successes.get(id) ?? "기록 없음"))
        else successes.set(id, now)
      }
      if (snapshot.selected) controls.reconcile(snapshot.selected, results, data)
      const history = [...data.history]
      for (const result of results.history) {
        const original = result.item && history.find((row) => row.item === result.item)
        if (original) {
          original.detail = [original.detail, result.title + " · " + result.label, result.detail].filter(Boolean).join("\n")
          original.retry = result.retry
        } else history.push(result)
      }
      publish({ attention: data.attention, warnings, history, results })
    } catch {
      if (!signal.aborted) {
        board.reconnect()
        publish()
      }
    } finally {
      if (!signal.aborted) timer = setTimeout(() => void refresh(), controls.busy() || read(state).view?.results.sync?.running ? 2500 : 15000)
    }
  }
  ctx.subscriptions.push(plugin.on("board.changed", () => void refresh()))
  ctx.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer)
      current?.abort()
      controls.close()
      board.close()
    },
    { once: true },
  )
  void refresh()
}

function line(row: Line, index: number) {
  const { view, selected } = read(state)
  return (
    <Card key={String(index)}>
      <Stack gap="xs">
        <Row>
          <Badge tone={row.tone}>{row.label}</Badge>
          <Text weight="semibold">{row.title}</Text>
        </Row>
        {row.detail ? <Text>{row.detail}</Text> : null}
        {row.card && view && selected ? controls.form(selected, view.results, row.card) : null}
        {row.retry && view && selected ? controls.sync(selected, view.results, row.retry) : null}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const { choices, selected, error, view } = read(state)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>작업보드</Heading>
        <Button variant="ghost" onPress={() => refresh()}>
          새로고침
        </Button>
      </Row>
      <Select
        label="저장소"
        placeholder="저장소 선택"
        value={selected?.key ?? ""}
        onChange={(key) => refresh(key)}
        options={choices.map((row) => ({ value: row.key, label: row.label + (row.main ? "" : " · 메인 없음") }))}
      />
      {error ? (
        <Text tone="danger">{errors[error]}</Text>
      ) : !choices.length ? (
        <Text>등록된 저장소가 없으면 메인을 열어 주세요.</Text>
      ) : !selected ? (
        <Text>조회할 저장소를 선택하세요.</Text>
      ) : !selected.main ? (
        <Text tone="warning">열린 메인이 없습니다. 등록된 내역만 표시합니다.</Text>
      ) : null}
      {view && selected ? (
        <Stack gap="sm">
          {view.results.sync ? line(view.results.sync.line, -1) : null}
          {controls.sync(selected, view.results)}
          {view.warnings.map((text, i) => (
            <Text key={String(i)} tone="warning">
              {text}
            </Text>
          ))}
          <Row justify="between">
            <Heading>지금 볼 것</Heading>
            <Badge tone={view.attention.length ? "warning" : "neutral"}>{view.attention.length}건</Badge>
          </Row>
          {view.attention.map(line)}
          <Separator />
          <Heading>작업 내역</Heading>
          {view.history.length ? view.history.map(line) : <Text muted>작업 내역이 없습니다.</Text>}
          <Separator />
          {controls.form(selected, view.results)}
        </Stack>
      ) : null}
    </Stack>
  )
}
