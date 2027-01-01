import { createBoardState, matches, owners, type Activity, type Board, type Item, type Part, type Pull } from "./state.ts"

function el<K extends keyof HTMLElementTagNameMap>(tag: K, ...children: (Node | string)[]) {
  const node = document.createElement(tag)
  node.append(...children)
  return node
}

function button(label: string, action: () => void) {
  const b = el("button", label)
  b.type = "button"
  b.className = "detail-close"
  b.onclick = action
  return b
}

function link(title: string, href: string) {
  const a = el("a", title)
  a.href = href
  a.target = "_blank"
  a.rel = "noopener noreferrer"
  a.className = "link"
  return a
}

export function validPull(pr: Pull) {
  try {
    const u = new URL(pr.url)
    return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash && /^\/[^/]+\/[^/]+\/pull\/\d+$/.test(u.pathname) && u.pathname.endsWith("/" + pr.number)
  } catch {
    return false
  }
}

function badge(label: string, tone: string) {
  const chip = el("span", label)
  chip.className = "pill board-pill"
  chip.setAttribute("data-tone", tone)
  return chip
}

function addActivity(row: HTMLElement, activity?: Activity) {
  if (activity === "working") row.append(" ", badge("작업 중", "wait"))
  if (activity === "answering") row.append(" ", badge("답 기다림", "muted"))
}

function pull(pr: Pull, activity?: Activity) {
  const title = "#" + pr.number + " " + pr.title
  const row = el("p", validPull(pr) ? link(title, pr.url) : title, " · " + pr.state + " · 검사 " + pr.ci + " · 리뷰 " + pr.review + " · 머지 " + pr.merge)
  if (pr.state === "OPEN") addActivity(row, activity)
  return row
}

function fold(key: string, title: string, open = false, activity?: Activity) {
  const summary = el("summary", title)
  addActivity(summary, activity)
  const box = el("details", summary)
  box.dataset.fold = key
  box.open = open
  return box
}

function time(at: string) {
  const date = new Date(at)
  return Number.isNaN(date.valueOf()) ? "" : date.toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }) + " (한국 시간)"
}

const doing = ["doing", "진행 중", "▶"] as const
const waiting = ["wait", "대기", "◇"] as const
const groups = [["decide", "결정 필요", "◆"], doing, waiting, ["done", "완료", "✓"]] as const

function groupItems(items: Item[], [key, label]: (typeof groups)[number]) {
  return items.filter((item) => item.status === key || item.status === label)
}

const labels = { board: "작업", live: "질문과 담당", approvals: "승인 대기", prs: "PR", cloud: "클라우드 작업", plan: "이슈 계획" }

export function createBoardView(root: HTMLElement, request = fetch, write?: (text: string) => Promise<void>) {
  const select = el("select")
  const search = el("input")
  search.type = "search"
  search.placeholder = "제목, 담당자, PR 번호"
  const status = el("p")
  status.setAttribute("role", "status")
  const content = el("div")
  const plan = el("span")
  const retry = button("새로고침", () => board.refresh())
  const controls = el("div", el("label", "저장소 ", select), el("label", "검색 ", search), retry, plan)
  controls.className = "filters"
  const help = fold("help", "도움말")
  help.append(
    el(
      "p",
      "메인이 열려 있는 저장소의 현재 작업을 보여 줘요. 지표의 저장소와 기간은 바뀌지 않아요. 제목을 펼쳐 남은 단계와 담당 이력을 확인하세요. 요청문은 복사만 해요. 질문 답변과 승인은 기존 도구에서 해 주세요. 이슈 계획은 한 번 열 수 있고 5분 뒤 만료돼요. 새로고침하면 다시 열 수 있어요.",
    ),
  )
  const field = el("textarea")
  field.readOnly = true
  field.setAttribute("aria-label", "확인 요청문")
  const dialog = el(
    "dialog",
    el("strong", "자동 복사가 안 돼요. 아래 글을 직접 복사해 주세요."),
    field,
    button("닫기", () => dialog.close()),
  )
  dialog.setAttribute("aria-label", "직접 복사")
  dialog.onclose = () => {
    field.value = ""
    board.dismiss()
  }
  root.classList.add("work-board")
  root.replaceChildren(controls, status, help, content, dialog)
  const board = createBoardState(draw, request, write)
  select.onchange = () => board.select(select.value)
  let current: Board
  const opened = new Map<string, boolean>()
  search.oninput = () => draw(current, false)

  function draw(state: Board, reset: boolean) {
    current = state
    if (reset) {
      opened.clear()
      search.value = ""
      help.open = false
      content.replaceChildren()
      field.value = ""
      if (dialog.open) dialog.close()
    }
    const { repos, selected, results, activityCurrent } = state
    const options = [...select.options]
    if (options.length !== repos.length + 1 || repos.some((r, i) => options[i + 1].value !== r.key || options[i + 1].text !== r.label)) {
      select.replaceChildren(new Option("저장소 선택", ""), ...repos.map((r) => new Option(r.label, r.key)))
    }
    select.value = selected?.key ?? ""
    select.disabled = !repos.length
    search.disabled = !selected || state.failed
    retry.textContent = state.failed ? "다시 시도" : "새로고침"
    const items = results.board?.data
    const totals = items && `전체 진행 중 ${groupItems(items, doing).length}건 · 대기 ${groupItems(items, waiting).length}건`
    status.textContent = state.message || [selected?.label, "작업보드", totals, state.copied].filter(Boolean).join(" · ")
    const href = results.plan?.data?.href
    if (typeof href !== "string" || !/^\/board\/plan\/[a-zA-Z0-9_-]+$/.test(href)) plan.replaceChildren()
    else if (plan.firstElementChild?.getAttribute("href") !== href) {
      const anchor = link("이슈 계획 ↗", href)
      anchor.onclick = () => {
        void board.renewPlan()
      }
      anchor.onauxclick = (event) => {
        if (event.button === 1) void board.renewPlan()
      }
      plan.replaceChildren(anchor)
    }
    if (!state.manual && dialog.open) dialog.close()
    if (!selected || state.failed) return
    if (state.manual && !dialog.open) {
      field.value = state.manual
      dialog.showModal()
      field.select()
    }

    for (const d of content.querySelectorAll("details")) if (d.dataset.fold) opened.set(d.dataset.fold, d.open)
    const focus = document.activeElement
    const focusKey = focus instanceof HTMLElement && content.contains(focus) ? focus.closest("details")?.dataset.fold : undefined
    const fragment = document.createDocumentFragment()
    function notice(part: Part) {
      const result = results[part]
      if (!result) return
      if (result.partial) {
        const note = el("p", labels[part] + " · " + result.partial)
        note.className = "note"
        fragment.append(note)
      }
      if (result.warning) {
        const when = result.at ? " · 마지막 확인 " + time(result.at) : ""
        const again = button("다시 시도", () => board.retry(part))
        again.dataset.retry = part
        const p = el("p", labels[part] + " · " + result.warning + when + " ", again)
        p.className = "why"
        fragment.append(p)
      } else if (result.loading && !result.data) fragment.append(el("p", labels[part] + " 읽는 중…"))
    }

    const alerts = el("section", el("strong", "지금 볼 것"))
    alerts.className = "panel"
    const notices = [...(results.approvals?.warning ? [] : (results.approvals?.data ?? [])), ...(results.live?.warning ? [] : (results.live?.data?.questions ?? []))]
    for (const row of notices) {
      const label = row.kind === "decision" ? "결정 필요" : row.kind === "blocker" ? "막힘" : "승인 대기"
      alerts.append(el("p", badge(label, row.kind === "decision" || row.kind === "blocker" ? "decide" : "doing"), " ", el("strong", row.title), row.body ? "\n" + row.body : ""))
    }
    if (alerts.children.length > 1) fragment.append(alerts)
    for (const part of ["live", "approvals", "plan", "board", "prs", "cloud"] as const) notice(part)
    const live = results.live?.data?.workers
    const prs = results.prs?.data
    const filtered = items?.filter((i) => matches(i, search.value, live))
    if (items && !filtered?.length) fragment.append(el("p", items.length ? "검색 결과가 없어요." : "작업이 없어요."))
    for (const definition of groups) {
      const [key, label, mark] = definition
      const rows = filtered && groupItems(filtered, definition)
      if (!rows?.length) continue
      const group = fold(key, mark + " " + label + " · " + rows.length, true)
      group.setAttribute("data-tone", key)
      group.className = "board-group"
      for (const item of rows) {
        const box = fold("item:" + item.id, item.title, true, activityCurrent && item.working ? "working" : undefined)
        box.className = "board-item"
        const { current: workers, history } = owners(item, live)
        const copy = button("확인 요청문 복사", () => board.copy(item.id))
        copy.setAttribute("aria-disabled", String(state.copying))
        const steps = el("ul")
        for (const step of item.steps) {
          const [mark, name] = step.state === "done" ? ["✓", "완료"] : step.state === "now" ? ["▶", "진행 중"] : ["○", "예정"]
          const symbol = el("span", mark)
          symbol.setAttribute("aria-label", name)
          symbol.setAttribute("data-tone", step.state === "now" ? "doing" : step.state === "done" ? "done" : "muted")
          const row = el("li", symbol, " ", step.text)
          if (activityCurrent) addActivity(row, step.activity)
          steps.append(row)
        }
        box.append(steps)
        for (const reason of item.wait) box.append(el("p", badge("대기", "wait"), " " + reason))
        const workerLine = (w: (typeof workers)[number], current = false) => {
          const activity = current && activityCurrent ? w.activity : undefined
          const status = activity ? "" : w.status === "working" ? "배정됨" : w.status === "done" ? "종료" : w.status === "lost" ? "끊김" : w.status
          const text = [w.role, status, w.pr && "#" + w.pr, w.at && time(w.at), w.endedAt && time(w.endedAt)].filter(Boolean).join(" · ")
          const row = el("p", el("strong", w.name), text ? " · " + text : "")
          row.className = "board-worker"
          row.setAttribute("data-tone", w.status === "lost" ? "decide" : current ? "doing" : "muted")
          addActivity(row, activity)
          return row
        }
        box.append(el("p", el("strong", workers.length ? "현재 담당" : "현재 담당 · 없음")))
        for (const worker of workers) box.append(workerLine(worker, true))
        if (history.length) {
          const past = fold("past:" + item.id, "담당 이력")
          for (const w of history) past.append(workerLine(w))
          box.append(past)
        }
        if (item.prs.length && prs) {
          box.append(el("strong", "연결된 PR"))
          for (const n of item.prs) {
            const pr = prs.find((p) => p.number === n)
            const activity = activityCurrent ? item.prActivity?.find((ref) => ref.number === n)?.activity : undefined
            box.append(pr ? pull(pr, activity) : el("p", "#" + n + " · 상태 확인 불가"))
          }
        }
        box.append(copy)
        group.append(box)
      }
      fragment.append(group)
    }
    if (prs) {
      const open = prs.filter((p) => ["open", "열림", "열린"].includes(p.state.toLowerCase()))
      const list = fold("prs", "열린 PR · " + open.length)
      list.append(...open.map((pr) => pull(pr)))
      fragment.append(list)
    }
    const clouds = results.cloud?.data
    if (clouds) {
      const list = fold("cloud", "클라우드 작업 · " + clouds.length)
      for (const row of clouds) list.append(el("p", [row.name, row.status, row.detail].filter(Boolean).join(" · ")))
      fragment.append(list)
    }
    for (const box of fragment.querySelectorAll("details")) if (box.dataset.fold) box.open = opened.get(box.dataset.fold) ?? box.open
    content.replaceChildren(fragment)
    if (focusKey) {
      const box = Array.from(content.querySelectorAll("details")).find((d) => d.dataset.fold === focusKey)
      const target =
        focus instanceof HTMLAnchorElement
          ? Array.from(box?.querySelectorAll("a") ?? []).find((a) => a.href === focus.href)
          : box?.querySelector<HTMLElement>(focus?.tagName === "BUTTON" ? "button" : "summary")
      ;(target ?? box?.querySelector("summary"))?.focus({ preventScroll: true })
    } else if (focus instanceof HTMLElement && focus.dataset.retry) {
      const again = Array.from(content.querySelectorAll("button")).find((b) => b.dataset.retry === focus.dataset.retry)
      ;(again ?? retry).focus({ preventScroll: true })
    }
  }

  let timer: number | undefined
  return {
    enter() {
      if (timer !== undefined) return
      timer = window.setInterval(() => {
        if (!document.hidden) void board.refresh()
      }, 30000)
      return board.enter()
    },
    leave() {
      window.clearInterval(timer)
      timer = undefined
      board.leave()
    },
    refresh: board.refresh,
  }
}
