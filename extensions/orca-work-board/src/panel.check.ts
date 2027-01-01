import { defineCheck } from "orca/testing"
import type { Query } from "../../../modules/work-board/panel.ts"

export default defineCheck({
  history: {
    results: {
      "plugin.request": ({ input }: { input: Query }) => {
        const data =
          input.part === "list"
            ? [
                { key: "b", label: "닫힌 저장소", version: "v", main: false, readable: true, approvalScope: null },
                { key: "a", preferred: true, label: "검사 저장소", version: "v", main: true, readable: true, approvalScope: "home" },
              ]
            : input.part === "results"
              ? { history: [], sources: {} }
              : {
                  sources: {},
                  attention: [
                    {
                      label: "승인 필요",
                      title: "공지 검토",
                      tone: "warning",
                      approval: { id: "post", version: 1, post: true, preview: { canApprove: true, kind: "revision", before: "첫 글", after: "고친 글" } },
                    },
                  ],
                  history: [],
                  cards: [
                    { id: "a", status: "doing", title: "작업", summary: "1. 확인", progress: "1/2", parts: [] },
                    { id: "b", status: "wait", title: "계정 연결", summary: "답 기다림", progress: "1/2", parts: [] },
                  ],
                }
        return { output: { ok: true, version: "v", text: JSON.stringify(data), next: null } }
      },
    },
  },
  denied: { results: { "plugin.request": { output: { ok: false, kind: "denied" } } } },
})
