// 밤사이 보고서를 그린다. 아침 처리(night-log.ts 의 morning)가 기록만으로 먼저 만들고, `orch night brief` 가 코디네이터가 고른 핵심을 넣어 같은 경로에 다시 그린다.
// 설계: docs/features/orch/orch-folder-roles/design.md 「아침 처리와 진행 표시」, DECISION7.
//
// 화면의 차례: 결론, 숫자 카드, 물은 것, 앞으로 일어날 일, 달라진 것, 머지한 PR 의 주제, 대신 정한 것, 전체 기록(접어 둔다). 핵심에 없는 절은 그리지 않는다.
// 모양은 report 스킬의 assets/template.html 이 소유한다. 여기서는 그 머리와 스크립트를 그대로 가져온다.
//
// 보고서 옆 파일(경로에서 확장자를 뺀 것이 base 다)
//   <base>.html   보고서. 구조 검사(check-report.ts)를 통과한 것만 이 이름으로 옮긴다
//   <base>.md     HTML 을 만들지 못했을 때의 요약
//   <base>.json   다시 그릴 자료. 형식은 lib/records/night-brief.schema.ts 가 정의한다
//
// 머지한 PR 은 lib/cloud/merged.ts 의 판정으로 센다. 기준 브랜치의 first-parent 커밋 제목과, 번호가 제목에 남지 않는 rebase 머지를 위해 머지 큐가 남긴 표시를 함께 본다.
// 기준 브랜치를 새로 받지 못했거나 읽지 못했으면 세지 않고 이유를 남긴다. 옛 기록으로 세면 적은 수가 맞는 수처럼 보인다.

import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { mergedSince, type History } from "../lib/cloud/merged.ts"
import { emptyBrief, parseReportData, type MergedPrs, type NightBrief, type ReportData } from "../lib/records/night-brief.schema.ts"
import { itemLine, recordRange, SECTION_ORDER, SECTIONS, type NightRecord } from "../lib/records/night-log.ts"

const REPORT_DIR = new URL("../../../report/", import.meta.url)
export const TITLE = "밤사이 기록 요약"
const UNKNOWN = "확인하지 못함"
const MERGED_TITLE = "머지한 PR"
const DECIDED_TITLE = "대신 정한 것"

export function writeAtomic(file: string, body: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileAtomic(file, body)
}

// 머지한 PR -------------------------------------------------------------------

// 이력을 읽기 시작하는 때. git 이 생긴 해보다 앞의 커밋은 없다.
// 0 을 주면 안 된다. git 은 1억 초보다 작은 `--since=@<초>` 를 시각으로 읽지 않아 커밋을 하나도 내지 않는다(git 2.43 실측)
const HISTORY_START = Date.UTC(2005, 0, 1)

export type MergeHistory = History | { problem: string }

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

// 기준 브랜치를 새로 받아 머지 이력을 읽는다. 네트워크를 쓰므로 진행 표시 잠금 밖에서 부른다.
// 처음부터 읽는다. 오래전에 머지한 PR 의 마무리를 그날 밤에 했으면 큐 표시만 범위 안에 있어, 그 PR 의 커밋을 봐야 가려낼 수 있다
export function readMergeHistory(repo: string): MergeHistory {
  try {
    return mergedSince(repo, HISTORY_START, { fetch: true })
  } catch (error) {
    return { problem: oneLine((error as Error).message) }
  }
}

// 기록마다의 시간 범위에 머지한 PR
export function mergedPrs(history: MergeHistory, records: readonly NightRecord[]): MergedPrs {
  if ("problem" in history) return history
  if (history.errors.length || history.unnumbered === null) return { problem: oneLine(history.errors.join(", ")) || "기준 브랜치의 이력을 읽지 못했다" }
  const ranges = records.map(recordRange)
  const within = (at: number) => ranges.some(({ from, to }) => at >= from && at < to)
  const commits = history.merged.filter((one) => !one.marked)
  const committed = new Set(commits.map(({ number }) => number))
  // 커밋은 범위 안에 있으면 센다. 다른 저장소의 이력을 가져온 저장소에는 번호가 같은 옛 커밋이 있어, 가장 이른 커밋만 보면 새 PR 이 빠진다.
  // 큐 표시는 그 번호의 커밋이 어디에도 없을 때만 센다. 커밋이 있으면 머지한 때는 그 커밋의 시각이다
  const at = new Map<number, number>()
  for (const one of [...commits, ...history.merged.filter((mark) => mark.marked && !committed.has(mark.number))])
    if (within(one.at)) at.set(one.number, Math.min(one.at, at.get(one.number) ?? Infinity))
  const prs = [...at].sort((a, b) => a[1] - b[1] || a[0] - b[0]).map(([number]) => number)
  const unnumbered = history.unnumbered.filter(within).length
  // rebase 머지는 제목에 번호가 남지 않는다. 번호 없는 커밋만 있으면 0건이라고 할 수 없다
  if (!prs.length && unnumbered) return { problem: `제목에 PR 번호가 없는 커밋만 ${unnumbered}건 있다` }
  return { prs, unnumbered }
}

// 글 ---------------------------------------------------------------------------

const prList = (prs: readonly number[]) => prs.map((pr) => `#${pr}`).join(", ")

function mergedLines(merged: MergedPrs): string[] {
  if ("problem" in merged) return [`${UNKNOWN} (${merged.problem})`]
  return [
    merged.prs.length ? `${merged.prs.length}건: ${prList(merged.prs)}` : "없음",
    ...(merged.unnumbered ? [`제목에 PR 번호가 없는 커밋 ${merged.unnumbered}건은 PR 인지 알 수 없어 세지 않았다`] : []),
  ]
}

// 요약 본문의 「머지한 PR」 절. brief 의 topics 에 쓸 번호다
export function mergedBody(merged: MergedPrs): string {
  return [`## ${MERGED_TITLE}`, "", ...mergedLines(merged).map((line) => `- ${line}`)].join("\n")
}

// 표준 출력과 .md 에 쓰는 요약 본문
export function summaryBody({ records, merged }: ReportData): string {
  const out = [`# ${TITLE}`, ""]
  for (const record of records) {
    out.push(`## ${record.date}`, "")
    for (const section of SECTION_ORDER) {
      out.push(`### ${SECTIONS[section]}`, "")
      if (!record[section].length) out.push("- 없음")
      for (const item of record[section]) out.push(`- ${itemLine(item)}`)
      out.push("")
    }
  }
  out.push(mergedBody(merged), "")
  return out.join("\n")
}

// HTML -------------------------------------------------------------------------

function escapeText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

const section = (id: string, title: string, body: string[]) => `<section id="${id}">\n  <h2>${title}</h2>\n${body.join("\n")}\n</section>`

function tilesHtml({ records, merged }: ReportData, brief: NightBrief): string {
  const count = (name: "ask" | "decided") => records.reduce((sum, record) => sum + record[name].length, 0)
  // 세지 못한 커밋이 있으면 카드에서 바로 알린다. 접힌 기록에만 적으면 적은 수를 모두로 읽는다
  const mergedTile: NightBrief["tiles"][number] =
    "problem" in merged
      ? { value: UNKNOWN, label: MERGED_TITLE, tone: "warn" }
      : { value: String(merged.prs.length), label: `${MERGED_TITLE}${merged.unnumbered ? `. 번호 없는 커밋 ${merged.unnumbered}건은 세지 않음` : ""}`, tone: merged.unnumbered ? "plain" : "ok" }
  // 핵심이 물은 것의 상태를 알려 주면 정할 것이 남았을 때만 주의 색이다
  const waiting = brief.asks.length ? brief.asks.some(({ state }) => state === "decide") : count("ask") > 0
  const tiles: NightBrief["tiles"] = [
    mergedTile,
    { value: String(count("ask")), label: SECTIONS.ask, tone: waiting ? "warn" : "plain" },
    { value: String(count("decided")), label: DECIDED_TITLE, tone: "plain" },
    ...brief.tiles,
  ]
  return `<div class="tiles">\n${tiles.map(({ value, label, tone }) => `  <div class="tile${tone === "plain" ? "" : ` ${tone}`}"><b>${escapeText(value)}</b><span>${escapeText(label)}</span></div>`).join("\n")}\n</div>`
}

const STATE_CHIPS = { decide: ["p", "정해 주세요"], done: ["y", "끝남"], none: ["x", "할 일 없음"] } as const

function table(label: string, heads: string[], rows: string[]): string {
  return `  <div class="tw" tabindex="0" role="region" aria-label="${label}">
  <table>
    <thead><tr>${heads.map((head) => `<th>${head}</th>`).join("")}</tr></thead>
    <tbody>
${rows.map((row) => `      <tr>${row}</tr>`).join("\n")}
    </tbody>
  </table>
  </div>`
}

// 막대의 가장 긴 길이(px). 칸(170px)에서 건수 글자의 자리를 뺀 값이다
const BAR_MAX_PX = 104

function topicsHtml(topics: NightBrief["topics"], merged: MergedPrs): string[] {
  const grouped = new Set(topics.flatMap(({ prs }) => prs))
  const rest = "prs" in merged ? merged.prs.filter((pr) => !grouped.has(pr)) : []
  const rows = [...topics, ...(rest.length ? [{ name: "그 밖", prs: rest, what: prList(rest) }] : [])]
  const most = Math.max(...rows.map(({ prs }) => prs.length))
  return [
    '  <div class="bars">',
    ...rows.map(
      ({ name, prs, what }) =>
        `    <div class="row"><div class="name">${escapeText(name)}</div><div class="track"><span class="fill" style="width:${Math.max(4, Math.round((BAR_MAX_PX * prs.length) / most))}px"></span>${prs.length}건</div><div class="what">${escapeText(what)}</div></div>`,
    ),
    "  </div>",
  ]
}

function briefSections(brief: NightBrief, merged: MergedPrs): string[] {
  const out: string[] = []
  if (brief.asks.length) {
    const rows = brief.asks.map(({ state, text, result }) => {
      const [tone, label] = STATE_CHIPS[state]
      return `<th><span class="chip ${tone}">${label}</span></th><td>${escapeText(text)}</td><td>${escapeText(result)}</td>`
    })
    out.push(section("asks", "물은 것", [table("물은 것의 상태", ["상태", "내용", "결과나 권장안"], rows)]))
  }
  if (brief.next.length) {
    const rows = brief.next.map(({ when, what }) => `<th>${escapeText(when)}</th><td>${escapeText(what)}</td>`)
    out.push(section("next", "앞으로 일어날 일", [table("앞으로 일어날 일", ["시각", "내용"], rows)]))
  }
  if (brief.changes.length) {
    const blocks = brief.changes.map(
      ({ title, before, after }) =>
        `  <div class="ba"><h3>${escapeText(title)}</h3><div class="old"><small>전에는</small>${escapeText(before)}</div><div class="new"><small>이제는</small>${escapeText(after)}</div></div>`,
    )
    out.push(section("changes", "달라진 것", blocks))
  }
  if (brief.topics.length) out.push(section("topics", MERGED_TITLE, topicsHtml(brief.topics, merged)))
  if (brief.decided.length) {
    const items = brief.decided.map(({ what, why }) => `    <li><b>${escapeText(what)}</b><br>${escapeText(why)}</li>`)
    out.push(section("decided", DECIDED_TITLE, ['  <ul class="plain">', ...items, "  </ul>"]))
  }
  return out
}

function detailSection({ records, merged }: ReportData): string {
  const list = (lines: string[]) => `<ul>\n${lines.map((line) => `<li>${escapeText(line)}</li>`).join("\n")}\n</ul>`
  const details = records.map((record) => {
    const parts = SECTION_ORDER.map((name) => `<h4>${SECTIONS[name]}</h4>\n${record[name].length ? list(record[name].map(itemLine)) : "<p>없음</p>"}`)
    return `<details><summary>${record.date}</summary><div class="body">\n${parts.join("\n")}\n</div></details>`
  })
  return section("detail", "전체 기록", [
    '  <div class="bar"><button type="button" data-toggle="open">모두 펼치기</button><button type="button" data-toggle="close">모두 접기</button></div>',
    ...details,
    `<details><summary>${MERGED_TITLE} 번호</summary><div class="body">\n${list(mergedLines(merged))}\n</div></details>`,
  ])
}

export function renderReport(data: ReportData, brief: NightBrief = emptyBrief()): string {
  const template = readFileSync(new URL("assets/template.html", REPORT_DIR), "utf8")
  const head = template.match(/^[\s\S]*?<\/head>/)?.[0]
  const script = template.replace(/<!--[\s\S]*?-->/g, "").match(/<script>[\s\S]*?<\/script>/)?.[0]
  if (!head?.includes("<title>") || !script) throw new Error("보고서 틀의 머리나 스크립트를 찾지 못했다")
  return `${head.replace(/<title>[^<]*<\/title>/, `<title>${TITLE}</title>`)}
<body>
<main>
<header class="top">
  <p class="meta">기록 날짜 ${data.records.map(({ date }) => date).join(", ")}</p>
  <h1>${TITLE}</h1>${brief.lead ? `\n  <p class="lead">${escapeText(brief.lead)}</p>` : ""}
</header>
${[tilesHtml(data, brief), ...briefSections(brief, data.merged), detailSection(data)].join("\n")}
<footer>원본은 밤사이 기록이다.</footer>
</main>
${script}
</body>
</html>
`
}

// 파일 -------------------------------------------------------------------------

// 보고서 구조 검사기(report 스킬의 check-report.ts)를 부르는 자리. 기본은 자식 프로세스로 돌린다. 테스트는 withReportCheck 로 바꿔 넣는다
export type ReportCheck = (checker: string, draft: string) => { status: number | null; stdout: string; error?: Error }
const reportChecks = new AsyncLocalStorage<ReportCheck>()

export function withReportCheck<T>(check: ReportCheck, action: () => T): T {
  return reportChecks.run(check, action)
}

const spawnReportCheck: ReportCheck = (checker, draft) =>
  spawnSync(process.execPath, [checker, draft], {
    encoding: "utf8",
    timeout: 5000,
  })

// 옆의 임시 폴더에 쓰고 검사를 통과한 것만 옮긴다. 던지면 있던 보고서는 그대로다
export function writeReport(file: string, data: ReportData, brief?: NightBrief): void {
  const body = renderReport(data, brief)
  mkdirSync(dirname(file), { recursive: true })
  const temp = mkdtempSync(join(dirname(file), ".report-"))
  try {
    const draft = join(temp, basename(file))
    writeFileSync(draft, body)
    const checker = fileURLToPath(new URL("scripts/check-report.ts", REPORT_DIR))
    const result = (reportChecks.getStore() ?? spawnReportCheck)(checker, draft)
    if (result.error) throw result.error
    if (result.status !== 0) {
      const finding = result.stdout.trim().split("\n")[0]?.replace(`${draft}:`, "").trim()
      throw new Error(finding || "보고서 구조 검사기를 실행하지 못했다")
    }
    renameSync(draft, file)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

export function writeReportData(base: string, data: ReportData): void {
  writeAtomic(`${base}.json`, `${JSON.stringify(data, null, 2)}\n`)
}

// 다시 그릴 자료. 없거나 형식이 다르면 null 이다
export function readReportData(base: string): ReportData | null {
  try {
    return parseReportData(JSON.parse(readFileSync(`${base}.json`, "utf8")))
  } catch {
    return null
  }
}

// 아침 처리의 보고서. 이미 있는 보고서는 다시 쓰지 않는다. HTML 을 만들지 못하면 이유를 적은 .md 를 낸다
export function summaryReport(base: string, data: ReportData): string {
  writeReportData(base, data)
  const html = `${base}.html`
  try {
    if (!existsSync(html)) writeReport(html, data)
    readFileSync(html)
    return html
  } catch (error) {
    const reason = `HTML 보고서를 만들지 못했다 (${oneLine((error as Error).message)}).`
    const path = `${base}.md`
    if (!existsSync(path))
      writeAtomic(
        path,
        summaryBody(data).replace("\n\n", () => `\n\n${reason}\n\n`),
      )
    return path
  }
}
