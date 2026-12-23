// 배포 뒤 확인(docs/features/board/board-follow/design.md 「배포 뒤 확인」)의 명령 허용 판정, 통과 판정, 재시도 시간. 입출력은 lib/advance/step-checks.ts 가 맡는다.
//
// 명령 허용(checkCommand): 보드 파일을 고칠 수 있는 누구든 확인 정의를 바꿀 수 있어, 실행 제한을 실행 자리에 둔다(스펙 DECISION5, DECISION23).
//   작은따옴표, 큰따옴표, 공백으로만 낱말을 나눈다. 백슬래시와 따옴표 밖의 `|`, `;`, `&`, `<`, `>`, 백틱, `$`, 줄바꿈이 있으면 거절한다.
//   닫히지 않은 따옴표도 거절한다. 따옴표 안의 기호는 글자 그대로 한 낱말에 든다. 실행은 셸 없이 이 낱말 목록으로 하므로 해석 차이가 없다.
//   경로로 적은 첫 낱말(./gh, /tmp/x/gh)은 그 경로가 등록 목록에 정확히 있을 때만 받는다. 이름만 gh 인 임의 실행 파일을 막는다.
//   첫 낱말이 gh(등록한 경로의 gh 포함)면 등록 목록과 관계없이 둘째, 셋째 낱말이 GH_READS 의 조회 하위 명령일 때만 허용한다. `gh api` 와 그 밖의 하위 명령은 거절한다.
//     gh 를 등록 도구로 올려도 `gh api` 를 막는다(스펙 REQ13). 브라우저를 여는 --web 과 끝나지 않는 --watch 도 거절한다.
//   그 밖에는 첫 낱말이 등록한 읽기 전용 도구(설정 worker.readonly_tools)에 정확히 있으면 인자를 보지 않고 허용한다(설계 DECISION41).
//   허용 목록은 이 파일 하나가 가진다.
// 통과(checkPassed): 종료 코드 0 이고 출력에 기대 글이 들어 있다(스펙 DECISION13).
// 재시도(checkWindow): 배포를 본 때와 붙인 때 가운데 늦은 때부터 30분 동안, 앞 실행에서 60초가 지났을 때만 다시 돈다(스펙 DECISION6, DECISION19, 설계 DECISION35).

export const STEP_CHECK_WINDOW_MS = 30 * 60_000
export const STEP_CHECK_INTERVAL_MS = 60_000
export const STEP_CHECK_TIMEOUT_MS = 60_000

// gh 의 조회 하위 명령. 둘째 낱말에서 셋째 낱말 목록으로 간다
export const GH_READS: Readonly<Record<string, readonly string[]>> = {
  pr: ["view", "list", "checks", "diff"],
  run: ["view", "list"],
  release: ["view", "list"],
  issue: ["view", "list"],
  repo: ["view"],
}

export type Verdict<T> = ({ ok: true } & T) | { ok: false; reason: string }

const SHELL_CHARS: Readonly<Record<string, string>> = {
  "|": "파이프",
  ";": "세미콜론",
  "&": "`&`",
  "<": "리다이렉트",
  ">": "리다이렉트",
  "`": "명령 치환",
  $: "변수나 명령 치환",
  "\n": "줄바꿈",
  "\r": "줄바꿈",
}

// 명령 글을 낱말로 나눈다. 셸 연결이 있으면 거절한다
export function splitWords(text: string): Verdict<{ words: string[] }> {
  if (text.includes("\\")) return { ok: false, reason: "백슬래시가 든 명령은 돌리지 않는다" }
  const words: string[] = []
  let word: string | null = null
  let quote: '"' | "'" | null = null
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null
      else word += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      word ??= ""
      continue
    }
    const shell = SHELL_CHARS[char]
    if (shell) return { ok: false, reason: `셸 연결(${shell})이 든 명령은 돌리지 않는다` }
    if (char === " " || char === "\t") {
      if (word !== null) words.push(word)
      word = null
      continue
    }
    word = (word ?? "") + char
  }
  if (quote) return { ok: false, reason: "닫히지 않은 따옴표가 있다" }
  if (word !== null) words.push(word)
  return { ok: true, words }
}

// 루프가 돌릴 수 있는 명령이면 셸 없이 실행할 인자 목록을 낸다
export function checkCommand(text: string, readonlyTools: readonly string[]): Verdict<{ argv: string[] }> {
  const split = splitWords(text)
  if (!split.ok) return split
  const [tool, group, action] = split.words
  if (!tool) return { ok: false, reason: "빈 명령이다" }
  // 경로로 적은 실행 파일(./gh, /tmp/x/gh)은 등록 목록에 그 경로가 정확히 있을 때만 받는다. 이름만 보고 받으면 보드 작성자가 둔 파일이 돈다
  if (tool.includes("/") && !readonlyTools.includes(tool)) return { ok: false, reason: `경로로 적은 실행 파일은 그 경로를 worker.readonly_tools 에 등록해야 돌린다: ${tool}` }
  // 등록한 경로라도 이름이 gh 면 gh 규칙으로 본다. 등록 도구로 지나가면 gh api 를 막지 못한다
  if (tool.split("/").at(-1) !== "gh") {
    return readonlyTools.includes(tool) ? { ok: true, argv: split.words } : { ok: false, reason: `등록한 읽기 전용 도구(worker.readonly_tools)도 gh 도 아니다: ${tool}` }
  }
  if (group === "api") return { ok: false, reason: "gh api 는 옵션으로 쓰기가 되어 돌리지 않는다" }
  if (!group || !Object.hasOwn(GH_READS, group) || !action || !GH_READS[group].includes(action)) {
    return {
      ok: false,
      reason: `gh 의 조회 하위 명령이 아니다: gh ${[group, action].filter(Boolean).join(" ")}. 받는 것: ${Object.entries(GH_READS)
        .map(([one, actions]) => `${one} ${actions.join("|")}`)
        .join(", ")}`,
    }
  }
  // 묶은 짧은 옵션(-cw)의 w 도 --web 이다
  const blocked = split.words.find((word) => GH_BLOCKED_FLAGS.some((flag) => word === flag || word.startsWith(`${flag}=`)) || /^-[A-Za-z]*w[A-Za-z]*$/.test(word))
  if (blocked) return { ok: false, reason: `gh 의 ${blocked} 는 브라우저를 열거나 끝나지 않아 돌리지 않는다` }
  return { ok: true, argv: split.words }
}

const GH_BLOCKED_FLAGS = ["--web", "-w", "--watch"]

export function checkPassed(code: number | null, output: string, expect: string): boolean {
  return code === 0 && output.includes(expect)
}

export type CheckWindow = { expired: boolean; due: boolean }

// 시각은 모두 밀리초다. lastRunAt 이 없으면 아직 돌리지 않은 것이다
export function checkWindow(at: { deployedAt: number; attachedAt: number; lastRunAt: number | null; now: number }): CheckWindow {
  const start = Math.max(at.deployedAt, at.attachedAt)
  return {
    expired: at.now - start >= STEP_CHECK_WINDOW_MS,
    due: at.lastRunAt === null || at.now - at.lastRunAt >= STEP_CHECK_INTERVAL_MS,
  }
}

// 보드 항목의 checks 칸(보드 저장소 modules/work-board 의 「배포 뒤 확인」) 정의. body 는 붙일 때의 단계 글에서 번호를 뺀 것이다
export type StepCheckDef = { step: number; run: string; expect: string; pr: string; attachedAt: string; body?: string }

export function stepChecksOf(item: Record<string, unknown>): StepCheckDef[] {
  if (!Array.isArray(item.checks)) return []
  return item.checks.flatMap((raw): StepCheckDef[] => {
    if (raw === null || typeof raw !== "object") return []
    const one = raw as Record<string, unknown>
    if (!Number.isInteger(one.step)) return []
    return [
      {
        step: one.step as number,
        run: String(one.run ?? ""),
        expect: String(one.expect ?? ""),
        pr: String(one.pr ?? ""),
        attachedAt: String(one.attachedAt ?? ""),
        ...(typeof one.body === "string" ? { body: one.body } : {}),
      },
    ]
  })
}

// 보드 파일을 직접 고쳐 생긴 잘못된 정의. 빈 기대 글은 늘 통과하고, 읽지 못하는 붙인 시각은 30분이 끝나지 않는다
export function checkDefProblem(def: StepCheckDef, now: number): string | null {
  if (!def.run.trim()) return "확인 명령이 비었다"
  if (!def.expect) return "기대 출력이 비었다"
  if (!/^[1-9]\d*$/.test(def.pr)) return `기다릴 PR 이 번호가 아니다: ${def.pr}`
  const at = Date.parse(def.attachedAt)
  if (Number.isNaN(at)) return `붙인 시각을 읽지 못했다: ${def.attachedAt}`
  if (at > now + 5 * 60_000) return `붙인 시각이 미래다: ${def.attachedAt}`
  return null
}

// 단계 글에서 번호를 뺀 본문. 정의의 body 와 비교한다
export const stepBody = (text: string): string => text.replace(/^\s*\d+[.)]?\s*/, "")
