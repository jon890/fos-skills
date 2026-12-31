import { atom, read, set, Stack, Row, Text, Heading, Button, Badge, Card, Select, Separator, plugin, type PanelContext } from "orca"
import { boardWindow, type Choice, type SelectionError } from "../../../modules/work-board/selection.ts"
import type { Answer, BoardView, Results, Line, Query, Ref } from "../../../modules/work-board/panel.ts"

const errors = {
  missing: "저장소 등록이 바뀌었습니다. 다시 선택하세요.",
  denied: "이 저장소를 읽을 권한이 없습니다.",
  changed: "조회 중 내용이 바뀌었습니다. 다시 확인합니다.",
  unavailable: "연결을 확인할 수 없습니다. 다시 시도합니다.",
}
type Rendered = Pick<BoardView, "history" | "attention"> & { warnings: string[] }
type State = { choices: Choice[]; selected?: Choice; error?: SelectionError; view?: Rendered }
const state = atom<State>({ choices: [] })
let refresh: (key?: string) => Promise<void>

export function setup(ctx: PanelContext) {
  const board = boardWindow<string>()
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
          const read = await load<Results>({ part: "results", repo })
          if (read.ok) results = read.data
          return read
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
      publish({ attention: data.attention, warnings, history: [...data.history, ...results.history] })
    } catch {
      if (!signal.aborted) {
        board.reconnect()
        publish()
      }
    } finally {
      if (!signal.aborted) timer = setTimeout(() => void refresh(), 15000)
    }
  }
  ctx.subscriptions.push(plugin.on("board.changed", () => void refresh()))
  ctx.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer)
      current?.abort()
      board.close()
    },
    { once: true },
  )
  void refresh()
}

function line(row: Line, index: number) {
  return (
    <Card key={String(index)}>
      <Stack gap="xs">
        <Row>
          <Badge tone={row.tone}>{row.label}</Badge>
          <Text weight="semibold">{row.title}</Text>
        </Row>
        {row.detail ? <Text>{row.detail}</Text> : null}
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
      {view ? (
        <Stack gap="sm">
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
        </Stack>
      ) : null}
    </Stack>
  )
}
