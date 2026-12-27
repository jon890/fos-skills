// 테스트 프로세스가 실제 사용자 홈의 작업 폴더(`.orch`, `.foreman`)에 쓰지 못하게 막는다. 평소 실행은 그대로 쓴다.
// 보드 위치는 git 밖 폴더에서 홈으로 정해진다(modules/work-board/path.ts 의 boardRoot). 테스트가 git 저장소가 아닌 임시 폴더를
// 저장소로 넘기면 사용자의 홈 보드가 바뀐다. scripts/run-tests.ts 는 임시 홈을 주지만 테스트 파일을 직접 돌리면 거치지 않는다.
//
// 테스트인지는 아래 하나라도 맞으면 그렇다고 본다. 조건은 isTestProcess 한곳에만 둔다.
//   NODE_TEST_CONTEXT      `node --test` 가 테스트 파일을 돌리는 자식에 넣는다. 그 자식이 띄운 프로세스도 물려받는다
//   execArgv 의 --test      `node --test --test-isolation=none` 은 자식을 띄우지 않아 위 변수가 없다
//   argv[1] 이 *.spec.ts 꼴  `node <파일>.spec.ts` 로 직접 돌리면 Node 가 남기는 값이 없다(`.test.ts` 도 같다)
//   TEST_MARK 환경 변수       위 조건에 맞은 프로세스가 이 모듈을 읽을 때 넣어 자식에게 물려준다
// 판별하지 못하는 길: 부모가 환경 변수를 비우고 띄운 자식, 직접 실행한 테스트가 이 모듈을 읽지 않은 채 띄운 자식.
//
// 실제 홈은 os.userInfo().homedir 다. HOME 을 임시 폴더로 바꾼 테스트는 그 임시 홈에 그대로 쓴다.
import { realpathSync } from "node:fs"
import { userInfo } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"

export const TEST_MARK = "FOS_SKILLS_TEST_PROCESS"

export type ProcessShape = { argv: readonly string[]; execArgv: readonly string[]; env: Readonly<Record<string, string | undefined>> }

export function isTestProcess(shape: ProcessShape): boolean {
  if (shape.env.NODE_TEST_CONTEXT || shape.env[TEST_MARK]) return true
  if (shape.execArgv.includes("--test")) return true
  return /\.(spec|test)\.[cm]?[jt]sx?$/.test(shape.argv[1] ?? "")
}

// 읽을 때 한 번 정한다. 테스트가 도중에 환경 변수를 비우거나 바꿔도 풀리지 않는다
const TEST_PROCESS = isTestProcess(process)
if (TEST_PROCESS) process.env[TEST_MARK] = "1"

// 사용자 기록이 없는 uid 로 도는 컨테이너에서는 userInfo 가 던진다. 비교할 실제 홈이 없으므로 막지 않는다
function accountHome(): string | null {
  try {
    return userInfo().homedir || null
  } catch {
    return null
  }
}

// 가짜 홈과 프로세스 꼴로 보호를 확인하는 자리다. 실제 홈에 쓰기를 시도하지 않고 테스트하려는 것이다. action 은 동기 함수다
let given: { home: string; shape: ProcessShape } | null = null
export function withRealHome<T>(home: string, shape: ProcessShape, action: () => T): T {
  const before = given
  given = { home, shape }
  try {
    return action()
  } finally {
    given = before
  }
}

// 아직 없는 폴더는 있는 조상까지만 실경로로 바꾼다. macOS 의 /var 와 /private/var, 링크로 걸린 홈을 같은 곳으로 본다
function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder)
  } catch {
    const parent = dirname(folder)
    return parent === folder ? folder : join(realFolder(parent), basename(folder))
  }
}

// 이 폴더는 orch 를 import 할 수 없어 이름을 따로 적는다. 원본은 skills/orch/scripts/lib/work-folder.ts 다
const FOLDERS = [".orch", ".foreman"]

// target 에 쓰기 전에 부른다. 테스트가 실제 홈의 작업 폴더 아래에 쓰려는 것이면 던진다
export function refuseRealHomeInTest(target: string): void {
  if (!(given ? isTestProcess(given.shape) : TEST_PROCESS)) return
  const home = given ? given.home : accountHome()
  if (!home) return
  const folder = realFolder(dirname(resolve(target)))
  const root = FOLDERS.map((name) => realFolder(join(home, name))).find((one) => folder === one || folder.startsWith(one + sep))
  if (root === undefined) return
  throw new Error(
    `테스트가 실제 홈의 ${root} 에 쓰려고 해서 막았다: ${target}\n` +
      "고치는 법: 저장소로 넘기는 임시 폴더를 git 저장소로 만들거나(git 가짜의 init, withGitTop) HOME 을 임시 폴더로 바꾼다",
  )
}
