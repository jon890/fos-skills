import { assert, mockHost, mount, test } from "orca/testing"
import * as panel from "./panel"
import type { Query } from "../../../modules/work-board/panel.ts"

test("목록에서 고른 저장소의 처리 결과를 먼저 읽고 지금 볼 것 뒤에 내역을 펼친다", async () => {
  const parts: string[] = []
  const host = mockHost({
    requests: {
      "board.read": (q: Query) => {
        parts.push(q.part)
        const rows =
          q.part === "list"
            ? ["가", "나"].map((key) => ({ key, label: key, main: true, version: "v", readable: true, approvalScope: null }))
            : q.part === "results"
              ? { history: [], sources: {} }
              : {
                  sources: {},
                  attention: [{ label: "승인 필요", tone: "warning", title: "공지 검토" }],
                  history: [{ label: "진행 중", tone: "warning", title: q.repo.key + " 작업 중", detail: "단계 · 답 기다림" }],
                }
        return { ok: true as const, text: JSON.stringify(rows), version: "a", next: null }
      },
    },
  })
  const view = await mount(panel, { host })
  assert.deepEqual(parts, ["list"])
  await view.select({ label: "저장소" }, "가")
  assert.deepEqual(parts.slice(-3), ["list", "results", "board"])
  const body = JSON.stringify(view.tree())
  assert.ok(body.indexOf("공지 검토") >= 0 && body.indexOf("공지 검토") < body.indexOf("가 작업 중"))
  assert.ok(body.includes("단계 · 답 기다림"))
  await view.select({ label: "저장소" }, "나")
  assert.ok(!JSON.stringify(view.tree()).includes("가 작업 중"))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test("도중에 바뀐 조각을 버리고 연결 복구 때 이력부터 다시 읽는다", async () => {
  let count = 0
  let connected = true
  const parts: string[] = []
  const host = mockHost({
    requests: {
      "board.read": (query: Query) => {
        parts.push(query.part)
        if (!connected) throw new Error("끊김")
        const full = { sources: { 승인: count >= 3 ? "기록 형식 오류" : null }, attention: [], history: [{ label: "완료", tone: "success", title: "새 작업 내역" }] }
        if (query.part === "board") {
          count++
          if (count === 1) return { ok: true as const, version: "old", text: "폐기", next: "1" }
          if (count === 2) return { ok: false as const, kind: "changed" as const }
        }
        return {
          ok: true as const,
          version: "v",
          next: null,
          text: JSON.stringify(
            query.part === "list" ? [{ key: "one", label: "하나", version: "v", main: true, readable: true, approvalScope: null }] : query.part === "results" ? { history: [], sources: {} } : full,
          ),
        }
      },
    },
  })
  const view = await mount(panel, { host })
  assert.equal(count, 3)
  assert.ok(view.find({ text: "새 작업 내역" }))
  await view.press({ text: "새로고침" })
  const warning = JSON.stringify(view.tree())
  assert.ok(warning.includes("승인 · 기록 형식 오류 마지막 성공") && !warning.includes("기록 없음"))
  connected = false
  await view.press({ text: "새로고침" })
  assert.ok(!view.find({ text: "새 작업 내역" }))
  connected = true
  await view.post("board.changed", null)
  assert.deepEqual(parts.slice(-3), ["list", "results", "board"])
  assert.ok(view.find({ text: "새 작업 내역" }))
  await view.unmount()
})
