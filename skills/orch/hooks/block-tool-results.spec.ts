// worker 와 메인 코디네이터 터미널이 Claude 가 저장한 도구 출력을 셸로 읽는 것만 막고, 글로 나온 경로와 저장소 안의 같은 이름 폴더와 사람이 앞에 있는 터미널은 통과시키는지 본다.
// 가짜 orca 는 이 프로세스에서 평가한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { registerRun } from "../scripts/lib/coordinator/loop.ts"
import type { RunOptions, Runner } from "../scripts/lib/proc.ts"
import { fakeBin, type FakeBin } from "../tests/fixtures/fake-bin.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoRunner } from "../tests/helpers/repo-git.ts"
import { main } from "./block-tool-results.ts"

const WORKER = "term_worker"
const MAIN = "term_main"
const SESSION = "projects/-work-repo/0000-session"
let root: string
let home: string
let repo: string
// 설정 폴더의 projects 가 가리키는 실제 폴더
let shared: string
let orca: FakeBin
let broken: FakeBin

const workersOf = (...handles: string[]) => ({
  args: ["worker-list"],
  stdout: JSON.stringify({ ok: true, result: { workers: handles.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: "ctx_test", runId: "run" })), page: {}, scope: { source: "all" } } }),
})

const runsOf = (...runs: [string, string][]) => ({ args: ["run-list"], stdout: JSON.stringify({ ok: true, result: { runs: runs.map(([id, coordinator_handle]) => ({ id, coordinator_handle })) } }) })

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tool-results-")))
  home = join(root, "home")
  repo = join(root, "repo")
  shared = join(root, "shared-history")
  mkdirSync(join(home, ".claude"), { recursive: true })
  mkdirSync(join(shared, "-work-repo/0000-session/tool-results"), { recursive: true })
  symlinkSync(shared, join(home, ".claude/projects"))
  mkdirSync(join(root, "other-profile"))
  symlinkSync(shared, join(root, "other-profile/projects"))
  mkdirSync(join(repo, ".git"), { recursive: true })
  orca = fakeBin(root, "fake-orca", [workersOf(WORKER), runsOf(["run_main", MAIN])])
  broken = fakeBin(root, "broken-orca", [
    { args: ["worker-list"], stdout: "", code: 1 },
    { args: ["run-list"], stdout: "", code: 1 },
  ])
})
after(() => rmSync(root, { recursive: true, force: true }))

const inputOf = (command: string, tool = "Bash") => JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: repo })

type Scene = { handle?: string; bin?: FakeBin; env?: Record<string, string | undefined> }

function sceneOf({ handle = WORKER, bin = orca, env = {} }: Scene) {
  const runner = (argv: string[], opts: RunOptions, refuse: Runner) => (argv[0] === bin.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse))
  return { cwd: repo, env: { HOME: home, CLAUDE_CONFIG_DIR: undefined, CLAUDE_PROJECT_DIR: undefined, ORCH_DIR: undefined, ORCA: bin.path, ORCA_TERMINAL_HANDLE: handle, ...env }, runner }
}

async function reasonOf(input: string, scene: Scene = {}): Promise<string> {
  const { code, stdout } = await inProcess(() => main(() => input), sceneOf(scene))
  assert.equal(code, 0)
  if (stdout === "") return ""
  const { permissionDecision, permissionDecisionReason } = JSON.parse(stdout).hookSpecificOutput
  assert.equal(permissionDecision, "deny")
  return permissionDecisionReason
}

// 명령 속 <설정> 은 설정 폴더, <출력> 은 그 아래 tool-results, <실제> 는 심볼릭 링크를 푼 projects, <다른 프로필> 은 같은 폴더를 가리키는 다른 설정 폴더로 바꾼다
const fill = (command: string) =>
  command.replaceAll("<출력>", `<설정>/${SESSION}/tool-results`).replaceAll("<설정>", join(home, ".claude")).replaceAll("<실제>", shared).replaceAll("<다른 프로필>", join(root, "other-profile"))

const STUCK = 'D="<출력>"; sed -n \'1,40p\' "$D/abc.txt"'

describe("worker 가 저장된 도구 출력을 셸로 읽는 명령", () => {
  for (const [name, command] of [
    ["폴더를 변수에 넣고 이어 쓴 sed", STUCK],
    ["파일을 변수에 넣은 grep", 'f="<출력>/abc.txt"; grep -n x "$f"'],
    ["경로를 그대로 적은 cat", "cat <출력>/abc.txt"],
    ["물결표로 적은 경로", `head -5 ~/.claude/${SESSION}/tool-results/abc.txt`],
    ["HOME 으로 적은 경로", `tail "\${HOME}/.claude/${SESSION}/tool-results/abc.txt"`],
    ["이어 붙인 변수", 'f=<출력>; f+=/abc.txt; wc -l "$f"'],
    ["export 로 대입한 변수", "export D=<출력>\nls $D"],
    ["폴더 전체 검색", "rg -n x <출력>"],
    ["glob 으로 고른 세션", "grep x <설정>/projects/*/*/tool-results/*.txt"],
    ["표준 입력으로 받은 파일", "wc -l < <출력>/abc.txt"],
    ["반복문에 물린 표준 입력", 'f=<출력>/abc.txt; while read -r l; do echo "$l"; done <"$f"'],
    ["큰따옴표 속 명령 치환", 'echo "$(sed -n 1p <출력>/abc.txt)"'],
    ["sh -c 의 글", 'f=<출력>/abc.txt; bash -c "sed -n 1p $f"'],
    ["파이프의 앞", "cat <출력>/abc.txt | sort"],
    ["이어 쓴 뒤 명령", "git status && timeout 5 jq . <출력>/abc.json"],
    ["옵션에 붙은 경로", "sort --files0-from=<출력>/abc.txt"],
    ["for 의 목록", 'for f in <출력>/*.txt; do head "$f"; done'],
    ["세션 폴더로 옮긴 뒤의 상대 경로", `cd <설정>/${SESSION} && cat tool-results/abc.txt`],
    ["심볼릭 링크를 푼 경로", "cat <실제>/-work-repo/0000-session/tool-results/abc.txt"],
    ["다른 심볼릭 링크를 거친 경로", `cat <다른 프로필>/${SESSION}/tool-results/abc.txt`],
    ["세션 폴더로 옮긴 뒤 괄호 안의 상대 경로", `cd <설정>/${SESSION}; (cat tool-results/abc.txt)`],
    ["위 폴더에서 find 로 고른 파일", "find <설정>/projects -path '*/tool-results/*' -name abc.txt -exec sed -n 1,40p {} +"],
    ["위 폴더에서 glob 으로 고른 검색", "rg x <설정>/projects --glob='**/tool-results/*.txt'"],
    ["옮겨 간 projects 에서 glob 으로 고른 검색", "cd <설정>/projects && rg foo -g '**/tool-results/*.txt'"],
    ["숫자를 찾는 grep", 'f=<출력>/abc.txt; grep -c 404 "$f"'],
    ["개수를 준 grep", 'f=<출력>/abc.txt; grep -A 3 -m 1 x "$f"'],
    ["검색어를 옵션으로 준 grep", 'f=<출력>/abc.txt; grep -ne x "$f"'],
    ["for 로 바꾸는 검색어", 'f=<출력>/abc.txt; for p in foo bar; do grep -n "$p" "$f"; done'],
    ["for 로 바꾸는 줄 범위", 'for r in 1,40p 41,80p; do sed -n "$r" <출력>/abc.txt; done'],
    ["빈 검색어", "grep -c '' <출력>/abc.txt"],
    ["-- 뒤의 검색어", "grep -n -- '--timeout' <출력>/abc.txt"],
    ["값을 받는 옵션을 준 rg", "rg --type txt -M 200 --color never x <출력>/abc.txt"],
    ["구분자를 준 awk", "awk -F , '{print $1}' <출력>/abc.txt"],
    ["색을 켠 grep", "grep --color x <출력>/abc.txt"],
    ["확장 정규식 grep", 'f=<출력>/abc.txt; grep -E x "$f"'],
    ["-e 를 붙인 jq", "jq -e . <출력>/abc.json"],
    ["파일 목록만 내는 rg", "rg --files <출력>"],
    ["find 가 시작하는 폴더", "find <출력> ! -name x -exec cat {} +"],
    ["돌아온 뒤의 절대 경로", "cd /tmp; cd -; cat <출력>/abc.txt"],
    ["모르는 곳에서 다시 세션 폴더로 옮긴 뒤의 상대 경로", `cd -; cd <설정>/${SESSION}; cat tool-results/abc.txt`],
    ["기본값이 있는 설정 폴더 변수", `cat "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/${SESSION}/tool-results/abc.txt"`],
    ["메시지 옵션과 이름이 같은 다른 명령의 옵션", "cat -b <출력>/abc.txt"],
    ["커밋 메시지 파일로 읽는 경로", "git commit -F <출력>/abc.txt"],
    ["heredoc 뒤의 명령", "cat <<'EOF'\n본문\nEOF\ncat <출력>/abc.txt"],
    ["세션 폴더로 옮긴 뒤 폴더 이름만 적은 검색", `cd <설정>/${SESSION} && grep -rn x tool-results`],
    ["다른 심볼릭 링크를 거친 세션 폴더에서 폴더 이름만 적은 검색", `cd <다른 프로필>/${SESSION} && rg -n x tool-results`],
    ["세션 폴더에서 -- 뒤에 폴더 이름만 적은 검색", `cd <설정>/${SESSION} && grep -rn x -- tool-results`],
    ["세션 폴더에서 -- 뒤의 옵션처럼 생긴 검색어로 찾는 검색", `cd <설정>/${SESSION} && grep -rn -- --timeout tool-results`],
    ["세션 폴더에서 -- 뒤의 검색어가 파일을 주는 옵션처럼 생긴 검색", `cd <설정>/${SESSION} && rg -- --files tool-results`],
    ["세션 폴더에서 -- 뒤의 검색어가 묶어 쓴 옵션처럼 생긴 검색", `cd <설정>/${SESSION} && grep -rn -- -rf tool-results`],
    ["세션 폴더에서 -e 로 준 옵션처럼 생긴 검색어로 찾는 검색", `cd <설정>/${SESSION} && rg -n -e --timeout tool-results`],
    ["세션 폴더에서 한 번 더 옮긴 뒤의 파일 이름", `cd <설정>/${SESSION}; cd -P tool-results; cat abc.txt`],
    ["세션 폴더에서 옵션 바로 뒤에 적은 파일", `cd <설정>/${SESSION} && head -v tool-results/abc.txt`],
    ["projects 폴더에서 glob 으로 고른 상대 경로", "cd <설정>/projects && cat */*/tool-results/abc.txt"],
    ["declare 로 대입한 변수", 'declare -r D=<출력>; cat "$D/abc.txt"'],
    ["typeset 으로 대입한 변수", 'typeset D=<출력>; cat "$D/abc.txt"'],
    ["함수 안에서 local 로 대입한 변수", 'f() { local D=<출력>; cat "$D/abc.txt"; }; f'],
    ["readonly 로 대입한 변수", 'readonly D=<출력>; cat "$D/abc.txt"'],
    ["밑줄이 든 이름의 변수", '_out_dir=<출력>; cat "$_out_dir/abc.txt"'],
    ["밑줄이 든 이름을 중괄호로 쓴 변수", '_out_dir=<출력>; cat "${_out_dir}/abc.txt"'],
    ["뒤쪽 폴더를 이어 붙인 변수", 'D=<설정>/projects/-work-repo; D+=/0000-session/tool-results; cat "$D/abc.txt"'],
    ["-L 을 준 find", "find -L <설정>/projects -path '*/tool-results/*' -exec cat {} +"],
    ["-H 를 준 find", "find -H <설정>/projects -path '*/tool-results/*' -exec cat {} +"],
    ["-P 를 준 find", "find -P <설정>/projects -path '*/tool-results/*' -exec cat {} +"],
    ["-name 으로 고른 폴더", "find <설정>/projects -type d -name tool-results -exec grep -rn x {} +"],
    ["-ipath 로 고른 파일", "find <설정>/projects -ipath '*/tool-results/*' -exec cat {} +"],
    ["-wholename 으로 고른 파일", "find <설정>/projects -wholename '*/tool-results/*' -exec cat {} +"],
    ["-regex 로 고른 파일", "find <설정>/projects -regex '.*/tool-results/.*' -exec cat {} +"],
    ["띄어 쓴 --glob 으로 고른 검색", "rg x <설정>/projects --glob '**/tool-results/*.txt'"],
    ["띄어 쓴 --iglob 으로 고른 검색", "rg x <설정>/projects --iglob '**/tool-results/*.txt'"],
    ["등호로 붙인 --iglob 으로 고른 검색", "rg x <설정>/projects --iglob='**/tool-results/*.txt'"],
    ["물결표만 적은 홈으로 옮긴 뒤의 상대 경로", `cd ~; cat .claude/${SESSION}/tool-results/abc.txt`],
    ["인자 없는 cd 로 홈에 간 뒤의 상대 경로", `cd; cat .claude/${SESSION}/tool-results/abc.txt`],
    ["-- 뒤에 적은 세션 폴더로 옮긴 뒤의 상대 경로", `cd -- <설정>/${SESSION} && cat tool-results/abc.txt`],
    ["옵션을 묶어 준 cd 로 옮긴 뒤의 상대 경로", `cd -Pe <설정>/${SESSION} && cat tool-results/abc.txt`],
    ["-L 을 준 cd 로 옮긴 뒤의 상대 경로", `cd -L <설정>/${SESSION} && cat tool-results/abc.txt`],
    ["pushd 로 옮긴 뒤의 상대 경로", `pushd <설정>/${SESSION} && cat tool-results/abc.txt`],
    ["폴더를 옮긴 뒤 다시 쓴 같은 sh -c 의 글", `bash -c 'cat tool-results/abc.txt'; cd <설정>/${SESSION}; bash -c 'cat tool-results/abc.txt'`],
    ["변수를 바꾼 뒤 다시 쓴 같은 sh -c 의 글", 'f=docs/a; bash -c "cat $f"; f=<출력>/abc.txt; bash -c "cat $f"'],
  ]) {
    test(`막는다: ${name}`, async () => {
      const reason = await reasonOf(inputOf(fill(command)))
      assert.match(reason, /Read 도구/)
      assert.match(reason, /offset 과 limit/)
      assert.match(reason, /세션 임시 폴더/)
    })
  }

  for (const [name, command] of [
    ["저장소 안의 이름이 같은 폴더", `cat .claude/${SESSION}/tool-results/abc.txt tool-results/abc.txt`],
    ["저장소 안의 폴더를 넣은 변수", 'D="$PWD/tool-results"; sed -n 1p "$D/abc.txt"'],
    ["다른 값으로 다시 대입한 변수", 'f=<출력>/abc.txt; f=/tmp/abc.txt; cat "$f"'],
    ["저장된 출력이 아닌 대화 기록", `ls <설정>/${SESSION}/subagents # tool-results`],
    ["커밋 메시지", 'git commit -m "fix: <출력>/abc.txt 를 막는다"'],
    ["경로뿐인 커밋 메시지", "git commit -am '<출력>/abc.txt'"],
    ["PR 본문", "gh pr create --title t --body '<출력>/abc.txt'"],
    ["인용한 heredoc 본문", "cat > note.md <<'EOF'\nsed -n 1p <출력>/abc.txt\nEOF"],
    ["echo 의 인자", "echo <출력>/abc.txt; printf '%s\\n' \"<출력>/abc.txt\""],
    ["주석", "ls # cat <출력>/abc.txt"],
    ["작은따옴표 안의 변수", "D=<출력>; rg '$D/abc.txt' docs"],
    ["변수에 넣기만 한 경로", 'D=<출력>; echo "$D"'],
    ["경로로 시작하는 검색 글", 'rg "<출력>/abc.txt 를 읽는다" docs'],
    ["가운데에 공백이 든 검색 글", 'rg "<설정>/projects/-work 아래 x/tool-results/abc.txt" docs'],
    ["unset 으로 지운 변수", 'D=<출력>; unset D; cat "$D/abc.txt"'],
    ["find 의 -not 으로 뺀 폴더", "find <설정>/projects -name '*.jsonl' -not -path '*/tool-results/*'"],
    ["find 의 느낌표로 뺀 폴더", "find <설정>/projects -name '*.jsonl' ! -path '*/tool-results/*'"],
    ["find 의 -prune 으로 뺀 폴더", "find <설정>/projects -path '*/tool-results' -prune -o -name '*.jsonl' -print"],
    ["rg 의 느낌표 glob 으로 뺀 폴더", "rg x <설정>/projects -g '!**/tool-results/**'"],
    ["rg 의 --glob= 으로 뺀 폴더", "rg x <설정>/projects --glob='!**/tool-results/**'"],
    ["find 의 -not 으로 뺀 절대 경로", 'find <설정>/projects -name "*.jsonl" -not -path "$HOME/.claude/projects/*/tool-results/*"'],
    ["find 의 -prune 으로 뺀 절대 경로", 'find <설정>/projects/-repo -path <설정>/projects/-repo/s1/tool-results -prune -o -name "*.jsonl" -print'],
    ["find 의 괄호로 묶어 뺀 폴더", 'find <설정>/projects -name "*.jsonl" ! \\( -path "*/subagents/*" -o -path "*/tool-results/*" \\)'],
    ["옮겨 간 폴더에서 rg 의 glob 으로 뺀 폴더", 'cd <설정>/projects/-repo && rg -l foo -g "!**/tool-results/**"'],
    ["옮겨 간 폴더에서 붙여 쓴 -g 로 뺀 폴더", "cd <설정>/projects/-repo && rg -l foo -g'!**/tool-results/**'"],
    ["종류를 준 rg 의 검색어 자리의 경로", "rg -n --type ts '<출력>/abc.txt' docs"],
    ["옮겨 간 폴더에서 줄 길이를 주고 이름을 찾는 rg", "cd <설정>/projects/-repo && rg -M 200 tool-results s1.jsonl"],
    ["옮겨 간 폴더의 목록에서 이름을 빼는 awk", "cd <설정>/projects/-repo && ls | awk -F / '!/tool-results/'"],
    ["옮겨 간 폴더에서 --exclude-dir 로 뺀 폴더", "cd <설정>/projects/-repo && grep -rl foo --exclude-dir=tool-results ."],
    ["옮겨 간 폴더에서 띄어 쓴 --exclude 로 뺀 폴더", "cd <설정>/projects/-repo && grep -rl foo --exclude tool-results ."],
    ["옮겨 간 폴더에서 이름을 찾는 grep", "cd <설정>/projects/-repo; grep -n tool-results s1.jsonl"],
    ["옮겨 간 폴더에서 개수를 주고 이름을 찾는 grep", "cd <설정>/projects/-repo; grep -A 3 tool-results s1.jsonl"],
    ["옮겨 간 폴더에서 -e 로 이름을 찾는 grep", "cd <설정>/projects/-repo; grep -e tool-results s1.jsonl"],
    ["옮겨 간 폴더에서 xargs 로 이름을 찾는 grep", "cd <설정>/projects/-repo; ls | xargs grep -l tool-results"],
    ["옮겨 간 폴더의 목록에서 이름을 빼는 grep", "cd <설정>/projects/-repo; ls | grep -v tool-results"],
    ["옮겨 간 폴더에서 -I 로 뺀 tree", "cd <설정>/projects/-repo && tree -I tool-results"],
    ["옮겨 간 폴더에서 -E 로 뺀 fd", "cd <설정>/projects/-repo && fd -E tool-results"],
    ["옮겨 간 폴더에서 -I 로 뺀 eza", "cd <설정>/projects/-repo && eza --tree -I tool-results"],
    ["옮겨 간 폴더에서 -I 로 뺀 du", "cd <설정>/projects && du -h -I tool-results"],
    ["세션 폴더에서 -I 로 뺀 tree", `cd <설정>/${SESSION} && tree -I tool-results`],
    ["세션 폴더에서 -- 를 둔 실행 도구로 감싸 -I 로 뺀 tree", `cd <설정>/${SESSION} && env -- tree -I tool-results`],
    ["세션 폴더에서 등호로 붙여 뺀 eza", `cd <설정>/${SESSION} && eza --tree --ignore-glob=tool-results`],
    ["옮겨 간 폴더에서 묶어 쓴 옵션에 줄 길이를 주고 이름을 찾는 rg", "cd <설정>/projects/-repo && rg -nM 200 tool-results s1.jsonl"],
    ["옮겨 간 폴더에서 묶어 쓴 옵션에 종류를 주고 이름을 찾는 rg", "cd <설정>/projects/-repo && rg -nt json tool-results"],
    ["검색어 자리의 경로", "rg '<출력>/abc.txt' docs"],
    ["cd - 로 돌아온 뒤의 검색", `cd <설정>/${SESSION} && ls subagents; cd - >/dev/null; rg -n tool-results skills`],
    ["cd - 로 돌아온 뒤의 상대 경로", `cd <설정>/${SESSION} && ls subagents; cd -; cat tool-results/abc.txt`],
    ["OLDPWD 로 돌아온 뒤의 상대 경로", `cd <설정>/${SESSION}; cd "$OLDPWD"; cat tool-results/abc.txt`],
    ["popd 로 돌아온 뒤의 상대 경로", `pushd <설정>/${SESSION}; popd; cat tool-results/abc.txt`],
    ["인자 없는 cd 로 홈에 간 뒤의 상대 경로", `cd <설정>/${SESSION}; cd; cat tool-results/abc.txt`],
    ["모르는 변수로 옮긴 뒤의 상대 경로", `cd <설정>/${SESSION}; cd "$NOWHERE"; cat tool-results/abc.txt`],
    ["옮겨 간 폴더에서 모르는 변수로 시작하는 경로", `cd <설정>/${SESSION}; cat "$NOWHERE/tool-results/abc.txt"`],
    ["실행 도구로 감싼 echo", "timeout 5 echo <출력>/abc.txt"],
    ["파이프에 물려 바깥을 옮기지 않은 cd", `cd <설정>/${SESSION} | cat; cat tool-results/abc.txt`],
    ["반복문이 다시 쓴 변수", 'f=<출력>/abc.txt; echo "$f"; for f in docs/a docs/b; do cat "$f"; done'],
    ["read 가 다시 쓴 변수", 'f=<출력>/abc.txt; ls docs | while read -r f; do cat "$f"; done'],
    ["저장소 안에서 find 로 고른 같은 이름 폴더", "find . -path '*/tool-results/*' -exec cat {} +"],
    ["이름만 찾는 검색", "rg -n tool-results skills"],
    ["닫히지 않은 따옴표", "cat '<출력>/abc.txt"],
    ["인자를 글로만 쓰는 그 밖의 명령", "basename <출력>/a.txt; dirname <출력>/a.txt; print <출력>/a.txt; : <출력>/a.txt; true <출력>/a.txt"],
    ["짧은 옵션으로 준 PR 제목과 본문", "gh pr create -t '<출력>/a.txt' -b '<출력>/b.txt'"],
    ["등호로 붙인 PR 제목과 본문", "gh pr create --title=<출력>/a.txt --body=<출력>/b.txt"],
    ["orca, orch, git 의 메시지", "orca terminal send --text '<출력>/a.txt'; orch worker send --subject '<출력>/a.txt' --spec '<출력>/b.txt'; git commit --message '<출력>/a.txt'"],
    [
      "무늬를 받는 옵션에 띄어 준 경로",
      "grep -r x docs --exclude <출력>/a --exclude-dir <출력> --include <출력>/b; ag x docs --ignore <출력> --ignore-dir <출력>; rg x docs --glob '!<출력>' --iglob '!<출력>'",
    ],
    ["무늬를 받는 옵션에 등호로 붙인 경로", "grep -r x docs --exclude=<출력>/a --exclude-dir=<출력> --include=<출력>/b; ag x docs --ignore=<출력> --ignore-dir=<출력>"],
    ["검색어와 스크립트를 긴 옵션으로 준 경로", "grep --regexp '<출력>/a.txt' docs/a; sed --expression '<출력>/a.txt' docs/a; rg --regexp='<출력>/a.txt' docs"],
    ["find 가 부른 grep 의 검색어 자리의 경로", "find docs -name '*.md' -exec grep '<출력>/a.txt' {} +"],
    ["xargs 가 부른 grep 의 검색어 자리의 경로", "ls docs | xargs grep '<출력>/a.txt'"],
    ["다른 명령에 넘긴 가운데에 공백이 든 글", 'python3 note.py "<설정>/projects/-work 아래 x/tool-results/abc.txt"'],
    ["다른 명령에 넘긴 경로로 시작하는 글", 'python3 note.py "<출력>/abc.txt 를 읽는다"'],
    ["select 가 다시 쓴 변수", 'f=<출력>/abc.txt; select f in docs/a docs/b; do cat "$f"; done'],
    ["읽는 명령의 작은따옴표 안의 변수", "D=<출력>; cat '$D/abc.txt'"],
    ["세션 폴더에서 다른 옵션 없이 등호로 붙여 뺀 eza", `cd <설정>/${SESSION} && eza --ignore-glob=tool-results`],
  ]) {
    test(`막지 않는다: ${name}`, async () => assert.equal(await reasonOf(inputOf(fill(command))), ""))
  }

  test("검색 명령마다 첫 위치 인자는 검색어나 스크립트로 보고 경로로 읽지 않는다", async () => {
    for (const tool of ["grep", "egrep", "fgrep", "zgrep", "sed", "gsed", "gawk", "jq"]) assert.equal(await reasonOf(inputOf(fill(`${tool} '<출력>/abc.txt' docs/a`))), "", tool)
  })

  test("검색 명령에서 값을 받는 옵션의 값은 검색어로 세지 않는다", async () => {
    const options = {
      rg: "-g -t -T -E -r -j -M -d --type --type-not --encoding --replace --max-columns --max-depth --max-filesize --threads --sort --sortr --color --engine",
      awk: "-F -v",
      gawk: "-F -v",
      grep: "-A -B -C -m -nA -rnEm --context --after-context --before-context --max-count",
    }
    for (const [tool, list] of Object.entries(options))
      for (const option of list.split(" ")) assert.equal(await reasonOf(inputOf(fill(`${tool} ${option} 30 '<출력>/abc.txt' docs/a`))), "", `${tool} ${option}`)
  })

  test("검색어를 -e 로 주면 그 값만 경로로 읽지 않는다", async () => {
    for (const option of ["-e", "-ne", "-rnEe"]) assert.equal(await reasonOf(inputOf(fill(`grep ${option} '<출력>/abc.txt' docs/a`))), "", option)
  })

  test("검색어나 스크립트를 옵션에 붙여 주면 첫 위치 인자를 파일로 보고 막는다", async () => {
    for (const command of ["grep -fwords", "grep -nEfwords", "grep --regexp=x", "grep --file=words", "sed --expression=p"])
      assert.match(await reasonOf(inputOf(fill(`${command} <출력>/abc.txt`))), /Read 도구/, command)
  })

  test("jq 가 스크립트로 읽는 파일도 막는다", async () => {
    for (const option of ["-f", "-rCf", "--from-file"]) assert.match(await reasonOf(inputOf(fill(`jq ${option} <출력>/a.jq docs/a`))), /Read 도구/, option)
  })

  test("명령에서 대입한 변수를 환경 변수보다 먼저 쓰고, 훅의 PWD 와 OLDPWD 로는 풀지 않는다", async () => {
    const session = fill(`<설정>/${SESSION}`)
    assert.match(await reasonOf(inputOf(fill('D=<출력>; cat "$D/abc.txt"')), { env: { D: "/tmp" } }), /Read 도구/)
    for (const name of ["PWD", "OLDPWD"]) assert.equal(await reasonOf(inputOf(`cd /tmp; cat "$${name}/tool-results/abc.txt"`), { env: { [name]: session } }), "", name)
  })

  test("CLAUDE_CONFIG_DIR 로 옮긴 설정 폴더의 출력도 막는다", async () => {
    const env = { CLAUDE_CONFIG_DIR: join(root, "profile") }
    const command = `cat "$CLAUDE_CONFIG_DIR/${SESSION}/tool-results/abc.txt"`
    assert.match(await reasonOf(inputOf(command), { env }), /Read 도구/)
    assert.match(await reasonOf(inputOf(fill(STUCK)), { env }), /Read 도구/)
  })

  test("사람이 앞에 있는 세션과 worker 인지 확인하지 못한 세션은 막지 않는다", async () => {
    const input = inputOf(fill(STUCK))
    assert.equal(await reasonOf(input, { handle: "term_person" }), "")
    assert.equal(await reasonOf(input, { handle: "" }), "")
    assert.equal(await reasonOf(input, { bin: broken }), "")
  })

  test("걸리는 경로가 없으면 orca 를 부르지 않는다", async () => {
    const calls = orca.calls().length
    await reasonOf(inputOf("rg -n tool-results skills"))
    assert.equal(orca.calls().length, calls)
  })

  test("Bash 가 아닌 도구와 읽지 못한 입력은 막지 않는다", async () => {
    for (const input of [inputOf(fill(STUCK), "Read"), "not json", "null", ""]) assert.equal(await reasonOf(input), "")
  })
})

// 터미널 판정(lib/unattended.ts)의 테스트다. block-zsh-flags.spec.ts 와 같은 장면을 본다
describe("메인 코디네이터가 저장된 도구 출력을 셸로 읽는 명령", () => {
  let count = 0

  // 등록 하나가 든 저장소와, 그 저장소를 보는 가짜 orca
  async function mainScene(registered: string | null, rules = [workersOf(), runsOf(["run_main", MAIN])]) {
    const cwd = join(root, `main-${count++}`)
    mkdirSync(join(cwd, ".git"), { recursive: true })
    const bin = fakeBin(cwd, "orca", rules)
    if (registered !== null) {
      const { code, stderr } = await inProcess(() => (registerRun(cwd, "run_main", null, false, registered), 0), { ...sceneOf({ handle: MAIN, bin }), cwd })
      assert.equal(code, 0, stderr)
    }
    const deny = (env: Scene["env"] = {}, where = cwd) => reasonOf(JSON.stringify({ tool_name: "Bash", tool_input: { command: fill(STUCK) }, cwd: where }), { handle: MAIN, bin, env })
    return { cwd, bin, deny }
  }

  test("등록과 orca 가 모두 이 터미널을 코디네이터라고 하면 막는다", async () => {
    const { bin, deny } = await mainScene(MAIN)
    assert.match(await deny(), /메인 코디네이터/)
    assert.ok(!bin.calls().some((call) => call.argv.includes("worker-list")))
  })

  test("등록이 옛 터미널이어도 orca 가 그 Run 의 코디네이터라고 하면 막고, 조회가 Run 을 옮기지 않는다", async () => {
    const { bin, deny } = await mainScene("term_old")
    assert.match(await deny(), /메인 코디네이터/)
    const calls = bin.calls().map((call) => call.argv)
    assert.ok(calls.some((args) => args.includes("run-list")))
    assert.ok(!calls.some((args) => args.includes("run-use")))
  })

  test("다른 폴더로 옮겨 가도 세션을 띄운 저장소의 메인이면 막는다", async () => {
    const { cwd, deny } = await mainScene(MAIN)
    assert.match(await deny({ CLAUDE_PROJECT_DIR: cwd }, home), /메인 코디네이터/)
  })

  for (const [name, registered, rules] of [
    ["등록된 Run 이 없으면", null, undefined],
    ["이 터미널이 등록되지 않은 Run 의 코디네이터면", "term_other", [workersOf(), runsOf(["run_main", "term_other"], ["run_unregistered", MAIN])]],
    ["orca 가 다른 터미널을 코디네이터라고 하면", MAIN, [workersOf(), runsOf(["run_main", "term_new"])]],
    ["orca 에 그 Run 이 없으면", MAIN, [workersOf(), runsOf()]],
    [
      "코디네이터를 확인하지 못하면",
      MAIN,
      [
        { args: ["worker-list"], stdout: "", code: 1 },
        { args: ["run-list"], stdout: "", code: 1 },
      ],
    ],
  ] as const) {
    test(`${name} 통과시킨다`, async () => {
      const { deny } = await mainScene(registered, rules && [...rules])
      assert.equal(await deny(), "")
    })
  }
})
