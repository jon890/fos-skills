// 이 저장소 밖에 따로 놓이는 폴더가 그 폴더 밖을 상대 경로로 import 하지 못하게 막는다.
// 팀 저장소에서는 폴더 배치가 달라(korean-check, content-preview 는 심볼릭 링크) 밖을 가리키는 상대 경로가 다른 곳을 가리킨다.
// machine-cleanup 은 홈서버로 자기 폴더의 스크립트만 보낸다.
// 그 밖의 플러그인 스킬은 modules/ 를 바로 import 하므로 kit 복사본을 두지 않는다(docs/features/repo/node-runtime/design.md DECISION14).

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { describe, it } from "node:test"
import { tempDir } from "../../modules/testkit/temp.ts"
import { kitCopies } from "../repo-checks/sync-kit.ts"
import { sharedSkills } from "./export-lists.ts"
import { SKILL_ROOTS } from "../lib/skill_paths.ts"

const EXTENSIONS = /\.(?:ts|mts|cts|js|mjs|cjs)$/
const SKIP_DIRS = new Set(["node_modules", ".git"])

// 각 꼴에서 `.` 로 시작하는 경로 문자열을 잡는다
const SPECIFIER_PATTERNS = [
  /\bfrom\s*(['"`])(\.[^'"`]*)\1/g, // import ... from, export ... from
  /\bimport\s*(['"`])(\.[^'"`]*)\1/g, // 부수 효과 import
  /\bimport\s*\(\s*(['"`])(\.[^'"`]*)\1/g, // 동적 import
  /\brequire\s*\(\s*(['"`])(\.[^'"`]*)\1/g,
  /\bnew\s+URL\s*\(\s*(['"`])(\.[^'"`]*)\1\s*,\s*import\.meta\.url/g,
]

function sourceFiles(dir: string): string[] {
  const found: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (SKIP_DIRS.has(name)) continue
    if (statSync(path).isDirectory()) found.push(...sourceFiles(path))
    else if (EXTENSIONS.test(name)) found.push(path)
  }
  return found
}

// folders 는 root 기준 상대 경로다. `<저장소 상대 파일>: <import 경로>` 를 모은다
export function outsideImports(root: string, folders: string[]): string[] {
  const outside: string[] = []
  for (const folder of folders) {
    const base = resolve(root, folder)
    for (const file of sourceFiles(base)) {
      const text = readFileSync(file, "utf8")
      for (const pattern of SPECIFIER_PATTERNS) {
        for (const match of text.matchAll(pattern)) {
          const specifier = match[2]
          const rel = relative(base, resolve(dirname(file), specifier))
          if (rel === ".." || rel.startsWith("../")) outside.push(`${relative(root, file)}: ${specifier}`)
        }
      }
    }
  }
  return outside
}

// scripts/team-export/export-to-team.ts 의 SHARED_SKILLS 를 읽어 폴더로 바꾼다. 찾지 못한 이름이 있으면 던진다
export function exportedFolders(root: string): string[] {
  const names = sharedSkills(readFileSync(join(root, "scripts/team-export/export-to-team.ts"), "utf8"))
  if (!names) throw new Error("export-to-team.ts 에서 SHARED_SKILLS 를 찾지 못했다")
  const folders: string[] = []
  for (const name of names) {
    const found = SKILL_ROOTS.map((r) => `${r}/${name}`).find((p) => existsSync(join(root, p)))
    if (!found) throw new Error(`내보내는 스킬 폴더가 없다: ${name} (${SKILL_ROOTS.join(", ")} 에서 찾았다)`)
    folders.push(found)
  }
  return folders
}

const REPO_ROOT = join(import.meta.dirname, "..", "..")
// 팀 저장소로 내보내지 않지만 scripts/ 만 따로 보내 돌리는 폴더(skills/machine-cleanup/scripts/remote.ts)
const SENT_ALONE = ["skills/machine-cleanup/scripts"]

function write(root: string, file: string, text: string): void {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

describe("내보내는 폴더의 바깥 import", () => {
  it("저장소의 내보내는 폴더는 밖을 import 하지 않는다", () => {
    assert.deepEqual(outsideImports(REPO_ROOT, exportedFolders(REPO_ROOT)), [])
  })

  it("홈서버로 보내는 스크립트는 자기 폴더 밖을 import 하지 않는다", () => {
    assert.deepEqual(outsideImports(REPO_ROOT, SENT_ALONE), [])
  })

  it("kit 복사본은 밖을 import 하지 못하는 폴더에만 있다. 나머지 스킬은 modules/ 를 바로 import 한다", () => {
    const folders = [...exportedFolders(REPO_ROOT), ...SENT_ALONE]
    const extra = kitCopies(REPO_ROOT).filter(({ copy }) => !folders.some((folder) => copy.startsWith(`${folder}/`)))
    assert.deepEqual(
      extra.map(({ copy }) => copy),
      [],
    )
  })

  it("내보내지 않는 스킬의 스크립트는 자기 폴더와 modules/ 만 import 한다. 다른 스킬의 파일은 import 하지 않는다", () => {
    const alone = new Set(exportedFolders(REPO_ROOT))
    const folders = readdirSync(join(REPO_ROOT, "skills"))
      .map((name) => `skills/${name}`)
      .filter((folder) => !alone.has(folder) && folder !== "skills/orch" && existsSync(join(REPO_ROOT, folder, "scripts")))
    const others = folders.flatMap((folder) =>
      outsideImports(REPO_ROOT, [folder]).filter((line) => {
        const [file, specifier] = line.split(": ")
        if (file.endsWith(".spec.ts") || file.includes("/tests/")) return false
        return !relative(REPO_ROOT, resolve(REPO_ROOT, dirname(file), specifier)).startsWith("modules/")
      }),
    )
    assert.ok(folders.includes("skills/report"))
    assert.deepEqual(others, [])
  })

  const forms: [string, string][] = [
    ["import from", "import { a } from '../../out/x.ts'"],
    ["여러 줄 import", "import {\n  a,\n  b,\n} from '../../out/x.ts'"],
    ["export from", "export { a } from '../../out/x.ts'"],
    ["부수 효과 import", "import '../../out/x.ts'"],
    ["동적 import", "const m = await import('../../out/x.ts')"],
    ["require", "const m = require('../../out/x.cjs')"],
    ["new URL", "const u = new URL('../../out/x.json', import.meta.url)"],
  ]
  for (const [name, line] of forms) {
    it(`${name}: 밖을 가리키면 잡고 안을 가리키면 잡지 않는다`, () => {
      const root = tempDir()
      write(root, "skills/demo/scripts/a.ts", `${line}\n`)
      assert.equal(outsideImports(root, ["skills/demo"]).length, 1)
      write(root, "skills/demo/scripts/a.ts", `${line.replaceAll("../../out/", "../lib/")}\n`)
      assert.deepEqual(outsideImports(root, ["skills/demo"]), [])
    })
  }

  it("확장자마다 읽는다", () => {
    const root = tempDir()
    for (const ext of ["ts", "mts", "cts", "js", "mjs", "cjs"]) write(root, `skills/demo/a.${ext}`, "import '../x'\n")
    write(root, "skills/demo/a.md", "import '../x'\n")
    assert.equal(outsideImports(root, ["skills/demo"]).length, 6)
  })

  it("보고 줄은 저장소 상대 파일과 경로를 적는다", () => {
    const root = tempDir()
    write(root, "tools/t/a.ts", "import '../x.ts'\n")
    assert.deepEqual(outsideImports(root, ["tools/t"]), ["tools/t/a.ts: ../x.ts"])
  })

  it("exportedFolders 는 두 종류의 따옴표로 적힌 목록에서 폴더를 고른다", () => {
    const root = tempDir()
    write(root, "scripts/team-export/export-to-team.ts", `export const SHARED_SKILLS = ["alpha", 'beta']\n`)
    mkdirSync(join(root, "skills/alpha"), { recursive: true })
    mkdirSync(join(root, "export-only-skills/beta"), { recursive: true })
    assert.deepEqual(exportedFolders(root), ["skills/alpha", "export-only-skills/beta"])
  })

  it("목록 안의 주석은 이름으로 읽지 않고, 주석의 ] 에서 목록을 끊지 않는다", () => {
    const list = `export const SHARED_SKILLS = [\n  "alpha", // "old" 를 대신한다\n  // "paused",\n  // [메모]\n  "beta",\n]\n`
    assert.deepEqual(sharedSkills(list), ["alpha", "beta"])
  })

  it("목록의 폴더가 없으면 exportedFolders 가 던진다", () => {
    const root = tempDir()
    write(root, "scripts/team-export/export-to-team.ts", "export const SHARED_SKILLS = ['missing']\n")
    assert.throws(() => exportedFolders(root), /missing/)
  })
})
