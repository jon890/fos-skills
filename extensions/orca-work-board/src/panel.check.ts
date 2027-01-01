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
                { key: "a", label: "검사 저장소", version: "v", main: true, readable: true, approvalScope: "home" },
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
                  history: [
                    { label: "진행 중", title: "작업 · 작업 중", detail: "1. 확인", tone: "warning" },
                    { label: "대기", title: "계정 연결", detail: "답 기다림", tone: "accent" },
                  ],
                }
        return { output: { ok: true, version: "v", text: JSON.stringify(data), next: null } }
      },
    },
  },
  denied: { results: { "plugin.request": { output: { ok: false, kind: "denied" } } } },
})
