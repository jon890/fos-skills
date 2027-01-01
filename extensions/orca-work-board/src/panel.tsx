import { atom, read, set, Stack, Row, Text, Heading, Button, Textarea, Badge, Card, Select, Separator, plugin, type PanelContext } from "orca"
import { boardWindow, type Choice, type Question, type SelectionError } from "../../../modules/work-board/selection.ts"
import type { ApprovalView, Decision, Proof, Action, Outcome, Answer, BoardView, Results, Line, Query, Ref } from "../../../modules/work-board/panel.ts"

const errors = {
  missing: "선택한 저장소를 찾을 수 없습니다. 다시 선택하세요.",
  denied: "이 저장소를 읽을 권한이 없습니다.",
  changed: "조회 중 내용이 바뀌었습니다. 다시 확인합니다.",
  unavailable: "연결을 확인할 수 없습니다. 다시 시도합니다.",
}
type Rendered = Pick<BoardView, "history" | "attention"> & { warnings: string[]; results: Results }
type Loading = "저장소 목록 불러오는 중" | "작업 불러오는 중" | "갱신 중"
type State = { loading?: Loading; choices: Choice[]; selected?: Choice; error?: SelectionError; view?: Rendered }
const state = atom<State>({ choices: [], loading: "저장소 목록 불러오는 중" })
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
let approvals: ReturnType<typeof approvalControls>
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

function approvalControls(board: ReturnType<typeof boardWindow<string>>, signal: AbortSignal) {
  let waiting: { click: string; resolve: (proof?: Proof) => void } | undefined
  let expiration: ReturnType<typeof setTimeout> | undefined
  let first: { name: string; click: string; until: number } | undefined
  let busy: string | undefined
  let notice: { name: string; text: string } | undefined
  let epoch = 0
  const known = new Map<string, Pick<ApprovalView, "id" | "version">[]>()
  function reset() {
    epoch++
    clearTimeout(expiration)
    waiting?.resolve()
    waiting = first = busy = notice = undefined
  }

  function reconcile(repo: Choice, data: BoardView) {
    if (data.sources.승인 || data.sources.작업 || !repo.approvalScope) return
    const snapshot = board.state()
    const cards = data.attention.flatMap((row) => (row.approval ? [row.approval] : []))
    const key = JSON.stringify([repo.key, repo.approvalScope])
    for (const old of known.get(key) ?? []) {
      if (!cards.some((c) => c.id === old.id && c.version === old.version)) snapshot.retire({ kind: "approval", id: old.id, version: old.version })
    }
    known.set(
      key,
      cards.map(({ id, version }) => ({ id, version })),
    )
  }

  function form(repo: Choice, entry: ApprovalView, results: Results) {
    const { id, version, preview, real } = entry
    const card = { kind: "approval" as const, id, version }
    const name = JSON.stringify([repo.key, repo.version, id, version])
    const snapshot = board.state()
    const text = board.draft(card) ?? ""
    const blocked = !repo.main || !repo.approvalScope || !!results.sources["승인 결과"]
    const frozen = blocked || !!busy
    const confirming = first?.name === name && Date.now() < first.until
    async function submit(action: Decision["action"]) {
      if (frozen || busy || !snapshot.current() || (action === "approve" && (!preview.canApprove || entry.refusal))) return
      const until = Date.now() + 10000
      const generation = epoch
      const click = crypto.randomUUID()
      const input: Decision = {
        repo: { key: repo.key, version: repo.version },
        id,
        version,
        action,
        click,
        first: confirming && first?.name === name && Date.now() < first.until ? first.click : null,
        note: action === "revise" ? text : null,
      }
      clearTimeout(expiration)
      busy = name
      first = notice = undefined
      set(state, { ...read(state) })
      const proof = new Promise<Proof | undefined>((resolve) => {
        waiting = { click, resolve }
      })
      const timer = setTimeout(() => {
        if (waiting?.click === click) waiting.resolve()
      }, 5000)
      try {
        const ticket = (await plugin.request("board.prepare", input)) && (await proof)
        if (!ticket || !snapshot.current() || generation !== epoch || signal.aborted) throw new Error()
        const result = await plugin.request("board.press", ticket)
        if (generation !== epoch) return
        if (result.confirm && Date.now() < until) {
          first = { name, click, until }
          expiration = setTimeout(() => {
            if (first?.click !== click || signal.aborted) return
            first = notice = undefined
            set(state, { ...read(state) })
          }, until - Date.now())
        }
        if (!result.ok) notice = { name, text: result.confirm && !first ? "확인 시간이 지났습니다. 다시 눌러 주세요." : (result.reason ?? "승인 결과를 다시 확인해 주세요.") }
      } catch {
        if (generation === epoch) notice = { name, text: "결과를 확인하지 못했습니다. 내역과 입력 길이를 확인하세요." }
      } finally {
        clearTimeout(timer)
        if (generation === epoch) {
          waiting = busy = undefined
          if (first && !signal.aborted) set(state, { ...read(state) })
          else if (!signal.aborted) await refresh()
        }
      }
    }
    return (
      <Stack gap="xs">
        {preview.canApprove ? (
          <Stack gap="xs">
            {preview.kind !== "new" ? (
              <Stack gap="xs">
                {preview.context ? <Text>{preview.context}</Text> : null}
                <Text weight="semibold">변경 전</Text>
                <Text>{preview.before}</Text>
              </Stack>
            ) : null}
            <Text weight="semibold">{preview.kind === "new" ? "새 글" : "변경 후"}</Text>
            <Text>{preview.after}</Text>
          </Stack>
        ) : null}
        {real ? (
          <Stack gap="xs">
            <Text tone="danger">{"대상 · " + real.target}</Text>
            <Text tone="danger">{"변경 · " + real.change}</Text>
            <Text tone="danger">{"복구 방법 · " + real.rollback}</Text>
          </Stack>
        ) : null}
        <Text weight="semibold">{repo.label + " · v" + version}</Text>
        {blocked ? <Text tone="danger">메인과 승인 기록을 확인해 주세요.</Text> : null}
        {notice?.name === name ? <Text tone="warning">{notice.text}</Text> : null}
        {!preview.canApprove || entry.refusal ? (
          <Text tone="danger">{!preview.canApprove ? preview.reason : entry.refusal}</Text>
        ) : (
          <Button disabled={frozen} onPress={() => submit("approve")}>
            {real ? (confirming ? "운영 변경 확정" : "운영 변경 승인") : "승인"}
          </Button>
        )}
        <Textarea
          key={name}
          label={repo.label + " · 고칠 내용"}
          value={text}
          rows={2}
          disabled={frozen}
          onChange={(value) => {
            if (!frozen && snapshot.current()) {
              snapshot.edit(value, card)
              set(state, { ...read(state) })
            }
          }}
        />
        <Row>
          <Button disabled={frozen || !text.trim() || text.includes("\0")} onPress={() => submit("revise")}>
            수정 요청
          </Button>
          {entry.post ? (
            <Button disabled={frozen} variant="ghost" onPress={() => submit("decline")}>
              보내지 않음
            </Button>
          ) : null}
        </Row>
      </Stack>
    )
  }
  return {
    reset,
    form,
    reconcile,
    receive: (proof: Proof) => {
      if (waiting && proof?.click === waiting.click) waiting.resolve(proof)
    },
  }
}

export function setup(ctx: PanelContext) {
  const board = boardWindow<string>()
  approvals = approvalControls(board, ctx.signal)
  ctx.subscriptions.push(plugin.on("board.proof", approvals.receive))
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
    const previous = read(state)
    if (key && key !== previous.selected?.key) {
      approvals.reset()
      board.select(key)
    }
    let emptyList = false
    function publish(view?: Rendered, loading?: Loading) {
      if (signal.aborted) return
      const { choices, selected, error } = board.state()
      set(state, { choices, selected, error: emptyList && error === "missing" ? undefined : error, view, loading })
    }
    if (previous.view && (!key || key === previous.selected?.key)) set(state, { ...previous, loading: "갱신 중" })
    else publish(undefined, board.state().selected ? "작업 불러오는 중" : "저장소 목록 불러오는 중")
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
        if (!list.ok) return list
        const repos = list.data.filter((repo) => repo.main)
        // 선택을 잃은 기록은 유지하되 후보가 없을 때는 메인 열기를 안내한다.
        emptyList = repos.length === 0
        return { ok: true, repos }
      })
      if (signal.aborted) return
      const listed = board.state()
      if (!listed.ready) {
        approvals.reset()
        if (!listed.selected || listed.error) return publish()
        publish(undefined, "작업 불러오는 중")
      }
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
      if (!snapshot.ready) {
        approvals.reset()
        return publish()
      }
      const data = JSON.parse(snapshot.rows.join("")) as BoardView
      const warnings: string[] = []
      const now = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })
      for (const [name, reason] of Object.entries({ ...data.sources, ...results.sources })) {
        const id = JSON.stringify([snapshot.selected?.key, snapshot.selected?.version, name])
        if (reason) warnings.push(name + " · " + reason + " 마지막 성공 " + (successes.get(id) ?? "기록 없음"))
        else successes.set(id, now)
      }
      if (snapshot.selected) approvals.reconcile(snapshot.selected, data)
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
        approvals.reset()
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
      approvals.reset()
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
        {row.approval && view && selected ? approvals.form(selected, row.approval, view.results) : null}
        {row.card && view && selected ? controls.form(selected, view.results, row.card) : null}
        {row.retry && view && selected ? controls.sync(selected, view.results, row.retry) : null}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const { choices, selected, error, view, loading } = read(state)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>작업보드</Heading>
        <Button variant="ghost" onPress={() => refresh()}>
          새로고침
        </Button>
      </Row>
      <Select label="저장소" placeholder="저장소 선택" value={selected?.key ?? ""} onChange={(key) => refresh(key)} options={choices.map((row) => ({ value: row.key, label: row.label }))} />
      {loading ? (
        <Text>{loading}</Text>
      ) : error ? (
        <Text tone="danger">{errors[error]}</Text>
      ) : !choices.length ? (
        <Text>열린 메인이 없습니다. 저장소에서 메인을 열어 주세요.</Text>
      ) : !selected ? (
        <Text>조회할 저장소를 선택하세요.</Text>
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
