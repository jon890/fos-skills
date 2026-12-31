// 승인 대기의 add <id> --kind --title --run [--preview ... [--body ... 여러 번]] [--link https://… 여러 번], list [--full], cancel <id> [--reason], check <id> [--version] [--peek].
// check --peek 는 같은 판정과 APPROVAL-OK/REJECT 를 내고 승인을 사용하지 않는다.
// 보드를 함께 쓰는 다른 저장소의 지식 카드는 check 가 쓰지 않고 거절하며, 다시 부를 저장소를 알린다. 이 저장소의 카드인데 id 가 지금 꼴과 다르면 새 id 로 다시 올리는 명령을 알린다.
// --version 은 add, check, decline-check 만 받는다. 다른 동작에 주면 2 로 끝난다.
// add --version <버전> 은 가장 최신 카드가 그 버전이고 거절, 취소, 고쳐 달라는 답이 없을 때만 올린다. 승인 파일 잠금 안에서 본다. 아니면 APPROVAL-STALE <id> <이유> 와 3 이다.
// 짧은 출력: APPROVAL-ADD <id> <kind> <version> [replaced|kept], APPROVAL(링크가 있으면 줄 끝에 공백으로 이어 적는다), APPROVAL-CANCEL, APPROVAL-OK, APPROVAL-REJECT.
// command 종류의 --command 가 한글 문장이면 사람 단계(--kind step)로 안내하고 사용법 오류로 끝낸다(core/approvals.ts 의 commandStepRefusal).
// 같은 id 의 열린 대기와 종류가 다르면 --replace-kind, 같은 종류에서 제목이나 미리보기 내용이 다르면 --replace 가 필요하다. 옵션이 없으면 종료 코드 1 이다.
// 제목과 미리보기 내용이 같으면 새 버전으로 바꾼다. --keep-open 은 열린 대기를 그대로 두며 두 교체 옵션과 함께 쓰지 않는다.
// 승인 파일이 깨졌으면 옮기고 새로 시작한다. --keep-broken 이면 파일을 그대로 두고 1 로 끝난다.
// post 종류는 content-preview 생성기가 head 에 넣는 표지(CONTENT_PREVIEW_MARK)가 없는 미리보기를 종료 코드 1 로 거절하고 같은 설치본의 생성기 절대 경로로 만드는 명령을 stderr 한 줄로 안내한다(lib/board/preview-generators.ts).
// add 는 옛 <orch>/handoff/ 안의 미리보기를 옮긴 곳을 알리며 2 로 거절한다(lib/cleanup/legacy-handoff.ts).
// 패널 비교용 사본은 승인 잠금 안에서 버전별로 따로 보관한다.
// add 는 .orch/previews 밖의 미리보기를 본문과 함께 복사해 복사본을 기록하고 stderr 에 알린다(lib/board/approvals.ts 의 keepPreview).
// 옆의 *.md 가운데 미리보기와 관계를 알 수 없는 것은 복사하지 않고, 개수와 복사시키는 방법(--body)을 stderr 한 줄로 알린다.
// --body 는 미리보기와 같은 폴더의 .md 를 본문으로 고른다. 1MB 이하의 보통 파일이 아니거나 --preview 가 없으면 2 로 거절한다.
// 카드는 finish.board 가 가리키는 루트(<루트>/.orch/board.json 꼴)의 store/board/approvals.json(옛 배치면 state/approvals.json)에 저장한다. 보드창이 그 파일을 읽는다(lib/board/board-file.ts 의 approvalRoot).
// add --then-run "<명령 앞부분>" 은 승인 뒤 실행할 명령을 대상까지 적는다. 글자 그대로 넘어가는 낱말만 받아 나눠 저장하고, 승인 뒤 할 일(then)에도 적어 사용자가 창에서 본다.
//   설정 approval.commands 에 맞는 명령은 Bash 훅(hooks/block-unapproved.ts)이 이 칸과 맞는 승인이 있을 때만 한 번 실행하게 한다. 사용자가 직접 치는 command 종류에는 주지 않는다.
// 종료 코드: 0 반영·통과, 1 거절·조회/저장 실패, 2 사용법 오류, 3 add --version 의 조건이 맞지 않아 올리지 않음. 승인·고쳐 달라를 쓰는 명령은 없다.
import { archivePreview } from "../lib/board-queries/preview/archive.ts"
import { guardWrite, MAIN_GUARD_OPTIONS, runRecoveryHint } from "../lib/coordinator/main-guard.ts"
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { callCapturedAsync } from "../lib/coordinator/captured-call.ts"
import type { RunResult } from "../lib/proc.ts"
import { createHash } from "node:crypto"
import { basename, dirname, join, resolve, sep } from "node:path"
import { WORK_FOLDER_NAMES } from "../lib/work-folder.ts"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { BODY_SKIPPED, isMarkdown, PREVIEW_RAW, renderApprovalPreview } from "../lib/board/approval-preview.ts"
import { legacyHandoffRefusal } from "../lib/cleanup/legacy-handoff.ts"
import { parseArgs } from "node:util"
import { isSecretArgument, literalWords, splitAssignments } from "../core/approval-command.ts"
import { layers } from "../core/shell-args.ts"
import { applyAdd, applyCancel, applyUsed, checkVerdict, formatLine, latest, stateReason, validateAdd } from "../core/approvals.ts"
import type { AddInput, AddResult, CheckFacts, CheckReason } from "../core/approvals.ts"
import type { Approval, ApprovalKind, Preview } from "../core/approvals.schema.ts"
import { bundleKeyFromCard } from "../core/knowledge-bundle-key.ts"
import { bundleCardId, ownCardKey } from "../lib/records/knowledge-card.ts"
import { sha256 } from "../core/knowledge-public.ts"
import { hasSendCandidates } from "../lib/records/knowledge-read.ts"
import { readKnowledgeState } from "../lib/records/knowledge-due.ts"
import { saveCardPreview, underLock, writeState } from "../lib/records/knowledge-state.ts"
import { expandArgs } from "../lib/args.ts"
import { realPath } from "../lib/fs.ts"
import { mainCheckout } from "../lib/git.ts"
import { shQuote } from "../lib/py.ts"
import {
  BODY_COPY_MAX_BYTES,
  checkSelfWorkerRetrying,
  commandText,
  intactSha,
  keepPreview,
  latestRefusal,
  previewSha,
  readApprovals,
  readSignal,
  signalWorkers,
  updateApprovals,
} from "../lib/board/approvals.ts"
import type { KeptPreview } from "../lib/board/approvals.ts"
import { checkDecline, DeclineUsageError } from "../lib/board/approval-decline.ts"
import { fullAsked } from "../lib/output.ts"
import { postPreviewHint } from "../lib/board/preview-generators.ts"
import { APPROVAL_REJECT_NEXT, boardHelp, boardUsage } from "../lib/help/board.ts"
import { isSpecPath, specThen } from "../lib/spec/spec-card.ts"
import { withNext } from "../lib/help/next.ts"
const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  run: { type: "string" },
  title: { type: "string" },
  kind: { type: "string" },
  preview: { type: "string" },
  body: { type: "string", multiple: true },
  item: { type: "string" },
  step: { type: "string" },
  then: { type: "string" },
  "then-run": { type: "string" },
  target: { type: "string" },
  change: { type: "string" },
  rollback: { type: "string" },
  command: { type: "string" },
  link: { type: "string", multiple: true },
  reason: { type: "string" },
  version: { type: "string" },
  peek: { type: "boolean" },
  "message-id": { type: "string" },
  finish: { type: "boolean" },
  "step-text": { type: "string" },
  "item-fingerprint": { type: "string" },
  "close-item": { type: "boolean" },
  "keep-open": { type: "boolean" },
  "keep-broken": { type: "boolean" },
  replace: { type: "boolean" },
  "replace-kind": { type: "boolean" },
  full: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const
// content-preview 의 github-preview, dooray-preview 템플릿이 head 에 넣는 표지다. 본문은 head 밖에 들어가므로 head 안에서만 찾는다
const CONTENT_PREVIEW_MARK = '<meta name="generator" content="content-preview">'

function madeByContentPreview(path: string): boolean {
  const html = readFileSync(path, "utf8")
  const end = html.indexOf("</head>")
  return end >= 0 && html.slice(0, end).includes(CONTENT_PREVIEW_MARK)
}

// 게시할 본문이 빠졌으면 알아볼 수 있게 이름을 몇 개 함께 적는다. 미리보기를 옮기게 하지 않는다. 스펙 카드의 기본 할 일은 미리보기 경로로 정해진다
const NOTICE_NAMES = 3

function unrelatedNotice(files: string[], keepOpen: boolean): string {
  const more = files.length > NOTICE_NAMES ? ` 외 ${files.length - NOTICE_NAMES}개` : ""
  const names = files
    .slice(0, NOTICE_NAMES)
    .map((file) => basename(file))
    .join(", ")
  return `미리보기와 관계를 알 수 없어 옆 문서 ${files.length}개를 복사하지 않았다(${names}${more}). 게시할 본문이 있으면 같은 명령에 ${keepOpen ? "--keep-open 대신 --replace 와 " : ""}--body <파일> 을 더해 다시 올린다`
}

// 폴더는 실경로로 견준다. macOS 의 /tmp 처럼 링크를 거친 경로도 같은 폴더다. 본문 자체의 링크는 복사하지 않으므로 받지 않는다
function isSiblingBody(body: string, preview: string): boolean {
  if (!body.endsWith(".md") || basename(body) === basename(preview)) return false
  try {
    const stat = lstatSync(body)
    return stat.isFile() && stat.size <= BODY_COPY_MAX_BYTES && realPath(dirname(body)) === realPath(dirname(preview))
  } catch {
    // 없는 파일, 경로 대신 준 긴 글, 파일 아래의 경로
    return false
  }
}

// Markdown 원문 옆에 HTML 을 만들어 카드에 연결한다. 만들지 못해도 카드는 원문으로 올린다
function htmlPreview(kept: KeptPreview, title: string, source: string): Preview {
  const raw = { path: kept.path, sha256: kept.sha256 }
  try {
    const html = renderApprovalPreview(readFileSync(kept.path, "utf8"), title, source)
    const hash = createHash("sha256").update(html).digest("hex")
    const path = join(dirname(kept.path), `approval-${hash.slice(0, 12)}.html`)
    writeFileAtomic(path, html)
    return { path, sha256: hash, source: raw }
  } catch (error) {
    err(`${PREVIEW_RAW}: ${(error as Error).message.split("\n")[0]}`)
    return raw
  }
}

const APPROVAL_VERBS = ["add", "list", "cancel", "check", "decline-check"].map((verb) => `approval ${verb}`)
const usage = (action: string | undefined) => boardUsage(action && `approval ${action}`) || APPROVAL_VERBS.map(boardUsage).join("\n")
const out = (line: string) => process.stdout.write(line + "\n")
const err = (line: string) => process.stderr.write(line + "\n")

const reject = (id: string, reason: CheckReason, detail?: string) => {
  out(withNext(`APPROVAL-REJECT ${id} ${reason}`, APPROVAL_REJECT_NEXT[reason](id, detail)))
  return 1
}

// 카드를 올린 저장소의 폴더. 미리보기는 올린 저장소의 작업 폴더 아래에 있다. 그 아래가 아니면 빈 문자열이다
function cardRoot(entry: Approval): string {
  const path = entry.preview?.path ?? ""
  return path.slice(0, Math.max(0, ...WORK_FOLDER_NAMES.map((name) => path.lastIndexOf(`${sep}${name}${sep}`))))
}

// 다른 저장소의 지식 카드를 올린 곳. 그 폴더가 이 id 를 자기 카드로 볼 때만 경로를 알리고, 아니면 카드를 올린 Run 을 알린다
function cardOwner(entry: Approval): string {
  const root = cardRoot(entry)
  return root && ownCardKey(root, entry.id) !== null ? ` ${root}` : `(Run ${entry.run})`
}

// 앞 카드와 같은 내용을 지금 꼴의 id 로 다시 올리는 add 의 인자
function raiseArgs(repo: string, key: string, entry: Approval, preview: Preview): string {
  const then = entry.then ? ` --then ${shQuote(entry.then)}` : ""
  return `${bundleCardId(repo, key)} --title ${shQuote(entry.title)} --kind ${entry.kind} --preview ${shQuote(preview.path)}${then}`
}

// --then-run 의 낱말. 받을 수 없으면 이유 글이다
function thenRunOf(value: string | undefined, kind: string | undefined): string[] | undefined | string {
  if (value === undefined) return undefined
  if (kind === "command") return "--then-run 은 command 종류에 주지 않는다. 사용자가 칠 명령은 --command 에 적는다"
  // 비밀값인 환경 변수는 견주지 않으므로 승인 파일에도 남기지 않는다
  const { env, words } = splitAssignments(literalWords(value) ?? [])
  if (words.length === 0) return "--then-run 에는 실행할 명령 하나를 변수, 명령 치환, 연산자 없이 대상까지 적는다"
  if (env === null) return "--then-run 의 환경 변수에 비밀값만 가려낼 수 없는 값이 있어 명령을 묶지 않는다"
  if (words.some(isSecretArgument)) return "--then-run 에는 비밀값이 든 인자 앞까지만 적는다. 승인 파일에 남는다"
  if (layers(words.map((text) => ({ text }))).script) return "--then-run 에는 sh -c 의 글이 아니라 실제로 실행할 명령을 적는다"
  return [...env, ...words]
}

const kindRefusal = (openKind: string, next: string) => `열린 ${openKind} 대기가 있다. 다른 종류(${next})로 바꾸려면 --replace-kind 를 준다`

// worker 판정이 Orca 조회 시간 초과로 끝나면 한 번 다시 묻는다(lib/board/approvals.ts 의 checkSelfWorkerRetrying)
async function coordinatorAllowed(repo: string): Promise<boolean> {
  const check = await checkSelfWorkerRetrying(err)
  if (check.worker === false) return true
  if (check.worker === true) err("worker 터미널에서는 승인 대기를 올리거나 거두지 않는다")
  else if (check.timeout) err("worker 판정이 다시 물어도 Orca 응답 지연으로 시간을 넘겼다. 잠시 뒤 다시 부른다")
  else err(`worker 터미널인지 판정하지 못했다. ${hintRecovery(repo) ? "위 안내대로 고친 뒤" : "잠시 뒤"} 다시 부른다`)
  return false
}

// 복구 안내를 오류보다 먼저 낸다. 마지막 줄을 실패 이유로 적는 호출자(knowledge-public-review.ts)가 있다
function hintRecovery(repo: string): boolean {
  const hint = runRecoveryHint(repo)
  if (hint) err(hint)
  return hint !== null
}

async function run(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
  } catch (error) {
    err((error as Error).message)
    return 2
  }
  const { values: v, positionals } = parsed
  if (v.help) {
    out(boardHelp(positionals[0] && `approval ${positionals[0]}`, APPROVAL_VERBS))
    return 0
  }
  const [action, id] = positionals
  if (!["add", "list", "cancel", "check", "decline-check"].includes(action) || (action === "list" ? positionals.length !== 1 : positionals.length !== 2 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))) {
    err(`사용법:\n${usage(action)}`)
    return 2
  }
  if (v.peek && action !== "check") {
    err("--peek 는 check 에만 준다")
    return 2
  }
  // 조용히 무시하면 cancel 이 옛 버전 대신 사용자가 보고 있는 새 카드를 거둔다
  if (v.version !== undefined && !["add", "check", "decline-check"].includes(action)) {
    err("--version 은 add, check, decline-check 에만 준다")
    return 2
  }
  for (const key of ["step", "version"] as const)
    if (v[key] !== undefined && (!/^\d+$/.test(v[key]!) || !Number.isSafeInteger(Number(v[key])) || Number(v[key]) < 1)) {
      err(`--${key} 은 양의 정수다`)
      return 2
    }
  const repo = resolve(v.repo ?? process.cwd())
  if (action === "decline-check") {
    const boardChange = v["step-text"] !== undefined || v["close-item"]
    const fingerprint = v["item-fingerprint"]
    if (
      !v.version ||
      !v["message-id"] ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v["message-id"]) ||
      v.run !== undefined ||
      ((!v.finish || !fingerprint || !/^[a-f0-9]{64}$/.test(fingerprint)) && boardChange) ||
      (fingerprint !== undefined && !boardChange) ||
      (v["step-text"] !== undefined && !v["step-text"].trim())
    ) {
      err(`사용법: ${usage("decline-check")}`)
      return 2
    }
    out(
      JSON.stringify(
        await checkDecline(repo, {
          id,
          version: Number(v.version),
          messageId: v["message-id"],
          finish: Boolean(v.finish),
          stepText: v["step-text"],
          fingerprint,
          closeItem: Boolean(v["close-item"]),
        }),
      ),
    )
    return 0
  }
  if (["message-id", "finish", "step-text", "item-fingerprint", "close-item"].some((key) => key in v)) {
    err(`사용법: ${usage("decline-check")}`)
    return 2
  }
  if (action !== "list") {
    const mainGuard = guardWrite(repo, "board approval " + action, v["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
  }
  if (action === "add") {
    const preview = v.preview ? resolve(v.preview) : null
    // 옛 handoff/ 는 더 읽지 않는다. 옮긴 곳을 알리고 2 로 끝난다(lib/cleanup/legacy-handoff.ts)
    const legacy = preview ? legacyHandoffRefusal(preview, repo) : null
    if (legacy) {
      err(legacy)
      return 2
    }
    const bodies = (v.body ?? []).map((body) => resolve(body))
    const stray = bodies.find((body) => !preview || !isSiblingBody(body, preview))
    if (stray) {
      err(`--body 는 --preview 와 같은 폴더에 있는 1MB 이하의 .md 파일이다(링크와 폴더 제외): ${stray}`)
      return 2
    }
    const thenRun = thenRunOf(v["then-run"], v.kind)
    if (typeof thenRun === "string") {
      err(thenRun)
      return 2
    }
    // 스펙 확인 카드는 승인 뒤 할 일을 주지 않아도 신호에 다음 할 일이 따라온다
    const then = v.then ?? (v.kind === "spec" && preview && isSpecPath(preview) ? specThen(preview) : null)
    const input: AddInput = {
      id,
      title: v.title ?? "",
      kind: (v.kind ?? "") as ApprovalKind,
      run: v.run ?? "",
      terminal: process.env.ORCA_TERMINAL_HANDLE || null,
      preview: preview ? { path: preview, sha256: "" } : null,
      item: v.item ?? null,
      step: v.step ? Number(v.step) : null,
      // 창과 신호는 then 을 보인다. 승인이 어느 명령에 묶이는지 사용자가 보고 누르게 한다
      then: thenRun ? [then, `실행할 명령: ${commandText(thenRun)}`].filter(Boolean).join(" / ") : then,
      ...(thenRun ? { thenRun } : {}),
      real: v.kind === "real" ? { target: v.target ?? "", change: v.change ?? "", rollback: v.rollback ?? "" } : null,
      command: v.command ?? null,
      links: v.link ?? [],
      keepOpen: v["keep-open"],
      replaceKind: v["replace-kind"],
      replace: v.replace,
    }
    const valid = validateAdd(input)
    if (!valid.ok) {
      err("missing" in valid ? `필수 인자가 빠졌다: ${valid.missing.map((name) => `--${name}`).join(", ")}` : valid.error)
      return 2
    }
    if (input.keepOpen && input.replaceKind) {
      err("--keep-open 과 --replace-kind 는 함께 쓰지 않는다")
      return 2
    }
    if (input.keepOpen && input.replace) {
      err("--keep-open 과 --replace 는 함께 쓰지 않는다")
      return 2
    }
    if (!input.run.trim()) {
      hintRecovery(repo)
      err("지금 Run 을 찾지 못했다")
      return 1
    }
    if (input.kind === "command" && !input.terminal) {
      err("command 종류는 Orca 터미널에서 올린다")
      return 1
    }
    if (input.kind === "command") input.preview = null
    if (input.preview) {
      const sha256 = previewSha(input.preview.path)
      if (!sha256) {
        err(`미리보기 파일을 읽지 못했다: ${input.preview.path}`)
        return 1
      }
      input.preview.sha256 = sha256
    }
    if (input.kind === "post" && input.preview && !madeByContentPreview(input.preview.path)) {
      err(postPreviewHint())
      return 1
    }
    if (!(await coordinatorAllowed(repo))) return 1
    const ifLatest = v.version ? Number(v.version) : null
    let moved = false
    const add = (key: string | null) =>
      updateApprovals<AddResult | { stale: string }>(
        repo,
        (file, now) => {
          const stale = ifLatest === null ? null : latestRefusal(file, id, ifLatest)
          // 깨진 파일을 옮긴 뒤에는 카드를 더하지 않아도 새 파일을 쓴다. 쓰지 않으면 버전 번호가 1부터 다시 시작한다
          if (stale !== null) return { file: moved ? { ...file } : file, result: { stale } }
          const state = key ? readKnowledgeState(repo) : null
          const day = key && state ? state.days[key] : undefined
          const snapshot = day?.snapshot
          const current = snapshot ? latest(file, id) : null
          const registered = current ? day?.bindings?.[current.version] : undefined
          let html: string | null = null
          if (snapshot) {
            if (input.kind !== "post" || !input.preview) throw new Error("지식 묶음은 HTML 미리보기를 갖춘 post 카드로 올린다")
            html = readFileSync(input.preview.path, "utf8")
            const marker = '<script type="text/markdown" id="src">'
            const start = html.indexOf(marker)
            const end = html.indexOf("</script>", start + marker.length)
            const markdown = start >= 0 && end >= 0 ? html.slice(start + marker.length, end) : null
            if (markdown === null || sha256(markdown) !== snapshot.hash || sha256(html) !== input.preview.sha256) {
              throw new Error("현재 지식 묶음과 미리보기가 다르다. 최신 본문으로 다시 렌더링한다")
            }
            if (stateReason(current) === null || current?.state === "used" || day?.approved || day?.delivery) {
              throw new Error("승인을 받은 지식 묶음은 교체하지 않는다")
            }
            if (current?.state === "open" && registered?.snapshot.hash === snapshot.hash && registered.sha256 === current.preview?.sha256 && previewSha(current.preview.path) === registered.sha256) {
              return { file, result: { file, entry: current, replaced: false, kept: true } as ReturnType<typeof applyAdd> }
            }
            if (input.keepOpen) throw new Error("지식 묶음의 내용을 갱신하려면 --replace 를 준다")
          }
          const result = applyAdd(file, input, now)
          // 잠금 안에서 교체 여부를 확인한 뒤 새 카드의 미리보기만 복사한다.
          if (!("error" in result) && !result.kept && input.preview) {
            if (state && key && day && snapshot && html !== null) {
              const hash = input.preview.sha256
              result.entry.preview = { path: saveCardPreview(repo, key, hash, html), sha256: hash }
              archivePreview(repo, result.entry, file)
              day.bindings ??= {}
              day.bindings[result.entry.version] = { sha256: hash, snapshot }
              writeState(repo, state)
              return { file: result.file, result }
            }
            const kept = keepPreview(
              repo,
              id,
              input.preview.path,
              bodies.map((body) => basename(body)),
            )
            if (!kept) throw new Error(`미리보기 파일을 읽지 못했다: ${input.preview.path}`)
            if (kept.sha256 !== input.preview.sha256) throw new Error("등록하는 동안 미리보기가 바뀌었다. 파일을 확인하고 다시 올린다")
            if (kept.path !== input.preview.path) err(`미리보기를 복사했다: ${kept.path}${kept.copied.length ? ` (본문 ${kept.copied.length}개 함께)` : ""}`)
            for (const skipped of kept.skipped) err(`${BODY_SKIPPED}(링크, 폴더, 한도 초과): ${skipped}`)
            if (kept.unrelated.length) err(unrelatedNotice(kept.unrelated, !!input.keepOpen))
            result.entry.preview = isMarkdown(kept.path) ? htmlPreview(kept, input.title, input.preview.path) : { path: kept.path, sha256: kept.sha256 }
            archivePreview(repo, result.entry, file)
          }
          return { file: result.file, result }
        },
        {
          recoverBroken: !v["keep-broken"],
          onBroken: (path) => {
            moved = true
            err(`깨진 승인 파일을 옮겼다: ${path}`)
          },
        },
      )
    const key = bundleKeyFromCard(id)
    if (key && ownCardKey(repo, id) === null) {
      err(`이 저장소의 지식 카드 id 는 ${bundleCardId(repo, key)} 다: ${id}`)
      return 2
    }
    const added = key ? underLock(repo, () => add(key)) : add(null)
    if ("stale" in added) {
      out(`APPROVAL-STALE ${id} ${added.stale}`)
      return 3
    }
    if ("error" in added) {
      err(added.error === "kind" ? kindRefusal(added.openKind, input.kind) : "제목이나 미리보기 내용이 다른 승인 대기가 열려 있다. 다른 항목에 올리거나 --replace 를 준다")
      return 1
    }
    if (added.kept && thenRun && JSON.stringify(added.entry.thenRun) !== JSON.stringify(thenRun))
      err("열린 대기를 그대로 두어 --then-run 의 명령을 묶지 않았다. 묶으려면 --keep-open 대신 --replace 를 준다")
    if (added.kept && input.keepOpen && bodies.length) err("열린 대기를 그대로 두어 --body 의 본문을 복사하지 않았다. 함께 복사하려면 --keep-open 대신 --replace 를 준다")
    out(`APPROVAL-ADD ${id} ${added.entry.kind} ${added.entry.version}${added.kept ? " kept" : added.replaced ? " replaced" : ""}`)
    return 0
  }
  if (action === "list") {
    const file = readApprovals(repo)
    for (const entry of file.entries.filter((e) => v.full || fullAsked() || e.state === "open").sort((a, b) => a.version - b.version)) out(formatLine(entry, new Date(), !!v.full || fullAsked()))
    return 0
  }
  if (action === "cancel") {
    if (!(await coordinatorAllowed(repo))) return 1
    const result = updateApprovals(repo, (file, now) => {
      const next = applyCancel(file, id, v.reason ?? null, now)
      return { file: "file" in next ? next.file : file, result: next }
    })
    if ("error" in result) {
      err(result.error)
      return 1
    }
    out(`APPROVAL-CANCEL ${id}`)
    return 0
  }
  const entry = latest(readApprovals(repo), id)
  const reason = stateReason(entry)
  if (reason || !entry) return reject(id, reason ?? "기록 없음")
  const facts: CheckFacts = { askedVersion: v.version ? Number(v.version) : null, previewSha: entry.preview ? intactSha(entry.preview) : null, message: { found: false }, workers: { ok: false } }
  if (entry.preview && facts.previewSha !== entry.preview.sha256) return reject(id, "미리보기가 바뀜")
  if (facts.askedVersion !== null && facts.askedVersion !== entry.version) return reject(id, "버전이 다름")
  // 지식 카드의 승인은 보내기(lib/records/knowledge.ts 의 sendBundle)가 확인본을 적은 뒤에만 쓴다. 여기서 먼저 쓰면 그 승인으로 보낼 수 없다.
  // 저장소 문서 후보뿐이면 보낼 것이 없으므로 다른 카드처럼 여기서 쓴다
  if (!v.peek && entry.preview) {
    const key = ownCardKey(repo, id)
    const cardKey = bundleKeyFromCard(id)
    if (key === null && cardKey !== null) {
      // 이 저장소가 올렸지만 id 가 지금 꼴과 다르다. 저장소 구분이 없던 때 올렸거나 저장소 폴더를 옮긴 카드다. 다시 불러도 같은 답이라 새 id 로 올리게 한다
      const root = cardRoot(entry)
      if (root && mainCheckout(root) === mainCheckout(repo)) return reject(id, "지식 카드 id 가 지금 꼴과 다름", raiseArgs(repo, cardKey, entry, entry.preview))
      // 보드를 함께 쓰는 다른 저장소의 카드다. 여기에는 그 묶음의 진행 표시가 없어 보낼 후보가 있는지 볼 수 없다
      return reject(id, "다른 저장소의 지식 카드", cardOwner(entry))
    }
    const day = key ? readKnowledgeState(repo).days[key] : undefined
    const candidates = day?.bindings?.[entry.version]?.snapshot.candidates ?? day?.candidates ?? {}
    if (day && !day.approved && !day.delivery && day.pending?.version !== entry.version && hasSendCandidates(repo, candidates)) return reject(id, "지식 묶음은 보내기 명령이 확인함")
  }
  facts.message = readSignal(entry)
  const caller = process.env.ORCA_TERMINAL_HANDLE ?? ""
  if (facts.message.found) facts.workers = await signalWorkers([facts.message.sender, entry.press?.terminal ?? "", entry.terminal ?? "", caller])
  if (caller && facts.workers.ok && facts.workers.workerHandles.has(caller)) return reject(id, "worker 가 보냄")
  const verdict = checkVerdict(entry, facts)
  if (!verdict.ok) return reject(id, verdict.reason)
  const use = (file: ReturnType<typeof readApprovals>, now: Date) => {
    const next = applyUsed(file, id, entry.version, entry.press!.nonce, now)
    const current = latest(file, id)
    if ("file" in next && current?.preview && intactSha(current.preview) !== current.preview.sha256) {
      return { file, result: { reason: "미리보기가 바뀜" as const } }
    }
    return { file: "file" in next ? next.file : file, result: next }
  }
  const result = v.peek ? use(readApprovals(repo), new Date()).result : updateApprovals(repo, use)
  if ("reason" in result) return reject(id, result.reason)
  out(`APPROVAL-OK ${id}`)
  return 0
}

// 명령의 마지막 예외 처리까지 포함한 종료 코드다. CLI 와 함수 호출(boardApproval), 테스트가 함께 쓴다
export async function main(argv: string[]): Promise<number> {
  try {
    return await run(argv)
  } catch (error) {
    err((error as Error).message)
    return error instanceof DeclineUsageError ? 2 : 1
  }
}

// 다른 orch 스크립트가 자식 프로세스 대신 부르는 함수다. 인자는 CLI 와 같고 결과는 자식 실행과 같은 꼴이다(lib/coordinator/captured-call.ts)
export function boardApproval(argv: string[], opts: { timeoutMs: number }): Promise<RunResult> {
  return callCapturedAsync(() => main(argv), opts)
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2))
}
