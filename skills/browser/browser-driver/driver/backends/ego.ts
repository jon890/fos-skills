// ego-browser 백엔드. 사용자가 쓰는 Chromium 의 로그인 세션을 그대로 쓴다.

import { READY_TIMEOUT_DEFAULT, WAIT_TIMEOUT_DEFAULT, configValue, profileConfigGuidance } from "../config.ts"
import { DriverError, UsageError } from "../errors.ts"
import { eprint } from "../io.ts"
import { JsonDecodeError, PyFloat, dumpJson, isDigit, loadJson, parsePyInt, pyFloatStr, pySplitLines, pyStrCompare, pyStrOf, pyStrip, pyTruthy } from "../pylike.ts"
import { jsValue, run } from "../shell.ts"
import { Backend } from "./base.ts"
import { runtimeEnv } from "../runtime.ts"
import { randomBytes } from "node:crypto"

// TaskSpace 이름의 앞부분. 뒤에 프로필 id 를 붙여 `browser-driver/Profile 2` 로 쓴다.
// 여러 번 open 해도 같은 프로필의 호출은 한 공간에 모이고, 프로필이 다르면 공간도 갈린다.
// 사용자가 그 공간을 가져가면 `browser-driver/Profile 2 #2` 처럼 번호를 붙여 새로 만든다.
const SPACE_PREFIX = "browser-driver"

const SPACE_ENV = "BROWSER_EGO_SPACE"

// 쓸 프로필을 정하는 환경변수. 프로필 id 와 이름을 모두 받는다.
// 비어 있으면 아래 해석 순서의 다음 자리로 넘어간다.
const PROFILE_ENV = "BROWSER_EGO_PROFILE"

// 용도로 프로필을 고르는 환경변수. 설정의 `egoProfiles` 에서 키를 찾는다.
// 프로필 id 는 머신마다 다르므로 호출자가 그것을 몰라도 되게 하는 자리다.
const PURPOSE_ENV = "BROWSER_EGO_PURPOSE"

// 용도 이름과 프로필을 잇는 설정 키. `{"work": "Profile 2", "personal": "Default"}` 모양이다.
const PROFILES_KEY = "egoProfiles"

// 용도를 고르지 않았을 때 `egoProfiles` 에서 찾는 키.
const DEFAULT_PURPOSE = "default"

// 아직 아무 곳도 열지 않은 페이지의 주소. 새 공간은 p1 을 이 상태로 들고 시작한다 (실측).
// open 은 이 주소를 `task.tabs()` 가 실어 주는 url 필드로 본다.
const BLANK_URLS = ["about:blank", "chrome://new-tab-page/"]

// 반환값을 다른 출력과 나누는 표식. ego 는 업데이트 알림 같은 줄을 같은 stdout 에 섞는다.
// 반환값이 끝난 자리도 표식으로 막는다. ego 0.6.5 는 page 를 쓴 스크립트의 출력 뒤에 공간 상태 줄
// (`[12 "browser-driver/Default" ready: p1 "새 탭"]`)을 줄바꿈 없이 붙인다 (실측).
// 반환값과 상태 줄의 탭 제목은 웹 페이지가 정하므로, 페이지가 흉내 내지 못하게 실행마다 무작위 값을 붙인다.
// BROWSER_EGO_MARK_NONCE 는 테스트가 스크립트를 글자까지 비교하려고 값을 고정할 때만 쓴다.
const markers = (): { start: string; end: string } => {
  const nonce = runtimeEnv().BROWSER_EGO_MARK_NONCE || randomBytes(8).toString("hex")
  return { start: `<<<browser-driver-result:${nonce}>>>`, end: `<<<browser-driver-result-end:${nonce}>>>` }
}

// ego 가 업데이트를 알리려고 stdout 끝에 줄바꿈 없이 붙이는 표식 (실측).
// 반환값에 섞이면 소비자가 결과를 못 읽으므로 떼어 stderr 로 보낸다.
const NOTICE = "[ego-browser:notice]"

// json.dumps(값). 스크립트에 값을 넣는 모든 자리가 쓴다
const jd = (value: unknown): string => dumpJson(value, { ascii: true })

// 결과 표식 바로 뒤에 JSON.stringify 가 한 줄로 값을 쓴다. 이후 줄은 ego 의 진단 출력이다.
function jsonResultLine(output: string): string {
  return output.split("\n", 1)[0]
}

// 공간의 기준 이름을 검증한다. 없거나 빈 값이면 기존 이름을 쓴다
export function resolveSpace(): string | null {
  const raw = runtimeEnv()[SPACE_ENV]
  if (raw === undefined || raw === "") return null
  const name = pyStrip(raw)
  const lines = pySplitLines(raw)
  if (!name || lines.length !== 1 || lines[0] !== raw) throw new UsageError(`${SPACE_ENV} 는 공백뿐이거나 줄바꿈이 든 이름을 받을 수 없다`)
  return name
}

// 명령의 대기 시간(ms). 0 이하는 기본값으로 본다. ego 프로세스는 여기에 5초를 더한 뒤 강제로 끝난다
const waitMs = (timeout: bigint): number => Number(timeout > 0n ? timeout : READY_TIMEOUT_DEFAULT)

// 쓸 프로필과 그것을 정한 자리를 함께 돌려준다.
//
// `(프로필, 출처)` 둘을 낸다. 넷을 이 순서로 본다.
//
// 1. `BROWSER_EGO_PROFILE` — 프로필 id 나 이름을 직접 준다
// 2. `BROWSER_EGO_PURPOSE` — 설정의 `egoProfiles` 에서 그 키를 찾는다
// 3. 설정의 `egoProfiles.default`
// 4. 셋 다 없으면 `("", None)`. 이 경우에만 ego 의 `isDefault` 로 떨어진다
//
// 출처가 None 이라는 것은 호출자가 프로필을 정하지 않았다는 뜻이다. 부르는 쪽이
// 그때만 경고를 낸다. `isDefault` 가 어느 계정인지는 머신마다 달라, 정하지 않은 호출이
// 의도와 다른 계정의 프로필에서 돌 수 있다.
export function resolveProfile(): [unknown, string | null] {
  const direct = runtimeEnv()[PROFILE_ENV]
  if (direct) return [direct, `${PROFILE_ENV}=${direct}`]

  const configured = configValue(PROFILES_KEY)
  const table = pyTruthy(configured) ? configured : new Map<string, unknown>()
  if (!(table instanceof Map)) throw new UsageError(`설정의 ${PROFILES_KEY} 는 용도와 프로필을 잇는 객체여야 한다`)

  const purpose = runtimeEnv()[PURPOSE_ENV]
  if (purpose) {
    const value = table.get(purpose)
    if (!pyTruthy(value)) {
      const known = [...table.keys()].sort(pyStrCompare).join(", ") || "(설정에 egoProfiles 가 없다)"
      const guidance = table.size === 0 ? profileConfigGuidance() : ""
      throw new UsageError(`${PURPOSE_ENV}=${purpose} 에 해당하는 프로필이 설정에 없다. 쓸 수 있는 용도: ${known}${guidance}`)
    }
    return [value, `${PURPOSE_ENV}=${purpose} → ${PROFILES_KEY}.${purpose}`]
  }

  const fallback = table.get(DEFAULT_PURPOSE)
  if (pyTruthy(fallback)) return [fallback, `${PROFILES_KEY}.${DEFAULT_PURPOSE}`]

  return ["", null]
}

// ego-browser CLI.
//
// 호출마다 Node 프로세스가 새로 뜨고 스크립트의 변수는 남지 않는다. TaskSpace 와
// page label 은 남으므로 그 둘을 `<spaceId>:<pageLabel>` 핸들로 쓴다 (실측).
// 실패하면 종료 코드 1 과 오류 메시지를 낸다. orca 나 agent-browser 와 달리
// 종료 코드로 실패를 알린다 (실측).
// 콘솔 로그와 페이지 오류는 대응 API 가 없어 console 과 errors 를 다루지 않는다.
// `page.events()` 는 버퍼를 비우는 프로토콜 이벤트 배열이라 성격이 다르다.
//
// 로그인 세션의 경계는 TaskSpace 가 아니라 브라우저 프로필이다. 같은 프로필의 다른
// 공간에서 쿠키와 localStorage 가 그대로 보이고, 다른 프로필에서는 보이지 않는다 (실측).
// 사용자가 손으로 열어 둔 탭도 같은 프로필의 쿠키 저장소를 함께 쓴다.
// 그래서 개인 작업과 회사 자동화를 나누는 수단은 프로필이고, `BROWSER_EGO_PROFILE` 이
// 그것을 정한다.
export class EgoBackend extends Backend {
  readonly name = "ego"
  readonly binary = "ego-browser"
  readonly supported = new Set(["open", "nav", "js", "waitjs", "ready", "url", "snap", "shot", "close", "pages", "spaces", "reset", "click", "drag", "hover", "upload", "drop-file"])
  override readonly jsTimeout = true
  override readonly shotSize = true

  override prepareNote(): string {
    const head =
      "사용자가 로그인해 둔 세션을 그대로 쓴다 (실측). 로그인 세션은 프로필 단위로 " +
      `갈리므로 개인 작업과 회사 자동화를 나눌 때 ${PROFILE_ENV} 이나 ${PURPOSE_ENV} 로 ` +
      "프로필을 정한다. 탭은 프로필마다 다른 TaskSpace 에 모이고, 사용자가 그 공간의 " +
      "제어권을 가져가면 다음 open 이 번호를 붙여 새로 만든다"
    // 돌리기 전에 어디로 갈지 보이게 한다. 설정과 환경변수를 둘 다 보므로
    // 사람이 머릿속에서 순서를 되짚지 않아도 된다.
    const space = resolveSpace()
    let want: unknown
    let source: string | null
    try {
      ;[want, source] = resolveProfile()
    } catch (error) {
      if (error instanceof UsageError) return `${head}\n프로필 해석: 정하지 못했다. ${error.message}`
      throw error
    }
    const spaceNote = space ? `\n공간 해석: ${space} (${SPACE_ENV}, 사용 중이면 번호를 붙인다)` : "\n공간 해석: browser-driver/<해석된 프로필 id> (사용 중이면 번호를 붙인다)"
    if (source) return `${head}\n프로필 해석: ${pyStrOf(want)} (${source})${spaceNote}`
    return head + "\n프로필 해석: 정해진 것이 없어 ego 의 기본 프로필로 돈다. " + `${PROFILE_ENV} 이나 ${PURPOSE_ENV} 로 정하거나 설정에 ` + `${PROFILES_KEY}.${DEFAULT_PURPOSE} 를 둔다` + spaceNote
  }

  // Node 스크립트를 stdin 으로 넘기고 표식 뒤의 반환값만 돌려준다.
  //
  // 모든 명령의 스크립트가 끝에서 `__out` 을 부른다. 그래서 표식이 없다는 것은
  // 스크립트가 끝까지 가지 못했다는 뜻이고, 여기서 실패로 판정한다.
  // ego 는 브라우저 서비스에 붙지 못할 때 종료 코드 0 으로 끝내므로 (실측)
  // 종료 코드만 보면 값을 내지 않는 명령의 실패가 드러나지 않는다.
  private run(body: string, waitTimeout: bigint = READY_TIMEOUT_DEFAULT): string {
    const { start: MARKER, end: END_MARKER } = markers()
    const script =
      `const __mark = ${jd(MARKER)};\n` +
      `const __end = ${jd(END_MARKER)};\n` +
      "const __out = (v) => process.stdout.write(" +
      "'\\n' + __mark + '\\n' + (v === undefined || v === null ? '' : String(v)) + '\\n' + __end + '\\n');\n" +
      body
    let out: string
    try {
      // 내부 API 가 응답하지 않아도 실행한 ego 만 제한 시간에 종료한다.
      const timeoutMs = Math.min(waitMs(waitTimeout) + 5000, Number.MAX_SAFE_INTEGER)
      out = run([this.binary, "nodejs"], { stdinText: script, checkExit: true, timeoutMs })
    } catch (error) {
      if (!(error instanceof DriverError)) throw error
      // 사용자가 TaskSpace 의 제어권을 가져가면 그 공간의 모든 호출이 거절된다 (실측).
      // ego 는 여기서 스택 추적까지 내므로, 무엇을 해야 하는지 첫 줄에 적는다.
      if (error.message.includes("taken control")) {
        throw new DriverError("사용자가 이 TaskSpace 의 제어권을 가지고 있어 조작이 거절됐다. " + "브라우저에서 제어권을 돌려주거나, open 을 다시 불러 새 공간을 만든다.\n" + error.message)
      }
      // page 수 한도는 살아 있는 page 수로 센다. 닫으면 회복된다 (실측).
      // 닫지 않으면 open 이 계속 막히므로 회복 방법을 첫 줄에 적는다.
      if (error.message.includes("PageBudget")) {
        throw new DriverError(
          "이 공간의 page 수가 한도에 찼다. pages 로 무엇이 열려 있는지 보고 " +
            "close 로 골라 닫는다. BROWSER_EGO_SPACE 로 이름 준 공간이면 " +
            "reset 으로 에이전트가 연 page 를 한 번에 닫을 수도 있다.\n" +
            error.message,
        )
      }
      throw error
    }
    // 표식 이름만 있는 출력은 ego 가 받은 스크립트를 오류에 되비춘 것이다. __out 은 표식 뒤에 줄바꿈을 쓴다
    const sep = `${MARKER}\n`
    const at = out.lastIndexOf(sep)
    if (at < 0) {
      throw new DriverError("ego 스크립트가 끝까지 돌지 않았다. 브라우저 서비스에 붙지 못했을 수 있다.\n" + (pyStrip(out) || "(출력이 없다)"))
    }
    const head = out.slice(0, at)
    const rest = out.slice(at + sep.length)
    // __out 은 늘 끝 표식까지 쓴다. 없으면 출력이 잘린 것이라 일부만 온 값을 성공으로 내지 않는다.
    const end = rest.lastIndexOf(`\n${END_MARKER}`)
    if (end < 0) throw new DriverError("ego 출력이 중간에 끊겼다. 조작은 이미 됐을 수 있으므로 화면을 확인한다.\n" + pyStrip(rest))
    // 끝 표식 뒤에 ego 가 붙인 글(공간 상태 줄, 업데이트 알림)은 반환값이 아니다. stderr 로 보낸다.
    // 두 표식 사이는 모두 반환값이다. 페이지의 글에 알림 표식이 들어 있어도 자르지 않는다.
    // 반환값 앞에 붙은 알림도 함께 stderr 로 보낸다.
    const notices: string[] = []
    if (head.includes(NOTICE)) notices.push(pyStrip(head.slice(head.indexOf(NOTICE))))
    const tail = pyStrip(rest.slice(end + END_MARKER.length + 1))
    if (tail) notices.push(tail)
    if (notices.length) eprint(notices.join("\n"))
    return rest.slice(0, end)
  }

  // 핸들에서 TaskSpace 를 잡고 page 를 여는 스크립트 앞부분을 만든다
  private page(handle: string): string {
    const colon = handle.indexOf(":")
    const space = colon < 0 ? handle : handle.slice(0, colon)
    const label = colon < 0 ? "" : handle.slice(colon + 1)
    if (!isDigit(space) || !label) {
      throw new UsageError(`ego 핸들 형식이 아니다: ${handle}. open 이 낸 '<spaceId>:<pageLabel>' 을 그대로 넘긴다`)
    }
    return `const task = await taskSpace(${parsePyInt(space)});\n` + `const page = task.page(${jd(label)});\n`
  }

  // 프로필을 고르고 그 프로필의 browser-driver 공간을 잡는 스크립트 앞부분을 만든다.
  //
  // 끝나면 `prof` 와 `task` 가 정의돼 있다. `create` 가 거짓이면 공간이 없을 때
  // `task` 가 null 로 남는다. 조회와 정리는 공간을 만들 이유가 없기 때문이다.
  private spaceJs(want: unknown, create: boolean): string {
    const space = resolveSpace()
    const profileMatch = space !== null ? "s.profileId === prof.id" : "(!s.profileId || s.profileId === prof.id)"
    const make = create
      ? "if (!task) {\n" +
        "  const taken = new Set(spaces.map((s) => s.name));\n" +
        "  let name = base;\n" +
        "  for (let n = 2; taken.has(name); n += 1) name = base + ' #' + n;\n" +
        "  task = await taskSpace(name, { profileId: prof.id });\n" +
        "  spaceName = name;\n" +
        "}\n"
      : ""
    return (
      `const prefix = ${jd(SPACE_PREFIX)};\n` +
      `const customSpace = ${jd(space)};\n` +
      `const want = ${jd(want)};\n` +
      // 프로필 id 는 계정을 말하지 않는다. 'Default' 가 기본 계정이라는 보장이 없어
      // id 와 이름을 모두 받는다.
      "const list = await profiles();\n" +
      "let prof;\n" +
      "if (want) {\n" +
      "  prof = list.find((p) => p.id === want) || list.find((p) => p.name === want);\n" +
      "  if (!prof) throw new Error('프로필을 찾지 못했다: ' + want + '. 쓸 수 있는 것: '\n" +
      "    + list.map((p) => p.id + ' (' + p.name + ')').join(', '));\n" +
      "} else {\n" +
      "  prof = list.find((p) => p.isDefault) || list[0];\n" +
      "}\n" +
      "const base = customSpace === null ? prefix + '/' + prof.id : customSpace;\n" +
      "const spaces = await listTaskSpaces();\n" +
      // 이름만으로 잡으면 사용자가 제어권을 가져간 공간에 걸려 그 뒤로 계속 거절된다
      // (실측). 그래서 에이전트가 가진 공간만 골라 다시 쓰고, 없으면 겹치지 않는
      // 이름으로 새로 만든다.
      //
      // 기본 이름은 프로필 id 를 포함하므로 기존 재사용 규칙을 유지한다.
      // 사용자 지정 이름은 profileId 가 일치할 때만 재사용한다.
      //
      // 이름이 똑같은 공간을 먼저 고르고, 번호는 아래 make 가 붙이는 ` #2` 부터만 인정한다.
      // `작업 #1523 확인` 처럼 앞부분만 같은 이름은 다른 작업의 공간이다. 고르면 reset 이 그것을 닫는다.
      `const usable = spaces.filter((s) => s.ownership === 'agent' && ${profileMatch});\n` +
      "const numbered = (name) => name.startsWith(base) && /^ #([2-9]|[1-9][0-9]+)$/.test(name.slice(base.length));\n" +
      "const mine = usable.find((s) => s.name === base) || usable.find((s) => numbered(s.name));\n" +
      "let task = mine ? await taskSpace(mine.id) : null;\n" +
      "let spaceName = mine ? mine.name : base;\n" +
      make
    )
  }

  // 명령이 받은 프로필 인자를 해석 순서보다 앞에 둔다
  private want(args: any[]): unknown {
    return (args.length > 0 ? args[0] : "") || resolveProfile()[0]
  }

  // 공간에서 에이전트가 연 page 를 닫고 공간까지 닫는다.
  //
  // `[프로필, 공간 id 또는 None]` 을 받는다. 공간 id 가 있으면 그 공간을 이름과 무관하게 닫고,
  // 없으면 `BROWSER_EGO_SPACE` 로 이름 준 공간을 닫는다.
  //
  // page 를 하나씩 닫지 않고 `task.finish({ keep })` 한 번으로 닫는다. 에이전트 page 를 먼저
  // 다 닫으면 ego 가 빈 탭 하나를 다시 만들어 두고 공간의 소유가 사용자로 넘어가, 그 뒤의
  // finish 는 공간을 닫지 못한다 (실측). finish 는 관리 중인 page 를 스스로 닫는다.
  // 사용자가 연 탭과 ego 가 소유를 판정하지 못한 탭은 finish 가 지키므로 공간이 남는다.
  private reset(args: any[]): string | null {
    const profile: string = args.length > 0 ? args[0] : ""
    const spaceId: string | null = args.length > 1 ? args[1] : null

    let pick: string
    if (spaceId === null) {
      // 기본 공간(`browser-driver/<프로필 id>`)은 같은 프로필의 모든 호출자가 나눠 쓴다.
      // 거기서 reset 하면 다른 호출자의 탭까지 닫는다(실측 5건). 이름 준 공간만 허락한다.
      // 이름은 resolve_space 가 검증하므로 공백뿐이거나 줄바꿈이 든 값은 거기서 거절된다.
      // 변수에 기본 공간의 이름을 그대로 적어도 같은 공간이므로 --space-id 와 같은 규칙으로 거절한다.
      const space = resolveSpace()
      if (space === null || space.startsWith(`${SPACE_PREFIX}/`)) {
        throw new UsageError(
          "기본 공간에서는 reset 하지 않는다. 같은 프로필의 다른 호출자가 연 탭까지 닫기 때문이다. " +
            `${SPACE_ENV} 에 이 작업만의 이름을 주고 다시 부른다. ` +
            `예: ${SPACE_ENV}='<저장소> <용도>' browser-driver reset. ` +
            "남은 공간은 spaces 로 찾아 reset --space-id <id> 로 닫는다. " +
            "기본 공간의 탭은 pages 로 핸들을 보고 close 로 골라 닫는다",
        )
      }
      // 되돌릴 수 없는 명령이라 어디에 대고 도는지 먼저 알린다. 인자를 생략하면
      // 해석 순서가 고른 프로필에서 돌아, 알리지 않으면 엉뚱한 공간을 닫고도
      // 닫은 것이 없다는 출력과 구분되지 않는다.
      let want: unknown
      let source: string | null
      if (profile) {
        want = profile
        source = "인자"
      } else {
        ;[want, source] = resolveProfile()
      }
      eprint(`reset 대상 프로필: ${pyTruthy(want) ? pyStrOf(want) : "(ego 의 기본 프로필)"} — ${source || "아무 호출자도 정하지 않았다"}`)
      // 닫는 것은 공간 하나다. 사용자가 제어권을 가져갔다 돌려주면 같은 프로필에도 `작업` 과 `작업 #2` 가 함께 남는다.
      // 프로필은 open 과 reset 이 따로 해석한다. open 에만 용도를 준 공간은 여기서 잡히지 않으므로 남았다고 알린다.
      // 프로필을 인자로 준 호출은 환경변수를 바꿔도 같은 프로필에서 돌므로 공간 id 로 닫는 길을 알린다
      pick =
        "let refused = null;\n" +
        this.spaceJs(want, false) +
        "const others = spaces.filter((s) => s.ownership === 'agent' && s.profileId && !(mine && s.id === mine.id)\n" +
        "  && (s.name === base || numbered(s.name))).map((s) => [s.id, s.name, s.profileId === prof.id ? null : s.profileId]);\n"
    } else {
      // id 로 고르면 이름과 프로필 해석을 거치지 않는다. 사용자가 제어권을 가져간 공간과
      // 기본 공간은 닫지 않는다. 판정은 이 id 의 공간 하나를 보고 그 결과를 돌려준다.
      pick =
        `const targetId = ${parsePyInt(spaceId)};\n` +
        `const prefix = ${jd(SPACE_PREFIX)};\n` +
        "const target = (await listTaskSpaces()).find((s) => s.id === targetId);\n" +
        "let refused = null;\n" +
        "if (!target) refused = 'missing';\n" +
        "else if (target.ownership !== 'agent') refused = 'not-agent';\n" +
        "else if (target.name.startsWith(prefix + '/')) refused = 'default';\n" +
        "let task = refused ? null : await taskSpace(targetId);\n"
    }

    const raw = this.run(
      pick +
        "const closing = [];\n" +
        "const keep = [];\n" +
        "if (task) for (const t of await task.tabs()) {\n" +
        "  if (!t.label) continue;\n" +
        "  if (t.openedBy === 'agent') closing.push([t.label, task.spaceId + ':' + t.label + '\\t' + (t.url || '')]);\n" +
        "  else keep.push(t.label);\n" +
        "}\n" +
        "const res = task ? await task.finish({ keep }) : null;\n" +
        "__out(JSON.stringify({ space: task ? task.spaceId : null,\n" +
        `  refused, res, closing${spaceId === null ? ", others" : ""} }));\n`,
    )
    const result = loadJson(jsonResultLine(raw)) as Map<string, any>
    const refused = result.get("refused")
    if (refused) {
      const reasons: Record<string, string> = {
        missing: `공간 ${spaceId} 가 없다. spaces 로 남은 공간을 다시 본다`,
        "not-agent": `공간 ${spaceId} 는 에이전트가 가진 공간이 아니다. 사용자가 제어권을 가져간 공간은 닫지 않는다`,
        default: `공간 ${spaceId} 는 기본 공간이라 닫지 않는다. 같은 프로필의 다른 호출자가 나눠 쓴다. ` + "pages 로 핸들을 보고 close 로 골라 닫는다",
      }
      throw new UsageError(reasons[refused])
    }

    const res = result.get("res") as Map<string, any> | null
    const noteOthers = () => {
      for (const [id, name, owner] of (result.get("others") ?? []) as [unknown, string, unknown][]) {
        const why = owner === null ? "이름이 같거나 번호만 붙은 공간" : `다른 프로필(${pyStrOf(owner)})의 공간`
        eprint(`공간 ${pyStrOf(id)} 는 닫지 않았다: "${name}" 은 ${why}이다. 이 작업의 open 이 낸 핸들이 ${pyStrOf(id)}: 로 시작할 때만 reset --space-id ${pyStrOf(id)} 로 닫는다`)
      }
    }
    if (res === null) {
      eprint("reset 대상 공간: (공간 없음)")
      noteOthers()
      return null
    }
    // 마지막 줄은 이 공간을 닫았는지 남겼는지다(help 의 계약). 남은 다른 공간의 안내는 그 앞에 낸다
    noteOthers()
    const space = pyStrOf(result.get("space"))
    eprint(`reset 대상 공간: ${space}`)
    const closed = new Set<string>(res.get("closedManagedLabels") || [])
    if (pyTruthy(res.get("closedSpace"))) {
      eprint(`공간 ${space} 를 닫았다`)
    } else {
      // 닫지 못한 것은 오류가 아니다. 사용자의 탭이 남아 있으면 ego 가 공간을 지킨다.
      const left: string[] = []
      if (pyTruthy(res.get("preservedUnmanagedCount"))) left.push(`사용자 탭 ${pyStrOf(res.get("preservedUnmanagedCount"))}개`)
      if (pyTruthy(res.get("keptManagedLabels"))) left.push("소유를 판정하지 못한 page " + (res.get("keptManagedLabels") as string[]).join(", "))
      eprint(`공간 ${space} 는 닫지 않았다: ${left.join(", ") || "남은 탭이 있다"}.` + " 에이전트가 연 page 만 닫았다. 남은 탭은 사용자가 닫는다")
    }
    const lines = (result.get("closing") as [string, string][]).filter(([label]) => closed.has(label)).map(([, line]) => line)
    return lines.join("\n") || null
  }

  dispatch(cmd: string, args: any[]): unknown {
    if (cmd === "open") {
      const url = args[0]
      const timeout = args.length > 1 ? parsePyInt(args[1]) : READY_TIMEOUT_DEFAULT
      // 새 공간은 빈 p1 을 들고 시작하므로, 늘 newPage() 하면 그 p1 이 빈 채로 남는다 (실측).
      // 이 호출이 만든 공간에서만 그것을 쓴다. 이미 있던 공간의 빈 page 는 다른 호출이 about:blank 로 열었거나
      // 주소를 옮기는 중인 것이라, 쓰면 두 호출이 같은 핸들을 받아 서로의 화면을 바꾼다.
      const [want, source] = resolveProfile()
      const body =
        "const began = Date.now();\n" +
        this.spaceJs(want, true) +
        `const blank = ${jd(BLANK_URLS)};\n` +
        // p.url() 은 page.evaluate 를 거치므로 멈춘 page 에서 15초 뒤 던지고,
        // 그 예외가 open 전체를 끝낸다 (실측). tabs() 는 url 을 필드로 실어 주므로
        // evaluate 를 거치지 않는다. 빈 page 재사용은 편의이므로, 훑기가 실패하면
        // 새로 만든다.
        "let page = null;\n" +
        "if (!mine) try {\n" +
        "  for (const t of await task.tabs()) {\n" +
        "    if (t.label && blank.includes(t.url)) { page = task.page(t.label); break; }\n" +
        "  }\n" +
        "} catch (e) { page = null; }\n" +
        "const added = !page;\n" +
        "if (!page) page = await task.newPage();\n" +
        "let timer;\n" +
        "try {\n" +
        // goto 와 로드 대기를 합치면 프로세스의 제한 시간을 넘길 수 있다. 강제로 끝나면 아래 정리가 돌지 않으므로 2초 먼저 그만둔다.
        `  const limit = ${Math.min(waitMs(timeout) + 3000, 2 ** 31 - 1)};\n` +
        "  const late = new Promise((_, reject) => {\n" +
        "    timer = setTimeout(() => reject(new Error('open 이 ' + limit + 'ms 안에 끝나지 않았다')), Math.max(0, limit - (Date.now() - began)));\n" +
        "  });\n" +
        "  await Promise.race([late, (async () => {\n" +
        `  await page.goto(${jd(url)});\n` +
        `  await page.waitForLoadState('load', { timeout: ${timeout} });\n` +
        "  })()]);\n" +
        // 실패하면 부르는 쪽이 핸들을 받지 못하므로 여기서 만든 page 는 여기서 닫는다.
        // 새 공간의 p1 은 닫지 않고 close 를 권하지도 않는다. 에이전트 page 를 다 닫으면 공간의 소유가 사용자로 넘어간다 (실측).
        "} catch (e) {\n" +
        "  let left = !added;\n" +
        "  if (added) try { await page.close(); } catch (_) { left = true; }\n" +
        "  if (!left) throw e;\n" +
        "  throw new Error(((e && e.stack) || e) + '\\n열다 만 page 가 남았다: ' + task.spaceId + ':' + page.label\n" +
        `    + (added ? '. close 로 닫는다' : ${jd(resolveSpace() === null ? ". 이 핸들에 nav 로 다시 연다" : ". 이 핸들에 nav 로 다시 열거나 reset 으로 공간을 닫는다")}));\n` +
        "} finally { clearTimeout(timer); }\n" +
        "__out(task.spaceId + ':' + page.label + '\\t' + prof.id + '\\t' + prof.name\n" +
        "  + '\\t' + spaceName);\n"
      const stripped = pyStrip(this.run(body, timeout))
      const tab = stripped.indexOf("\t")
      const handle = tab < 0 ? stripped : stripped.slice(0, tab)
      const profile = tab < 0 ? "" : stripped.slice(tab + 1)
      if (!handle) throw new DriverError("ego 가 핸들을 내지 않았다")
      // 어느 프로필에서 열렸는지 알린다. 정한 호출과 정하지 않은 호출의 문구를 갈라,
      // 지정을 빠뜨린 것이 출력 목록에서 눈에 띄게 한다.
      const [profId, profName, spaceName] = splitTabs(profile, 2)
      if (profId && source) {
        eprint(`프로필: ${profId} (${profName}) — ${source}; 공간: ${spaceName}`)
      } else if (profId) {
        eprint("경고: 프로필을 정하지 않아 ego 의 기본 프로필로 돈다 " + `(${profId} / ${profName}); 공간: ${spaceName}`)
      }
      return handle
    }

    if (cmd === "nav") {
      const timeout = args.length > 2 ? parsePyInt(args[2]) : READY_TIMEOUT_DEFAULT
      this.run(this.page(args[0]) + `await page.goto(${jd(args[1])});\n` + `await page.waitForLoadState('load', { timeout: ${timeout} });\n` + "__out('');\n", timeout)
      return null
    }

    if (cmd === "js") {
      const code: string = args[1]
      const timeout: bigint | null = args.length > 2 ? args[2] : null
      // 값을 JSON 으로 받아 js_value 로 넘긴다. orca 는 문자열을 따옴표 없이,
      // 객체는 여백 없는 JSON 으로 내므로 그 형식에 맞춘다.
      //
      // evaluate 는 undefined 를 null 로 바꿔 내보내 그 둘을 구분할 수 없다 (실측).
      // orca 는 undefined 에 빈 줄을, null 에 `null` 을 내므로 구분이 필요하다.
      // 그래서 표현식을 페이지 안에서 한 겹 감싸 undefined 인지를 따로 받는다.
      // await 로 감싸므로 Promise 를 내는 표현식도 그대로 값이 온다 (실측).
      //
      // 감싸는 방식은 코드 모양으로 고른다. `a; b` 는 `await (a; b)` 가 되어 문법 오류라
      // 표현식으로 읽히지 않으면 간접 eval 로 돌려 마지막 문장의 값을 얻는다.
      // 판정은 이 Node 안에서 문법만 본다. 페이지에서 한 번 돌려 보고 되풀이하면 부수효과가 겹친다.
      let body =
        `const code = ${jd(code)};\n` +
        "const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;\n" +
        "let asExpression = true;\n" +
        "try { new AsyncFunction('return (' + code + '\\n)'); } catch (e) { asExpression = false; }\n" +
        "const inner = asExpression ? '(' + code + '\\n)' : '(0, eval)(' + JSON.stringify(code) + ')';\n" +
        "const wrapped = '(async () => { const __v = await ' + inner + ';" +
        " return __v === undefined ? { u: true } : { u: false, v: __v }; })()';\n"
      if (timeout === null) {
        body += "const r = await page.evaluate(wrapped);\n"
      } else {
        // evaluate 에는 시간 제한 옵션이 없어 15초에 끝난다 (실측). 페이지 안에서 시작만 해 두고
        // 결과가 올 때까지 waitForFunction 으로 기다리면 제한을 우리가 정한다.
        body +=
          "const key = '__bd_' + Date.now() + '_' + Math.random().toString(36).slice(2);\n" +
          "await page.evaluate('(() => { window[' + JSON.stringify(key) + '] = null;" +
          " Promise.resolve(' + wrapped + ').then(" +
          "(r) => { window[' + JSON.stringify(key) + '] = { ok: true, r: r }; }," +
          " (e) => { window[' + JSON.stringify(key) + '] = { ok: false, e: String((e && e.stack) || e) }; });" +
          " return 1; })()');\n" +
          "await page.waitForFunction('window[' + JSON.stringify(key) + '] !== null', undefined, " +
          `{ timeout: ${timeout} });\n` +
          "const d = await page.evaluate('(() => { const d = window[' + JSON.stringify(key) + '];" +
          " delete window[' + JSON.stringify(key) + ']; return d; })()');\n" +
          "if (!d.ok) throw new Error(d.e);\n" +
          "const r = d.r;\n"
      }
      let raw: string
      try {
        raw = this.run(this.page(args[0]) + body + "__out(r.u ? '' : JSON.stringify(r.v));\n", timeout ?? 15000n)
      } catch (error) {
        if (error instanceof DriverError) {
          if (timeout === null && error.message.includes("page.evaluate timed out")) {
            throw new DriverError("표현식이 15초 안에 끝나지 않았다. 더 걸리는 비동기 표현식은 " + "--timeout <ms> 를 준다.\n" + error.message)
          }
          if (timeout !== null && error.message.includes("timed out")) {
            throw new DriverError(`표현식이 --timeout ${timeout}ms 안에 끝나지 않았다. ` + "페이지 안에서는 계속 돌고 있을 수 있다.\n" + error.message)
          }
        }
        throw error
      }
      const result = jsonResultLine(raw)
      if (!result) return ""
      try {
        return jsValue(loadJson(result))
      } catch (error) {
        if (error instanceof JsonDecodeError) return raw.replace(/\n+$/, "")
        throw error
      }
    }

    if (cmd === "click" || cmd === "hover" || cmd === "drag") {
      // 합성 이벤트가 아니라 CDP 입력이라 setPointerCapture 와 자동 재생 제한이 그대로 통한다.
      // 좌표는 CSS 픽셀이다.
      const coords: PyFloat[] = args.slice(1, -1)
      const button: string = args[args.length - 1]
      const c = coords.map((v) => pyFloatStr(v.value))
      let action: string
      if (cmd === "click") {
        action = `await page.mouse.click(${c[0]}, ${c[1]}, ` + `{ button: ${jd(button)} });\n`
      } else if (cmd === "hover") {
        action = `await page.mouse.move(${c[0]}, ${c[1]});\n`
      } else {
        const b = jd(button)
        action =
          `await page.mouse.move(${c[0]}, ${c[1]});\n` +
          `await page.mouse.down({ button: ${b} });\n` +
          `await page.mouse.move(${c[2]}, ${c[3]}, { steps: 10 });\n` +
          `await page.mouse.up({ button: ${b} });\n`
      }
      this.run(this.page(args[0]) + action + "__out('');\n")
      return null
    }

    if (cmd === "upload") {
      const [handle, selector, files] = args
      this.run(this.page(handle) + `await page.setInputFiles(${jd(selector)}, ${jd(files)});\n` + "__out('');\n")
      return null
    }

    if (cmd === "drop-file") {
      const [handle, x, y, files] = args
      this.run(
        this.page(handle) +
          `const params = { x: ${x}, y: ${y}, data: { items: [], files: ${jd(files)}, dragOperationsMask: 1 } };\n` +
          'for (const type of ["dragEnter", "dragOver", "drop"]) {\n' +
          '  await page.cdp("Input.dispatchDragEvent", { ...params, type });\n' +
          "}\n" +
          "__out('');\n",
      )
      return null
    }

    if (cmd === "waitjs") {
      const timeout = args.length > 2 ? parsePyInt(args[2]) : WAIT_TIMEOUT_DEFAULT
      // 폴링으로 대신하지 않고 ego 의 대기 API 를 쓴다. 인자 순서는 Playwright 와 같아
      // 페이지 인자가 없으면 undefined 를 먼저 넘긴다.
      this.run(this.page(args[0]) + `await page.waitForFunction(${jd(args[1])}, undefined, ` + `{ timeout: ${timeout} });\n` + "__out('');\n", timeout)
      return null
    }

    if (cmd === "ready") {
      const timeout = args.length > 1 ? parsePyInt(args[1]) : READY_TIMEOUT_DEFAULT
      this.run(this.page(args[0]) + `await page.waitForLoadState('load', { timeout: ${timeout} });\n` + "__out('');\n", timeout)
      return null
    }

    if (cmd === "url") return pyStrip(this.run(this.page(args[0]) + "__out(await page.url());\n"))

    if (cmd === "snap") return this.run(this.page(args[0]) + "__out(await page.snapshot());\n").replace(/\n+$/, "")

    if (cmd === "shot") {
      const out: string = args[1] ?? "/tmp/ego-shot.png"
      // --size 는 같은 스크립트 안에서 CDP 로 크기를 건 뒤 찍는다. 호출이 끝나면 풀리므로 되돌리지 않는다
      const size = args[2] ? `await page.cdp("Emulation.setDeviceMetricsOverride", { width: ${args[2][0]}, height: ${args[2][1]}, deviceScaleFactor: 1, mobile: false });\n` : ""
      this.run(this.page(args[0]) + size + `await page.screenshot({ path: ${jd(out)} });\n` + "__out('');\n")
      return out
    }

    if (cmd === "close") {
      this.run(this.page(args[0]) + "await page.close();\n" + "__out('');\n")
      return null
    }

    if (cmd === "pages") {
      // 핸들은 open 만 낸다. budget 이 차면 open 이 막히므로 닫을 것을 고르려면
      // 핸들이 따로 필요하다. 여기서 같은 형식의 핸들을 내 close, nav, js 에 그대로 쓴다.
      // url 은 tabs() 가 필드로 실어 주므로 멈춘 page 도 걸리지 않는다.
      // openedBy 를 함께 내, reset 이 무엇을 닫을지 실행 전에 이 목록으로 본다.
      const out = this.run(
        this.spaceJs(this.want(args), false) +
          "const out = [];\n" +
          "if (task) for (const t of await task.tabs()) {\n" +
          "  if (!t.label) continue;\n" +
          "  out.push(task.spaceId + ':' + t.label + '\\t' + (t.openedBy || 'unknown')\n" +
          "    + '\\t' + (t.url || ''));\n" +
          "}\n" +
          "__out(out.join('\\n'));\n",
      ).replace(/\n+$/, "")
      return out || null
    }

    if (cmd === "spaces") {
      // 작업이 끝났는데 남은 공간을 찾는 명령이다. 에이전트가 가진 공간만 낸다.
      // 사용자가 제어권을 가져간 공간(ownership 이 agent 가 아닌 것)은 닫을 수 없으므로 뺀다.
      // page 수는 tabs() 로 센다. 이 값은 evaluate 를 거치지 않아 멈춘 page 가 있어도 걸리지 않는다.
      const prefix: string = args.length > 0 ? args[0] : ""
      const out = this.run(
        `const prefix = ${jd(prefix)};\n` +
          "const out = [];\n" +
          "for (const s of await listTaskSpaces()) {\n" +
          "  if (s.ownership !== 'agent' || !s.name.startsWith(prefix)) continue;\n" +
          "  let count = '?';\n" +
          "  try { count = String((await (await taskSpace(s.id)).tabs()).length); } catch (e) {}\n" +
          "  out.push(s.id + '\\t' + s.name + '\\t' + count);\n" +
          "}\n" +
          "__out(out.join('\\n'));\n",
      ).replace(/\n+$/, "")
      return out || null
    }

    if (cmd === "reset") return this.reset(args)

    throw new UsageError(`ego 백엔드가 '${cmd}' 를 다루지 않는다`)
  }
}

// str.split("\t", maxsplit) 로 나눈 앞 maxsplit+1 개. 모자라면 빈 문자열로 채우지 않고 던진다(언패킹 실패)
function splitTabs(text: string, maxsplit: number): string[] {
  const parts: string[] = []
  let rest = text
  for (let i = 0; i < maxsplit; i++) {
    const at = rest.indexOf("\t")
    if (at < 0) break
    parts.push(rest.slice(0, at))
    rest = rest.slice(at + 1)
  }
  parts.push(rest)
  if (parts.length !== maxsplit + 1) throw new Error("not enough values to unpack")
  return parts
}
