// PR 과 CI 의 상태를 짧은 간격으로 되풀이해 묻는 명령만 막고, 한 번 묻는 명령과 간격을 알 수 없는 명령은 통과시키는지 본다.
// hook 의 main 을 이 프로세스에서 부르고 stdin 대신 입력 글을 넘긴다. 저장소 위치를 묻는 git 은 가짜가 답하고 gh 는 부르지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { linkedWorktree, repoRunner } from "../tests/helpers/repo-git.ts"
import { main, shortPolls } from "./block-gh-poll.ts"

function makeRepo(t: TestContext, orch = true): string {
  const repo = tempDir("gh-poll-hook-", t)
  mkdirSync(join(repo, ".git"))
  if (orch) mkdirSync(join(repo, ".orch"))
  return repo
}

const inputOf = (command: string, cwd: string, tool = "Bash") => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command }, cwd })

// 막으면 거절 글, 통과하면 null 이다
async function denial(input: string, cwd: string): Promise<string | null> {
  const done = await inProcess(() => main(() => input), { cwd, env: { ORCH_DIR: undefined }, runner: repoRunner })
  assert.equal(done.code, 0, done.stderr)
  if (done.stdout === "") return null
  const out = JSON.parse(done.stdout).hookSpecificOutput
  assert.equal(out.permissionDecision, "deny")
  return out.permissionDecisionReason
}

const DENIED: Record<string, string[]> = {
  "한도를 채운 실제 명령을 막는다": [
    'for i in $(seq 1 180); do R=$(gh api "repos/o/r/commits/$H/check-runs?per_page=100" --jq .check_runs); echo "$R" | grep -q in_progress && break; sleep 15; done',
    "until [ \"$(gh pr checks 27 | awk -F'\\t' '$2==\"pending\"' | wc -l)\" = 0 ]; do n=$((n+1)); [ $n -gt 120 ] && break; sleep 45; done",
    "gh pr checks 27 --watch --interval 20",
    "gh pr checks 27 --watch -i 30",
  ],
  "반복문 안에서 PR 이나 CI 의 상태를 묻는 명령마다 막는다": [
    "while true; do gh pr checks 27; sleep 60; done",
    "while true; do gh pr view 27 --json state; sleep 60; done",
    "while true; do gh pr status; sleep 60; done",
    "while true; do gh run list -L 1; sleep 60; done",
    "while true; do gh run view 5; sleep 60; done",
    "while true; do gh -R o/r pr checks 27; sleep 60; done",
    "while true; do gh api repos/o/r/commits/main/check-suites; sleep 60; done",
    "while true; do gh api repos/o/r/commits/$(git rev-parse HEAD)/status; sleep 60; done",
    "while true; do gh api -H 'Accept: application/json' repos/o/r/actions/runs/5; sleep 60; done",
    "while true; do gh api repos/o/r/pulls/27 --jq .merged; sleep 60; done",
    'while true; do gh api "repos/o/r/pulls/$PR"; sleep 60; done',
    "while true; do gh api -X GET repos/o/r/actions/runs -f branch=main; sleep 60; done",
  ],
  "반복문을 다른 꼴로 적어도 막는다": [
    "while ! gh pr checks 27 --required; do sleep 30; done",
    "while sleep 30; do gh pr checks 27; done",
    "for ((i = 0; i < 9; i++)); do gh pr checks 27; sleep 30; done",
    "while true\ndo\n  gh pr checks 27\n  sleep 30\ndone",
    "if true; then while true; do gh pr checks 27 || sleep 30; done; fi",
    "(while true; do gh pr checks 27; sleep 30; done) > log 2>&1 &",
    "timeout 600 bash -c 'until gh pr checks 27; do sleep 30; done'",
    "while true; do bash -c 'gh pr checks 27'; sleep 30; done",
    "while true; do timeout 20 gh pr checks 27; sleep 30; done",
    "function poll { while true; do gh pr checks 27; sleep 30; done; }; poll",
    "while true; do for p in 1 2; do gh pr view $p; done; sleep 30; done",
    "for p in 1 2; do until gh pr checks $p; do sleep 30; done; done",
    "echo a; done_at=1; while true; do case $x in a) gh pr checks 27;; esac; sleep 30; done",
  ],
  "간격의 단위를 읽어 120초보다 짧으면 막는다": [
    "while true; do gh pr checks 27; sleep 119; done",
    "while true; do gh pr checks 27; sleep 15s; done",
    "while true; do gh pr checks 27; sleep 1m; done",
    "while true; do gh pr checks 27; sleep 1m 30s; done",
    "while true; do gh pr checks 27; sleep .5; done",
    "while true; do gh pr checks 27; sleep 0; done",
    "gh run watch 5 --interval=119",
    "gh run watch 5 -i60",
  ],
  "갈래마다 자는 시간이 달라도 가장 긴 갈래가 120초보다 짧으면 막는다": [
    "while true; do if gh pr checks 27; then sleep 60; else sleep 90; fi; done",
    "while true; do gh pr checks 27 && break || { sleep 60; continue; }; sleep 60; done",
    "while true; do if ! gh pr checks 27; then sleep 60; continue; fi; sleep 60; done",
    "while true; do case $(gh run view 5) in queued) sleep 60;; in_progress | 'x y') sleep 60;; *) sleep 5;; esac; done",
    "while true; do gh pr checks 27; if [ -f done ]; then sleep 200; break; fi; sleep 15; done",
    "while true; do gh pr checks 27 && sleep 60 || sleep 90; done",
    "while true; do if gh pr checks 27; then sleep 60; exit 0; fi; sleep 60; done",
  ],
  "조회한 뒤에도 되풀이할 수 있으면 막는다": [
    "while true; do gh pr checks 5 | grep -q pass && break; sleep 15; done",
    "while true; do if gh pr checks 5; then break; fi; sleep 15; done",
    "while true; do if [ -f a ]; then break; elif gh pr checks 5; then break; fi; sleep 15; done",
    "while true; do case $(gh run view 5) in completed) break;; esac; sleep 15; done",
    "while true; do gh pr checks 5 | grep -q pass || { sleep 15; continue; }; break; done",
    "while true; do gh pr checks 5; if [ -f a ]; then exit 0; else sleep 15; fi; done",
    "while true; do if [ -f a ]; then gh pr checks 5 && break; fi; sleep 15; done",
    "while true; do if [ -f a ]; then gh pr checks 5; else break; fi; sleep 15; done",
    "while true; do for p in 1 2; do gh pr view $p; break; done; sleep 15; done",
    "while true; do for p in 1 2; do gh pr view $p && { echo ok; exit 0; }; done; sleep 15; done",
    "while true; do gh pr checks 5; (cd a; exit 1); sleep 15; done",
    "while true; do (for p in 1; do gh pr checks $p; exit 0; done); sleep 15; done",
    "while true; do sleep 20; for p in 27 28; do gh pr checks $p | grep -q pending && continue 2; done; echo all done; break; done",
    'while true; do sleep 30; for p in 27 28; do s=$(gh pr view $p --json state -q .state); [ "$s" = MERGED ] || continue 2; done; echo merged; exit 0; done',
    "while true; do sleep 20; for p in 27 28; do if gh pr checks $p | grep -q pending; then continue 2; fi; done; break; done",
    "while true; do for p in 27 28; do gh pr checks $p | grep -q pending && { sleep 20; continue 2; }; done; exit 0; done",
    "while true; do for p in 27 28; do if gh pr checks $p | grep -q pending; then sleep 30; continue 2; fi; done; echo done; break; done",
    "while true; do for a in 1; do for f in a b; do gh pr view 5; break 2; done; done; sleep 5; done",
    "while true; do for f in a b; do gh pr view 5 && break || exit 1; done; sleep 5; done",
    "while :; do gh pr checks 5; case $? in 0) exit 0;; 8) ;; esac; sleep 5; done",
    "while :; do gh pr checks 5; case $? in 0) ;; *) exit 1;; esac; sleep 5; done",
    "while :; do gh pr checks 5; case $? in\n  0) exit 0;;\n  8) ;;\n  *) exit 1;;\nesac; sleep 5; done",
    "while :; do gh pr checks 5; case $s in 0) exit 0;; *.txt) exit 1;; esac; sleep 5; done",
    "while :; do gh pr checks 5 && exit 0 || { sleep 5; continue; }; done",
    "while :; do gh pr checks 5 && exit 0 || [ -f a ] || exit 1; sleep 5; done",
    "while :; do gh pr checks 5 && exit 0 || (cd a) || exit 1; sleep 5; done",
    "while :; do gh pr checks 5 || exit 0 || exit 1; sleep 5; done",
    "while :; do gh pr checks 5 && exit 0; (( ++n < 20 )) || exit 1; sleep 5; done",
    "while :; do gh pr checks 5 && break\n  (( n++ < 30 )) || { echo timeout; break; }\n  sleep 10; done",
    "while :; do gh pr checks 5 && exit 0 || (( ++n < 20 )) || exit 1; sleep 5; done",
    "while :; do gh pr checks 5 && exit 0 || exit 1 & sleep 5; done",
    "while :; do gh pr checks 5; case $? in 0) exit 0;; 8) sleep 5; continue;; *) exit 1;; esac; done",
  ],
  "case 의 이름표가 예약어와 같아도 막는다": [
    'while true; do s=$(gh run view 5); case "$s" in completed|done) break;; esac; sleep 30; done',
    'while true; do s=$(gh run view 5); case "$s" in\n  completed) break;;\n  "done") break;;\nesac; sleep 30; done'.replaceAll("\\n", "\n"),
  ],
  "실행 도구로 감싸도 막는다": [
    'nohup setsid bash -c "while true; do gh pr checks 27; sleep 30; done"',
    'timeout "$T" gh pr checks 27 --watch',
    "timeout ${T:-600} gh run watch 5",
    "stdbuf -oL gh run watch 5",
    "stdbuf -o L gh run watch 5",
    "while true; do setsid -f gh pr checks 27; sleep 30; done",
    "timeout 600 $X gh run watch 5",
    "ionice -c 3 gh run watch 5",
    "/usr/bin/time -o t.txt gh run watch 5",
  ],
  "gh 의 watch 에 간격을 적지 않으면 기본값으로 보고 막는다": [
    "gh pr checks 27 --watch",
    "gh pr checks --watch --fail-fast 27 | tail -5",
    "gh run watch 5 --exit-status",
    "timeout 600 gh run watch 5",
  ],
  "같은 조회가 여러 자리에 있고 그 가운데 하나만 바깥 반복문까지 끝낼 때": [
    // 앞 반복문의 조회는 30초마다 되풀이된다
    "while :; do while a; do sh -c 'gh pr view 5'; done; while a; do if b; then sh -c 'gh pr view 5'; break 2; fi; done; sleep 30; done",
    "while :; do for r in a b; do if x; then sh -c 'gh pr view 5'; exit; fi; done; sh -c 'gh pr view 5'; for r in a b; do if x; then sh -c 'gh pr view 5'; exit; fi; done; sleep 30; done",
    // x 가 참이면 break 뒤에 30초를 자고 다시 묻는다
    "while :; do while a; do gh pr view 5; if x; then gh pr view 5; break; fi; exit; done; sleep 30; done",
  ],
  "gh api 의 옵션과 그 값이 경로보다 앞에 있어도 경로를 찾아 막는다": [
    "--cache 1h",
    "--header a:b",
    "--hostname github.com",
    "--jq .a",
    "--method GET",
    "--preview p",
    "--template t",
    "-p p",
    "-q .a",
    "-q.a",
    "-t t",
    "--field a=b -X GET",
    "--raw-field a=b -X GET",
    "--input f -X GET",
    "-F a=b -X GET",
    "-f a=b -X GET",
  ].map((options) => `while true; do gh api ${options} repos/o/r/commits/main/status; sleep 60; done`),
  "조회를 다른 꼴로 적어도 막는다": [
    "while true; do gh run ls; sleep 60; done",
    "while true; do gh api check-suites/5; sleep 60; done",
    "while true; do gh api repos/o/r/pulls/`cat pr.txt`; sleep 60; done",
    "while true; do gh --repo o/r pr view 5; sleep 60; done",
    "while true; do gh pr --repo=o/r view 5; sleep 60; done",
    "while true; do /usr/bin/gh pr view 5; sleep 60; done",
    "gh pr checks 5 --watch=true",
  ],
  "sleep 의 시간과 날 단위도 초로 바꿔 짧으면 막는다": ["while true; do gh pr checks 5; sleep 0.01h; done", "while true; do gh pr checks 5; sleep 0.001d; done"],
  "제어문 앞에 `!` 나 time 이 있어도 막는다": ["! while true; do gh pr checks 5; sleep 30; done", "time until gh pr checks 5; do sleep 30; done"],
  "while 의 조건에 적은 if 가 조회해도 막는다": ["while if gh pr view 5; then exit; fi; do sleep 30; done"],
  "stdbuf 의 옵션마다 띄어 쓴 값을 건너뛰고 막는다": ["stdbuf -i 0 gh run watch 5", "stdbuf -e 0 -o L gh run watch 5"],
  "case 의 이름표를 따옴표나 공백과 함께 적어도 갈래마다 자는 시간을 더하지 않고 막는다": ['"b")', "'b c')", "b )", "b|c )", "b|c\t)"].map(
    (label) => `while true; do gh pr checks 5; case $s in a) sleep 60;; ${label} sleep 70;; esac; done`,
  ),
  "`b*)` 는 모든 값을 받는 갈래가 아니라 남은 값으로 되풀이할 수 있어 막는다": ["while true; do gh pr checks 5; case $s in a) exit 0;; b*) exit 1;; esac; sleep 5; done"],
  "sh -c 의 글에 든 명령 치환의 조회와 sleep 도 세어 막는다": ['while true; do bash -c "$(gh pr view 5)"; sleep 30; done', 'while true; do bash -c "$(gh pr view 5; sleep 30)"; done'],
  "명령 치환이 든 sh -c 의 글이나 그 뒤에 있는 조회도 막는다": [
    'bash -c "x=$(date); while true; do gh pr view 5; sleep 30; done"',
    'bash -c "echo $()"; gh run watch 5',
    'bash -c "x=$(gh pr view 5); echo $x"; gh run watch 5',
  ],
  "명령이 변수이거나 실행 도구 뒤에 명령이 없어도 그 옆의 조회를 막는다": ["$CMD a; gh run watch 5", "setsid; gh run watch 5", "gh; gh run watch 5"],
  // `$( )` 안의 case 는 이름표의 `)` 에서 끝난 것으로 읽혀, 남은 done 이 바깥에 나타난다
  "명령 치환 안의 case 때문에 done 만 남아도 그 뒤의 조회를 막는다": ["x=$(for i in 1 2; do case $i in 1) echo a;; esac; done); gh run watch 5"],
  "`||` 뒤의 sleep 은 같은 묶음에서 앞서 잔 시간을 넘는 만큼만 더해 막는다": [
    "while true; do gh pr checks 5 || sleep 0; done",
    "while true; do gh pr checks 5; a && sleep 100 || b && sleep 10 || sleep 20; done",
  ],
}

const PASSED: Record<string, string[]> = {
  "한 번만 묻는 명령": ["gh pr checks 27", "sleep 30; gh pr checks 27", "gh api repos/o/r/commits/main/check-runs", "gh run watch --help", "gh pr checks --watch=false 27"],
  "PR 여러 개를 한 번씩 도는 for": ["for p in 1 2 3; do gh pr view $p --json state; done", "sleep 5; for p in 1 2 3; do gh pr checks $p; done; sleep 5"],
  "간격이 120초 이상인 반복": [
    "while true; do gh pr checks 27; sleep 120; done",
    "until gh pr checks 27; do sleep 2m; done",
    "while true; do gh pr checks 27; sleep 60; echo x; sleep 60; done",
    "gh pr checks 27 --watch --interval 120",
    "gh run watch 5 -i 300",
    "for r in 1 2; do gh run watch $r --interval 120; sleep 5; done",
    "for i in 1 2 3; do gh pr checks 27 --watch --interval 120 && break; sleep 10; done",
    "while true; do if gh pr checks 27; then sleep 60; else sleep 180; fi; done",
    "while true; do gh pr checks 27; if [ -f a ]; then sleep 60; sleep 60; fi; done",
    "while true; do gh pr checks 27; if [ -f a ]; then sleep 200; [ -f b ] && break; fi; sleep 5; done",
    "while true; do gh pr checks 27; [ -f a ] && continue; sleep 120; done",
    "while true; do if sleep 100 && gh pr checks 27; then break; else sleep 60; fi; done",
    "while true; do if sleep 90; gh pr checks 27; then sleep 10; else sleep 60; fi; done",
    "while true; do gh pr checks 27; if [ -f a ]; then sleep 200; [ -f b ] && \\\n break; fi; sleep 5; done",
    "while true; do gh pr checks 27; (cd a || exit 1); sleep 60; sleep 60; done",
  ],
  "간격을 알 수 없는 반복": [
    "while true; do gh pr checks 27; sleep $WAIT; done",
    'while true; do gh pr checks 27; sleep "$((n * 5))"; done',
    "while true; do if gh pr checks 27; then sleep 5; else sleep $WAIT; fi; done",
    "while true; do gh pr checks 27; for i in 1 2 3 4; do sleep 30; done; done",
    "while true; do gh pr checks 27; for i in 1 2 3 4; do sleep 30; done; sleep 5; done",
    'gh pr checks 27 --watch --interval "$WAIT"',
  ],
  "파일이나 프로세스만 기다리는 반복": [
    "until [ -f done ]; do sleep 5; done; gh pr checks 27",
    "gh pr checks 27; while kill -0 $PID; do sleep 1; done",
    "for p in $(gh run list --json databaseId --jq '.[].databaseId'); do echo $p; sleep 1; done",
    "while read -r line; do echo $line; sleep 1; done < <(gh pr checks 27)",
  ],
  "기다렸다가 끝에 한 번만 묻는 반복": [
    "while :; do if [ -f done.txt ]; then gh pr view 5; break; fi; sleep 5; done",
    'for i in $(seq 1 30); do curl -sf https://x.dev/version | grep -q "$SHA" && { echo deployed; gh run view 9; break; }; sleep 10; done',
    "for i in $(seq 1 60); do if ! pgrep -f build; then gh pr checks 5; exit 0; fi; sleep 10; done",
    "while true; do [ -f ready ] || { sleep 5; continue; }; gh pr checks 5; break; done",
    "while true; do [ -f ready ] && { gh pr checks 5; break; }; sleep 5; done",
    "while true; do case $x in a) gh pr view 5; break;; b) gh pr checks 5; exit 1;; esac; sleep 5; done",
    "while true; do if [ -f a ]; then if gh pr checks 5; then echo ok; break; else exit 1; fi; fi; sleep 5; done",
    "while true; do for f in a b; do if [ -f $f ]; then gh pr view 5; exit 0; fi; done; sleep 5; done",
    "while true; do for f in a b; do if [ -f $f ]; then gh pr view 5; break 2; fi; done; sleep 5; done",
    "while true; do for f in a b; do if [ -f $f ]; then gh pr view 5 || exit 2; exit 0; fi; done; sleep 5; done",
    "while true; do for f in a b; do if [ -f $f ]; then gh pr view 5 && break 2; exit 1; fi; done; sleep 5; done",
    "while :; do [ -f d ] || { sleep 5; continue; }; gh pr checks 5; case $? in 0) echo ok; exit 0;; *) exit 1;; esac; done",
    "while :; do [ -f d ] || { sleep 5; continue; }; gh pr checks 5\ncase $? in\n  0) exit 0;;\n  *) exit 1;;\nesac; done",
    "while :; do [ -f d ] || { sleep 5; continue; }; case $(gh run view 5) in ok) exit 0;; *) exit 1;; esac; done",
    "while :; do [ -f d ] || { sleep 5; continue; }; gh pr checks 5 && exit 0 || exit 1; done",
    "while :; do if [ -f d ]; then gh pr checks 5 && exit 0 ||\n exit 1; fi; sleep 5; done > log 2>&1 &",
    "while :; do [ -f d ] || { sleep 5; continue; }; gh pr checks 5 \\\n  && exit 0 \\\n  || exit 1; done",
    "while :; do [ -f d ] || { sleep 5; continue; }; gh pr checks 5 | (cat)\nexit 0; done",
    "while :; do [ -f d ] || { sleep 5; continue; }; gh pr checks 5 && exit 0 || { echo no; exit 1; }; done",
  ],
  "같은 조회가 여러 자리에 있어도 모두 바깥 반복문까지 끝낼 때": [
    "while :; do while a; do if b; then sh -c 'gh pr view 5'; break 2; fi; if c; then sh -c 'gh pr view 5'; exit; fi; done; sleep 30; done",
    "while :; do while a; do gh pr view 5; gh pr view 5; exit; done; sleep 30; done",
  ],
  "상태가 아닌 것을 묻거나 쓰는 반복": [
    "for p in 1 2; do gh pr comment $p --body x; sleep 5; done",
    "for r in 1 2; do gh api -X POST repos/o/r/actions/runs/$r/rerun; sleep 5; done",
    "for p in 1 2; do gh api repos/o/r/pulls/$p/comments -f body=x; sleep 5; done",
    "while true; do gh api rate_limit; sleep 5; done",
  ],
  "따옴표, 주석, heredoc 안의 글": [
    "echo 'while true; do gh pr checks 27; sleep 5; done'",
    'git commit -m "gh pr checks 27 --watch 를 막는다"',
    "ls # gh run watch 5",
    "cat <<'EOF'\nwhile true; do gh pr checks 27; sleep 5; done\nEOF",
    "while true; do echo 'gh pr checks 27'; sleep 5; done",
  ],
  "본문을 붙여 POST 로 보내는 gh api": ["--field a=b", "--field=a=b", "--raw-field a=b", "--input f", "-Fa=b"].map((body) => `for p in 1 2; do gh api repos/o/r/pulls/$p ${body}; sleep 5; done`),
  "값을 붙여 적은 120초 이상의 watch 간격과, 도움말": ["gh pr checks 5 --watch --interval=200", "gh run watch 5 -i=120", "gh run watch 5 -i200", "gh run watch -h"],
  "숫자 옆에 변수를 붙여 알 수 없는 간격": ["while true; do gh pr checks 5; sleep ${T}0; done", "while true; do gh pr checks 5; sleep 5$UNIT; done"],
  "이름이 비슷한 다른 명령": ["ghx run watch 5", "setsidx gh run watch 5", "xsetsid gh run watch 5"],
  "자지 않고 PR 마다 한 번씩 묻는 for 와, 사람이 고르기를 기다리는 select": ["for p in 1 2; do if [ -f $p ]; then gh pr view $p; ls; fi; done", "select p in 1 2; do gh pr view $p; sleep 5; done"],
  "갈래와 `||` 의 뒤가 더 짧아도 한 바퀴에 120초 이상 자는 반복": [
    "while true; do if a; then gh pr checks 5; sleep 130; else sleep 5; fi; done",
    "while true; do gh pr checks 5; if sleep 100; then break; fi; sleep 30; done",
    "while true; do gh pr checks 5; sleep 60; [ -f a ] || sleep 70; done",
    "while true; do gh pr checks 5; sleep 130 || sleep 30; done",
  ],
  "안쪽 반복문만 이어 가고 바깥 반복문은 끝나는 조회": ["while true; do sleep 5; for p in 1 2; do gh pr view $p && continue; echo x; done; exit 0; done"],
  "조회한 뒤 함수나 `* )` 갈래로 반드시 끝나는 반복": [
    "poll() { while true; do if [ -f d ]; then gh pr view 5; return; fi; sleep 5; done; }; poll",
    "while true; do [ -f d ] || { sleep 5; continue; }; gh pr checks 5; case $? in 0) exit 0;; * ) exit 1;; esac; done",
    "while true; do [ -f d ] || { sleep 5; continue; }; gh pr checks 5; case $? in 0) exit 0;; *\t) exit 1;; esac; done",
  ],
  "셸도 돌리지 못할 글": ["while true; do gh pr checks 27; sleep 5; echo 'x; done"],
}

describe("PR 과 CI 상태의 반복 조회", () => {
  for (const [name, commands] of Object.entries(DENIED)) {
    test(name, async (t) => {
      const repo = makeRepo(t)
      for (const command of commands) assert.notEqual(await denial(inputOf(command, repo), repo), null, command)
    })
  }

  for (const [name, commands] of Object.entries(PASSED)) {
    test(`막지 않는다: ${name}`, async (t) => {
      const repo = makeRepo(t)
      for (const command of commands) assert.equal(await denial(inputOf(command, repo), repo), null, command)
    })
  }

  test("거절 글이 간격, 막은 이유, 대신 쓸 명령을 알린다", async (t) => {
    const repo = makeRepo(t)
    const reason = await denial(inputOf("while true; do gh pr checks 27; sleep 15; done", repo), repo)
    for (const part of [/`gh pr checks` .*15초마다/, /모든 저장소와 원격 인스턴스의 세션이 함께/, /상주 루프가 알리니/, /`orch queue gate <PR> --wait`/, /120초 이상/]) assert.match(reason ?? "", part)
  })

  test("조회가 도는 폴더의 저장소가 orch 를 쓸 때만 막는다", async (t) => {
    const [plain, orch] = [makeRepo(t, false), makeRepo(t)]
    const worktree = join(orch, "worktrees", "one")
    linkedWorktree(orch, worktree)
    const command = "gh pr checks 27 --watch"
    assert.equal(await denial(inputOf(command, plain), plain), null)
    assert.equal(await denial(inputOf(`cd ${join(plain, "none")}; ${command}`, plain), plain), null)
    assert.notEqual(await denial(inputOf(command, worktree), worktree), null)
    assert.notEqual(await denial(inputOf(`cd ${orch} && ${command}`, plain), plain), null)
    assert.notEqual(await denial(inputOf(`cd "$DIR" && ${command}`, orch), orch), null)
    for (const text of [`cd ${orch} && ${command} &`, `while true; do (cd ${plain} && gh pr checks 1); (cd ${orch} && gh pr checks 2); sleep 5; done`])
      assert.notEqual(await denial(inputOf(text, plain), plain), null, text)
    for (const [text, cwd] of [
      [`cd ${plain} && ${command}`, orch],
      [`(cd ${orch} && ls); ${command}`, plain],
      [`${command}; cd ${orch}`, plain],
      [`cd ${plain} && ${command} > log 2>&1 &`, orch],
      [`cd ${orch} && ls & ${command}`, plain],
      [`cd ${orch} | cat; ${command}`, plain],
    ])
      assert.equal(await denial(inputOf(text, cwd), cwd), null, text)
  })

  test("다른 저장소를 가리키는 링크 폴더를 함께 써도 폴더마다 제 저장소로 본다", async (t) => {
    const [plain, orch] = [makeRepo(t, false), makeRepo(t)]
    mkdirSync(join(orch, "backend"))
    mkdirSync(join(plain, "sub"))
    symlinkSync(join(orch, "backend"), join(plain, "link"))
    symlinkSync(orch, join(plain, "top"))
    symlinkSync(join(plain, "sub"), join(orch, "plink"))
    const watch = "gh pr checks 3 --watch"
    for (const text of [`${watch}; cd link; ${watch}`, `${watch}; cd top; ${watch}`]) assert.notEqual(await denial(inputOf(text, plain), plain), null, text)
    assert.notEqual(await denial(inputOf(`cd plink; ${watch}; cd ..; ${watch}`, orch), orch), null)
    assert.equal(await denial(inputOf(`cd plink; ${watch}`, orch), orch), null)
    assert.equal(await denial(inputOf(`${watch}; cd sub; ${watch}`, plain), plain), null)
  })

  test("옵션이 붙은 cd 는 따라가고, 파이프나 `&` 에 물린 cd 는 따라가지 않고, 옮길 폴더가 없는 cd 뒤에는 세션 폴더로 본다", async (t) => {
    const [plain, orch] = [makeRepo(t, false), makeRepo(t)]
    const watch = "gh pr checks 27 --watch"
    for (const [text, cwd] of [
      [`cat a | cd ${plain} && ${watch}`, orch],
      [`cd ${plain} & ${watch}`, orch],
      [`cd ${plain}; cd none; ${watch}`, orch],
      ...["-P", "-L", "-e", "--"].map((option) => [`cd ${option} ${orch}; ${watch}`, plain]),
    ])
      assert.notEqual(await denial(inputOf(text, cwd), cwd), null, text)
    assert.equal(await denial(inputOf(`cd ${orch} && cd .orch && ls & ${watch}`, plain), plain), null)
  })

  test("git 저장소 밖에서 도는 조회는 오류 없이 통과한다", async (t) => {
    const outside = tempDir("gh-poll-outside-", t)
    assert.equal(await denial(inputOf("gh run watch 5", outside), outside), null)
  })

  // 사전 확인이 이 판정을 훅 프로세스에서 부르므로 멈추면 다른 규칙의 거절까지 사라진다
  test("case 갈래에 따옴표가 많은 낱말이 있어도 바로 판정한다", () => {
    const data = JSON.stringify(Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`k${i}`, i])))
    for (const word of [`'${data}'`, data.replaceAll("{", "")]) {
      const started = performance.now()
      const polls = shortPolls(`while true; do s=$(gh run view 5); case "$s" in completed) data=${word}; break;; esac; sleep 30; done`, "/")
      assert.equal(polls[0]?.seconds, 30)
      assert.ok(performance.now() - started < 2_000)
    }
  })

  test("Bash 가 아닌 도구와 읽지 못한 입력은 막지 않는다", async (t) => {
    const repo = makeRepo(t)
    for (const input of [inputOf("gh run watch 5", repo, "Read"), "not json", "null", ""]) assert.equal(await denial(input, repo), null)
  })
})
