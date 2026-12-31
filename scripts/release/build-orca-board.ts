// 새 디렉터리만 받는다. 패널에는 순수 모듈만 복사하고 Node 진입점은 각각 독립된 ES 모듈로 묶는다.
import { createRequire, isBuiltin } from "node:module"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const out = resolve(process.argv[2])
const project = "extensions/orca-work-board"
const queries = "skills/orch/scripts/lib/board-queries"
mkdirSync(out)
mkdirSync(join(out, "src"))
copyFileSync(join(project, "orca-plugin.json"), join(out, "orca-plugin.json"))
mkdirSync(join(out, "src/preview"))
copyFileSync("modules/work-board/preview/compare.ts", join(out, "src/preview/compare.ts"))
for (const file of ["panel.ts", "selection.ts"]) copyFileSync(join("modules/work-board", file), join(out, "src", file === "panel.ts" ? "model.ts" : file))
for (const file of ["panel.tsx", "panel.check.ts", "protocol.ts", "panel.test.tsx", "worker.test.ts"]) {
  const source = readFileSync(join(project, "src", file.replace(".test.", ".cases.")), "utf8")
  writeFileSync(
    join(out, "src", file),
    source.replace("./worker.ts", "./worker.mjs").replaceAll("../../../modules/work-board/selection.ts", "./selection.ts").replaceAll("../../../modules/work-board/panel.ts", "./model.ts"),
  )
}

// 빌드 도구만 임시 npm 경로에서 찾는다. 설치 폴더에 npm이나 node_modules가 필요하지 않다.
const binary = execFileSync("npx", ["-y", "--package=esbuild@0.25.12", "which", "esbuild"], { encoding: "utf8" }).trim()
const builder = createRequire(binary)("esbuild")
type Load = { onLoad(options: { filter: RegExp }, callback: (args: { path: string }) => { contents: string; loader: "ts" }): void }
const bundle = await builder.build({
  metafile: true,
  entryPoints: [join(project, "src/worker.ts"), join(queries, "runtime-thread.ts")],
  banner: { js: 'import { createRequire as nodeRequire } from "node:module"; const require=nodeRequire(import.meta.url)' },
  entryNames: "[name]",
  platform: "node",
  format: "esm",
  bundle: true,
  target: "node22",
  outExtension: { ".js": ".mjs" },
  outdir: join(out, "src"),
  // 묶인 모듈이 스스로 CLI 진입점이라고 판단해 실행되지 않게 한다.
  define: { "import.meta.main": "false", "process.argv": "[]" },
  plugins: [
    {
      name: "read-only",
      setup(build: Load) {
        build.onLoad({ filter: /\/lib\/(spec\/spec-frontmatter|folder-place)\.ts$/ }, ({ path }) => {
          const original = readFileSync(path, "utf8")
          // 일반 설치본의 지연 로딩은 묶는 시점에 해결한다. 이동 중인 폴더의 복구는 조회가 맡지 않는다.
          const contents = path.endsWith("folder-place.ts")
            ? original.replace(/function finishDead\(main: string\): boolean \{[^]*?\n\}/, "function finishDead(): boolean { throw new StateUnavailable('작업 폴더 이동 중') }")
            : original.replace(
                "const load = createRequire(import.meta.url)",
                'import * as yamlModule from "yaml"\nimport * as zodModule from "zod"\nconst load = (name:string)=>name==="yaml"?yamlModule:zodModule',
              )
          if (original === contents) throw new Error("설치 묶음의 지연 로딩 경로를 확인하세요.")
          return { contents, loader: "ts" }
        })
      },
    },
  ],
})

for (const output of Object.values<{ imports: { path: string; external: boolean }[] }>(bundle.metafile.outputs)) {
  for (const entry of output.imports) if (entry.external && !isBuiltin(entry.path)) throw new Error("설치 폴더 밖의 의존성: " + entry.path)
}
