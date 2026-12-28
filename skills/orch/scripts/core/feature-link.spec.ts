// 다른 세션 PR 의 기능 폴더와 단계 판정(core/feature-link.ts). 파일 목록과 본문만 넣는 표 테스트다
import assert from "node:assert/strict"
import { test } from "node:test"
import { bodyFolders, featureFolders, linkStages, linkVerdict, markPathOnly, type FileChange, type LinkInput } from "./feature-link.ts"
import { featureLinkOp, opArgs, redesignOp } from "../lib/board/board-ops.ts"

const F = "docs/features/demo"
const input = (part: Partial<LinkInput>): LinkInput => ({ finalFiles: [], commitFiles: [], body: "", ...part })
const steps = (...lines: [string, boolean][]) => lines.map(([text, done], i) => ({ number: i + 1, done, text: `${i + 1}. ${text}` }))
const SPEC_TEXT = ["# 데모", "", "확인: 2026-12-05", "", "## 목표", "", "설명", "", "## 기술 설계", "", "모듈 A", "", "## 결정", ""].join("\n")

function judge(part: Partial<LinkInput>) {
  const one = input(part)
  const { folders, source } = featureFolders(one, [F, "docs/features/other/"])
  return { folders, source, stages: source ? linkStages(one, folders[0], source) : [] }
}

test("바꾼 파일로 기능 단계를 정한다", () => {
  const cases: [string, Partial<LinkInput>, string[], string | null][] = [
    ["스펙 PR", { finalFiles: [{ status: "A", path: `${F}/spec.md` }] }, ["spec"], "files"],
    ["확인 줄만 바꾼 스펙", { finalFiles: [{ status: "M", path: `${F}/spec.md` }], specs: { [`${F}/spec.md`]: { added: false, changedLines: [3], text: SPEC_TEXT } } }, ["spec"], "files"],
    ["설계 PR", { finalFiles: [{ status: "A", path: `${F}/design.md` }] }, ["technical-design"], "files"],
    [
      "기술 설계 절에서 지우기만 한 스펙",
      { finalFiles: [{ status: "M", path: `${F}/spec.md` }], specs: { [`${F}/spec.md`]: { added: false, changedLines: [], text: SPEC_TEXT, oldText: SPEC_TEXT, removedLines: [11] } } },
      ["technical-design"],
      "files",
    ],
    [
      "기술 설계 바로 뒤의 결정 절을 지운 스펙",
      {
        finalFiles: [{ status: "M", path: `${F}/spec.md` }],
        specs: { [`${F}/spec.md`]: { added: false, changedLines: [], text: SPEC_TEXT.split("\n## 결정")[0], oldText: SPEC_TEXT, removedLines: [13, 14] } },
      },
      [],
      "files",
    ],
    [
      "목표 절에서 지우기만 한 스펙",
      { finalFiles: [{ status: "M", path: `${F}/spec.md` }], specs: { [`${F}/spec.md`]: { added: false, changedLines: [], text: SPEC_TEXT, oldText: SPEC_TEXT, removedLines: [7] } } },
      [],
      "files",
    ],
    ["옛 technical-design.md", { finalFiles: [{ status: "M", path: `${F}/technical-design.md` }] }, ["technical-design"], "files"],
    [
      "기술 설계 절만 바꾼 스펙",
      { finalFiles: [{ status: "M", path: `${F}/spec.md` }], specs: { [`${F}/spec.md`]: { added: false, changedLines: [11], text: SPEC_TEXT } } },
      ["technical-design"],
      "files",
    ],
    [
      "계획을 만들었다 지운 구현 PR",
      {
        finalFiles: [{ status: "M", path: "skills/x.ts" }],
        commitFiles: [
          { status: "A", path: `${F}/tasks/link/index.json` },
          { status: "D", path: `${F}/tasks/link/index.json` },
          { status: "M", path: "skills/x.ts" },
        ],
      },
      ["implementation"],
      "files",
    ],
    [
      "최종 변경에 계획 삭제",
      {
        finalFiles: [
          { status: "D", path: `${F}/tasks/link/phase-01.md` },
          { status: "M", path: "skills/x.ts" },
        ],
      },
      ["implementation"],
      "files",
    ],
    ["커밋을 합친 구현 PR, 본문 줄 있음", { finalFiles: [{ status: "M", path: "skills/x.ts" }], body: `요약\n\n기능: ${F}/\n` }, ["implementation"], "body"],
    ["커밋을 합친 구현 PR, 본문 줄 없음", { finalFiles: [{ status: "M", path: "skills/x.ts" }], body: "요약" }, [], null],
    [
      "설계 문서도 맞춘 구현 PR(#1277 꼴)",
      {
        finalFiles: [
          { status: "M", path: `${F}/design.md` },
          { status: "M", path: `${F}/spec.md` },
          { status: "M", path: "skills/x.ts" },
        ],
        commitFiles: [
          { status: "A", path: `${F}/tasks/link/index.json` },
          { status: "D", path: `${F}/tasks/link/index.json` },
        ],
        specs: { [`${F}/spec.md`]: { added: false, changedLines: [3, 11], text: SPEC_TEXT } },
      },
      ["implementation"],
      "files",
    ],
    [
      "스펙과 설계를 함께 바꾼 PR",
      {
        finalFiles: [
          { status: "A", path: `${F}/spec.md` },
          { status: "A", path: `${F}/design.md` },
        ],
      },
      ["spec", "technical-design"],
      "files",
    ],
    ["계획만 더한 PR", { finalFiles: [{ status: "A", path: `${F}/tasks/link/index.json` }], commitFiles: [{ status: "A", path: `${F}/tasks/link/index.json` }] }, [], "files"],
    [
      "검증 기록과 README 만 바꾼 PR",
      {
        finalFiles: [
          { status: "A", path: `${F}/verification.md` },
          { status: "M", path: `${F}/README.md` },
        ],
      },
      [],
      "files",
    ],
    ["보드에 없는 기능 폴더", { finalFiles: [{ status: "A", path: "docs/features/gone/design.md" }] }, [], null],
  ]
  for (const [name, part, stages, source] of cases) {
    const got = judge(part)
    assert.deepEqual(got.stages, stages, name)
    assert.equal(got.source, source, name)
  }
})

test("본문 줄은 파일 근거가 없을 때만 보고 끝 슬래시를 맞춘다", () => {
  assert.deepEqual(bodyFolders(`기능: ${F}/\n기능: docs/features/other\n 기능: docs/features/indented/`), [F, "docs/features/other"])
  const both = input({ finalFiles: [{ status: "A", path: "docs/features/other/design.md" }], body: `기능: ${F}/` })
  assert.deepEqual(featureFolders(both, [F, "docs/features/other"]), { folders: ["docs/features/other", F], source: "files" })
  // 커밋을 합친 구현 PR 이 설계 문서도 맞췄으면 본문 줄로 implementation 이다
  const squashed = input({
    finalFiles: [
      { status: "M", path: `${F}/design.md` },
      { status: "M", path: "skills/x.ts" },
    ],
    body: `기능: ${F}/`,
  })
  assert.deepEqual(linkStages(squashed, F, featureFolders(squashed, [F]).source!), ["implementation"])
})

const from = { pr: "77", auto: true }

test("첫 미완료 기능 단계와 같을 때만 연결 계획을 낸다", () => {
  const td = steps(["기능 spec", true], ["[ask] 기능 technical-design", false], ["수동 확인", false])
  assert.deepEqual(linkVerdict(["technical-design"], td, false, from), {
    kind: "link",
    stage: "technical-design",
    plan: { done: [2], add: "[auto] 기능 implementation 1/1 (앞 사건: #77 merge)", status: "doing", lastStage: false },
  })
  assert.deepEqual(linkVerdict(["implementation"], td, false, from), { kind: "hold", reason: "stage-mismatch", stages: ["implementation"], current: "technical-design" })
  assert.deepEqual(linkVerdict(["spec", "technical-design"], td, false, from), { kind: "hold", reason: "ambiguous", stages: ["spec", "technical-design"], current: "technical-design" })
  assert.deepEqual(linkVerdict([], td, false, from), { kind: "skip" })
  const impl = steps(["기능 technical-design", true], ["[ask] 기능 implementation 1/2", false])
  assert.equal((linkVerdict(["implementation"], impl, false, from) as { plan: { add: string } }).plan.add, "[auto] 기능 implementation 2/2 (앞 사건: #77 merge)")
  const last = steps(["[ask] 기능 implementation 2/2", false])
  assert.equal((linkVerdict(["implementation"], last, false, from) as { plan: { add: string } }).plan.add, "[auto] 기능 verify (앞 사건: #77 merge)")
  const done = steps(["기능 spec", true])
  assert.equal(linkVerdict(["spec"], done, false, from).kind, "hold")
})

test("연결 쓰기는 feature-advance 한 번에 되돌리기 표시를 붙인다", () => {
  assert.deepEqual(opArgs(featureLinkOp("a", "12", { done: [2], add: "[ask] 기능 verify", status: "doing", lastStage: false })), [
    "feature-advance",
    "a",
    "--pr",
    "12",
    "--done",
    "2",
    "--status",
    "doing",
    "--add",
    "[ask] 기능 verify",
    "--auto",
    "link:12",
  ])
  assert.deepEqual(opArgs(featureLinkOp("a", "12", { done: [5], add: null, status: "done", lastStage: true })).slice(6), ["--status", "done", "--final", "--auto", "link:12"])
})

test("PR 줄이 있는 항목은 설계 단계가 끝난 뒤의 설계 머지를 재설계로 판정하고, 구현 머지는 배정 없이 붙이지 않는다", () => {
  const done = steps(["기능 spec", true], ["기능 technical-design", true])
  assert.deepEqual(linkVerdict(["technical-design"], done, true, from), { kind: "redesign" })
  // PR 줄이 없는 항목은 예전처럼 보류다
  assert.deepEqual(linkVerdict(["technical-design"], done, false, from), { kind: "hold", reason: "stage-mismatch", stages: ["technical-design"], current: null })
  // 열린 설계 단계가 있으면 그 단계를 끝내는 연결이다
  assert.equal(linkVerdict(["technical-design"], steps(["기능 technical-design", false]), true, from).kind, "link")
  assert.deepEqual(linkVerdict(["implementation"], done, true, from), { kind: "hold", reason: "stage-mismatch", stages: ["implementation"], current: null })
})

test("설계 머지에 PR 나눔 표가 있으면 다음 단계 줄 대신 표를 같은 명령에 넣고, 재설계는 표만 다시 맞춘다", () => {
  const table = { rows: [{ number: 1, name: "저장", requirements: ["REQ1"], predecessors: [] }], commit: "c1" }
  const plan = { done: [2], add: "[ask] 기능 implementation 1/1", status: "doing" as const, lastStage: false }
  assert.deepEqual(opArgs(featureLinkOp("a", "11", plan, table)), [
    "feature-advance",
    "a",
    "--pr",
    "11",
    "--done",
    "2",
    "--status",
    "doing",
    "--pr-rows",
    JSON.stringify(table.rows),
    "--design",
    "c1",
    "--auto",
    "link:11",
  ])
  assert.deepEqual(opArgs(redesignOp("a", "13", table)), ["pr-rows-apply", "a", "--pr-rows", JSON.stringify(table.rows), "--design", "c1", "--pr", "13", "--auto", "link:13"])
})

// 옛 쪽과 새 쪽 파일 내용으로 finalFiles 를 만들어 단계를 정한다
function movedStages(before: Record<string, string>, after: Record<string, string>, folder = F, commitFiles: FileChange[] = []) {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])]
  const files = paths.flatMap((path): FileChange[] => {
    if (before[path] === after[path]) return []
    return [{ status: !(path in before) ? "A" : !(path in after) ? "D" : "M", path }]
  })
  const finalFiles = markPathOnly(files, [folder], (side, path) => (side === "old" ? before : after)[path])
  const specs = Object.fromEntries(
    finalFiles.flatMap((file) => (file.path.endsWith("/spec.md") && file.status !== "D" ? [[file.path, { added: file.status === "A", changedLines: [3, 11], text: after[file.path] }]] : [])),
  )
  return linkStages(input({ finalFiles, commitFiles, specs }), folder, "files")
}

test("폴더를 옮기거나 경로만 고친 문서는 기능 단계의 근거가 아니다", () => {
  const old = "docs/features/old/demo"
  const doc = "# 설계\n\n[스펙](../../x/spec.md)과 `docs/features/x/design.md:12`\n\n| 파일 | 설명 |\n| ------ | --- |\n| `docs/features/x/a.ts` | 읽기/쓰기 |\n"
  const relinked = "# 설계\n\n[스펙](../../../board/x/spec.md)과 `docs/features/board/x/design.md:12`\n\n| 파일 | 설명 |\n| ------------ | --- |\n| `docs/features/board/x/a.ts` | 읽기/쓰기 |\n"
  assert.deepEqual(movedStages({ [`${old}/design.md`]: doc }, { [`${F}/design.md`]: doc }), [], "이름만 바뀐 설계")
  assert.deepEqual(movedStages({ [`${old}/technical-design.md`]: doc }, { [`${F}/design.md`]: relinked }), [], "옮기며 경로를 고친 설계")
  assert.deepEqual(movedStages({ "docs/features/other-name/design.md": doc }, { [`${F}/design.md`]: relinked }), [], "폴더 이름까지 바뀐 설계")
  assert.deepEqual(movedStages({ [`${old}/spec.md`]: SPEC_TEXT }, { [`${F}/spec.md`]: SPEC_TEXT }), [], "이름만 바뀐 스펙")
  assert.deepEqual(movedStages({ [`${F}/design.md`]: doc }, { [`${F}/design.md`]: relinked }), [], "제자리에서 경로만 고친 설계")
})

test("옮기며 내용도 바꾼 문서와 새 문서는 지금처럼 기능 단계의 근거다", () => {
  const old = "docs/features/old/demo"
  const doc = "# 설계\n\n`docs/features/x/a.ts` 가 읽기/쓰기를 맡는다\n"
  for (const changed of [`${doc}\n한 줄 더한다\n`, doc.replace("a.ts", "b.ts"), doc.replace("읽기/쓰기", "읽기/지우기")]) {
    assert.deepEqual(movedStages({ [`${old}/design.md`]: doc }, { [`${F}/design.md`]: changed }), ["technical-design"], changed)
    assert.deepEqual(movedStages({ [`${F}/design.md`]: doc }, { [`${F}/design.md`]: changed }), ["technical-design"], changed)
  }
  assert.deepEqual(movedStages({}, { [`${F}/design.md`]: doc }), ["technical-design"])
  assert.deepEqual(movedStages({ [`${old}/spec.md`]: "# 다른 스펙\n" }, { [`${F}/spec.md`]: SPEC_TEXT }), ["spec"])
})

test("계획 폴더를 옮긴 것은 구현 근거가 아니고, 옮기지 않고 지운 것은 구현 근거다", () => {
  const plan = (folder: string) => ({ [`${folder}/tasks/link/index.json`]: "{}\n" })
  const next = "docs/features/board/demo"
  assert.deepEqual(movedStages(plan(F), plan(next)), [], "옛 폴더를 가리키는 항목")
  assert.deepEqual(movedStages(plan(F), plan(next), next, [{ status: "A", path: `${next}/tasks/link/index.json` }]), [], "새 폴더를 가리키는 항목")
  assert.deepEqual(movedStages(plan(F), {}), ["implementation"])
})

test("계획 폴더의 이름만 바꾼 것은 구현 근거가 아니다", () => {
  const plan = (name: string, body = `# 1단계\n\n${F}/tasks/${name}/ 를 읽는다\n`) => ({
    [`${F}/tasks/${name}/index.json`]: `{\n  "name": "${name}",\n  "total_phases": 1\n}\n`,
    [`${F}/tasks/${name}/phase-01.md`]: body,
  })
  assert.deepEqual(movedStages(plan("001-link"), plan("link")), [])
  // 한 계획을 끝내 지우고 내용이 다른 새 계획을 만든 PR 은 구현 PR 이다
  assert.deepEqual(movedStages({ [`${F}/tasks/link/phase-01.md`]: "# 1단계\n" }, { [`${F}/tasks/next/phase-01.md`]: "# 다른 일\n" }), ["implementation"])
})

test("기술 설계 절 안의 코드 블록 주석을 제목으로 보고 절을 일찍 끝내지 않는다", () => {
  const text = ["# 데모", "", "## 기술 설계", "", "```sh", "# 설정을 읽는다", "orch init", "```", "", "모듈 A", "", "## 결정", ""].join("\n")
  const spec = (line: number) => ({ finalFiles: [{ status: "M", path: `${F}/spec.md` }], specs: { [`${F}/spec.md`]: { added: false, changedLines: [line], text } } })
  assert.deepEqual(judge(spec(10)).stages, ["technical-design"])
  assert.deepEqual(judge(spec(12)).stages, [])
})

test("남은 구현 때문에 열린 verify 줄이 다음 차수 줄보다 앞에 있으면 구현 PR 을 그 차수 줄에 연결한다", () => {
  const held = steps(["기능 implementation 1/2", true], ["기능 verify", false], ["[auto] 기능 implementation 2/2 (앞 사건: #70 merge)", false])
  const verdict = linkVerdict(["implementation"], held, false, from)
  assert.equal(verdict.kind, "link")
  assert.deepEqual((verdict as { plan: { done: number[]; add: string | null } }).plan.done, [held[2].number])
  assert.equal((verdict as { plan: { add: string | null } }).plan.add, null, "열린 verify 줄이 있는데 verify 줄을 또 더했다")
})
