import { test } from "node:test"
import assert from "node:assert/strict"
import { nextCron, updateSchedules, visibleSchedules, scheduleDays, scheduleParts, scheduleDetail, scheduleSoon, sortSchedules, cronText, leftText, promptParts, whenText } from "../hooks/schedules.js"

let moduleIndex = 0

async function freshWatchSchedule() {
  const module = await import("../hooks/register.js?test=" + ++moduleIndex)
  return module.watchSchedule
}

const at = new Date(2026, 10, 20, 10, 0).getTime()
// Claude Code 2.1.329 plugin-authoring/types/claude-code.d.ts:
// ToolEnvelope(17695)와 CronCreate 인자(21879)는 한 객체에 펼쳐지고,
// ToolCallResult(17335)의 성공 값은 result 안에 든다.
const create = { tool: "CronCreate", tool_use_id: "test-create", cron: "*/5 * * * *", prompt: "CI 결과를 확인한다\n자세한 안내", recurring: true }
const remove = { tool: "CronDelete", tool_use_id: "test-delete", id: "job-1" }
const answer = { result: { id: "job-1", humanSchedule: "5분마다", recurring: true, nextFireAt: at + 300000 } }

test("성공한 만들기와 지우기 결과만 예약 목록에 반영한다", () => {
  const rows = updateSchedules([], create, answer, at)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].next, at + 300000)
  assert.deepEqual(scheduleParts(rows[0], at), { time: "10:05", title: "CI 결과를 확인한다", detail: "", left: "5분 뒤", repeat: "5분마다" })
  assert.deepEqual(updateSchedules(rows, remove, { result: { id: "job-1" } }, at), [])
  assert.equal(updateSchedules(rows, remove, { isError: true, result: { id: "job-1" } }, at), rows)
})

test("실패와 모양이 다른 호출은 목록을 바꾸지 않는다", () => {
  assert.deepEqual(updateSchedules([], create, { deny: "refused" }, at), [])
  assert.deepEqual(updateSchedules([], create, { isError: true, result: { id: "job-1" } }, at), [])
  assert.deepEqual(updateSchedules([], { ...create, cron: { value: "* * * * *" } }, answer, at), [])
  assert.deepEqual(updateSchedules([], create, { result: { id: 3 } }, at), [])
  assert.deepEqual(updateSchedules([], remove, { result: { id: "other" } }, at), [])
})

test("한 번만 도는 예약과 마지막 실행이 지난 반복 예약은 사라진다", () => {
  const once = updateSchedules([], { ...create, recurring: false }, { result: { ...answer.result, recurring: false } }, at)
  assert.equal(visibleSchedules(once, at + 299999).length, 1)
  assert.deepEqual(visibleSchedules(once, at + 300000), [])
  const repeat = updateSchedules([], create, answer, at)
  assert.equal(visibleSchedules(repeat, at + 300000).length, 1)
  assert.deepEqual(visibleSchedules(repeat, at + 7 * 86400000), [])
  const shifted = updateSchedules([], create, { result: { ...answer.result, nextFireAt: at + 300000 + 30000 } }, at)
  assert.equal(visibleSchedules(shifted, at + 300000 + 30000)[0].next, at + 600000 + 30000)
})

test("cron 식은 로컬 시간의 범위·간격·요일을 읽는다", () => {
  assert.equal(nextCron("*/5 * * * *", at), at + 300000)
  assert.equal(nextCron("broken", at), null)
  assert.equal(nextCron("0 0 1 1 *", at), new Date(2027, 0, 1).getTime())
  assert.equal(nextCron("0 0 29 2 *", new Date(2027, 0, 1).getTime()), new Date(2028, 1, 29).getTime())
  assert.equal(nextCron("0 0 */2 * 1", at), new Date(2026, 10, 23).getTime())
  assert.equal(nextCron("0 9 */2 * 1", new Date(2026, 10, 24, 10).getTime()), new Date(2026, 11, 7, 9).getTime())
  assert.equal(nextCron("0 0 23 * */2", at), new Date(2027, 0, 23).getTime())
  assert.equal(nextCron("0 9 23 * */2", at), new Date(2027, 0, 23, 9).getTime())
  const friday = new Date(2026, 10, 20, 10, 0).getDay()
  assert.equal(nextCron(`0 11 * * ${friday}`, at), new Date(2026, 10, 20, 11, 0).getTime())
})

test("도구 훅은 원래 결과를 돌려주고 세션 상태만 갱신한다", async () => {
  const watchSchedule = await freshWatchSchedule()
  let stored = []
  let conflicts = 1
  const $ = {
    state: {
      get: async () => ({ value: stored, version: 1 }),
      set: async (ref, rows, options) => {
        assert.equal(ref.plugin, "fos-skills")
        assert.equal(ref.key, "board-schedules")
        assert.equal(options.ifVersion, 1)
        if (conflicts-- > 0) return { isSet: false }
        stored = rows
        return { isSet: true }
      },
    },
    clock: { now: async () => at },
    ui: { invalidate: () => {} },
  }
  const result = await watchSchedule($, create, async () => answer)
  assert.equal(result, answer)
  assert.equal(stored[0].id, "job-1")
  await watchSchedule($, remove, async () => ({ result: { id: "job-1" } }))
  assert.deepEqual(stored, [])
  assert.equal(await watchSchedule({ ...$, state: undefined }, create, async () => answer), answer)
})

test("세션 상태 갱신이 계속 충돌하면 화면의 예약 목록은 유지한다", async () => {
  const watchFresh = await freshWatchSchedule()
  let attempts = 0
  let invalidations = 0
  const $ = {
    state: {
      get: async () => ({ value: [], version: attempts }),
      set: async () => {
        attempts++
        return { isSet: false }
      },
    },
    clock: { now: async () => at },
    ui: {
      invalidate: () => {
        invalidations++
      },
    },
  }
  assert.equal(await watchFresh($, create, async () => answer), answer)
  assert.equal(attempts, 3)
  assert.equal(invalidations, 1)
  await watchFresh({ ...$, state: undefined }, remove, async () => ({ result: { id: "job-1" } }))
  assert.equal(invalidations, 2)
})

test("다음 도구 이벤트에서 실행이 끝난 예약을 세션 상태에서 지운다", async () => {
  const watchSchedule = await freshWatchSchedule()
  const oneShot = updateSchedules([], { ...create, recurring: false }, { result: { ...answer.result, recurring: false } }, at)
  let stored = oneShot
  let writes = 0
  const $ = {
    state: {
      get: async () => ({ value: stored, version: 1 }),
      set: async (_ref, rows) => {
        stored = rows
        writes++
        return { isSet: true }
      },
    },
    clock: { now: async () => at + 300000 },
    ui: { invalidate: () => {} },
  }
  await watchSchedule($, { ...remove, id: "other" }, async () => ({ result: { id: "other" } }))
  assert.deepEqual(stored, [])
  assert.equal(writes, 1)
})

const row = (over = {}) => ({
  id: "job",
  cron: "47 7,19 * * *",
  prompt: "[회차 뒤 점검, 한국어로만 보고] 방금 끝난 회차를 본다\n둘째 줄",
  schedule: "47 7,19 * * *",
  recurring: true,
  next: at + 3600000,
  offset: 0,
  expires: at + 7 * 86400000,
  ...over,
})

test("예약 줄은 시각, 무슨 일인지 알리는 제목, 남은 시간, 주기, 덧붙인 한 문장을 낸다", () => {
  assert.deepEqual(scheduleParts(row(), at), { time: "11:00", title: "회차 뒤 점검, 한국어로만 보고", detail: "방금 끝난 회차를 본다", left: "1시간 뒤", repeat: "매일 07:47, 19:47" })
  // 하루 한 번이면 시각이 앞에 있어 매일만 쓰고, 한 번만 돌면 주기가 없다. 읽는 말이 없는 식은 그대로 보이지 않는다
  assert.equal(scheduleParts(row({ cron: "3 9 * * *" }), at).repeat, "매일")
  assert.equal(scheduleParts(row({ recurring: false }), at).repeat, "")
  assert.equal(scheduleParts(row({ cron: "0 9 * * 1", schedule: "0 9 * * 1" }), at).repeat, "반복")
})

test("시각뿐인 머리말은 제목으로 쓰지 않고 그 뒤에서 일의 이름을 찾는다", () => {
  const titles = {
    "[알람 28일 19:04] 사용량 비교: 네 계정의 사용량을 본다. 빠르면 알린다.": ["사용량 비교", "네 계정의 사용량을 본다"],
    "[예약 12/28 09:00] 배포 확인": ["배포 확인", ""],
    "[내일 오전 9시] 배포 확인": ["배포 확인", ""],
    "[알람 28일 19:04]\n배포 확인: 화면을 본다": ["배포 확인", "화면을 본다"],
    "(예약) PR #12(폴더 이동)의 검증을 맡긴다. 먼저 새 커밋을 본다.": ["PR #12(폴더 이동)의 검증을 맡긴다", "먼저 새 커밋을 본다"],
    "[아침 정리] 밤사이 머지된 PR 을 알린다.": ["아침 정리", "밤사이 머지된 PR 을 알린다"],
    "첫 줄\n[둘째 줄 제목]": ["첫 줄", ""],
    "[알람 12/28(월) 19:04] 사용량 비교: 값": ["사용량 비교", "값"],
    "[매일 07:47, 19:47] 사용량 비교: 값": ["사용량 비교", "값"],
    "[30분마다] PR 확인: 값": ["PR 확인", "값"],
    "[2시간 뒤] PR 확인": ["PR 확인", ""],
    "[2026. 12. 28. 오후 7시] PR 확인": ["PR 확인", ""],
    "[매주 월, 수 09:00] PR 확인": ["PR 확인", ""],
    "[오후 3시에] PR 확인": ["PR 확인", ""],
    "[1시간 간격] PR 확인": ["PR 확인", ""],
    "[12/28 19:04 1회] 확인": ["확인", ""],
    "[월수금 9시부터 18시까지] PR 확인": ["PR 확인", ""],
    "[매주 월요일과 수요일 9시] PR 확인": ["PR 확인", ""],
    "[9시와 18시] PR 확인": ["PR 확인", ""],
    "[9, 18시] PR 확인": ["PR 확인", ""],
    "[09:00 1회만] PR 확인": ["PR 확인", ""],
    "[30분에 한번] PR 확인": ["PR 확인", ""],
    "[격주 월요일] PR 확인": ["PR 확인", ""],
    "[매일 2번씩] PR 확인": ["PR 확인", ""],
    "[예약 12/28(월)] PR 확인": ["PR 확인", ""],
    // 요일 글자나 숫자로만 된 이름은 시각이 함께 있을 때만 시각으로 본다
    "[수금 알림] PR 확인": ["수금 알림", "PR 확인"],
    "[매월 수금] PR 확인": ["매월 수금", "PR 확인"],
    "[1시간 뒤 수금] PR 확인": ["1시간 뒤 수금", "PR 확인"],
    "[점심 예약] 식당을 잡는다": ["점심 예약", "식당을 잡는다"],
    "[PR 12, 15일까지] 확인": ["PR 12, 15일까지", "확인"],
    "[예약 714] PR 확인": ["예약 714", "PR 확인"],
    "[에러 09:00] PR 확인": ["에러 09:00", "PR 확인"],
    "[배포 뒤] PR 확인": ["배포 뒤", "PR 확인"],
    "1. 사용량을 비교한다. 2. 보고한다": ["사용량을 비교한다", "보고한다"],
    // 시각 말고 적은 것이 없으면 그 시각이라도 보인다
    "[알람 28일 19:04]": ["알람 28일 19:04", ""],
  }
  for (const head of [
    "매월 1, 15일",
    "12월 28, 29일",
    "매시간 15, 45분",
    "15, 45분마다",
    "1~5일",
    "주 1회",
    "월 1회",
    "격일 9시",
    "매년 1월 1일",
    "다음 주 월요일",
    "한 시간 뒤",
    "두 시간마다",
    "30초마다",
    "9시에서 18시",
    "매일 09:00/18:00",
    "매주 월수금에",
    "오늘 점심 12시",
  ])
    assert.equal(promptParts("[" + head + "] PR 확인").title, "PR 확인", head)
  for (const [prompt, [title, detail]] of Object.entries(titles)) assert.deepEqual(promptParts(prompt), { title, detail }, prompt)
  const long = promptParts("긴 첫 줄".repeat(40)).title
  assert.equal(long.length, 80)
  assert.ok(long.endsWith("…"))
})

test("남은 시간은 열 시간 안이면 분까지, 하루를 넘으면 날로 쓴다", () => {
  const minute = 60_000
  assert.deepEqual(
    [0, 59, 60, 130, 10 * 60 + 5, 47 * 60].map((m) => leftText(m * minute)),
    ["1분 뒤", "59분 뒤", "1시간 뒤", "2시간 10분 뒤", "10시간 뒤", "1일 뒤"],
  )
})

test("예약은 다음 실행 날짜마다 묶고, 오늘과 내일은 날짜 앞에 말로 적는다", () => {
  const on = (id: string, date: number, hour: number) => row({ id, next: new Date(2026, 10, date, hour, 0).getTime() })
  const days = scheduleDays([on("a", 20, 11), on("b", 20, 19), on("c", 21, 9), on("d", 23, 9)], at)
  assert.deepEqual(
    days.map((day: { name: string; rows: { id: string }[] }) => [day.name, day.rows.map(({ id }) => id).join()]),
    [
      ["오늘 11/20 (금)", "a,b"],
      ["내일 11/21 (토)", "c"],
      ["11/23 (월)", "d"],
    ],
  )
})

test("다음 실행은 오늘, 내일, 그 뒤는 날짜로 쓴다", () => {
  assert.equal(whenText(new Date(2026, 10, 20, 19, 4).getTime(), at), "오늘 19:04")
  assert.equal(whenText(new Date(2026, 10, 21, 7, 47).getTime(), at), "내일 07:47")
  assert.equal(whenText(new Date(2026, 10, 22, 0, 0).getTime(), at), "11/22 00:00")
})

test("cron 식은 매일 시각과 한 번만 읽는 말로 바꾸고 그 밖은 도구의 말이나 원래 식이다", () => {
  assert.equal(cronText(row()), "매일 07:47, 19:47")
  assert.equal(cronText(row({ cron: "0,30 9 * * *" })), "매일 09:00, 09:30")
  assert.equal(cronText(row({ recurring: false, next: new Date(2026, 10, 27, 19, 4).getTime() })), "한 번, 11/27 19:04")
  assert.equal(cronText(row({ cron: "*/5 * * * *", schedule: "5분마다" })), "5분마다")
  assert.equal(cronText(row({ cron: "0 9 * * 1", schedule: "0 9 * * 1" })), "0 9 * * 1")
  assert.equal(cronText(row({ cron: "0 9-18 * * *", schedule: "0 9-18 * * *" })), "0 9-18 * * *")
})

test("다음 실행 순서로 세우고 한 시간 안에 도는 줄만 가깝다고 본다", () => {
  const rows = [row({ id: "late", next: at + 7200000 }), row({ id: "soon", next: at + 600000 }), row({ id: "edge", next: at + 3600000 })]
  assert.deepEqual(
    sortSchedules(rows).map((r) => r.id),
    ["soon", "edge", "late"],
  )
  assert.deepEqual(
    rows.map((r) => r.id),
    ["late", "soon", "edge"],
  )
  assert.deepEqual(
    rows.map((r) => scheduleSoon(r, at)),
    [false, true, true],
  )
})

test("펼친 자리에는 원래 식, 만료, 세션 한정 안내, 프롬프트 전문이 있다", () => {
  const detail = scheduleDetail(row())
  assert.equal(detail[0], "cron 47 7,19 * * * · 만료 11/27 10:00")
  assert.match(detail[1], /세션이 끝나면 사라져요/)
  assert.equal(detail[2], row().prompt)
  assert.equal(scheduleDetail(row({ expires: null }))[0], "cron 47 7,19 * * *")
})

test("반복 예약의 만료는 도구가 준 수명을 따르고, 0 이면 만료가 없다", () => {
  const expires = (maxAgeMs?: number) => updateSchedules([], create, { result: { ...answer.result, maxAgeMs } }, at)[0].expires
  assert.equal(expires(3600000), at + 3600000)
  assert.equal(expires(0), null)
  assert.equal(expires(), at + 7 * 24 * 3600000)
})

test("프롬프트가 빈 대괄호로 시작하면 첫 줄을 제목으로 쓴다", () => {
  assert.equal(promptParts("[ ] 배포 확인").title, "[ ] 배포 확인")
  assert.equal(promptParts("[야간 점검] 본문").title, "야간 점검")
})

test("반복 예약은 수명이 지난 뒤 마지막으로 한 번 돌 때까지 보이고, 그 실행이 지나면 사라진다", () => {
  // 매일 09:00 을 11월 1일 10:00 에 만들면 수명은 8일 10:00 까지이고 9일 09:00 이 마지막 실행이다
  const made = new Date(2026, 10, 1, 10, 0).getTime()
  const day = (date: number, hour: number) => new Date(2026, 10, date, hour, 0).getTime()
  for (const offset of [0, 120000]) {
    const daily = updateSchedules([], { ...create, cron: "0 9 * * *" }, { result: { ...answer.result, nextFireAt: day(2, 9) + offset } }, made)
    const last = day(9, 9) + offset
    assert.equal(visibleSchedules(daily, day(8, 9) + offset)[0]?.next, last)
    assert.equal(visibleSchedules(daily, day(8, 11))[0]?.next, last)
    assert.deepEqual(visibleSchedules(daily, last), [])
    // 도구 이벤트에서 다음 실행을 옮겨 적은 뒤에도 같다
    assert.deepEqual(visibleSchedules(visibleSchedules(daily, day(8, 11)), last), [])
  }
  // 첫 실행이 수명 뒤면 그 한 번이 마지막이다
  const first = day(25, 9)
  const monthly = updateSchedules([], { ...create, cron: "0 9 25 * *" }, { result: { ...answer.result, nextFireAt: first } }, day(2, 10))
  assert.equal(visibleSchedules(monthly, day(2, 10))[0]?.next, first)
  assert.equal(visibleSchedules(monthly, day(20, 10))[0]?.next, first)
  assert.deepEqual(visibleSchedules(monthly, first), [])
})
