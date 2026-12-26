// 도우미를 빠뜨린 새 테스트가 실제 홈의 대화 기록을 읽거나 지우지 못하게, 테스트 파일의 import 를 따라가 검사한다. 프로세스를 띄우지 않는다.
// 기록을 지우는 단계(loop/steps/session-reclaim.ts)에 import 로 닿는 테스트는 홈을 임시 폴더로 바꾸는 session-env.ts 에도 닿아야 한다.
// 루프 진입점(loop/orch-loop.ts)이 그 단계를 불러오므로 루프 틱을 부를 수 있는 테스트가 모두 든다.
// 이 검사는 CI 와 전체 실행에서 돌고, `run-tests.ts --changed` 도 skills, extensions, modules, scripts 의 .ts 가 바뀌면 고른다(scripts/test-runner/test-select.ts).
// 한계: 새 파일을 한 번도 검사하지 않고 `node --test` 로 직접 돌리는 순간은 막지 못한다.
// 경로를 변수로 이어 불러오는 import() 는 따라가지 못한다.
import assert from "node:assert/strict"
import { existsSync, globSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { test } from "node:test"

const REPO = resolve(import.meta.dirname, "../../../..")
const RECLAIM = "skills/orch/scripts/loop/steps/session-reclaim.ts"
// 도우미가 홈을 바꾸는지 보려고 가짜 홈을 먼저 넣은 뒤 도우미를 import() 로 부른다. 도우미보다 먼저 단계를 부르지 않는다
const LAZY_ON_PURPOSE = ["skills/orch/scripts/loop/orch-loop-session-home.spec.ts"]
const SESSION_ENV_FILE = "skills/orch/tests/helpers/session-env.ts"

// 실행 때 불러오는 상대 경로. 타입만 가져오는 import 는 지워지므로 뺀다.
// 본문에서 부르는 import() 는 단계에 닿는 길로는 세고, 홈을 바꾸는 길로는 세지 않는다. 부르기 전에는 홈이 그대로다
export function importsOf(source: string): { fixed: string[]; lazy: string[] } {
  const code = source.replace(/^\s*\/\/.*$/gm, "")
  const fixed = [...code.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^"';]*?\bfrom\s*)?["'](\.[^"'\n]+)["']/gm)].map((m) => m[1])
  const lazy = [...code.matchAll(/\bimport\(\s*["'](\.[^"'\n]+)["']/g)].map((m) => m[1])
  return { fixed, lazy }
}

type Imports = ReturnType<typeof importsOf>

function reaches(from: string, target: string, imports: (file: string) => Imports, lazy: boolean): boolean {
  const seen = new Set([from])
  for (const file of seen) {
    if (file === target) return true
    const found = imports(file)
    for (const path of lazy ? [...found.fixed, ...found.lazy] : found.fixed) seen.add(join(dirname(file), path))
  }
  return false
}

// 단계에 닿으면서 홈을 바꾸지 않는 테스트 파일
export function unguarded(specs: string[], imports: (file: string) => Imports): string[] {
  return specs.filter((spec) => reaches(spec, RECLAIM, imports, true) && !reaches(spec, SESSION_ENV_FILE, imports, false))
}

const cache = new Map<string, Imports>()

function readImports(file: string): Imports {
  let found = cache.get(file)
  if (!found) {
    const path = join(REPO, file)
    found = existsSync(path) ? importsOf(readFileSync(path, "utf8")) : { fixed: [], lazy: [] }
    cache.set(file, found)
  }
  return found
}

test("대화 기록을 지우는 단계에 닿는 테스트는 모두 홈을 임시 폴더로 바꾼다", () => {
  const specs = ["skills", "extensions", "modules", "scripts"]
    .flatMap((dir) => globSync(`${dir}/**/*.spec.ts`, { cwd: REPO, exclude: (name) => name === "node_modules" }))
    .map((file) => relative(REPO, join(REPO, file)))
  // 경로가 바뀌어 아무것도 세지 않게 된 검사가 통과하지 않게 한다
  assert.ok(specs.some((spec) => spec.endsWith("/orch-loop-ci.spec.ts") && reaches(spec, RECLAIM, readImports, true)))
  assert.deepEqual(unguarded(specs, readImports), LAZY_ON_PURPOSE, "목록에 새로 나온 테스트에 session-env.ts 를 맨 먼저 불러오는 줄을 더한다. 빠지면 직접 돌릴 때 실제 홈의 대화 기록을 지울 수 있다")
})

test("도우미 없이 단계나 루프 진입점을 불러오는 테스트를 찾아낸다", () => {
  const loop = "skills/orch/scripts/loop/orch-loop.ts"
  const files: Record<string, string> = {
    [loop]: 'import { reclaimSessions } from "./steps/session-reclaim.ts"',
    "skills/orch/tests/helpers/in-process.ts": 'import "./session-env.ts"',
    "skills/orch/scripts/loop/bare.spec.ts": 'import {\n  main,\n} from "./orch-loop.ts"',
    "skills/orch/scripts/loop/lazy.spec.ts": 'const { main } = await import("./orch-loop.ts")',
    "skills/orch/scripts/loop/late.spec.ts": 'import { main } from "./orch-loop.ts"\nawait import("../../tests/helpers/session-env.ts")',
    "skills/orch/scripts/loop/comment.spec.ts": 'import { main } from "./orch-loop.ts"\n// import "../../tests/helpers/session-env.ts"',
    "skills/orch/scripts/loop/typed.spec.ts": 'import type { TickKind } from "./orch-loop.ts"',
    "skills/orch/scripts/loop/safe.spec.ts": 'import { main } from "./orch-loop.ts"\nimport { inProcess } from "../../tests/helpers/in-process.ts"',
  }
  const specs = Object.keys(files).filter((file) => file.endsWith(".spec.ts"))
  assert.deepEqual(
    unguarded(specs, (file) => importsOf(files[file] ?? "")).map((file) => file.split("/").at(-1)),
    ["bare.spec.ts", "lazy.spec.ts", "late.spec.ts", "comment.spec.ts"],
  )
})
