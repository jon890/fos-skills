// 다른 세션, 이 Run 밖, 사람이 머지한 PR 의 기능 폴더와 끝낸 기능 단계 판정(docs/features/board/board-follow/design.md 「다른 세션 PR 연결」).
// 순수 함수다. git 과 gh 를 부르지 않고 부르는 쪽(board/board-follow.ts)이 읽어 준 파일 목록과 본문만 본다.
//
// 폴더: 최종 변경 파일이 기능 폴더 아래에 있거나, 커밋 가운데 하나가 그 기능의 계획 폴더(`<폴더>/tasks/<계획>/`)를 바꿨으면 그 폴더다.
//   둘 다 없는 PR 은 본문의 `기능: docs/features/<기능>/` 줄로 찾는다(스펙 DECISION26). 파일로 찾은 PR 도 본문 줄이 가리키는 폴더는
//   구현 근거로 더한다. 커밋을 합쳐 머지한 구현 PR 이 설계 문서를 맞추면 계획 폴더 흔적이 없어 본문 줄만 남기 때문이다.
//   폴더 후보는 보드의 기능 항목이 가리키는 폴더(known)다. 중첩 폴더도 항목의 `feature` 칸 그대로 비교한다.
// 단계: spec(spec.md 추가, 확인 줄 변경), technical-design(design.md, technical-design.md, spec.md 의 `## 기술 설계` 절),
//   implementation(커밋에서 만든 계획 폴더가 최종 변경에 없다, 최종 변경에 계획 파일 삭제가 있다, 본문 줄로만 찾았다).
//   구현 근거가 있으면 설계 문서나 스펙을 함께 고쳐도 implementation 하나다. 스펙과 설계를 함께 바꾼 PR 만 둘로 갈린다.
//   폴더를 옮기거나 문서 안의 경로만 고친 파일(pathOnly)은 근거가 아니다. 문서 폴더를 정리한 PR 이 그 기능의 스펙이나 설계 PR 로 붙지 않게 한다.
// 판정: 단계가 없으면 skip, 둘 이상이면 hold ambiguous, 첫 미완료 기능 단계와 이름이 다르면 hold stage-mismatch, 같으면 link 다.
import { blankCode } from "../../../../modules/kit/code-fence.ts"
import { ORDER, advanceLines, featureStageOfLine, type FeatureStage, type FollowFrom } from "./feature-stages.ts"
import type { BoardStep } from "./board.ts"

// pathOnly 는 옮기거나 경로만 고쳐 내용이 그대로인 파일이다(markPathOnly). 단계 근거로 세지 않는다
export type FileChange = { status: string; path: string; pathOnly?: true }
// spec.md 의 새 쪽 내용과 바뀐 줄 번호(1부터). 부르는 쪽이 `git diff -U0` 와 `git show` 로 만든다
// removedLines 는 이전 문서(oldText)에서 지우거나 바꾼 줄 번호다. 지우기만 한 변경은 새 쪽 줄이 없어 이것으로만 보인다
export type SpecChange = { added: boolean; changedLines: number[]; text: string; oldText?: string; removedLines?: number[] }
export type LinkInput = { finalFiles: FileChange[]; commitFiles: FileChange[]; body: string; specs?: Record<string, SpecChange> }
export type StageName = FeatureStage["name"]
export type LinkPlan = { done: number[]; add: string | null; status: "doing" | "done"; lastStage: boolean }
export type HoldReason = "ambiguous" | "stage-mismatch" | "many-items" | "refused"
export type LinkVerdict =
  | { kind: "link"; stage: StageName; plan: LinkPlan }
  // PR 줄이 있는 항목의 PR 나눔을 고친 설계 머지. 단계 줄은 그대로 두고 표만 다시 맞춘다
  | { kind: "redesign" }
  | { kind: "hold"; reason: HoldReason; stages: StageName[]; current: string | null }
  | { kind: "skip" }

const FEATURES = "docs/features/"
const PLAN_FILE = /^(docs\/features\/.+)\/tasks\/([^/]+)\//

export const normalizeFolder = (folder: string): string => folder.trim().replace(/\/+$/, "")
const under = (path: string, folder: string) => path.startsWith(`${folder}/`)

const planOf = (path: string, folder: string): string | null => {
  const match = PLAN_FILE.exec(path)
  return match && match[1] === folder ? match[2] : null
}

const STAGE_DOC = /^docs\/features\/.+\/(spec|design|technical-design)\.md$/

// 경로를 뺀 문서 내용. 마크다운 링크의 대상은 지우고, `/` 가 든 다른 낱말은 마지막 이름만 남긴다. 경로가 길어져 달라진 표의 칸 맞춤도 지운다.
// 이름까지 바뀐 낱말(`읽기/쓰기` 를 `읽기/지우기` 로)은 내용이 달라진 것으로 남는다
function withoutPaths(text: string): string {
  return text
    .replace(/\]\([^)\s]*/g, "](")
    .replace(/[^\s()[\]<>"'`|,]*\/[^\s()[\]<>"'`|,]*/g, (token) => token.replace(/\/+$/, "").split("/").at(-1) ?? "")
    .replaceAll("technical-design.md", "design.md")
    .replace(/-{3,}/g, "---")
    .replace(/[ \t]+/g, " ")
}

// 옮기기만 했거나 경로만 고친 파일에 pathOnly 를 붙인다. read 는 옛 쪽이나 새 쪽 파일의 내용이다.
// 볼 파일은 folders 아래의 스펙과 설계 문서, 계획 파일이다. 문서를 더한 줄(A)은 지운 줄(D) 가운데 내용이 같은 문서를 찾는다.
// 이름 바꿈을 git 에 맡기지 않는 것은 부르는 쪽이 이름 바꿈을 끄고 읽어 옛 폴더와 새 폴더를 모두 보기 때문이다
export function markPathOnly(files: FileChange[], folders: string[], read: (side: "old" | "new", path: string) => string): FileChange[] {
  const inFolder = (path: string) => folders.some((folder) => under(path, folder))
  const removed = files.filter((file) => file.status.startsWith("D")).map((file) => file.path)
  const planTail = (path: string) => (PLAN_FILE.test(path) ? path.slice(path.lastIndexOf("/tasks/")) : null)
  const addedPlans = new Set(files.flatMap((file) => (file.status.startsWith("A") ? (planTail(file.path) ?? []) : [])))
  const docKind = (path: string) => STAGE_DOC.exec(path)?.[1].replace("technical-", "") ?? null
  const folderName = (path: string) => path.split("/").at(-2)
  const same = (from: string, to: string) => withoutPaths(read("old", from)) === withoutPaths(read("new", to))
  // 계획 폴더의 이름만 바꾸면 `/tasks/` 뒤가 달라진다. 같은 기능 폴더에 이름과 내용이 같은 계획 파일을 더했으면 옮긴 것이다.
  // 폴더 이름과 같아야 하는 index.json 의 name 과, 글에 적힌 계획 폴더 경로는 이름을 빼고 비교한다
  const planText = (side: "old" | "new", path: string) => {
    const plan = PLAN_FILE.exec(path)?.[2] ?? ""
    return withoutPaths(read(side, path).replaceAll(`"name": "${plan}"`, "").replaceAll(`tasks/${plan}`, "tasks/"))
  }
  const renamedPlan = (from: string): boolean => {
    const folder = PLAN_FILE.exec(from)?.[1]
    const name = from.split("/").at(-1)
    return (
      folder !== undefined &&
      files.some(({ status, path }) => status.startsWith("A") && PLAN_FILE.exec(path)?.[1] === folder && path.split("/").at(-1) === name && planText("old", from) === planText("new", path))
    )
  }
  const pathOnly = ({ status, path }: FileChange): boolean => {
    if (!inFolder(path)) return false
    // 계획 폴더를 옮긴 것은 구현을 마치고 지운 것이 아니다. 내용이 달라져도 계획은 새 자리에 남아 있다
    if (status.startsWith("D")) return addedPlans.has(planTail(path) ?? "") || renamedPlan(path)
    const kind = docKind(path)
    if (kind === null) return false
    if (status.startsWith("M")) return same(path, path)
    if (!status.startsWith("A")) return false
    const candidates = removed.filter((from) => docKind(from) === kind)
    // 폴더를 옮겨도 폴더 이름은 그대로인 때가 많다. 같은 이름이 있으면 그것만 비교한다
    const sameName = candidates.filter((from) => folderName(from) === folderName(path))
    return (sameName.length > 0 ? sameName : candidates).some((from) => same(from, path))
  }
  return files.map((file) => (pathOnly(file) ? { ...file, pathOnly: true } : file))
}

// 본문의 `기능: docs/features/<기능>/` 줄이 가리키는 폴더(끝 슬래시 없이)
export function bodyFolders(body: string): string[] {
  return [...new Set([...String(body ?? "").matchAll(/^기능:\s*(docs\/features\/\S+?)\/?\s*$/gm)].map((match) => normalizeFolder(match[1])))]
}

// PR 이 닿은 기능 폴더. known 은 보드 기능 항목이 가리키는 폴더 목록이다. source 는 어느 근거로 찾았는지다
export function featureFolders(input: LinkInput, known: string[]): { folders: string[]; source: "files" | "body" | null } {
  const folders = [...new Set(known.map(normalizeFolder).filter(Boolean))]
  const fromFiles = input.finalFiles.some((file) => file.path.startsWith(FEATURES)) || input.commitFiles.some((file) => PLAN_FILE.test(file.path))
  const named = new Set(bodyFolders(input.body))
  const byBody = folders.filter((folder) => named.has(folder))
  if (fromFiles) {
    const touched = folders.filter((folder) => input.finalFiles.some((file) => under(file.path, folder)) || input.commitFiles.some((file) => planOf(file.path, folder) !== null))
    // 커밋을 합친 구현 PR 이 기능 폴더 문서도 고쳤으면 파일로 찾은 폴더에 본문 줄의 폴더를 더한다. 단계는 linkStages 가 본문 줄로 정한다
    const all = [...new Set([...touched, ...byBody])]
    return { folders: all, source: all.length ? "files" : null }
  }
  return { folders: byBody, source: byBody.length ? "body" : null }
}

// `## 기술 설계` 절의 줄 번호 범위(제목 줄 포함, 다음 `## ` 제목 앞까지). 코드 블록 안의 `# 주석` 은 제목이 아니다
function designSection(text: string): [number, number] | null {
  const lines = blankCode(text.split("\n"))
  const start = lines.findIndex((line) => /^##\s+기술 설계\s*$/.test(line))
  if (start < 0) return null
  const rest = lines.slice(start + 1).findIndex((line) => /^#{1,2}\s/.test(line))
  return [start + 1, rest < 0 ? lines.length : start + 1 + rest]
}

const confirmLines = (text: string): number[] => text.split("\n").flatMap((line, index) => (line.startsWith("확인:") ? [index + 1] : []))

// 폴더 하나에 대해 PR 이 끝낸 기능 단계 목록(겹치지 않게, 순서대로)
export function linkStages(input: LinkInput, folder: string, source: "files" | "body"): StageName[] {
  const found = new Set<StageName>()
  // 본문 줄은 구현 PR 만 쓰므로 파일로도 찾았더라도 implementation 근거다(스펙 DECISION42)
  if (source === "body" || bodyFolders(input.body).includes(folder)) return ["implementation"]
  const final = input.finalFiles.filter((file) => under(file.path, folder))
  // 옮기거나 경로만 고친 파일은 단계 근거에서 뺀다. 옮긴 계획도 최종 변경에 남은 계획(finalPlans)으로는 센다
  const changed = final.filter((file) => !file.pathOnly)
  const specPath = `${folder}/spec.md`
  const specFinal = changed.find((file) => file.path === specPath)
  const spec = final.some((file) => file.path === specPath && file.pathOnly) ? undefined : input.specs?.[specPath]
  if (specFinal?.status.startsWith("A") || spec?.added) found.add("spec")
  if (spec && !spec.added) {
    const lines = new Set(spec.changedLines)
    if (confirmLines(spec.text).some((line) => lines.has(line))) found.add("spec")
    const section = designSection(spec.text)
    // 지운 줄은 이전 문서의 절 위치로 본다. 새 문서와 비교하면 기술 설계 절 바로 뒤의 다른 절을 지운 것도 절 안으로 보인다
    const oldSection = spec.oldText !== undefined ? designSection(spec.oldText) : null
    const removed = Boolean(oldSection) && (spec.removedLines ?? []).some((line) => line >= oldSection![0] && line <= oldSection![1])
    if (removed || (section && spec.changedLines.some((line) => line >= section[0] && line <= section[1]))) found.add("technical-design")
  }
  if (changed.some((file) => !file.status.startsWith("D") && [`${folder}/design.md`, `${folder}/technical-design.md`].includes(file.path))) found.add("technical-design")
  const finalPlans = new Set(final.flatMap((file) => planOf(file.path, folder) ?? []))
  const createdThenRemoved = input.commitFiles.some(
    (file) =>
      file.status.startsWith("A") &&
      (() => {
        const plan = planOf(file.path, folder)
        return plan !== null && !finalPlans.has(plan)
      })(),
  )
  // 구현 근거가 있으면 함께 고친 설계 문서와 스펙은 구현 뒤 문서 맞추기로 보고 implementation 하나로 정한다(스펙 DECISION42)
  if (createdThenRemoved || changed.some((file) => file.status.startsWith("D") && planOf(file.path, folder) !== null)) return ["implementation"]
  return (["spec", "technical-design", "implementation"] as StageName[]).filter((stage) => found.has(stage))
}

// 첫 미완료 기능 단계 줄. 기능 단계 줄이 아닌 열린 줄은 건너뛴다.
// 남은 구현 때문에 열어 둔 verify, docs-consolidate 줄이 다음 차수 줄보다 앞에 있으면 열린 구현 줄이 먼저다
export function firstOpenFeatureStep(steps: BoardStep[]): { step: BoardStep; stage: FeatureStage } | null {
  const open = steps.flatMap((step) => {
    const stage = step.done ? undefined : featureStageOfLine(step.text)
    return stage ? [{ step, stage }] : []
  })
  const first = open[0]
  if (!first) return null
  if (ORDER.indexOf(first.stage.name) <= ORDER.indexOf("implementation")) return first
  return open.find((one) => one.stage.name === "implementation") ?? first
}

export const stageLabel = (stage: FeatureStage | null | undefined): string | null => (stage ? (stage.name === "implementation" ? `implementation ${stage.part}/${stage.total}` : stage.name) : null)

// hasRows 는 항목에 PR 줄이 있는가다. 그런 항목은 설계 단계 줄이 끝난 뒤에도 설계 문서만 고친 머지를 재설계로 받는다
export function linkVerdict(stages: StageName[], steps: BoardStep[], hasRows: boolean, from: FollowFrom): LinkVerdict {
  if (!stages.length) return { kind: "skip" }
  const first = firstOpenFeatureStep(steps)
  const current = stageLabel(first?.stage)
  if (stages.length > 1) return { kind: "hold", reason: "ambiguous", stages, current }
  if (hasRows && stages[0] === "technical-design" && first?.stage.name !== "technical-design") return { kind: "redesign" }
  if (!first || first.stage.name !== stages[0]) return { kind: "hold", reason: "stage-mismatch", stages, current }
  return { kind: "link", stage: stages[0], plan: advanceLines(steps, [first.step], [first.stage], from) }
}

export const holdText: Record<HoldReason, string> = {
  ambiguous: "바꾼 파일로 정한 단계가 둘 이상이다",
  "stage-mismatch": "바꾼 파일로 정한 단계가 첫 미완료 기능 단계와 다르다",
  "many-items": "같은 기능 폴더를 가리키는 항목이 둘 이상이다",
  refused: "보드 명령이 연결을 거절했다",
}
