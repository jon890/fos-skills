import { atom, read, set, Stack, Row, Link, Code, Text, Heading, Button, Textarea, Badge, Card, Select, Separator, plugin, type PanelContext } from "orca"
import { boardWindow, type Choice, type Question, type SelectionError } from "../../../modules/work-board/selection.ts"
import type { ApprovalView, Decision, Proof, Action, Outcome, BoardView, Results, Line, Ref } from "../../../modules/work-board/panel.ts"

import { detachedInquiries, inquiryWindow, inquiryKey } from "../../../modules/work-board/view/inquiry.ts"
import { createMotion } from "../../../modules/work-board/view/activity-frame.ts"
import { cardSections, pullSection, pullCounts, progressTotals } from "../../../modules/work-board/view/sections.ts"
import { scheduleDays, visibleSchedules, sortSchedules, scheduleParts, scheduleDetail, scheduleSoon } from "../../../modules/work-board/view/schedules.ts"
import { boardCards, lookupWindow, lookupCounts, type LookupRow, progressBar } from "../../../modules/work-board/view/index.ts"
import { approvalLines, comparisonText, reportRows, summary } from "../../../modules/work-board/view/report.ts"
declare const BOARD_VERSION: string
let inquiries = inquiryWindow()
let workspace: string | null = null
let panes = new Map<string, Set<string>>()
let reportNotice = ""
let report: { line: Line; repo: Choice; fingerprint?: string } | undefined
const errors = {
  missing: "선택한 저장소를 찾을 수 없습니다. 다시 선택하세요.",
  denied: "이 저장소를 읽을 권한이 없습니다.",
  changed: "조회 중 내용이 바뀌었습니다. 다시 확인합니다.",
  unavailable: "연결을 확인할 수 없습니다. 다시 시도합니다.",
}
type Rendered = BoardView & { saved?: boolean; warnings: string[]; missing?: LookupRow[]; results: Results }
type Loading = "저장소 목록 불러오는 중" | "작업 불러오는 중" | "갱신 중"
type State = { loading?: Loading; choices: Choice[]; selected?: Choice; error?: SelectionError; view?: Rendered }
const state = atom<State>({ choices: [], loading: "저장소 목록 불러오는 중" })
let refresh: (key?: string, retry?: boolean) => Promise<void>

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
type Job = { action: Action; status: Outcome; previousRound?: number }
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

function panelControls(board: ReturnType<typeof boardWindow<BoardView>>, signal: AbortSignal) {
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
      } else if (action.verb === "sync" && (status === "uncertain" || status === "missing")) {
        // 바깥 실행이 끝나도 방금 확인한 회차만 결과로 인정한다. 이전 성공을 새 성공으로 보이지 않는다.
        if (results.sync && results.sync.startedAt !== job.previousRound) jobs.delete(name)
        else results.sync = undefined
      } else if (status === "saved") jobs.delete(name)
    }
  }
  async function poll(key: string) {
    for (const job of jobs.values()) {
      if (job.action.input.key !== key || !awaitingHistory(job.status) || job.status === "saved" || job.status === "failed") continue
      const previous = job.status
      const status = await plugin.request("board.action", { verb: "status", id: jobId(job.action), generation: workspace })
      if (job.status === previous) job.status = status
    }
  }
  async function start(name: string, action: Action) {
    if (signal.aborted || jobs.get(name)?.status === "running") return
    const job: Job = { action, status: "running", previousRound: read(state).view?.results.sync?.startedAt ?? jobs.get(name)?.previousRound }
    jobs.set(name, job)
    redraw()
    try {
      const largest = action.verb === "send" ? { verb: "open", input: action.input, agent: "claude" } : action
      if (new TextEncoder().encode(JSON.stringify(largest)).length > 65536) job.status = "invalid"
      else {
        const result = await plugin.request("board.action", { ...action, generation: workspace })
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
      void plugin.request("board.action", { verb: "cancel", id: input.id, generation: workspace }).catch(() => {})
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
    const uncertain = !delivery && (job?.status === "uncertain" || job?.status === "missing")
    return (
      <Stack gap="xs">
        {job ? <Text>{uncertain ? "동기화 결과를 확인하지 못했습니다. 새로고침으로 회차를 확인하세요." : messages[job.status]}</Text> : null}
        <Button
          disabled={running || (!delivery && !!results.sources.동기화)}
          onPress={() => {
            if (!snapshot.current() || running || (!delivery && results.sources.동기화)) return
            const input = { key, version, id: crypto.randomUUID() }
            return start(name, delivery ? { verb: "retry", input: { ...input, delivery } } : { verb: "sync", input })
          }}
        >
          {delivery ? "전달 재시도" : running ? "동기화 중" : results.sync?.failed || uncertain ? "동기화 재시도" : "동기화"}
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

function approvalControls(board: ReturnType<typeof boardWindow<BoardView>>, signal: AbortSignal) {
  let waiting: { click: string; resolve: (proof?: Proof) => void } | undefined
  let expiration: ReturnType<typeof setTimeout> | undefined
  let first: { name: string; click: string; until: number } | undefined
  let busy: string | undefined
  let notice: { name: string; text: string } | undefined
  let epoch = 0
  let declining: string | undefined
  const reasons = new Map<string, string>()
  const known = new Map<string, Pick<ApprovalView, "id" | "version">[]>()
  function reset() {
    epoch++
    declining = undefined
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
      if (!cards.some((c) => c.id === old.id && c.version === old.version)) {
        snapshot.retire({ kind: "approval", id: old.id, version: old.version })
        const name = JSON.stringify([repo.key, repo.version, old.id, old.version])
        reasons.delete(name)
        if (declining === name) declining = undefined
        if (first?.name === name) first = undefined
      }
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
        note: action === "revise" ? text : action === "decline" ? reasons.get(name)?.trim() || null : null,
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
        const ticket = (await plugin.request("board.prepare", { ...input, generation: workspace })) && (await proof)
        if (!ticket || !snapshot.current() || generation !== epoch || signal.aborted) throw new Error()
        const result = await plugin.request("board.press", { ...ticket, generation: workspace })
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
        {real ? (
          <Stack gap="xs">
            {[
              ["대상", real.target],
              ["변경", real.change],
              ["복구 방법", real.rollback],
            ].map(([label, value]) => (
              <Stack key={label} gap="none">
                {approvalLines(value).map((line, index) => (
                  <Text key={String(index)} tone="danger">
                    {index ? line || "　" : label + " · " + line}
                  </Text>
                ))}
              </Stack>
            ))}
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
          {entry.post && declining !== name ? (
            <Button
              disabled={frozen}
              variant="ghost"
              onPress={() => {
                if (snapshot.current()) {
                  declining = name
                  set(state, { ...read(state) })
                }
              }}
            >
              보내지 않음
            </Button>
          ) : null}
        </Row>
        {declining === name && entry.post ? (
          <Stack gap="xs">
            <Textarea
              label="보내지 않는 이유 (선택)"
              value={reasons.get(name) ?? ""}
              disabled={frozen}
              onChange={(value) => {
                if (snapshot.current() && !frozen) {
                  reasons.set(name, value)
                  set(state, { ...read(state) })
                }
              }}
            />
            <Row wrap>
              <Button
                disabled={frozen}
                onPress={() => {
                  if (snapshot.current()) {
                    declining = undefined
                    set(state, { ...read(state) })
                  }
                }}
              >
                취소
              </Button>
              <Button
                disabled={frozen}
                onPress={() => {
                  if (declining === name) return submit("decline")
                }}
              >
                보내지 않음 확인
              </Button>
            </Row>
          </Stack>
        ) : null}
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

let motion: ReturnType<typeof createMotion>
let visible: PanelContext["visible"]
let reduced = false
let authors = new Map<string, string>()
const tick = atom(0)

export function setup(ctx: PanelContext) {
  visible = ctx.visible
  reduced = false
  authors = new Map()
  const clock = createMotion(
    (ms, callback) => {
      const id = setTimeout(callback, ms)
      return () => clearTimeout(id)
    },
    () => {
      if (!ctx.signal.aborted && read(ctx.visible)) set(tick, read(tick) + 1)
      else clock.stop()
    },
  )
  motion = clock
  const board = boardWindow<BoardView>()
  workspace = null
  panes = new Map()
  report = undefined
  reportNotice = ""
  set(state, { choices: [], loading: "저장소 목록 불러오는 중" })
  approvals = approvalControls(board, ctx.signal)
  ctx.subscriptions.push(plugin.on("board.proof", approvals.receive))
  controls = panelControls(board, ctx.signal)
  let lookups = lookupWindow()
  let version = ""
  const successes = new Map<string, string>()
  const resetReadings = () => {
    inquiries = inquiryWindow()
    successes.clear()
    lookups = lookupWindow()
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let current: AbortController | undefined
  refresh = async (key, retry = true) => {
    clearTimeout(timer)
    current?.abort()
    if (ctx.signal.aborted) return
    const controller = new AbortController()
    current = controller
    const { signal } = controller
    const previous = read(state)
    if (key && key !== previous.selected?.key) {
      report = undefined
      reportNotice = ""
      approvals.reset()
      resetReadings()
      board.select(key)
    }
    let emptyList = false
    function publish(view?: Rendered, loading?: Loading) {
      if (signal.aborted) return
      const { choices, selected, error } = board.state()
      if (
        report &&
        (!view ||
          selected?.key !== report.repo.key ||
          selected?.version !== report.repo.version ||
          selected?.approvalScope !== report.repo.approvalScope ||
          (!view.saved && !matchReport(view, report.line, report.fingerprint)))
      )
        report = undefined
      set(state, { choices, selected, error: emptyList && error === "missing" ? undefined : error, view, loading })
    }
    if (previous.view && (!key || key === previous.selected?.key)) set(state, { ...previous, loading: "갱신 중" })
    else publish(undefined, board.state().selected ? "작업 불러오는 중" : "저장소 목록 불러오는 중")
    async function load<T>(command: { part: "list" } | { part: "saved" | "results" | "board"; repo: Ref }) {
      for (let attempt = 0; attempt < 2; attempt++) {
        let cursor: string | null = null
        let version: string | null = null
        let body = ""
        const seen = new Set<string>()
        for (;;) {
          const answer = await plugin.request("board.read", { ...command, cursor, version, generation: command.part === "list" && !cursor ? null : workspace }, { signal })
          if (signal.aborted) throw new Error()
          if (answer.ok && command.part === "list" && !cursor) workspace = answer.generation ?? null
          if (!answer.ok) {
            if (answer.kind === "changed" && (cursor || command.part === "list")) break
            return answer
          }
          if (!answer.version || (version !== null && answer.version !== version) || (answer.next && seen.has(answer.next))) break
          if (answer.next) seen.add(answer.next)
          body += answer.text
          if (!answer.next) return { ok: true as const, data: JSON.parse(body) as T }
          version = answer.version
          cursor = answer.next
        }
      }
      return { ok: false as const, kind: "changed" as const }
    }
    try {
      // 직접 고른 키는 저장 조회 앞뒤에 등록과 권한을 대조한다. 같은 목록을 한 번 더 읽지 않는다.
      if (!key || !board.state().selected)
        await board.refresh(async () => {
          const list = await load<Choice[]>({ part: "list" })
          if (!list.ok) return list
          const repos = list.data.filter((repo) => repo.main)
          // 선택을 잃은 기록은 유지하되 후보가 없을 때는 메인 열기를 안내한다.
          emptyList = repos.length === 0
          return { ok: true, repos, generation: workspace }
        })
      if (signal.aborted) return
      const listed = board.state()
      if (!listed.ready) {
        approvals.reset()
        if (!listed.selected || listed.error) {
          resetReadings()
          return publish()
        }
        publish(undefined, "작업 불러오는 중")
      }
      if (!listed.selected || listed.error) return publish()
      const { key: repoKey, version: repoVersion } = listed.selected
      const repo = { key: repoKey, version: repoVersion }
      const targetVersion = JSON.stringify([workspace, repoKey, repoVersion])
      if (version !== targetVersion) {
        resetReadings()
        version = targetVersion
      }
      const saved = await load<BoardView>({ part: "saved", repo })
      if (signal.aborted) return
      if (!saved.ok) {
        resetReadings()
        report = undefined
        board.reconnect()
        approvals.reset()
        return set(state, { choices: listed.choices, selected: listed.selected, error: saved.kind })
      }
      let results: Results = { history: [], sources: {} }
      const first: Rendered = { ...saved.data, history: [], attention: [], warnings: Object.values(saved.data.sources).filter((x): x is string => !!x), results, saved: true }
      const same = listed.ready && previous.view && previous.view.fingerprint === first.fingerprint && previous.selected?.key === repoKey
      if (!same) publish(first, "갱신 중")
      const full = load<BoardView>({ part: "board", repo }).catch(() => ({ ok: false as const, kind: "unavailable" as const }))

      await board.read(
        async () => {
          const response = await full
          if (!response.ok) return response
          if (response.data.fingerprint !== first.fingerprint) return { ok: false, kind: "changed" }
          return { ok: true, version: repoVersion, rows: [response.data], next: null }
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
        if (snapshot.error === "denied" || snapshot.error === "missing") resetReadings()
        approvals.reset()
        if (snapshot.error === "changed" && retry) return await refresh(undefined, false)
        report = undefined
        if (snapshot.error === "unavailable")
          return set(state, { choices: snapshot.choices, selected: snapshot.selected, view: { ...first, warnings: [...first.warnings, "외부 자료를 읽지 못했습니다."] } })
        return publish()
      }
      const [data] = snapshot.rows
      const warnings: string[] = []
      const gaps = data.gaps ?? []
      const missing = lookups(
        targetVersion,
        [...(!data.sources.작업 ? ["workers" as const] : []), ...(!data.sources.질문 && !data.sources.승인 ? ["questions" as const] : []), "pulls"],
        gaps.map((g) => ({ ...g, retry: g.retry ?? "scheduled" })),
        Date.now(),
        {
          pulls: (data.pulls ?? []).map((row) => row.title),
          questions: data.attention.filter((row) => row.card).map((row) => row.title),
          workers: data.cards?.flatMap((card) => card.parts.filter((p) => p.kind === "worker" && p.group === "now").map((p) => p.text)) ?? [],
        },
      )
      const now = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })
      for (const [name, reason] of Object.entries({ ...data.sources, ...results.sources })) {
        const id = JSON.stringify([snapshot.selected?.key, snapshot.selected?.version, name])
        if (reason === "활동 조회 누락" || (name === "PR" && gaps.some((g) => g.cause === "pulls"))) continue
        if (reason) warnings.push(name + " · " + reason + (successes.has(id) ? " 마지막 성공 " + successes.get(id) : ""))
        else successes.set(id, now)
      }
      if (snapshot.selected) approvals.reconcile(snapshot.selected, data)
      if (snapshot.selected) controls.reconcile(snapshot.selected, results, data)
      publish({ ...data, warnings, missing, history: results.history.filter((row) => row.retry || row.pendingDelivery), results })
    } catch {
      if (!signal.aborted) {
        approvals.reset()
        board.reconnect()
        publish()
      }
    } finally {
      if (!signal.aborted && current === controller) timer = setTimeout(() => void refresh(), controls.busy() || read(state).view?.results.sync?.running ? 2500 : 15000)
    }
  }
  ctx.subscriptions.push(
    plugin.on("board.workspace", () => {
      workspace = null
      resetReadings()
      board.workspaceChanged()
      approvals.reset()
      report = undefined
      reportNotice = ""
      set(state, { choices: [], loading: "저장소 목록 불러오는 중" })
      void refresh()
    }),
  )
  ctx.subscriptions.push(plugin.on("board.changed", () => void refresh()))
  ctx.signal.addEventListener(
    "abort",
    () => {
      clock.stop()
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

function documentText(row: Line) {
  const preview = row.approval?.preview
  return [row.detail, ...Object.values(row.approval?.real ?? {}), preview?.canApprove ? comparisonText(preview) : ""].filter(Boolean).join("\n\n")
}

function reportLines(view: Rendered) {
  return [...view.history, ...view.attention, ...(view.cloud?.rows ?? []), ...(view.pulls ?? [])]
}

function sameLine(a: Line, b: Line) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function matchReport(view: Rendered, row: Line, fingerprint?: string) {
  // 독립된 원본 번호와 버전이 없는 알림은 작업 목록까지 같아야 한다.
  const source = row.approval ?? row.card
  if (view.fingerprint !== fingerprint && (!source?.id || !Number.isInteger(source.version))) return
  return reportLines(view).find((line) => sameLine(line, row))
}

async function showReport(row: Line) {
  function warn(reason: string) {
    reportNotice = reason
    set(state, { ...read(state) })
  }
  const changed = "보고서가 바뀌었거나 닫혔습니다. 최신 카드에서 다시 열어 주세요."
  const busy = "갱신 중입니다. 갱신이 끝나면 최신 카드에서 보고서를 다시 열어 주세요."
  const before = read(state)
  if (before.loading) return warn(busy)
  if (!before.selected || !before.view || !reportLines(before.view).includes(row)) return warn(changed)
  reportNotice = "보고서 원문을 확인하고 있습니다."
  await refresh()
  const after = read(state)
  if (after.loading) return warn(busy)
  if (after.error || after.view?.saved || !after.view) return warn("보고서 원문을 확인하지 못했습니다. 새로고침 후 다시 열어 주세요.")
  if (after.selected?.key !== before.selected.key || after.selected?.version !== before.selected.version || after.selected?.approvalScope !== before.selected.approvalScope)
    return warn("저장소나 권한이 바뀌었습니다. 저장소를 다시 선택해 주세요.")
  const match = matchReport(after.view, row, before.view.fingerprint)
  if (!match) return warn(changed)
  reportNotice = ""
  report = { line: match, repo: after.selected, fingerprint: after.view.fingerprint }
  set(state, { ...after })
}

function inquiry(view: Rendered, key: string) {
  if (!view.inquiries || view.saved) return null
  const current = inquiries
  const { text, label, input } = current.control(key, view.inquiries[key])
  return (
    <Stack key={key} gap="xs">
      {text ? <Text>{text}</Text> : null}
      {input && label ? (
        <Button
          variant="ghost"
          disabled={!!read(state).loading}
          onPress={() => {
            if (read(state).view !== view || read(state).loading || current !== inquiries) return
            return current.send(
              key,
              input,
              (input) => plugin.request("board.inquiry", { ...input, generation: workspace }),
              async () => {
                if (current === inquiries) await refresh()
              },
              () => {
                if (current === inquiries) set(state, { ...read(state) })
              },
            )
          }}
        >
          {label}
        </Button>
      ) : null}
    </Stack>
  )
}

function line(row: Line, index: number) {
  const { view, selected } = read(state)
  const preview = row.approval?.preview
  const detail = summary([row.detail, preview?.canApprove ? preview.after : ""].filter(Boolean).join("\n"), !!preview?.canApprove)
  const more = !!preview?.canApprove || (!!row.card && !!row.detail) || (!!row.detail && detail !== row.detail) || (row.title.length > 72 && !row.url)
  return (
    <Card key={JSON.stringify([row.label, row.item, row.approval?.id, row.card?.id, index])}>
      <Stack gap="xs">
        <Badge tone={row.tone}>{row.label}</Badge>
        {row.url ? <Link href={row.url}>{row.title}</Link> : more ? <Link onPress={() => showReport(row)}>{summary(row.title) || "상세 보고서"}</Link> : <Text weight="semibold">{row.title}</Text>}
        {detail ? <Text>{detail}</Text> : null}
        {more ? <Link onPress={() => showReport(row)}>상세 보고서 보기</Link> : null}
        {row.approval && view && selected ? approvals.form(selected, row.approval, view.results) : null}
        {row.card && view && selected ? controls.form(selected, view.results, row.card) : null}
        {view && row.inquiry ? inquiry(view, row.inquiry) : null}
        {view && row.blocked && row.url ? inquiry(view, inquiryKey("warning", row.url)) : null}
        {row.retry && view && selected ? controls.sync(selected, view.results, row.retry) : null}
      </Stack>
    </Card>
  )
}

function content(view: Rendered, selected: Choice) {
  const name = JSON.stringify([selected.key, selected.version])
  const open = panes.get(name) ?? new Set<string>()
  panes.set(name, open)
  const cards = boardCards(view.cards ?? [], open, view.causes ?? [])

  function button(key: string, text: string) {
    return (
      <Button
        key={key}
        variant="ghost"
        onPress={() => {
          if (read(state).view !== view) return
          if (open.has(key)) open.delete(key)
          else open.add(key)
          set(state, { ...read(state) })
        }}
      >
        {text}
      </Button>
    )
  }
  const badge = () => (frame ? <Text tone="accent">{frame}</Text> : null)
  function card(c: (typeof cards.doing)[number]) {
    const detail = c.hasDetails && c.status !== "decide" ? button(c.toggle, c.expanded ? "접기" : "자세히") : null
    return (
      <Card key={c.id}>
        <Stack gap="xs">
          <Text tone={c.tone} weight={c.mutedTitle ? "regular" : "semibold"} muted={c.mutedTitle}>
            {c.mark + " " + c.title}
          </Text>
          {c.places.item === "title" ? badge() : null}
          <Row gap="sm" wrap>
            {c.showBar ? <Text tone={c.tone}>{c.bar || c.progress}</Text> : null}
            {c.foldedProgress ? <Text tone={c.tone}>{c.foldedProgress}</Text> : null}
            {detail}
            {c.places.item === "bar" ? badge() : null}
            {c.answering ? <Text tone="accent">답 기다림</Text> : null}
          </Row>
          {c.status !== "done" ? inquiry(view, inquiryKey("item", c.id)) : null}
          {c.currentLine ? <Text weight="semibold">{c.currentLine}</Text> : null}
          {c.status !== "doing" && c.summary ? <Text weight="semibold">{c.status === "decide" ? summary(c.summary) : c.summary}</Text> : null}
          {c.rows.map((r, i) =>
            r.toggle ? (
              button(r.toggle, r.text)
            ) : (
              <Row key={String(i)} gap="xs">
                {r.mark ? <Text tone={c.tone}>{"　".repeat(r.depth - 1) + r.mark}</Text> : null}
                <Stack gap="xs">
                  {r.url ? (
                    <Link href={r.url}>{r.text}</Link>
                  ) : (
                    <Text weight={r.bold ? "semibold" : "regular"} muted={c.status === "done"}>
                      {r.body ?? r.text}
                    </Text>
                  )}
                  {r.workerIndex !== undefined && !r.ended ? inquiry(view, inquiryKey("worker", c.id, r.workerIndex)) : null}
                  {r.inquiries?.map((key) => inquiry(view, key))}
                  {c.places.rows[i]?.working ? badge() : null}
                  {c.places.rows[i]?.answering ? <Text muted>답 기다림</Text> : null}
                </Stack>
              </Row>
            ),
          )}
        </Stack>
      </Card>
    )
  }
  const attention = view.attention.filter((r) => (r.approval || r.label !== "결정 필요") && !r.blocked).sort((a, b) => Number(!!b.approval) - Number(!!a.approval))
  const decisions = view.attention.filter((r) => r.label === "결정 필요" && !r.approval)
  const blocked = view.attention.filter((r) => r.blocked)
  const missing = (section: LookupRow["section"]) =>
    view.missing
      ?.filter((r) => r.section === section)
      .map((row, i) => {
        const key = "missing-" + section + i
        return (
          <Stack key={key} gap="xs">
            <Text tone="warning">{row.text}</Text>
            {row.details.length ? button(key, open.has(key) ? "조회 상세 접기" : "조회 상세 보기") : null}
            {open.has(key)
              ? row.details.map((text, j) => (
                  <Text key={String(j)} muted>
                    {text}
                  </Text>
                ))
              : null}
          </Stack>
        )
      })
  const sync = view.results.sync?.line
  const syncKey = "sync-" + view.results.sync?.startedAt
  for (const key of open) if (key.startsWith("sync-") && (!sync?.detail || key !== syncKey)) open.delete(key)
  const sections = cardSections(cards, view.saved || (view.sources.승인 && !decisions.length) ? null : decisions.map((row, i) => ({ id: row.decisionId ?? row.card?.id ?? String(i), row })))
  const unknown = !view.cards?.length && view.sources.작업
  const doing = "진행 중 " + (unknown ? "확인 불가" : sections.counts.doing)
  const wait = "대기 " + (unknown ? "확인 불가" : sections.counts.wait)
  const totals = progressTotals(cards.doing.map((c) => c.progress))
  const loose = view.loose ?? []
  const cloud = view.cloud
  const prs = pullSection(view.pulls ?? [], (pr) => pr.status, authors.get(name) ?? "", open.has("prs"))
  const incomplete = view.gaps?.some((g) => g.cause === "pulls" || g.cause === "pullLimit") ?? false
  const counts = lookupCounts(prs.total, prs.filtered.filter((pr) => pr.failedCheck).length, incomplete)
  if (!view.saved && !view.sources.PR) authors.set(name, prs.author)
  const now = Date.now()
  const schedules = sortSchedules(visibleSchedules(view.schedules ?? [], now))
  for (const row of schedules) cards.valid.add("schedule:" + row.id)
  if (!view.saved && !view.sources.작업) {
    if (!loose.length) open.delete("loose")
    if (!cloud?.rows.length && !view.sources.클라우드) open.delete("cloud")
    if (!prs.all.length && !view.sources.PR) open.delete("prs")
  }
  if (!view.sources.작업 && !view.saved)
    for (const key of open) {
      if (key.startsWith("schedule:") && !view.schedules) continue
      if (key.includes(":") && !cards.valid.has(key) && !(key.endsWith(":cloud") && view.sources.클라우드)) open.delete(key)
    }
  const shown = [...sections.doing, ...sections.wait.rows, ...sections.decide.rows]
  const moving = shown.some((c) => c.places.moving) || (open.has("loose") && loose.some((r) => r.working))
  const frame = motion.update({ visible: read(visible), moving, interactive: true, reducedMotion: reduced })
  return (
    <Stack gap="sm">
      {sync ? (
        <Stack gap="xs">
          {sync.detail ? (
            <Link
              onPress={() => {
                const current = read(state)
                if (
                  current.selected?.key !== selected.key ||
                  current.selected.version !== selected.version ||
                  current.selected.approvalScope !== selected.approvalScope ||
                  current.view?.results.sync?.startedAt !== view.results.sync?.startedAt ||
                  !current.view?.results.sync ||
                  !sameLine(current.view.results.sync.line, sync)
                )
                  return
                if (!open.delete(syncKey)) open.add(syncKey)
                set(state, { ...current })
              }}
            >
              {sync.title}
            </Link>
          ) : (
            <Text tone={sync.tone}>{sync.title}</Text>
          )}
          {sync.detail && open.has(syncKey)
            ? sync.detail.split("\n").map((text, i) => (
                <Text key={String(i)} muted>
                  {text}
                </Text>
              ))
            : null}
        </Stack>
      ) : null}
      {!view.saved ? controls.sync(selected, view.results) : null}
      {view.warnings.map((text, i) => (
        <Text key={String(i)} tone="warning">
          {text}
        </Text>
      ))}
      {view.saved ? <Text muted>저장한 작업 · 외부 자료 확인 전</Text> : null}
      {attention.length || blocked.length || view.missing?.some((row) => row.action) ? <Heading>지금 볼 것</Heading> : null}
      {attention.map(line)}
      {view.missing
        ?.filter((row) => row.action)
        .map((row) => (
          <Text key={row.action!.kind}>{selected.label + " · " + row.action!.label}</Text>
        ))}
      {blocked.slice(0, 1).map(line)}
      {blocked.length > 1 ? button("blocked", open.has("blocked") ? "나머지 막힘 접기" : "막힌 PR 더 보기") : null}
      {open.has("blocked") ? blocked.slice(1).map(line) : null}
      <Text muted>
        {[doing, wait, view.pulls && (!view.sources.PR || prs.all.length) ? "열린 PR " + prs.all.length + (incomplete ? "+" : "") : "", cloud ? "클라우드 " + cloud.rows.length : ""]
          .filter(Boolean)
          .join(" · ")}
      </Text>
      <Text tone="warning">{"전체 진행률 " + (progressBar(totals.done + "/" + totals.total, 10) ?? "없음") + (totals.missing ? " · 진행률 없는 항목 " + totals.missing : "")}</Text>
      <Heading>{doing}</Heading>
      {cards.doing.length ? cards.doing.map(card) : !view.sources.작업 ? <Text muted>진행 중인 일이 없습니다.</Text> : null}
      {missing("workers")}
      <Row gap="sm" wrap>
        <Text tone="accent" weight="semibold">
          {wait}
        </Text>
        {sections.wait.expandable ? button("wait", cards.visible.wait ? "대기 접기" : "대기 보기") : null}
      </Row>
      {sections.wait.causes.map((cause, i) => (
        <Stack key={String(i)} gap="xs">
          <Text weight="semibold">{cause}</Text>
          {inquiry(view, inquiryKey("wait", i))}
        </Stack>
      ))}
      {sections.wait.rows.map(card)}
      {sections.decide.count ? button("decide", cards.visible.decide ? "결정 접기" : "결정 보기") : null}
      {sections.decide.originals.map(({ row }, i) => line(row, i))}
      {sections.decide.rows.map(card)}
      {missing("questions")}
      {view.history.map(line)}
      {loose.length ? button("loose", "미연결 담당 " + loose.length + (open.has("loose") ? " 접기" : " 펼치기")) : null}
      {open.has("loose")
        ? loose.map((r, i) => (
            <Row key={String(i)} gap="xs" wrap>
              <Text tone="warning">{r.name}</Text>
              {inquiry(view, inquiryKey("loose", i))}
              {r.working ? badge() : null}
              {r.answering ? <Text>답 기다림</Text> : null}
            </Row>
          ))
        : null}
      {cloud?.rows.length ? (
        <Stack gap="xs">
          {button("cloud", open.has("cloud") ? "클라우드 작업 접기" : "클라우드 작업 펼치기")}
          <Text>{cloud.counts.join(" · ")}</Text>
          {open.has("cloud") ? cloud.rows.map(line) : null}
        </Stack>
      ) : null}
      {prs.all.length ? (
        <Stack gap="xs">
          <Heading>{"열린 PR " + counts.open + (prs.author ? " / " + prs.all.length + (incomplete ? "+" : "") : "") + (counts.failed !== "0" ? " · 검사 실패 " + counts.failed : "")}</Heading>
          <Select
            label="작성자"
            value={prs.author || "*"}
            options={[{ value: "*", label: "전체" }, ...Array.from(new Set(prs.all.map((p) => p.author).filter(Boolean)), (author) => ({ value: author, label: "@" + author }))]}
            onChange={(author) => {
              authors.set(name, author === "*" ? "" : author)
              set(state, { ...read(state) })
            }}
          />
          {prs.rows.map((p) => (
            <Card key={String(p.number)}>
              <Stack gap="xs">
                <Badge tone={p.tone}>{p.label}</Badge>
                {p.url ? <Link href={p.url}>{p.title}</Link> : <Text>{p.title}</Text>}
                {inquiry(view, inquiryKey("pr", p.url))}
                {p.author ? <Text muted>{"@" + p.author}</Text> : null}
                {open.has("prs") ? <Text>{p.detail}</Text> : null}
              </Stack>
            </Card>
          ))}
          {pullCounts(prs.rest).length && !open.has("prs") ? <Text muted>{pullCounts(prs.rest).join(" · ")}</Text> : null}
          {button("prs", open.has("prs") ? "열린 PR 접기" : prs.hidden ? "나머지 PR " + prs.hidden + "개" : "PR 자세히")}
        </Stack>
      ) : null}
      {missing("pulls")}
      {schedules.length ? <Heading>예약</Heading> : null}
      {scheduleDays(schedules, now).map((day) => (
        <Stack key={day.name} gap="xs">
          <Text weight="semibold">{day.name}</Text>
          {day.rows.map((row) => {
            const key = "schedule:" + row.id
            const parts = scheduleParts(row, now)
            return (
              <Stack key={key} gap="xs">
                <Text tone={scheduleSoon(row, now) ? "warning" : "accent"}>{[parts.time, parts.left, parts.repeat].filter(Boolean).join(" · ")}</Text>
                {button(key, parts.title)}
                {inquiry(view, inquiryKey("schedule", row.id))}
                {parts.detail ? <Text>{parts.detail}</Text> : null}
                {open.has(key) ? <Text>{scheduleDetail(row).join("\n")}</Text> : null}
              </Stack>
            )
          })}
        </Stack>
      ))}
      {!view.saved && !view.schedules && !view.sources.예약 ? <Text muted>예약은 해당 저장소의 작업 공간에서 확인하세요.</Text> : null}
      {moving ? (
        <Button
          variant="ghost"
          onPress={() => {
            reduced = !reduced
            set(state, { ...read(state) })
          }}
        >
          {reduced ? "동작 켜기" : "동작 줄이기"}
        </Button>
      ) : null}
      {!view.saved ? <Separator /> : null}
      {detachedInquiries(view.inquiries).map((key) => inquiry(view, key))}
      {!view.saved ? controls.form(selected, view.results) : null}
    </Stack>
  )
}

export default function Panel() {
  const { choices, selected, error, view, loading } = read(state)
  read(tick)
  if (report || !view || !selected || !read(visible)) motion.stop()
  const title = <Heading>{"작업보드 v" + BOARD_VERSION}</Heading>
  if (report && selected && view && !view.saved) {
    const current = report.line
    return (
      <Stack gap="sm">
        {title}
        <Button
          onPress={() => {
            report = undefined
            set(state, { ...read(state) })
          }}
        >
          보드로 돌아가기
        </Button>
        <Heading>{current.title}</Heading>
        {reportRows(documentText(current)).map((row, i) =>
          row.kind === "code" ? (
            <Code key={String(i)} block>
              {row.text || " "}
            </Code>
          ) : (
            <Text key={String(i)} weight={row.kind === "heading" || row.kind === "bold" ? "semibold" : "regular"}>
              {row.text || "　"}
            </Text>
          ),
        )}
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      {title}
      <Button variant="ghost" disabled={!!loading} onPress={() => !read(state).loading && refresh()}>
        새로고침
      </Button>
      <Select label="저장소" placeholder="저장소 선택" value={selected?.key ?? ""} onChange={(key) => refresh(key)} options={choices.map((row) => ({ value: row.key, label: row.label }))} />
      <Text muted>창 숨김과 유휴 상태를 알 수 없어 자동 조회가 계속됩니다. 새로고침으로 바로 확인할 수 있습니다.</Text>
      {loading ? (
        <Text>{loading}</Text>
      ) : error ? (
        <Text tone="danger">{errors[error]}</Text>
      ) : !choices.length ? (
        <Text>열린 메인이 없습니다. 저장소에서 메인을 열어 주세요.</Text>
      ) : !selected ? (
        <Text>조회할 저장소를 선택하세요.</Text>
      ) : null}
      {reportNotice ? <Text tone="warning">{reportNotice}</Text> : null}
      {view && selected ? content(view, selected) : null}
    </Stack>
  )
}
