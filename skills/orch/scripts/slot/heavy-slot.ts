// 같은 PC 의 무거운 검사를 FIFO 대기열에서 실행한다.
//
// 방식(스펙 docs/features/orch/machine-load/spec.md, 설계 design.md "검사 대기열(PR1)"):
//     맥 상태 방식    기본 폴더(lib/machine/machine.ts 의 machineSlotDir, 머신 폴더의 heavy-slot/)를 쓰는 호출. 모든 저장소가 함께 쓴다.
//                    자리 수는 맥 상태(lib/machine/machine-capacity.ts 의 열림, 닫힘)와 안전 상한(lib/machine/machine-config.ts 의 slotMax, 기본 4)이 정한다.
//                    --slots, HEAVY_SLOTS, heavy.slots 는 경고하고 쓰지 않는다
//     고정 자리 수 방식  --slot-dir 이나 HEAVY_SLOT_DIR 로 다른 폴더를 준 호출(테스트와 진단). "맥 공용 대기열이 아닌 <폴더> 를 쓴다" 를 내고
//                    자리 수는 --slots, HEAVY_SLOTS, 기본 3 순이다. 맥 상태를 보지 않는다
//
// 허용량(맥 상태 방식): 폴더의 allowance.state 의 capacity, raisedAt(형식은 slot-allowance.schema.ts). queue.lock 아래에서만 읽고 쓴다.
//     "앞 무게" 는 잡힌 무게 합과 내 앞에 기다리는 무게 합, "한도" 는 capacity 와 안전 상한 가운데 작은 값이다.
//     1. exclusive 와 같은 워크트리 규칙을 먼저 본다
//     2. 맥 상태가 닫힘이면 capacity 를 잡힌 무게 합으로 낮추고 잡지 않는다(예외는 6). "heavy-slot: 이 컴퓨터가 바쁘다(CPU 여유 n%, 메모리 free n%)"
//     3. 열림이고 앞 무게에 내 무게를 더한 값이 한도 이하면 잡는다(반납된 자리 이어받기는 기다리지 않는다)
//     4. 넘치면 맨 앞만, raisedAt 에서 HEAVY_RAISE_SEC(기본 120초)가 지났고 잡힌 무게에 내 무게를 더해 안전 상한 이하일 때 capacity 를 올려 잡는다
//     5. exclusive 는 잡힌 것이 없고 앞에 기다림이 없을 때만, 무게를 안전 상한으로 세어 3 이나 4 를 따른다
//     6. 맨 앞에서 맥 상태(까닭 cpu)로만 HEAVY_STATE_WAIT(기본 1800초)를 기다렸으면 2 를 건너뛴다. 까닭이 memory 면 계속 기다린다
//        잡힌 것이 하나도 없으면 까닭이 cpu 일 때 맨 앞은 2 와 4 의 간격을 기다리지 않고 바로 잡고, capacity 를 그 무게로 다시 쓴다. "heavy-slot: 이 줄에 도는 검사가 없어 CPU 가 바빠도 시작한다"
//     7. 반납할 때 기다리는 등록이 없으면 capacity 를 남은 잡힌 무게와 방금 반납한 무게의 합으로 낮추고 그 자리를 HEAVY_RAISE_SEC 동안 남긴다.
//        그 안에 온 검사는 이어받기라 기다리지 않고, 기한이 지나면 잡힌 무게 합으로 낮춘다. 같은 워크트리 규칙으로만 막힌 앞 검사는 맨 앞과 앞 무게에서 뺀다
//        자리를 못 잡은 검사가 떠날 때도 기다리는 등록이 없으면 남은 잡힌 무게 합으로 낮춘다. 남겨 둔 자리의 기한 안이면 그 기한과 자리를 그대로 둔다.
//        반납하지 못하고 죽은 검사의 등록은 다음 검사가 등록할 때 지우면서 같은 규칙으로 낮춘다
// 두 줄(스펙 REQ19, DECISION37, 맥 상태 방식만): 등록의 lane 이 short(기본, 모듈 검사) 나 long(`--long` 이나 heavy.long, 오래 걸리는 일)이다.
//     "맨 앞", "앞 무게" 와 6 의 "잡힌 것이 하나도 없으면" 은 자기 줄에서 센다. 그래서 다른 줄이 도는 동안에도 줄마다 하나는 돈다. 한도와 안전 상한은 두 줄이 함께 쓴다
//     exclusive 와 같은 워크트리 규칙은 두 줄을 합친 등록 순서로 본다. 먼저 온 exclusive 가 기다리면 두 줄 모두 그 뒤의 검사가 기다린다
//     양보: 다른 줄의 맨 앞이 기다리면, 그 줄에 도는 것이 없고 내 줄에는 있을 때와, 두 줄의 형편이 같고 마지막에 잡은 줄(allowance.state 의 last)이 내 줄일 때 잡지 않는다
//     맨 앞이 wait_idle 로 다른 프로세스를 기다리는 동안(등록의 idle)은 자리를 잡으려 하지 않으므로 양보하지 않는다
//     나보다 늦게 온 맨 앞이 메모리가 모자라 시작할 수 없을 때도 양보하지 않는다. 양보하면 둘 다 멈춘다. 먼저 온 맨 앞이면 아래 "필요한 메모리" 대로 앞지르지 않는다
//     lane 이 없는 등록은 두 줄을 모르는 옛 버전이다. short 로 세되 양보하지 않는다. 옛 버전은 앞의 등록을 모두 기다려 서로 멈출 수 있다
// 문서만 바꾼 검사: 바뀐 파일이 모두 Markdown 이면(docsOnly) 등록 순서를 DOCS_AHEAD_MIN(30분)만큼 앞당긴다. 그 안에 온 검사는 기다리는 exclusive 도 앞지르고,
//     그보다 오래 기다린 검사는 앞지르지 않아 문서 검사가 이어져도 밀리기만 하지 않는다. normal 이고 짧은 줄이며 무게 1 이고 heavy.normal, heavy.require_slot 에 맞지 않는 명령만 그렇다.
//     대기열을 건너뛰지는 않는다. 문서만 바꾼 빠른 검사도 테스트를 여러 개 동시에 1~2분 돌려(2026-12-23 fos-assistant 실측 64~105초),
//     도는 exclusive 와 겹치면 혼자 돌아야 하는 브라우저 검사의 시간 초과를 부를 수 있다. 그래서 도는 exclusive, 같은 워크트리, 안전 상한, 맥 상태는 그대로 기다린다
// 무게: heavy.weights({ 정규식: 양의 정수 })에 맞는 조각의 가장 큰 값, 없으면 1. 안전 상한을 넘으면 줄이고 경고한다
//
// 필요한 메모리(스펙 REQ20~REQ22, REQ24): heavy.memory_gb({ 정규식: GB })에 맞는 조각의 가장 큰 값을 등록의 need_gb 에 적는다. 메모리 한도(cgroup)가 있는 Linux 에서만 쓴다.
//     그런 검사는 2 의 메모리 기준(%) 대신 lib/machine/memory-need.ts 의 judgeNeed 를 따른다. CPU 기준은 그대로다. 모자라면 까닭이 memory 인 닫힘처럼 기다리고 6 으로 넘기지 않는다.
//     이렇게 자기 메모리만 모자라면 capacity 를 낮추되, 먼저 온 검사(두 줄 모두)가 지금 3 으로 이어받을 수 있는 무게는 남긴다. 쉬거나 막혔거나 도는 검사가 끝나야 capacity 에 드는 검사의 몫은 남기지 않는다. 맨 앞이면 2 처럼 잡힌 무게 합으로 낮춘다
//     먼저 등록한 검사가 메모리를 기다리면 줄이 달라도 뒤 검사가 앞지르지 않는다. 적지 않은 검사는 % 기준으로 닫혔을 때 메모리를 기다리는 것이다.
//     예외: 0GB 로 적은 검사는 메모리만 기다리는 앞 검사와, 그 뒤에 막힌 검사(0GB 가 아니거나 워크트리가 같은 검사)를 맨 앞, 앞 무게, 양보에서 빼고 본다. 여유 1GB, CPU, 안전 상한, 늘리기 간격은 그대로 지킨다.
//     안전 상한에도 막힌 앞 검사와 wait_idle 로 쉬는 앞 검사는 빼지 않는다. 메모리가 비면 앞 검사는 더는 메모리를 기다리지 않으므로, 새 0GB 검사는 다시 그 뒤에 선다.
//     그래서 앞 검사가 더 기다리는 것은 이미 도는 0GB 검사가 끝날 때까지나 늘리기 간격까지다. 앞지른 0GB 검사의 자리는 앞 검사가 안전 상한에 막혔는지 볼 때 세지 않아, 메모리 대기 알림의 시간도 그대로 간다
//     필요한 양이 한도보다 크면 등록하지 않고(기다리는 중에 한도가 줄었으면 그때) 이유를 내고 2 로 끝난다. 원격으로 보낼 수 있으면 Java 가 없는 맥처럼 원격만 기다린다
// 메모리 대기 알림(스펙 REQ23): 맨 앞에서 메모리 때문에 기다린 시간과 자리를 잡은 뒤 메모리 대기(MEM_GATE)에서 기다린 시간을 더해 HEAVY_MEM_ALERT_SEC 에 이르면
//     등록에 mem_alert 를 한 번 적는다. 알리는 일은 상주 루프(loop/steps/heavy-slot.ts)가 한다. CPU 나 앞 검사 때문에 기다린 시간과 잠든 시간은 세지 않는다
//
// 실행: 명령을 띄우기 전에 PATH 에서 풀어 없으면 127, 실행할 수 없으면 126 을 직접 낸다. macOS 면 `taskpolicy -c utility`(QOS_ARGS), Linux 면 `nice -n 10`(NICE_ARGS)으로 감싼다.
//     로컬 Gradle 직접 호출은 대기열 등록 전에 같은 cwd 와 환경에서 Java 실행 여부를 확인한다.
//     명령은 perl 지킴이(GUARD)의 자식으로 새 세션에서 돈다. 지킴이는 heavy-slot 이 쥔 fd 3 파이프가 닫히면(heavy-slot 이 KILL 로 죽어도)
//     그룹에 TERM, 유예 뒤 KILL 을 보낸다. 지킴이는 명령의 종료 코드(신호면 128+번호)로 끝난다
// 부른 쪽 감시: 등록 뒤 조상 가운데 가장 가까운 에이전트(claude, codex)를, 없으면 orch 진입점(bin/orch.ts)과 실행기(bin/orch), 그것을 부른 프로세스를 모두 HEAVY_POLL 마다 본다(findWatched).
//     하나라도 사라지면 "heavy-slot: 부른 쪽(<이름> <pid>)이 사라져 끝낸다" 를 내고 HUP 을 받은 것처럼 끝낸다(129)
//
// 원격 실행(스펙 REQ11~REQ13, REQ16~REQ18, 설계 "원격 실행(PR4)"): 저장소 설정의 remote 절(core/remote.ts)이 있고 명령 조각 하나라도
//     remote.commands 에 맞으며 heavy.local_only 에 맞지 않으면 원격 대상이다. remote 절이 없으면 원격 경로를 타지 않는다.
//     설정은 ORCH_DIR 를 보지 않는 기본 orch 루트의 config.json 에서 읽는다. 호스트를 바꾸는 옵션과 환경 변수는 없다.
//     when 이 always(기본)면 바로, busy 면 맥 상태가 닫혔을 때 원격으로 간다. 원격 검사는 맥 대기열의 자리와 맥 상태를 쓰지 않고
//     머신 폴더 remote-slot/<실제 호스트>/ 의 대기열(자리 remote.slots, 기본 2. 등록마다 값이 다르면 가장 작은 값)에서 차례를 기다린다.
//     실제 호스트는 `ssh -G` 의 hostname 이라 다른 별칭으로 같은 호스트를 써도 함께 센다. heavy.local_only 도 remote 와 같은 기본 자리 설정에서 읽는다.
//     차례가 오면 설정을 다시 읽어 별칭이 같고 여전히 대상일 때만 slot/remote-run.ts 로 보낸다. 끝나면 "heavy-slot: 원격 <별칭>(<hostname>)에서 돌았다" 를 내고
//     원격 검사의 종료 코드로 끝난다. 원격이 안 되거나(접속, 준비 실패, 도는 중 끊김) 설정이 바뀌었으면 이유를 내고, 처음 부른 시각의 순서로
//     맥 대기열에 등록해 돈다. 시도마다 남기는 기록의 형식은 remote-runs.schema.ts 가 정의한다
//     접속 실패, 준비 실패, 도는 중 끊김, 설정 바뀜이면 다시 보내지 않는다. 원격 입구가 메모리 부족으로 거절했으면(종료 코드 75) 맥 차례를
//     기다리는 동안 원격에도 다시 보내, 먼저 되는 쪽에서 한 번만 돈다(retryRemote).
//       - 원격 호스트마다 REMOTE_RETRY_MS(1분)에 한 검사만 다시 보낸다. 시각은 원격 대기열 폴더의 retry.state(형식은 remote-slot-retry.schema.ts)에 두고 거절될 때마다 뒤로 민다(Queue 의 takeRetry).
//         거절도 워크트리를 묶어 보내기 시작한 뒤에 오고, 방금 시작한 검사가 메모리를 쓰기까지 시간이 걸리기 때문이다
//       - 원격 자리가 차 있으면 보내지 않고 맥 대기열에 그대로 선다. 원격 대기열에는 등록하지 않아 뒤에 온 검사를 막지 않는다
//       - 보내는 동안은 맥 등록을 뺀다. 그동안 맥 자리가 나면 뒤의 검사가 쓰고, 다시 거절되면 처음 순서로 맥 대기열에 선다
//       - when 이 busy 면 맥 상태가 닫혔을 때만 다시 보낸다
//       - 맥에 Gradle 을 시작할 Java 가 없으면 맥 대기열에 서지 않고 HEAVY_STATE_WAIT 까지(잠든 시간은 세지 않는다) 원격에만 다시 보낸다. 그 뒤나, when 이 busy 인데 맥이 열리면 Java 오류로 끝난다
//     원격으로 보내는 명령줄은 remote-run.ts 의 remoteArgv 가 바꾼다(맥 node 경로는 `node`, 워크트리 안 절대경로는 상대 경로).
//     바꿀 수 없으면(워크트리 밖 절대경로) 이유를 내고 원격으로 보내지 않는다
//
// 사용: heavy-slot.ts [--exclusive] [--long] [--slot-dir DIR] [--slots N] -- 명령...
//     옵션은 고유 접두로 줄여 쓸 수 있다. 첫 `--` 나 옵션이 아닌 첫 인자부터가 명령이다
//
// 환경 변수:
//     HEAVY_SLOT_DIR    대기열 폴더. 기본은 맥 공용 폴더(ORCH_MACHINE_DIR, 기본 ~/.cache/orch 의 heavy-slot/)
//     HEAVY_SLOTS       고정 자리 수 방식의 자리 수. --slots, HEAVY_SLOTS, 기본 3 순으로 적용한다
//     HEAVY_RAISE_SEC   맥 상태 방식에서 허용량을 다시 늘리기까지의 간격(초). 기본 120
//     HEAVY_STATE_WAIT  맥 상태(까닭 cpu) 대기를 넘기기까지(초). 기본 1800
//     ORCH_CAPACITY_FORCE  테스트용. 맥 상태를 재지 않고 open, cpu, memory 로 정한다(lib/machine/machine-capacity.ts)
//     HEAVY_EXCLUSIVE   1 이면 혼자 실행한다(--exclusive 와 같다)
//     HEAVY_LOCAL       1 이면 원격 대상이어도 원격 인스턴스로 보내지 않고 이 맥에서 돈다. run-tests.ts 가 플러그인 검사와 --local 에 준다
//     HEAVY_POLL        자리와 wait_idle 을 다시 보는 간격(초). 기본 5
//     HEAVY_PROGRESS_SEC  맥 공용 대기열에서 차례를 기다리는 동안 진행 줄을 다시 내는 간격(초). 기본 60.
//                       줄은 "heavy-slot: <n>분째 차례를 기다린다(앞 <m>개, <이유>)" 다.
//                       n 은 이 간격이 지난 횟수이고, 기본이 60초라 기다린 분이다. 0분은 내지 않는다.
//                       HEAVY_HOLD_MAX(기본 1800초)보다 오래 자리를 쥔 검사가 있으면 바로 아래에
//                       "heavy-slot: 오래 쥔 검사: pid <pid>, <분>분째, 작업 공간 <경로>" 를 낸다. 끊을지는 사람이 정한다
//     HEAVY_IDLE_WAIT   wait_idle 로 기다리는 최대 시간(초). 기본 1800
//     HEAVY_MEM_ALERT_SEC  메모리 때문에 기다린 시간이 이만큼이면 등록에 알림 표시를 남긴다(초). 기본 900
//     MEM_GATE          자리를 잡은 뒤 부르는 메모리 대기. 기본은 같은 폴더의 mem-gate.ts. 메모리를 기다리는 동안도 자리를 쓴다
//     HEAVY_SLOT_HELD   자리를 쥔 heavy-slot 이 명령에 물려준다. 있으면 대기열을 건너뛰고 바로 명령을 실행한다(중첩 호출).
//                       수동으로 설정하지 않는다
//
// 분류: 현재 디렉터리 저장소의 .orch/config.json 의 heavy 절(core/config-keys.ts 의 HEAVY)을 읽는다.
// 분류 값은 JS 정규식 문자열 목록이다(플래그 없음). 설정이 없으면 모든 명령이 normal 이다.
//     1. 명령줄이 `bash -c` 나 `sh -c` 면 그 본문을, 아니면 인자를 공백으로 이은 글자를 본다
//     2. `&&`, `||`, `;`, `|` 로 조각을 나누고, 조각마다 앞의 `time`, `/usr/bin/time`, `/usr/bin/time -l` 과 앞뒤 괄호를 뗀다.
//        공백뿐인 조각은 버린다. 괄호를 뗀 뒤에야 비는 조각(`()` 같은 것)은 남아 light 에 맞지 않는다(옛 heavy-slot.py 와 같다)
//        heavy.require_slot 이 있는 저장소에서는 줄바꿈, `&`, 명령 치환에서도 나누고, 옵션이 섞인 셸 호출의 본문도 본다
//        조각이 `nohup`, `timeout 600`, `sh 파일` 처럼 다른 명령을 띄우면 안쪽 명령도 본다(core/shell-args.ts 의 layers). 안쪽은 light 에는 대지 않아 전보다 가벼워지지 않는다.
//        셸 문법은 풀지 않는다. 본문에서 도구의 옵션 값에 든 따옴표와 구분 글자, 줄 이음, 명령 치환 안의 감싼 명령, 겹친 `bash -c` 는 안쪽을 찾지 못해 감싼 글로만 본다
//     3. 조각 하나라도 heavy.exclusive 에 맞으면 exclusive. 모든 자리가 빌 때 혼자 실행한다
//     4. 아니면 조각 하나라도 heavy.normal 에 맞으면 normal
//     5. 아니면 모든 조각이 heavy.light 의 정규식 가운데 하나에 맞을 때만 light. 대기열을 거치지 않고 바로 실행한다
//     6. 그 밖은 normal. 자리 하나를 쓴다
//     --exclusive 와 HEAVY_EXCLUSIVE=1 은 분류와 관계없이 exclusive 다.
//     정규식 하나라도 틀리면 등록하기 전에 `heavy-slot: heavy.<키> 의 정규식이 틀렸다: <원문>: <이유>` 를 내고 2 로 끝난다
//
// wait_idle: 대기열에 등록한 뒤, 자리를 잡으려 할 때마다 먼저 `ps -axo pid=,ppid=,command=` 를 읽어
// 명령줄이 heavy.wait_idle 의 정규식 가운데 하나에 맞는 프로세스가 있으면 자리를 잡지 않고 HEAVY_POLL 뒤에 다시 본다.
// 이미지 빌드처럼 대기열 밖에서 도는 무거운 프로세스를 기다리려는 것이다. 목록이 비어 있으면 ps 를 읽지 않는다.
// 등록한 뒤에 기다리므로 뒤에 온 검사가 앞질러 자리를 잡지 않는다(FIFO).
// 대상에서 빼는 것: 자기 pid 와 그 조상, slot 폴더에 등록된 heavy-slot 프로세스와 그 조상, 그 자손.
// 자기 명령줄이나 이미 자리를 쥔 검사가 정규식에 맞아 서로를 기다리지 않게 한다. 등록된 것의 조상도 빼는 것은
// 두 heavy-slot 을 띄운 상위 셸의 명령줄이 정규식에 맞을 때 둘이 서로의 조상을 기다리며 멈추지 않게 하려는 것이다.
// 맞는 프로세스를 기다린 시간이 모두 HEAVY_IDLE_WAIT 초를 넘으면(컴퓨터가 잠든 시간은 세지 않는다) stdout 에
// `heavy-slot: wait_idle 대기가 <초>초를 넘었다: <맞은 명령줄 하나>` 를 내고 등록을 지운 뒤 124 로 끝난다.
// ps 를 읽지 못하면 등록을 지우고 1 로 끝난다. ps 가 신호로 죽었고 이 프로세스도 INT 나 TERM 을 받았으면 128+신호 번호다.
//
// 대기열: slot 폴더의 <pid>.json 이 등록 하나다(형식은 slot-entry.schema.ts). 등록과 자리 잡기, 반납은 queue.lock 의 flock 아래에서 한다.
// 같은 git 워크트리에서는 한 번에 검사 하나만 자리를 잡는다. 저장소 밖에서는 워크트리 제한을 적용하지 않는다.
// 자리를 잡으면 등록에 held_at 과 command 를 더한다. 상주 루프가 이것으로
// 자리를 오래 쥔 검사를 알린다(lib/machine/heavy-hold.ts, 상한은 HEAVY_HOLD_MAX). 이 명령은 그 값을 진행 줄에만 쓰고
// 순서와 자리 판정에는 쓰지 않는다.
// 등록이나 자리 잡기에서 잠금을 기다리는 중에 INT, TERM, HUP 을 받으면 기다림을 멈추고 128+신호 번호로 끝난다.
// 등록 전이면 지울 등록이 없고, 등록 뒤면 반납할 때 잠금을 다시 기다려 등록을 지운다.
// 끝난 pid 의 등록은 다음 검사에서 회수한다. 등록 파일을 쓴 뒤에 시작한 대기열 밖 프로세스가 그 pid 를 쓰고 있거나, 부모가 거두지 않은 좀비여도 끝난 것이다(entryAlive). start 칸이 있는 등록은 시계와 관계없는 값으로 본다(lib/holder.ts).
// 정상 종료와 INT, TERM, HUP 때는 명령이 끝난 뒤 자리를 반납한다.
// 신호를 받으면 명령의 프로세스 그룹에 TERM 을 보내고 KILL 유예(기본 10초, ORCH_KILL_GRACE_SEC) 뒤에도 살아 있으면 KILL 을 보낸다.
// macOS 에서는 slot 폴더와 명령의 TMPDIR 를 실경로로 푼다. 기본 slot 폴더는 저장소 밖 머신 폴더라 모든 저장소와 워크트리가 함께 쓴다.
//
// 종료: 명령의 종료 코드, 2 인자·설정 오류, 1 대기열·메모리 검사 실패, 124 wait_idle 대기 초과, 128+신호 번호,
//       127 명령이 없다, 126 명령을 실행할 수 없다, 129 HUP 이나 부른 쪽이 사라짐. 대기열을 건너뛰는 명령이 실행 파일 형식이 아니면 1 이다(lib/proc.ts 의 execCommand)
//
// 테스트가 Queue, classify, compileHeavy, weightOf, laneOf, launchArgv, findWatched, waitProgressLine, progressMinute 를 import 한다.
// 테스트는 main 을 함수로 부르고, 운영체제가 맡는 것(잠금, 띄우기, 그룹 신호, 프로세스 교체, 신호 받기, 원격 실행)을 SlotDeps 로 바꿔 넣는다.
// 명령으로 실행했을 때만 main 을 스스로 부른다.

import { spawn } from "node:child_process"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { accessSync, appendFileSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { constants } from "node:os"
import { basename, join } from "node:path"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { compileHeavy } from "../core/heavy.ts"
import type { Heavy } from "../core/heavy.ts"
import { killGraceMs } from "../lib/env.ts"
import { real, realPath } from "../lib/fs.ts"
import { defaultBase, git } from "../lib/git.ts"
import { readState, stateFile } from "../lib/state-layout.ts"
import { execCommand, killGroup, run, scriptCommand, signalCode } from "../lib/proc.ts"
import { layers, shellCall } from "../core/shell-args.ts"
import { scriptPath } from "../lib/commands.ts"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { locked as lockedFile } from "../lib/flock.ts"
import type { LockStop } from "../lib/flock.ts"
import { memLimit } from "../lib/machine/capacity-limits.ts"
import type { Observed } from "../lib/machine/capacity-last.schema.ts"
import { describe, observe } from "../lib/machine/machine-capacity.ts"
import { freeText, memoryBudget, readMemory } from "../lib/machine/memory.ts"
import { entryHolder, holderOf, holderRunning } from "../lib/holder.ts"
import { entryAlive, entryChecker, type EntryAlive } from "../lib/machine/entry-alive.ts"
import { earlierShares, enoughFor, judgeNeed, leftText, needText, neverText, type NeedVerdict } from "../lib/machine/memory-need.ts"
import { holdMaxSec, overHeld } from "../lib/machine/heavy-hold.ts"
import { slotMax } from "../lib/machine/machine-config.ts"
import { machineDir, machineSlotDir } from "../lib/machine/machine.ts"
import { remoteTarget } from "../core/remote.ts"
import type { Remote, Target } from "../core/remote.ts"
import type { LocalCheck } from "./local-checks.schema.ts"
import { loadRemote, record, recordBase, remoteArgv, runRemote, sshHostname } from "./remote-run.ts"
import { parseRetryAt, type RemoteRetry } from "./remote-slot-retry.schema.ts"
import { parseAllowance, type Allowance } from "./slot-allowance.schema.ts"
import { parseSlotEntry, type Lane, type MemAlert, type SlotEntry } from "./slot-entry.schema.ts"
import { renderHelp } from "../lib/help/format.ts"
import { next, SLOT_HEAVY, SLOT_NEXT } from "../lib/help/tools.ts"

const USAGE = "사용법: heavy-slot.ts [--exclusive] [--long] [--slot-dir DIR] [--slots N] -- 명령..."
const OPTION_NAMES = ["exclusive", "long", "slot-dir", "slots", "help"]
const IDLE_WAIT_SEC = "1800"
const POLL_SEC = "5"

// 문서만 바꾼 검사를 앞당기는 시간(머리 주석의 「문서만 바꾼 검사」). 등록 순서(ns)에서 뺀다
const DOCS_AHEAD_MIN = 30
const DOCS_AHEAD_NS = DOCS_AHEAD_MIN * 60 * 1e9

export type Kind = "exclusive" | "normal" | "light"
export type Mode = "machine" | "fixed" | "remote"
// 맥 상태 방식의 자리 잡기 결과. why 는 잡지 못한 까닭(queue 앞선 대기나 규칙, busy 맥 상태가 닫힘), head 는 내가 맨 앞인지
// memory 는 맨 앞에서 메모리가 모자라 기다린다는 표시이고, need 는 필요한 메모리를 적은 검사의 판단이다
// stateOnly 는 why 가 busy 일 때, 맥 상태만 아니면 지금 들어갈 수 있었는지다. 30분 넘기기는 이 시간만 센다(스펙 DECISION31)
export type ClaimResult = { ok: boolean; why?: "queue" | "busy"; head: boolean; stateOnly?: boolean; first?: true; memory?: true; need?: NeedVerdict }
// 맥 상태 가운데 이 검사가 볼 것. memoryClosed 는 % 기준의 메모리로 닫혔는지로, 필요한 메모리를 적지 않은 앞 검사가 메모리를 기다리는지 가린다
export type ClaimState = { override?: boolean; cpuBusy?: boolean; memoryClosed?: boolean }
const RAISE_SEC = "120"
const MEM_ALERT_SEC = "900"
const STATE_WAIT_SEC = "1800"
// 메모리 부족으로 거절된 검사를 같은 원격 호스트에 다시 보내는 간격(머리 주석의 "원격 실행")
const REMOTE_RETRY_MS = 60_000

class Usage extends Error {}

// 잠금을 기다리는 중에 INT 나 TERM 을 받았다. main 이 128+신호 번호로 바꾼다
class Stopped extends Error {}

// ps 가 0 이 아닌 코드로 끝났다. 신호로 죽었는지(128 초과) 보려고 코드를 함께 둔다
class PsFailed extends Error {
  code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

// heavy 절을 정규식으로 바꾼다. 판정은 core/heavy.ts 가 소유하고, 틀리면 종료 코드 2 로 가려 잡는 ConfigError 를 던진다
export { compileHeavy }

// 대기열 순서. 옛 heavy-slot.py 의 time.time_ns() 와 같은 단위(ns)다. 같은 폴더의 옛 등록과 순서를 비교한다.
// 값이 2^53 을 넘어 double 로는 수백 ns 단위로만 갈린다. 같은 값이 되면 rows 가 pid 로 순서를 다시 정한다
export function newTicket(): number {
  return Math.round((performance.timeOrigin + performance.now()) * 1e6)
}

// 명령을 조각으로 나눈다. 옛 heavy-slot.py 의 classify 와 같은 꼴이다.
// 공백뿐인 조각은 괄호를 떼기 전에 버린다. `()` 처럼 괄호를 뗀 뒤에야 비는 조각은 남는다(옛 classify 와 같다).
// deep 이면 줄바꿈, 리다이렉션이 아닌 `&`, 명령 치환에서도 나누고, `bash -euo pipefail -c` 처럼 옵션이 섞인 셸 호출에서도 글을 꺼낸다.
export function parts(argv: string[], deep = false): string[] {
  return split(argv, deep).map((part) => bare(part.replace(/^(\(?time|\/usr\/bin\/time( -l)?)\s+/, "")))
}

const bare = (part: string) => part.replace(/^\(+|\)+$/g, "").trim()

function split(argv: string[], deep: boolean): string[] {
  const shell = deep ? shellCall(argv) : null
  const inline = (argv[0] === "bash" || argv[0] === "sh") && argv[1] === "-c" ? argv.slice(2).join(" ") : argv.join(" ")
  const body = shell?.inline ? argv.slice(shell.at).join(" ") : inline
  return body.split(deep ? /&&|\|\||;|\||\n|(?<![<>&])&(?![>&])|\$\(|`|[<>]\(/ : /&&|\|\||;|\|/).flatMap((part) => part.trim() || [])
}

// 훅이 감싼 명령을 안내하는 저장소(heavy.require_slot)에서는 훅이 막은 명령을 대기열도 찾아야 한다. 놓치면 무거운 명령이 light 로 대기열 밖에서 돈다.
// 다른 저장소에서는 이렇게 잘게 나누지 않는다
function partsFor(argv: string[], heavy: Heavy): string[] {
  return parts(argv, heavy.require_slot.length > 0)
}

// partsFor 의 조각에, 실행 도구를 벗긴 안쪽 명령의 조각을 더한 것(머리 주석의 분류 2)
function partsWithInner(argv: string[], heavy: Heavy): string[] {
  return startsOf(argv.map((text) => ({ text }))).flatMap((at) => {
    const inner = argv.slice(at)
    const script = shellCall(inner)?.inline ? split(inner, heavy.require_slot.length > 0) : []
    return [...partsFor(inner, heavy), ...script.flatMap((part) => innerOf(bare(part)))]
  })
}

// 셸 글의 조각에서 실행 도구를 벗긴 안쪽마다의 원문. 낱말은 공백으로만 나누고, 따옴표 안에서 시작하는 것은 뺀다
function innerOf(part: string): string[] {
  const words = Array.from(part.matchAll(/\S+/g), ({ 0: text, index }) => ({ text, index }))
  const fronts = startsOf(words).map((at) => part.slice(0, words[at].index))
  return fronts.filter((front) => front && !/["']/.test(front.replace(/"[^"]*"|'[^']*'/g, ""))).map((front) => part.slice(front.length))
}

// layers 가 낸 자리. `bash -n 파일` 은 문법만 보고 실행하지 않으므로 그 파일부터 뺀다
function startsOf(words: { text: string }[]): number[] {
  const { starts } = layers(words)
  const unrun = starts.findIndex((at, i) => i > 0 && shellCall([words[starts[i - 1]].text]) && words.slice(starts[i - 1], at).some(({ text }) => /^-[a-mo-z]*n[a-z]*$/.test(text)))
  return unrun < 0 ? starts : starts.slice(0, unrun)
}

// 맥 공용 대기열에서 이 명령이 쓰는 자리 수. 조각마다 heavy.weights 에 맞는 값 가운데 가장 큰 값, 없으면 1 이다.
// slotMax 보다 크면 slotMax 로 줄이고 경고 문구를 함께 낸다
export function weightOf(argv: string[], heavy: Heavy, slotMax: number): { weight: number; warning?: string } {
  let weight = 1
  for (const piece of partsWithInner(argv, heavy)) for (const [pattern, value] of heavy.weights) if (pattern.test(piece)) weight = Math.max(weight, value)
  if (weight <= slotMax) return { weight }
  return { weight: slotMax, warning: `heavy-slot: 경고: 무게 ${weight} 가 안전 상한 ${slotMax} 보다 커서 ${slotMax} 로 센다` }
}

// 이 명령에 필요한 메모리(GB). 조각마다 heavy.memory_gb 에 맞는 값 가운데 가장 큰 값, 맞는 것이 없으면 undefined 다
export function needOf(argv: string[], heavy: Heavy): number | undefined {
  const found = partsWithInner(argv, heavy).flatMap((piece) => heavy.memory_gb.flatMap(([pattern, value]) => (pattern.test(piece) ? [value] : [])))
  return found.length > 0 ? Math.max(...found) : undefined
}

export function classify(argv: string[], heavy: Heavy): Kind {
  const pieces = partsFor(argv, heavy)
  const all = partsWithInner(argv, heavy)
  const any = (patterns: RegExp[]) => all.some((piece) => patterns.some((pattern) => pattern.test(piece)))
  if (any(heavy.exclusive)) return "exclusive"
  if (any(heavy.normal)) return "normal"
  const light = pieces.length > 0 && pieces.every((piece) => heavy.light.some((pattern) => pattern.test(piece)))
  return light ? "light" : "normal"
}

// 이 워크트리에서 바뀐 파일이 모두 Markdown 인가. origin 기본 브랜치와 갈라진 곳부터의 변경과 커밋하지 않은 변경, 추적하지 않는 새 파일을 본다.
// 바뀐 파일이 없거나 하나라도 읽지 못하면 false 라 온 순서대로 기다린다
export function docsOnly(worktree: string): boolean {
  const base = defaultBase(worktree)
  if (base === null) return false
  const forked = git(worktree, ["merge-base", `origin/${base}`, "HEAD"])
  if (forked.code !== 0 || !forked.stdout.trim()) return false
  const listed = [
    ["diff", "--name-only", "--no-renames", "-z", forked.stdout.trim()],
    ["ls-files", "-z", "--others", "--exclude-standard"],
  ].map((args) => git(worktree, args))
  if (listed.some((done) => done.code !== 0)) return false
  const files = listed.flatMap((done) => done.stdout.split("\0").filter(Boolean))
  return files.length > 0 && files.every((file) => /\.md$/i.test(file))
}

// 문서만 바꿨을 때 앞당겨도 되는 명령인가. 저장소가 무겁다고 적은 명령은 문서만 바꿨어도 온 순서를 지킨다
export function mayGoAhead(argv: string[], heavy: Heavy): boolean {
  const heavyPiece = partsFor(argv, heavy).some((piece) => [...heavy.normal, ...heavy.require_slot].some((pattern) => pattern.test(piece)))
  return classify(argv, heavy) === "normal" && !heavyPiece && laneOf(argv, heavy) === "short" && weightOf(argv, heavy, Number.MAX_SAFE_INTEGER).weight === 1
}

// 맥 공용 대기열에서 이 명령이 설 줄. 조각 하나라도 heavy.long 에 맞으면 long 이다
export function laneOf(argv: string[], heavy: Heavy): Lane {
  return partsFor(argv, heavy).some((piece) => heavy.long.some((pattern) => pattern.test(piece))) ? "long" : "short"
}

// 파일 잠금 아래에서 동기 함수를 부른다. 기본은 lib/flock.ts 의 locked 다
export type Lock = <T>(lockFile: string, fn: () => T, stop?: LockStop) => Promise<T>

// queue.lock 을 잡은 채로 fn 을 부른다(lib/flock.ts). 기다리는 중에 INT, TERM, HUP 을 받으면 Stopped 를 던진다
function locked<T>(lockFile: string, fn: () => T, lock: Lock = deps.lock): Promise<T> {
  return lock(lockFile, fn, {
    stopped: () => stopSignal !== null,
    add: (wake) => wakers.add(wake),
    remove: (wake) => wakers.delete(wake),
    error: () => new Stopped("queue.lock 을 기다리는 중에 멈췄다"),
  })
}

const laneOfRow = (row: SlotEntry): Lane => row.lane ?? "short"

// 하나의 파일 잠금 아래 등록과 선점을 처리해 pid 기록이 중간에 드러나지 않는다.
export class Queue {
  readonly root: string
  readonly slots: number
  readonly pid: number
  readonly entry: string
  // 자리를 잡을 때 등록에 적는 명령줄(머리 주석의 "대기열")
  readonly command: string
  private readonly isAlive: EntryAlive
  // 등록 파일을 쓰려 했는지. 쓰기 전에 멈췄으면 반납할 때 잠금을 기다리지 않는다
  private written = false
  private readonly now: () => number
  private readonly worktree?: string
  readonly mode: Mode
  readonly weight: number
  readonly lane: Lane
  readonly slotMax: number
  readonly needGb?: number
  // 등록에 적은 메모리 대기 알림. 다시 등록해도 남긴다
  private memAlert?: MemAlert
  private readonly raiseMs: number
  private readonly lockWith?: Lock
  private readonly exact: boolean

  constructor(
    root: string,
    slots: number,
    opts: {
      pid?: number
      alive?: EntryAlive
      // 테스트가 바꾸는 /proc 폴더
      proc?: string
      command?: string
      now?: () => number
      worktree?: string
      mode?: Mode
      weight?: number
      lane?: Lane
      needGb?: number
      slotMax?: number
      raiseMs?: number
      lock?: Lock
      // 등록에 시계와 관계없는 시작 값을 적는다(SlotEntry 의 start)
      exact?: boolean
    } = {},
  ) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    this.root = real(root)
    this.slots = slots
    this.pid = opts.pid ?? process.pid
    this.isAlive = opts.alive ?? ((pid, reused) => entryAlive(pid, reused, opts.proc))
    this.command = opts.command ?? ""
    this.now = opts.now ?? Date.now
    this.worktree = opts.worktree
    this.mode = opts.mode ?? "fixed"
    this.weight = opts.weight ?? 1
    this.lane = opts.lane ?? "short"
    this.needGb = opts.needGb
    this.slotMax = opts.slotMax ?? slots
    this.raiseMs = opts.raiseMs ?? 120_000
    this.lockWith = opts.lock
    this.exact = opts.exact ?? false
    this.entry = join(this.root, `${this.pid}.json`)
  }

  private lock<T>(fn: () => T): Promise<T> {
    return locked(join(this.root, "queue.lock"), fn, this.lockWith ?? deps.lock)
  }

  // 등록된 pid. 등록 파일을 읽지 않고 이름만 본다. wait_idle 이 대상에서 뺄 프로세스를 고를 때 쓴다
  registeredPids(): number[] {
    return readdirSync(this.root)
      .filter((name) => name.endsWith(".json"))
      .map((name) => Number(name.slice(0, -".json".length)))
      .filter((pid) => Number.isInteger(pid) && pid > 0)
  }

  // 잠금 아래에서만 부른다. 끝난 pid 의 등록은 지운다.
  private rows(): SlotEntry[] {
    const files: { pid: number; file: string; since?: number }[] = []
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith(".json")) continue
      const stem = name.slice(0, -".json".length)
      if (!/^\d+$/.test(stem)) throw new Error(`queue entry name is not a pid: ${join(this.root, name)}`)
      const pid = Number(stem)
      const file = join(this.root, name)
      // 자기 등록은 register 가 새로 쓴 것이라 시각을 보지 않는다
      files.push({ pid, file, since: pid === this.pid ? undefined : statSync(file, { throwIfNoEntry: false })?.mtimeMs })
    }
    const isLive = entryChecker(files, this.isAlive)
    const rows: SlotEntry[] = []
    for (const { pid, file } of files) {
      const holder = entryHolder(file)
      if (!(holder ? holderRunning(holder) : isLive(pid))) {
        rmSync(file, { force: true })
        continue
      }
      rows.push(parseSlotEntry(JSON.parse(readFileSync(file, "utf8")), pid, file))
    }
    return rows.sort((a, b) => a.ticket - b.ticket || a.pid - b.pid)
  }

  // ticket 을 주면 그 순서로 등록한다. 원격이 안 돼 맥 대기열로 돌아올 때 처음 순서를 지키려는 것이다(스펙 REQ13)
  register(exclusive: boolean, ticket = newTicket()): Promise<void> {
    return this.lock(() => {
      const before = this.registeredPids().length
      // 같은 pid 를 쓰던 죽은 검사의 등록이 남아 있으면 아래 rows 가 산 등록으로 읽는다
      rmSync(this.entry, { force: true })
      if (this.mode === "machine") {
        // 반납하지 못하고 죽은 검사가 있었으면 그 검사가 떠난 것으로 보고 낮춘다. 내 등록을 쓴 뒤에는 기다리는 검사가 있어 낮추지 못한다
        const rows = this.rows()
        if (rows.length < before) this.lowerAllowance(rows)
      }
      if (this.mode === "fixed" && this.rows().some((row) => row.slots !== this.slots)) throw new Error("active queue uses a different HEAVY_SLOTS value")
      const row: SlotEntry = { pid: this.pid, ticket, exclusive, held: false, slots: this.mode === "machine" ? 0 : this.slots, worktree: this.worktree }
      if (this.mode === "machine") {
        row.weight = this.weight
        row.lane = this.lane
      }
      if (this.exact) row.start = holderOf(this.pid).start
      if (this.needGb !== undefined) row.need_gb = this.needGb
      if (this.memAlert) row.mem_alert = this.memAlert
      this.written = true
      this.idle = false
      this.writeEntry(row)
    })
  }

  // wait_idle 로 기다리기 시작하거나 끝났음을 등록에 남긴다. 다른 줄이 자리를 잡으려 하지 않는 검사에 양보하지 않게 한다
  private idle = false
  async markIdle(idle: boolean): Promise<void> {
    if (this.mode !== "machine" || this.idle === idle) return
    await this.edit((row) => {
      if (idle) row.idle = true
      else delete row.idle
    })
    this.idle = idle
  }

  // mem-gate 와 상주 루프는 잠금 없이 등록을 읽는다. 이름을 바꿔 써서 반쯤 쓴 등록의 몫을 빠뜨리지 않게 한다
  private writeEntry(row: SlotEntry): void {
    writeFileAtomic(this.entry, JSON.stringify(row))
  }

  // 자기 등록의 칸을 고친다
  private edit(change: (row: SlotEntry) => void): Promise<void> {
    return this.lock(() => {
      const row = JSON.parse(readFileSync(this.entry, "utf8")) as SlotEntry
      change(row)
      this.writeEntry(row)
    })
  }

  // 명령을 시작했음을 적는다. 뒤 검사가 이 검사의 몫을 센다
  async markStarted(): Promise<void> {
    if (this.needGb === undefined) return
    await this.edit((row) => {
      row.started_at = this.now()
    })
  }

  // 메모리를 오래 기다렸음을 적는다. 상주 루프가 한 번 알린다
  async alertMemory(alert: Omit<MemAlert, "command">): Promise<void> {
    this.memAlert = { command: this.command, ...alert }
    await this.edit((row) => {
      row.mem_alert = this.memAlert
    })
  }

  // 필요한 메모리를 적은 검사가 지금 메모리로는 시작할 수 있는지. 적지 않았거나 한도가 없으면 null 이다. 자리를 잡은 검사의 몫은 잠금 없이 읽는다
  judge(): NeedVerdict | null {
    return this.needGb === undefined ? null : judgeNeed(this.needGb, earlierShares(this.root, this.pid, this.isAlive), this.now())
  }

  // 원격 대기열에서 마지막 claim 이 쓴 자리 수. 저장소마다 remote.slots 가 다르면 가장 작은 값이다(설계 DECISION12)
  lastLimit = 0
  // 맥 상태 방식에서 마지막으로 자리를 못 잡은 상태. 진행 줄이 읽는다. 잡으면 비운다
  waitAhead = 0
  waitReason = ""

  claim(): Promise<boolean> {
    return this.lock(() => {
      const rows = this.rows()
      const limit = this.mode === "remote" ? Math.min(...rows.map((row) => row.slots)) : this.slots
      this.lastLimit = limit
      const own = rows.find((row) => row.pid === this.pid)
      if (!own) throw new Error(`queue entry is missing: ${this.entry}`)
      const held = rows.filter((row) => row.held)
      const waiting = rows.filter((row) => !row.held)
      const index = waiting.indexOf(own)
      if (index < 0) throw new Error(`queue entry already holds a slot: ${this.entry}`)
      const ahead = waiting.slice(0, index)
      if (held.some((row) => row.exclusive)) return false
      if (own.worktree && [...held, ...ahead].some((row) => row.worktree === own.worktree)) return false
      const ready = own.exclusive ? held.length === 0 && ahead.length === 0 : !ahead.some((row) => row.exclusive) && ahead.length < limit - held.length
      if (ready) {
        own.held = true
        own.held_at = this.now()
        own.command = this.command
        this.writeEntry(own)
      }
      return ready
    })
  }

  // 자리를 쥔 채 띄운 명령의 그룹도 주인으로 적는다. 같은 자리를 그 그룹 번호로 한 번 더 등록해, 이 프로세스만 죽고 명령이 일을 계속하는 동안 자리를 넘기지 않는다.
  // 그 등록은 그룹이 모두 끝나면 회수된다. 명령이 일을 시작하기 전에 부른다
  private shared = false
  shareWith(pid: number, command: string): Promise<void> {
    return this.lock(() => {
      const own = JSON.parse(readFileSync(this.entry, "utf8")) as SlotEntry
      if (!own.held) throw new Error(`queue entry does not hold a slot: ${this.entry}`)
      this.shared = true
      writeFileAtomic(join(this.root, `${pid}.json`), JSON.stringify({ ...own, ...holderOf(pid, command) }))
    })
  }

  private retryFile(): string {
    return join(this.root, "retry.state")
  }

  // 이 원격 호스트에 다시 보내도 되는 시각(epoch ms). 없거나 깨졌거나, 시계가 되돌아가 간격보다 먼 미래면 0 이다
  private readRetryAt(everyMs: number): number {
    try {
      return parseRetryAt(JSON.parse(readFileSync(this.retryFile(), "utf8")), this.now(), everyMs)
    } catch {
      return 0
    }
  }

  private writeRetryAt(at: number): void {
    const retry: RemoteRetry = { at }
    writeFileSync(this.retryFile(), JSON.stringify(retry))
  }

  // 원격이 메모리 부족으로 거절했다. 모든 검사의 다음 재시도를 지금부터 everyMs 뒤로 민다
  delayRetry(everyMs: number): Promise<void> {
    return this.lock(() => this.writeRetryAt(this.now() + everyMs))
  }

  // 거절된 검사가 다시 보낼 자리를 잡는다. 못 잡으면 등록을 남기지 않는다. ticket 은 처음 부른 순서다.
  // 자리와 재시도 시각을 한 잠금 안에서 바꿔, 함께 거절된 검사 가운데 하나만 보낸다
  async takeRetry(ticket: number, everyMs: number): Promise<boolean> {
    // 아직이면 잠금 도우미를 띄우지 않는다
    if (this.now() < this.readRetryAt(everyMs)) return false
    return this.lock(() => {
      if (this.now() < this.readRetryAt(everyMs)) return false
      rmSync(this.entry, { force: true })
      const rows = this.rows()
      const limit = Math.min(this.slots, ...rows.map((row) => row.slots))
      if (rows.filter((row) => row.held || row.ticket < ticket).length >= limit) return false
      const row: SlotEntry = { pid: this.pid, ticket, exclusive: false, held: true, slots: this.slots, held_at: this.now(), command: this.command }
      this.written = true
      this.writeEntry(row)
      this.writeRetryAt(this.now() + everyMs)
      return true
    })
  }

  private allowanceFile(): string {
    return join(this.root, "allowance.state")
  }

  // 잠금 아래에서만 부른다. 깨졌거나 없으면 허용량 0 이다
  private readAllowance(): Allowance {
    try {
      return parseAllowance(JSON.parse(readFileSync(this.allowanceFile(), "utf8")), this.now(), this.raiseMs)
    } catch {
      return { capacity: 0, raisedAt: 0 }
    }
  }

  private writeAllowance(allowance: Allowance): void {
    writeFileSync(this.allowanceFile(), JSON.stringify(allowance))
  }

  // 잠금 아래에서만 부른다. 기다리는 등록이 없으면 허용량을 잡힌 무게 합으로 낮춘다. 남겨 둔 자리의 기한이 지나지 않았으면 그대로 둔다
  private lowerAllowance(rows: SlotEntry[]): void {
    if (rows.some((row) => !row.held)) return
    const allowance = this.readAllowance()
    if (allowance.warmUntil !== undefined && this.now() < allowance.warmUntil) return
    const heldWeight = rows.reduce((sum, row) => sum + this.weightOf(row), 0)
    this.writeAllowance({ capacity: Math.min(allowance.capacity, heldWeight), raisedAt: allowance.raisedAt, last: allowance.last })
  }

  // 잠금 아래에서만 부른다. 자기 등록이 자리를 쥐었으면 그 무게, 아니면 null 이다
  private readOwnWeight(): number | null {
    try {
      const row = JSON.parse(readFileSync(this.entry, "utf8")) as SlotEntry
      return row.held ? this.weightOf(row) : null
    } catch {
      return null
    }
  }

  private weightOf(row: SlotEntry): number {
    return row.exclusive ? this.slotMax : Math.min(row.weight ?? 1, this.slotMax)
  }

  // 맥 상태 방식의 자리 잡기(머리 주석의 "허용량"). open 은 queue.lock 밖에서 읽은 맥 상태, override 는 30분 넘기기, cpuBusy 는 닫힌 까닭이 CPU 뿐인지다.
  // 필요한 메모리로 판단하는 검사는 open 과 cpuBusy 에 CPU 만 본 상태를 주고, 메모리는 여기서 본다. 잡힌 검사의 몫을 잠금 안에서 세어 잇달아 온 검사 둘이 함께 통과하지 않게 한다
  claimMachine(open: boolean, { override = false, cpuBusy = false, memoryClosed = false }: ClaimState = {}): Promise<ClaimResult> {
    return this.lock(() => {
      const rows = this.rows()
      const own = rows.find((row) => row.pid === this.pid)
      if (!own) throw new Error(`queue entry is missing: ${this.entry}`)
      const held = rows.filter((row) => row.held)
      const waiting = rows.filter((row) => !row.held)
      const index = waiting.indexOf(own)
      if (index < 0) throw new Error(`queue entry already holds a slot: ${this.entry}`)
      const ahead = waiting.slice(0, index)
      const laneAhead = ahead.filter((row) => laneOfRow(row) === this.lane)
      // 같은 워크트리 규칙으로만 막힌 검사는 "맨 앞" 과 앞 무게에서 뺀다. 그 검사가 뒤의 다른 저장소 검사의 늘리기를 막지 않게 한다.
      // 다른 줄에서 먼저 기다리는 같은 워크트리의 검사에 막힌 것도 뺀다. 빼지 않으면 그 검사가 다른 줄의 차례까지 자기 줄을 막는다
      const active = waiting.filter(
        (row, at) => !(row.worktree && (held.some((h) => h.worktree === row.worktree) || waiting.slice(0, at).some((w) => laneOfRow(w) !== laneOfRow(row) && w.worktree === row.worktree))),
      )
      const shares = held.flatMap((row) => (row.need_gb === undefined ? [] : [{ pid: row.pid, needGb: row.need_gb, startedAt: row.started_at }]))
      const need = own.need_gb === undefined ? null : judgeNeed(own.need_gb, shares, this.now())
      // 안전 상한에 드는지. 뒤에 와서 먼저 시작한 0GB 검사의 자리는 빼고 센다. 빼지 않으면 그 검사 때문에 앞 검사의 메모리 대기 시간이 멈춘다
      const limited = need !== null || memoryBudget() !== null
      const fits = (row: SlotEntry): boolean => {
        const kept = held.filter((other) => !(limited && other.need_gb === 0 && rows.indexOf(other) > rows.indexOf(row)))
        return kept.reduce((sum, other) => sum + this.weightOf(other), 0) + this.weightOf(row) <= this.slotMax
      }
      const lacks = (row: SlotEntry): boolean => (row.need_gb === undefined ? memoryClosed : need !== null && !enoughFor(need, row.need_gb))
      // 0GB 검사가 앞지를 검사. 메모리만 기다리는 검사와 그 뒤에 막힌 검사다. 뒤의 0GB 검사는 같은 워크트리일 때만 막힌다
      const overtaken = new Set<SlotEntry>()
      if (need && enoughFor(need, 0)) {
        let short = false
        for (const row of active) {
          if (row.idle) continue
          if (lacks(row)) short = true
          const behind = row.need_gb !== 0 || (row.worktree !== undefined && [...overtaken].some((other) => other.worktree === row.worktree))
          if (short && behind && fits(row)) overtaken.add(row)
        }
      }
      // row 가 앞의 검사로 세는 줄. 0GB 가 아닌 검사는 앞지르지 않는다
      const linedFor = (row: SlotEntry): SlotEntry[] => active.filter((other) => row.need_gb !== 0 || !overtaken.has(other))
      const lined = linedFor(own)
      const aheadActive = lined.filter((row) => laneAhead.includes(row))
      const head = aheadActive.length === 0
      const heldInLane = held.some((row) => laneOfRow(row) === this.lane)
      const blocked = (reason: string, count = laneAhead.length): ClaimResult => {
        this.waitAhead = count
        this.waitReason = reason
        return { ok: false, why: "queue", head }
      }
      if (held.some((row) => row.exclusive)) return blocked("exclusive 검사가 자리를 쥔다")
      if (own.worktree && [...held, ...ahead].some((row) => row.worktree === own.worktree)) return blocked("같은 워크트리", ahead.length)
      if (!own.exclusive && ahead.some((row) => row.exclusive)) return blocked("앞에 exclusive 검사가 있다", ahead.length)
      if (own.exclusive && (held.length > 0 || ahead.length > 0)) return blocked("exclusive 는 혼자 실행한다", ahead.length)
      let allowance = this.readAllowance()
      const heldWeight = held.reduce((sum, row) => sum + this.weightOf(row), 0)
      const memoryShort = need ? !need.ok : memoryClosed
      // rows 가운데 지금 메모리로 시작할 수 없는 검사가 있는지. 쉬는(idle) 검사는 자리를 잡으려 하지 않으므로 뺀다
      const lacksMemory = (rows: SlotEntry[]): boolean => {
        const eager = rows.filter((row) => !row.idle)
        const most = Math.max(...eager.map((row) => row.need_gb ?? -1))
        const front = most >= 0 ? judgeNeed(most, shares, this.now()) : null
        return front?.ok === false || (memoryClosed && eager.some((row) => row.need_gb === undefined || front === null))
      }
      // 맨 앞이고 안전 상한에도 막히지 않았을 때만 메모리를 기다리는 것으로 센다
      const waits = { ...(memoryShort && head && fits(own) ? { memory: true as const } : {}), ...(need ? { need } : {}) }
      // 다른 줄의 맨 앞에 양보한다. exclusive 는 앞의 검사를 모두 기다리고 lane 없는 옛 등록도 그러하므로 양보하면 서로 멈춘다
      const rival = lined.find((row) => laneOfRow(row) !== this.lane)
      if (rival && rival.lane !== undefined && !rival.idle && !rival.exclusive && !waiting.slice(0, waiting.indexOf(rival)).some((row) => row.exclusive)) {
        const rivalHeld = held.some((row) => laneOfRow(row) !== this.lane)
        // 늦게 온 상대가 메모리 때문에 시작하지 못하면 양보하지 않는다. 상대보다 먼저 온 검사가 메모리를 기다려도 상대는 시작하지 못한다.
        // 나도 메모리가 모자라면 어차피 시작하지 못하므로 그대로 양보한다. % 기준만 쓰는 컴퓨터는 늘 이쪽이라 순서가 바뀌지 않는다
        const stuck = !memoryShort && !ahead.includes(rival) && lacksMemory(lined.slice(0, lined.indexOf(rival) + 1))
        if (!stuck && (heldInLane === rivalHeld ? allowance.last === this.lane : heldInLane)) return { ...blocked("다른 줄의 차례"), ...waits }
      }
      // 줄마다 하나는 CPU 가 바빠도 돌린다. 오래 걸리는 일이나 대기열 밖의 일이 끝나기를 짧은 검사가 기다리지 않게 한다(스펙 DECISION20, DECISION37)
      const first = !open && cpuBusy && head && !heldInLane
      if ((!open && !override && !first) || need?.ok === false) {
        // 맥 상태만 아니면 들어갈 수 있었는지. 안전 상한이나 늘리기 간격에도 막혔으면 넘기기 시간에 넣지 않는다
        const mineIfOpen = this.weightOf(own)
        const aheadIfOpen = aheadActive.reduce((sum, row) => sum + this.weightOf(row), 0)
        const stateOnly =
          heldWeight + aheadIfOpen + mineIfOpen <= Math.min(allowance.capacity, this.slotMax) || (head && this.now() - allowance.raisedAt >= this.raiseMs && heldWeight + mineIfOpen <= this.slotMax)
        // 컴퓨터는 바쁘지 않고 자기 메모리만 모자라면, 먼저 온 검사가 지금 이어받을 수 있는 자리는 남긴다. 아래의 3 과 같게 센다. 지우면 그 검사가 늘리기 간격을 기다린다.
        // 그 밖의 자리는 낮춘다. 그대로 두면 메모리가 풀렸을 때 뒤의 검사가 간격 없이 한꺼번에 들어온다. 맨 앞이면 남길 자리가 없어 잡힌 무게 합이 된다
        const took: SlotEntry[] = []
        // 줄마다 남길 무게. took 은 이어받을 검사의 것, rest 는 그 앞에 남아 있어 함께 세는 쉬는 검사의 것이다
        const kept = { short: { took: 0, rest: 0 }, long: { took: 0, rest: 0 } }
        if (open && need && (allowance.warmUntil === undefined || this.now() < allowance.warmUntil)) {
          // 먼저 온 검사가 차례로 자리를 잡는다고 보고 따라간다. 어느 줄이 먼저 잡을지는 정해져 있지 않아 capacity 에 드는지는 줄마다 본다. 잡은 검사와 워크트리가 같은 검사는 active 처럼 줄에서 빠진다
          const sameTree = (row: SlotEntry, others: SlotEntry[]): boolean => row.worktree !== undefined && others.some((other) => other.worktree === row.worktree)
          for (const row of active.filter((each) => ahead.includes(each) && !each.idle && !lacks(each))) {
            const earlier = ahead.slice(0, ahead.indexOf(row))
            if (sameTree(row, earlier)) continue
            const before = linedFor(row).filter((other) => earlier.includes(other) && !took.includes(other) && !sameTree(other, took))
            if (before.some((other) => !other.idle && lacks(other))) continue
            const lane = kept[laneOfRow(row)]
            const rest = before.filter((other) => laneOfRow(other) === laneOfRow(row)).reduce((sum, other) => sum + this.weightOf(other), 0)
            if (heldWeight + lane.took + rest + this.weightOf(row) > Math.min(allowance.capacity, this.slotMax)) continue
            took.push(row)
            lane.took += this.weightOf(row)
            lane.rest = rest
          }
        }
        const reserved = heldWeight + kept.short.took + kept.short.rest + kept.long.took + kept.long.rest
        const capacity = Math.max(heldWeight, Math.min(allowance.capacity, reserved))
        const warmUntil = capacity > heldWeight ? allowance.warmUntil : undefined
        if (allowance.capacity !== capacity || allowance.warmUntil !== warmUntil) this.writeAllowance({ capacity, raisedAt: allowance.raisedAt, warmUntil, last: allowance.last })
        this.waitAhead = laneAhead.length
        this.waitReason = "이 컴퓨터가 바쁘다"
        return { ok: false, why: "busy", head, stateOnly, ...waits }
      }
      // 먼저 등록한 검사가 메모리를 기다리면 앞지르지 않는다. 메모리 기준이 검사마다 달라 뒤 검사만 통과할 수 있다. 0GB 검사가 앞지를 검사는 lined 에 없다
      const front = lined.filter((row) => ahead.includes(row))
      if (lacksMemory(front)) return blocked("앞선 검사가 메모리를 기다린다", front.filter((row) => !row.idle).length)
      // 남겨 둔 자리의 기한이 지났으면 잡힌 무게 합으로 낮춘다
      if (allowance.warmUntil !== undefined && this.now() >= allowance.warmUntil) {
        allowance = { capacity: Math.min(allowance.capacity, heldWeight), raisedAt: allowance.raisedAt, last: allowance.last }
        this.writeAllowance(allowance)
      }
      const mine = this.weightOf(own)
      const aheadWeight = aheadActive.reduce((sum, row) => sum + this.weightOf(row), 0)
      const limit = Math.min(allowance.capacity, this.slotMax)
      let ready = !first && heldWeight + aheadWeight + mine <= limit
      if (ready) this.writeAllowance({ capacity: allowance.capacity, raisedAt: allowance.raisedAt, last: this.lane })
      // first 는 남은 허용량이 커도 자기 무게로 다시 쓴다. 그대로 두면 맥이 열릴 때 뒤의 검사가 간격 없이 한꺼번에 들어온다
      if (!ready && head && (first || this.now() - allowance.raisedAt >= this.raiseMs) && heldWeight + mine <= this.slotMax) {
        this.writeAllowance({ capacity: heldWeight + mine, raisedAt: this.now(), last: this.lane })
        ready = true
      }
      if (!ready) return blocked(laneAhead.length > 0 ? "앞선 검사" : "자리 한도")
      this.waitAhead = 0
      this.waitReason = ""
      own.held = true
      own.held_at = this.now()
      own.command = this.command
      this.writeEntry(own)
      return { ok: true, head, ...(first ? { first } : {}) }
    })
  }

  // 잠금을 잡지 못해도 자기 등록은 지운다. 남겨 두면 이 pid 가 끝날 때까지 뒤의 검사가 기다린다.
  // 맥 상태 방식이면 같은 잠금 안에서, 기다리는 등록이 없을 때 허용량을 남은 잡힌 무게 합과 방금 반납한 무게로 낮추고
  // 반납한 자리는 raiseMs 동안 남겨 둔다(규칙 7). 그 안에 온 다음 검사는 수를 늘리지 않으므로 2분을 기다리지 않는다.
  // 자리를 못 잡고 떠나면 반납한 자리가 없으므로 남은 잡힌 무게 합으로만 낮춘다
  async cleanup(): Promise<void> {
    if (!this.written) return
    this.written = false
    try {
      await this.lock(() => {
        const mine = this.readOwnWeight()
        rmSync(this.entry, { force: true })
        // 끝난 명령의 등록을 회수한다. 살아 있으면 남긴다
        if (this.shared) this.rows()
        if (this.mode !== "machine") return
        const rows = this.rows()
        if (mine === null) return this.lowerAllowance(rows)
        if (rows.some((row) => !row.held)) return
        const heldWeight = rows.reduce((sum, row) => sum + this.weightOf(row), 0)
        const allowance = this.readAllowance()
        this.writeAllowance({ capacity: Math.min(allowance.capacity, heldWeight + mine), raisedAt: allowance.raisedAt, warmUntil: this.now() + this.raiseMs, last: allowance.last })
      })
    } catch {
      rmSync(this.entry, { force: true })
    }
  }
}

// 명령줄이 patterns 에 맞는 프로세스 하나의 명령줄. 없으면 null. ps 를 읽지 못하면 PsFailed 다.
function busyProcess(patterns: RegExp[], registered: number[]): string | null {
  const done = run(["ps", "-axo", "pid=,ppid=,command="])
  if (done.code !== 0) throw new PsFailed(done.code, `프로세스 목록을 읽지 못했다(ps 종료 코드 ${done.code}): ${done.stderr.trim()}`)
  const rows: { pid: number; ppid: number; command: string }[] = []
  for (const line of done.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line)
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] })
  }
  const parent = new Map(rows.map((row) => [row.pid, row.ppid]))
  const children = new Map<number, number[]>()
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row.pid])
  const skip = new Set<number>()
  // 자기와 등록된 heavy-slot 의 조상. 이미 본 pid 에서 멈춰 ppid 가 고리를 이루어도 끝난다
  const up = new Set<number>()
  for (const start of [process.pid, ...registered]) {
    for (let pid: number | undefined = start; pid !== undefined && !up.has(pid); pid = parent.get(pid)) {
      up.add(pid)
      skip.add(pid)
    }
  }
  // 등록된 heavy-slot 과 그 자손. 자기도 등록돼 있으므로 ps 같은 자기 자식도 여기서 빠진다
  const seen = new Set<number>()
  const stack = [...registered]
  while (stack.length > 0) {
    const pid = stack.pop() as number
    if (seen.has(pid)) continue
    seen.add(pid)
    skip.add(pid)
    stack.push(...(children.get(pid) ?? []))
  }
  const found = rows.find((row) => !skip.has(row.pid) && patterns.some((pattern) => pattern.test(row.command)))
  return found ? found.command : null
}

function seconds(name: string, fallback: string): number {
  const text = process.env[name] ?? fallback
  const value = Number(text)
  if (text.trim() === "" || !Number.isFinite(value) || value < 0) throw new Error(`${name} 는 0 이상의 초여야 한다: ${text}`)
  return value
}

type Parsed = { exclusive: boolean; long: boolean; slotDir?: string; slots?: number; slotSource: string; command: string[] }

function parse(argv: string[]): Parsed | "help" {
  let exclusive = false
  let long = false
  let slotDir = process.env.HEAVY_SLOT_DIR || undefined
  let slotsText = process.env.HEAVY_SLOTS
  let slotSource = "HEAVY_SLOTS"
  let i = 0
  for (; i < argv.length; i++) {
    const token = argv[i]
    if (token === "--") {
      i++
      break
    }
    if (token === "-h") return "help"
    if (!token.startsWith("-") || token === "-") break
    if (!token.startsWith("--")) throw new Usage(`모르는 옵션: ${token}`)
    const eq = token.indexOf("=")
    const given = eq >= 0 ? token.slice(2, eq) : token.slice(2)
    const matches = OPTION_NAMES.includes(given) ? [given] : OPTION_NAMES.filter((name) => name.startsWith(given))
    if (matches.length > 1) throw new Usage(`--${given} 이 여러 옵션의 접두다: ${matches.map((name) => `--${name}`).join(", ")}`)
    if (matches.length === 0) throw new Usage(`모르는 옵션: ${token}`)
    const name = matches[0]
    if (name === "help") return "help"
    if (name === "exclusive" || name === "long") {
      if (eq >= 0) throw new Usage(`--${name} 는 값을 받지 않는다`)
      if (name === "long") long = true
      else exclusive = true
      continue
    }
    let value: string
    if (eq >= 0) value = token.slice(eq + 1)
    else if (i + 1 < argv.length) value = argv[++i]
    else throw new Usage(`--${name} 에 값이 필요하다`)
    if (name === "slot-dir") slotDir = value
    else {
      slotsText = value
      slotSource = "--slots"
    }
  }
  if (slotsText !== undefined && !/^\s*[+-]?\d+\s*$/.test(slotsText)) throw new Usage(`--slots 는 정수여야 한다: ${slotsText}`)
  const slots = slotsText === undefined ? undefined : Number(slotsText)
  const command = argv.slice(i)
  if (command.length === 0 || (slots !== undefined && (!Number.isSafeInteger(slots) || slots < 1))) throw new Usage("a command and positive slot count are required")
  return { exclusive, long, slotDir, slots, slotSource, command }
}

// 바꿔 넣는 자리 -------------------------------------------------------------

// 운영체제가 맡는 동작. 테스트가 main 의 둘째 인자로 바꿔 넣는다. 판단은 이 파일에 남고, 여기에는 동작만 둔다
export type SlotDeps = {
  // queue.lock 의 flock
  lock: Lock
  // 지킴이(perl)를 새 세션으로 띄운다
  spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  // 명령의 프로세스 그룹에 신호를 보낸다
  killGroup: (pid: number, signal: NodeJS.Signals) => void
  // 이 프로세스를 명령으로 바꾼다(중첩 호출과 가벼운 명령). 바꾸지 못하면 종료 코드다
  exec: (argv: string[], label: string) => number
  // pid 가 살아 있는지. 등록 회수와 부른 쪽 감시가 쓴다. reused 를 주면 물려받은 pid 인지도 본다
  alive: (pid: number, reused?: () => boolean) => boolean
  // INT, TERM, HUP 을 받으면 handler 를 부르게 건다
  onSignals: (handler: (signal: NodeJS.Signals) => void) => void
  runRemote: typeof runRemote
  sshHostname: typeof sshHostname
  // 거절된 검사를 다시 보내는 간격. 테스트만 줄인다
  remoteRetryMs: number
}

const REAL: SlotDeps = {
  lock: lockedFile,
  spawn: (command, args, options) => spawn(command, args, options),
  killGroup,
  exec: execCommand,
  alive: (pid, reused) => entryAlive(pid, reused),
  onSignals: (handler) => {
    process.on("SIGINT", handler)
    process.on("SIGTERM", handler)
    process.on("SIGHUP", handler)
  },
  runRemote,
  sshHostname,
  remoteRetryMs: REMOTE_RETRY_MS,
}

let deps: SlotDeps = REAL

// 신호 처리 ---------------------------------------------------------------

let stopSignal: NodeJS.Signals | null = null
let running: ChildProcess | null = null
let killTimer: NodeJS.Timeout | undefined
const wakers = new Set<() => void>()

function onSignal(signal: NodeJS.Signals): void {
  if (stopSignal) return
  stopSignal = signal
  for (const wake of wakers) wake()
  // 명령이 정말 멈출 때까지 자리를 쥔다. 그룹 전체에 TERM 을 보내고 KILL 유예 뒤에도 남았으면 KILL 을 보낸다
  const pid = running?.pid
  if (pid !== undefined) {
    deps.killGroup(pid, "SIGTERM")
    killTimer = setTimeout(() => deps.killGroup(pid, "SIGKILL"), killGraceMs())
  }
}

function stopCode(): number {
  return 128 + ((constants.signals as Record<string, number>)[stopSignal as string] ?? 0)
}

// 신호가 오거나 until 이 끝나면 바로 깬다
function pause(ms: number, until?: Promise<unknown>): Promise<void> {
  if (stopSignal) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      wakers.delete(done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    wakers.add(done)
    until?.then(done, done)
  })
}

// started 부터 pollMs 를 쉰 동안 기다린 시간. 쉬는 사이 컴퓨터가 잠들었거나 시계가 바뀌어 차이가 크게 어긋나면 쉬려던 시간만 센다.
// 잠든 시간까지 세면 깨자마자 대기 초과로 끝나거나 CPU 기준을 넘긴다
const PAUSE_SLACK_MS = 60_000

function pausedMs(started: number, pollMs: number): number {
  const passed = Date.now() - started
  return passed < 0 || passed > pollMs + PAUSE_SLACK_MS ? pollMs : passed
}

// 명령을 새 세션(그룹)으로 띄우고 끝날 때까지 기다린다. 표준 입출력은 물려준다.
// 대기열이 돌리는 명령의 실행 등급(스펙 DECISION6, 설계 DECISION3). macOS 는 taskpolicy, Linux 는 nice 로 붙인다
export const QOS_ARGS = ["-c", "utility"]
export const NICE_ARGS = ["-n", "10"]
const TASKPOLICY = "/usr/sbin/taskpolicy"

// darwin 이고 taskpolicy 가 있으면, linux 이고 nice 가 있으면 명령 앞에 붙인다. 순수 함수라 테스트가 플랫폼을 바꿔 본다
export function launchArgv(argv: string[], platform: NodeJS.Platform, taskpolicy: string | null, nice: string | null = null): string[] {
  if (platform === "darwin" && taskpolicy) return [taskpolicy, ...QOS_ARGS, ...argv]
  if (platform === "linux" && nice) return [nice, ...NICE_ARGS, ...argv]
  return argv
}

// 명령 실행 파일을 PATH 에서 푼다. taskpolicy 와 지킴이가 없는 명령을 다른 코드로 내므로 띄우기 전에 heavy-slot 이 본다
export function resolveCommand(name: string, pathEnv = process.env.PATH ?? ""): { path: string } | { missing: true } | { noexec: true } {
  const candidates = name.includes("/")
    ? [name]
    : pathEnv
        .split(":")
        .filter(Boolean)
        .map((dir) => join(dir, name))
  let seen = false
  for (const file of candidates) {
    try {
      if (!statSync(file).isFile()) continue
    } catch {
      continue
    }
    seen = true
    try {
      accessSync(file, fsConstants.X_OK)
      return { path: file }
    } catch {
      // 실행 권한이 없다. 다음 후보를 본다
    }
  }
  return seen ? { noexec: true } : { missing: true }
}

// 지킴이. 명령을 자식으로 실행하고, fd 3(heavy-slot 이 쥔 파이프)이 닫히면 자기 그룹에 TERM, 유예 뒤 KILL 을 보낸다.
// heavy-slot 이 SIGKILL 로 죽어도 커널이 파이프를 닫아 명령이 부모 없이 남지 않는다(스펙 REQ5).
// TERM 무시는 fork 한 뒤 지킴이 쪽에만 건다. 먼저 걸면 명령이 물려받는다. 명령이 끝나면 그 종료 코드(신호면 128+번호)로 끝난다
const GUARD = [
  'use POSIX ":sys_wait_h";',
  "my $grace = shift @ARGV;",
  'open(my $w, "<&=", 3) or die "heavy-slot guard: fd 3: $!\n";',
  'my $pid = fork(); die "heavy-slot guard: fork: $!\n" unless defined $pid;',
  "if ($pid == 0) { close($w); exec { $ARGV[0] } @ARGV; exit 127; }",
  '$SIG{TERM} = "IGNORE";',
  'my $rin = ""; vec($rin, fileno($w), 1) = 1;',
  "sub done { my $s = shift; exit(($s & 127) ? 128 + ($s & 127) : ($s >> 8)); }",
  "while (1) {",
  "  my $r = waitpid($pid, WNOHANG); done($?) if $r == $pid;",
  "  my $rout = $rin; my $n = select($rout, undef, undef, 0.2);",
  "  next unless $n > 0; my $buf; next if sysread($w, $buf, 1);",
  '  kill("TERM", -$$); my $until = time() + $grace;',
  "  while (time() < $until) { last if waitpid($pid, WNOHANG) == $pid; select(undef, undef, undef, 0.1); }",
  '  kill("KILL", -$$); exit 137;',
  "}",
].join(" ")

// 지킴이로 감싼 명령줄. 원격 실행의 ssh 도 같은 지킴이 아래에서 돈다
function guarded(argv: string[]): string[] {
  const graceSec = String(Math.max(1, Math.ceil(killGraceMs() / 1000)))
  return ["perl", "-e", GUARD, graceSec, ...argv]
}

function runChild(argv: string[], env: NodeJS.ProcessEnv, qos = false): Promise<number> {
  const found = resolveCommand(argv[0], env.PATH)
  if ("missing" in found) {
    process.stderr.write(`heavy-slot: command not found: ${argv[0]}\n`)
    return Promise.resolve(127)
  }
  if ("noexec" in found) {
    process.stderr.write(`heavy-slot: command is not executable: ${argv[0]}\n`)
    return Promise.resolve(126)
  }
  const nice = process.platform === "linux" ? resolveCommand("nice", env.PATH) : null
  const target = qos ? launchArgv(argv, process.platform, existsSync(TASKPOLICY) ? TASKPOLICY : null, nice && "path" in nice ? nice.path : null) : argv
  const graceSec = String(Math.max(1, Math.ceil(killGraceMs() / 1000)))
  return new Promise((resolve) => {
    const child = deps.spawn("perl", ["-e", GUARD, graceSec, ...target], { stdio: ["inherit", "inherit", "inherit", "pipe"], detached: true, env })
    child.once("error", (e: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return
      running = null
      if (e.code === "ENOENT") {
        process.stderr.write(`heavy-slot: command not found: ${argv[0]}\n`)
        resolve(127)
      } else if (e.code === "EACCES") {
        process.stderr.write(`heavy-slot: command is not executable: ${argv[0]}\n`)
        resolve(126)
      } else {
        process.stderr.write(`heavy-slot: ${e.message}\n`)
        resolve(1)
      }
    })
    child.once("exit", (code, signal) => {
      running = null
      // 멈추는 중이면 KILL 예약을 지우지 않는다. 명령이 먼저 끝나도 TERM 을 무시한 자손을 유예 뒤 끈다
      if (!stopSignal) clearTimeout(killTimer)
      resolve(signal ? signalCode(signal) : (code ?? 1))
    })
    running = child
  })
}

// 30분 넘기기는 지금 닫힌 까닭이 cpu 일 때만 쓴다. 넘기기가 켜진 뒤 메모리로 닫히면 다시 기다린다(스펙 DECISION31)
export function overrideNow(override: boolean, reason: "cpu" | "memory" | null): boolean {
  return override && reason === "cpu"
}

// 맥 공용 대기열에서 차례를 기다리는 동안 간격마다 다시 내는 줄. minutes 는 간격이 지난 횟수다
export function waitProgressLine(minutes: number, ahead: number, reason: string): string {
  return `heavy-slot: ${minutes}분째 차례를 기다린다(앞 ${ahead}개, ${reason})`
}

// 상한을 넘겨 자리를 쥔 검사를 알리는 줄. 여럿이면 오래 쥔 차례로 한 줄에 적는다. 없으면 빈 문자열이다
function overHeldLine(dir: string, now: number): string {
  const held = overHeld(dir, holdMaxSec(), now, deps.alive)
  if (!held.length) return ""
  return `heavy-slot: 오래 쥔 검사: ${held.map((h) => `pid ${h.pid}, ${Math.floor((now - h.heldAt) / 60_000)}분째, 작업 공간 ${h.worktree ?? "모름"}`).join("; ")}\n`
}

// 이미 알린 횟수보다 큰 횟수가 지났으면 그 횟수. 0 은 알리지 않고, 간격이 0 이하면 내지 않는다
export function progressMinute(elapsedMs: number, told: number, intervalMs: number): number | null {
  if (!(intervalMs > 0)) return null
  const minute = Math.floor(elapsedMs / intervalMs)
  return minute >= 1 && minute > told ? minute : null
}

type PsRow = { pid: number; ppid: number; command: string }

// node 로 도는 orch 실행기나 진입점의 명령줄인가. 셸의 명령줄(`zsh -c /x/bin/orch ...`)이나 다른 스크립트의 인자로 든 경로는 아니다.
// ps 는 인자를 공백으로 이어 내므로 낱말로 나누지 않는다. node 나 실행기의 폴더 이름에 공백이 있을 수 있다. ` -` 나 ` /` 가 나오면 다음 인자로 본다
const FOLDER = String.raw`\/(?:(?!\s[-/]).)*\/`
const ORCH_COMMAND = new RegExp(String.raw`^(?:${FOLDER}|\S*\/)?node(?:\s+-\S+)*\s+(?:${FOLDER}|\S*\/)?bin\/orch(?:\.ts)?(?=\s|$)`)

// 감시할 부른 쪽(스펙 REQ5, 설계 DECISION5). 자기 조상 가운데 가장 가까운 에이전트 프로세스다.
// 에이전트: 명령줄 첫 낱말의 파일 이름이 claude 나 codex 이거나, 첫 낱말이 node 이고 둘째 낱말 경로에 claude-code 나 @openai/codex 가 든 것.
// 없으면 orch 진입점(명령줄에 bin/orch.ts 가 든 조상), 그 위로 이어진 실행기(bin/orch)나 다른 번들의 진입점, 그것을 부른 프로세스를 모두 본다. 그것도 없으면 빈 목록이다.
// 실행기는 자식이 끝날 때까지 살아 있어, 실행기만 보면 셸이 사라져도 모른다. 부른 프로세스만 보면 `bash -c "orch ..."` 처럼 셸이 실행기로 바뀐 뒤 실행기만 죽은 것을 모른다
export type Watched = { pid: number; label: string }

export function findWatched(rows: PsRow[], selfPid: number): Watched[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  const chain: PsRow[] = []
  const seen = new Set<number>()
  for (let row = byPid.get(selfPid); row && !seen.has(row.pid); row = byPid.get(row.ppid)) {
    seen.add(row.pid)
    if (row.pid !== selfPid) chain.push(row)
    if (row.ppid <= 1) break
  }
  for (const row of chain) {
    const words = row.command.trim().split(/\s+/)
    const exe = basename(words[0] ?? "")
    if (exe === "claude" || exe === "codex") return [{ pid: row.pid, label: exe }]
    const script = words.slice(1).find((word) => !word.startsWith("-")) ?? ""
    if (exe === "node" && /claude-code|@openai\/codex/.test(script)) return [{ pid: row.pid, label: /codex/.test(script) ? "codex" : "claude" }]
  }
  let at = chain.findIndex((row) => row.command.includes("bin/orch.ts"))
  if (at < 0) return []
  const watched = [{ pid: chain[at].pid, label: "orch 진입점" }]
  while (at + 1 < chain.length && ORCH_COMMAND.test(chain[at + 1].command)) watched.push({ pid: chain[++at].pid, label: "orch 실행기" })
  if (chain[at].ppid > 1) watched.push({ pid: chain[at].ppid, label: "orch 를 부른 프로세스" })
  return watched
}

let watchTimer: NodeJS.Timeout | undefined

// 부른 쪽이 사라지면 HUP 을 받은 것처럼 끝낸다(종료 코드 129). 기다리는 중이면 등록을 지우고, 실행 중이면 그룹을 끈다
function watchCaller(pollMs: number): void {
  const done = run(["ps", "-axo", "pid=,ppid=,command="])
  if (done.code !== 0) return
  const rows: PsRow[] = []
  for (const line of done.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line)
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] })
  }
  const watched = findWatched(rows, process.pid)
  if (!watched.length) return
  watchTimer = setInterval(
    () => {
      const gone = watched.find(({ pid }) => !deps.alive(pid))
      if (!gone) return
      clearInterval(watchTimer)
      process.stderr.write(`heavy-slot: 부른 쪽(${gone.label} ${gone.pid})이 사라져 끝낸다\n`)
      onSignal("SIGHUP")
    },
    Math.max(pollMs, 100),
  )
  watchTimer.unref()
}

// 맥 상태 가운데 이 검사가 보는 열림과 까닭. 필요한 메모리로 판단하는 검사는 % 기준의 메모리를 빼고 CPU 만 본다
function stateFor(observed: Observed, byNeed: boolean): { open: boolean; reason: "cpu" | "memory" | null } {
  if (!byNeed) return { open: observed.open, reason: observed.reason }
  const open = observed.cpuOpen ?? observed.open
  return { open, reason: open ? null : "cpu" }
}

// 닫힌 이유 줄의 숫자. 필요한 메모리로 판단하면 필요한 양과 남은 양을 적는다
function busyText(observed: Observed, need?: NeedVerdict): string {
  return need ? `CPU 여유 ${observed.cpuIdlePct}%, 남은 메모리 ${leftText(need)}, 필요 ${needText(need)}` : describe(observed)
}

// 메모리 대기 알림에 적을 필요한 양과 남은 양. free 는 % 기준에서 잰 여유의 글이다
function memAlertOf(need: NeedVerdict | null | undefined, free: () => string): Omit<MemAlert, "command"> {
  return need ? { need: needText(need), left: leftText(need) } : { need: `여유 ${memLimit()}%`, left: free() }
}

// 원격으로 보낼 검사. remote 는 등록할 때 읽은 설정이고, 보내기 직전에 cwd 의 설정을 다시 읽는다(스펙 REQ16)
// argv 와 dir 는 원격에서 맞게 바꾼 명령줄과 하위 폴더다(remote-run.ts 의 remoteArgv)
type RemotePlan = { remote: Remote; worktree: string; cwd: string; argv: string[]; dir: string }

// 원격으로 보낼 검사와 그 호스트의 대기열
type RemoteLine = { plan: RemotePlan; hostname: string | null; queue: Queue }

function remoteLine(plan: RemotePlan, command: string[]): RemoteLine {
  const alias = plan.remote.host
  const hostname = deps.sshHostname(alias)
  // 자리는 별칭이 가리키는 실제 호스트마다 센다. 다른 별칭으로 같은 호스트를 써도 상한을 함께 센다(스펙 REQ18)
  const key = (hostname ?? alias).toLowerCase().replace(/[^a-z0-9._-]/g, "_")
  return { plan, hostname, queue: new Queue(join(machineDir(), "remote-slot", key), plan.remote.slots, { mode: "remote", command: command.join(" "), alive: deps.alive }) }
}

// 원격에서 돌지 않은 까닭. refused 는 메모리 부족으로 거절된 것이라 다시 보낼 수 있고, fallback 은 다시 보내지 않는다
type NotRun = "fallback" | "refused"

// 원격 차례를 기다려 한 번 보낸다(머리 주석의 "원격 실행"). 숫자면 그 종료 코드로 끝낸다
async function tryRemote(line: RemoteLine, command: string[], heavy: Heavy, pollMs: number): Promise<number | NotRun> {
  const { plan, queue } = line
  const alias = plan.remote.host
  try {
    await queue.register(false)
    let said = ""
    for (;;) {
      if (stopSignal) return stopCode()
      if (await queue.claim()) break
      if (stopSignal) return stopCode()
      const text = `heavy-slot: 원격 ${alias} 차례를 기다린다(자리 ${queue.lastLimit}개)`
      if (text !== said) process.stderr.write(`${text}\n`)
      said = text
      await pause(pollMs)
    }
    if (queue.lastLimit < plan.remote.slots) {
      process.stderr.write(`heavy-slot: 경고: 원격 ${alias} 를 함께 쓰는 저장소의 remote.slots 가 달라 가장 작은 ${queue.lastLimit} 을 쓴다\n`)
    }
    return await sendRemote(line, command, heavy)
  } finally {
    await queue.cleanup()
  }
}

// 원격 자리를 쥔 채로 설정을 다시 확인하고 보낸다. again 은 거절된 뒤 다시 보내는 것이다. 또 거절되면 화면에 내지 않고 기록만 남긴다
async function sendRemote({ plan, hostname, queue }: RemoteLine, command: string[], heavy: Heavy, again = false): Promise<number | NotRun> {
  const alias = plan.remote.host
  const base = () => recordBase(plan.worktree, alias, hostname, plan.argv)
  let now: Remote | null = null
  let localOnly: RegExp[] = []
  try {
    ;({ remote: now, localOnly } = loadRemote(plan.cwd))
  } catch {
    now = null
  }
  if (!now || now.host !== alias || !remoteTarget(partsFor(command, heavy), now, localOnly).remote) {
    const reason = "기다리는 사이 저장소 설정의 remote 가 바뀌었다"
    record(plan.worktree, { ...base(), result: "mismatch", reason })
    process.stderr.write(`heavy-slot: ${reason}. 원격 ${alias} 로 보내지 않고 맥에서 돈다\n`)
    return "fallback"
  }
  if (stopSignal) return stopCode()
  const result = await deps.runRemote(
    plan.worktree,
    now,
    plan.argv,
    plan.dir,
    (child) => {
      running = child
      // 띄우는 사이에 신호가 왔으면 onSignal 이 끌 프로세스가 없었다. 바로 끈다
      if (stopSignal && child.pid !== undefined) deps.killGroup(child.pid, "SIGTERM")
    },
    guarded,
    again,
  )
  running = null
  if (!stopSignal) clearTimeout(killTimer)
  if (stopSignal) {
    record(plan.worktree, { ...base(), result: "stopped", reason: `신호 ${stopSignal}` })
    return stopCode()
  }
  if (result.kind === "result") {
    record(plan.worktree, { ...base(), result: result.code === 0 ? "passed" : "failed", code: result.code })
    process.stderr.write(`heavy-slot: 원격 ${alias}(${hostname ?? alias})에서 돌았다\n`)
    return result.code
  }
  record(plan.worktree, { ...base(), result: "unavailable", reason: result.reason })
  if (result.refused) {
    await queue.delayRetry(deps.remoteRetryMs)
    if (!again) process.stderr.write(`heavy-slot: 원격 ${alias} 가 지금은 안 된다: ${result.reason}. 기다리는 동안 원격에 다시 시도한다\n`)
    return "refused"
  }
  process.stderr.write(`heavy-slot: 원격 ${alias} 가 안 돼 맥에서 돈다: ${result.reason}\n`)
  return "fallback"
}

function localGradleJava(command: string[], env: NodeJS.ProcessEnv): number {
  let index = 0
  if (command[0] === "env" || command[0] === "/usr/bin/env") {
    env = { ...env }
    index++
    while (index < command.length) {
      const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(command[index])
      if (!assignment) break
      env[assignment[1]] = command[index].slice(assignment[0].length)
      index++
    }
  }
  const name = basename(command[index] ?? "")
  if (name !== "gradlew" && name !== "gradle") return 0

  // Gradle 이 시작할 때 쓰는 Java 다. remote.jdk 는 원격 호스트의 버전 조건이다.
  let java = "java"
  if (env.JAVA_HOME) {
    const aix = `${env.JAVA_HOME}/jre/sh/java`
    java = "path" in resolveCommand(aix, env.PATH) ? aix : `${env.JAVA_HOME}/bin/java`
  }
  const done = run([java, "-version"], { cwd: process.cwd(), env, timeoutMs: 5000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 })
  return done.code
}

async function waitAndRun(queue: Queue, exclusive: boolean, heavy: Heavy, command: string[], plan: RemotePlan | null, ahead: boolean): Promise<number> {
  const queuedAt = Date.now()
  const pollMs = seconds("HEAVY_POLL", POLL_SEC) * 1000
  const idleLimit = seconds("HEAVY_IDLE_WAIT", IDLE_WAIT_SEC)
  const stateLimitMs = seconds("HEAVY_STATE_WAIT", STATE_WAIT_SEC) * 1000
  const progressMs = seconds("HEAVY_PROGRESS_SEC", "60") * 1000
  const memAlertMs = seconds("HEAVY_MEM_ALERT_SEC", MEM_ALERT_SEC) * 1000
  // 메모리 때문에 기다린 시간. 대기열과 메모리 대기를 더한다
  let memoryMs = 0
  let memoryTold = false
  const waitedForMemory = async (ms: number, alert: () => Omit<MemAlert, "command">) => {
    memoryMs += ms
    if (memoryTold || memoryMs < memAlertMs) return
    memoryTold = true
    await queue.alertMemory(alert())
  }
  // 원격을 busy 로 고를 때 보는 맥 상태. 필요한 메모리를 적었으면 그 판단을 쓴다
  const localOpen = async (seen?: Observed) => {
    const need = queue.judge()
    return stateFor(seen ?? (await observe()), need !== null).open && (need === null || need.ok)
  }
  // 자리를 못 잡은 시각부터 센다. wait_idle 시간은 차례를 기다린 시간에 넣지 않는다
  let waitStarted = 0
  let toldMinute = 0
  const noteProgress = (ahead: number, reason: string) => {
    if (!reason) return
    const now = Date.now()
    if (waitStarted === 0) waitStarted = now
    const minute = progressMinute(now - waitStarted, toldMinute, progressMs)
    if (minute === null) return
    toldMinute = minute
    const again = remote === "refused" ? `, 원격 재시도 ${retries}번` : ""
    process.stderr.write(`${waitProgressLine(minute, ahead, `${reason}${again}`)}\n${overHeldLine(queue.root, now)}`)
  }
  // 원격이 안 돼 돌아오면 이 순서로 맥 대기열에 선다(스펙 REQ13)
  const calledAt = newTicket()
  const ticket = calledAt - (ahead ? DOCS_AHEAD_NS : 0)
  watchCaller(pollMs)
  // 원격에 보낸 결과. null 은 아직 보내지 않은 것이다. fallback 이면 다시 보내지 않는다
  let remote = null as NotRun | null
  let line = null as RemoteLine | null
  let retries = 0
  // 처음 보낸다. 숫자면 그 종료 코드로 끝낸다
  const firstRemote = async (to: RemotePlan): Promise<number | null> => {
    line = remoteLine(to, command)
    const got = await tryRemote(line, command, heavy, pollMs)
    if (typeof got === "number") return got
    remote = got
    return stopSignal ? stopCode() : null
  }
  // 메모리 부족으로 거절된 검사를 간격이 지났으면 다시 보낸다(머리 주석의 "원격 실행"). 숫자면 그 종료 코드로 끝내고, sent 면 보냈지만 돌지 않은 것이다.
  // 맥 자리를 잡지 못했을 때만 부르고, 끝날 때까지 맥 자리를 보지 않으므로 검사는 한쪽에서만 시작한다. local 이면 보내는 동안 맥 등록을 빼고 돌아오면 처음 순서로 다시 선다
  const retryRemote = async (local: boolean, seen?: Observed): Promise<number | "sent" | null> => {
    if (remote !== "refused" || !line) return null
    if (line.plan.remote.when === "busy" && (await localOpen(seen))) return null
    if (stopSignal) return stopCode()
    if (!(await line.queue.takeRetry(calledAt, deps.remoteRetryMs))) return null
    try {
      if (local) await queue.cleanup()
      retries++
      const got = await sendRemote(line, command, heavy, true)
      if (typeof got === "number") return got
      remote = got
    } finally {
      await line.queue.cleanup()
    }
    if (stopSignal) return stopCode()
    if (local) await queue.register(exclusive, ticket)
    return "sent"
  }
  if (plan && plan.remote.when === "always") {
    const got = await firstRemote(plan)
    if (got !== null) return got
  }
  if (stopSignal) return stopCode()
  const localEnv = { ...process.env, HEAVY_SLOT_HELD: String(process.pid) }
  const javaCode = localGradleJava(command, localEnv)
  if (stopSignal) return stopCode()
  const verdict = javaCode === 0 ? queue.judge() : null
  // 이 컴퓨터에서 돌 수 없는 까닭. 기다려도 풀리지 않는다
  const cannot =
    javaCode !== 0
      ? {
          code: javaCode,
          waiting: "이 맥에는 Gradle 을 시작할 Java 가 없다",
          line: `Gradle 을 시작할 Java 를 실행하지 못했다(종료 코드 ${javaCode}). JAVA_HOME 또는 PATH 의 Java 를 확인한다`,
        }
      : verdict?.never
        ? { code: 2, waiting: "필요한 메모리가 이 서버의 한도보다 크다", line: neverText(verdict) }
        : null
  if (cannot) {
    if (plan?.remote.when === "busy" && queue.mode === "machine" && !(await localOpen())) {
      if (stopSignal) return stopCode()
      const got = await firstRemote(plan)
      if (got !== null) return got
    }
    // 이 맥에서는 돌 수 없으므로 맥 대기열에 서지 않고 원격만 기다린다
    let waitedMs = 0
    while (remote === "refused" && waitedMs < stateLimitMs) {
      const started = Date.now()
      // when 이 busy 면 열린 맥에서는 원격으로 보내지 않는다. 기다려도 돌 곳이 없으므로 새로 부른 검사처럼 바로 Java 오류로 끝낸다
      const open = plan?.remote.when === "busy" && (await localOpen())
      if (open) break
      const got = await retryRemote(false)
      if (typeof got === "number") return got
      if (stopSignal) return stopCode()
      if (got === null) {
        noteProgress(0, cannot.waiting)
        await pause(pollMs)
      }
      // 다시 보내는 데 걸린 시간도 센다. 얼마나 걸릴지 모르므로 쉬려던 시간 자리에 1분을 준다
      waitedMs += pausedMs(started, got === null ? pollMs : PAUSE_SLACK_MS)
    }
    if (stopSignal) return stopCode()
    process.stderr.write(`heavy-slot: ${cannot.line}\n`)
    return cannot.code
  }
  await queue.register(exclusive, ticket)
  let busyMs = 0
  let stateMs = 0
  let override = false
  let said = ""
  const say = (line: string) => {
    if (line === said) return
    said = line
    process.stderr.write(`${line}\n`)
  }
  for (;;) {
    if (stopSignal) return stopCode()
    let busy: string | null = null
    if (heavy.wait_idle.length > 0) {
      try {
        busy = busyProcess(heavy.wait_idle, queue.registeredPids())
      } catch (e) {
        if (!(e instanceof PsFailed) || e.code <= 128) throw e
        // 터미널의 Ctrl-C 는 ps 를 포함한 그룹 전체에 간다. ps 를 동기로 기다리는 동안은 신호 처리기가 돌지 못하므로
        // 처리기가 돌 틈을 준 뒤 이 프로세스도 신호를 받았는지 본다. 받았으면 pause 가 바로 깬다
        await pause(100)
        if (stopSignal) return stopCode()
        throw e
      }
    }
    if (busy !== null) {
      if (busyMs >= idleLimit * 1000) {
        process.stdout.write(`${next(`heavy-slot: wait_idle 대기가 ${idleLimit}초를 넘었다: ${busy}`, SLOT_NEXT)}\n`)
        return 124
      }
      process.stderr.write(`heavy-slot: waiting for idle: ${busy}\n`)
      await queue.markIdle(true)
      const got = await retryRemote(true)
      if (typeof got === "number") return got
      if (got === "sent") continue
      const started = Date.now()
      await pause(pollMs)
      busyMs += pausedMs(started, pollMs)
      continue
    }
    await queue.markIdle(false)
    if (queue.mode === "fixed") {
      if (await queue.claim()) break
      if (stopSignal) return stopCode()
      const got = await retryRemote(true)
      if (typeof got === "number") return got
      if (got === "sent") continue
      process.stderr.write("heavy-slot: waiting\n")
      await pause(pollMs)
      continue
    }
    // 맥 상태는 queue.lock 밖에서 읽는다. 표본을 기다리는 동안 대기열 전체를 막지 않는다
    const observed = await observe()
    if (stopSignal) return stopCode()
    // remote.when 이 busy 면 맥 상태가 닫혔을 때 맥 대기열 등록을 빼고 원격으로 간다. 자리를 잡으려 할 때마다 다시 본다(스펙 DECISION16, DECISION34)
    if (plan && remote === null && plan.remote.when === "busy" && !(await localOpen(observed))) {
      await queue.cleanup()
      const got = await firstRemote(plan)
      if (got !== null) return got
      await queue.register(exclusive, ticket)
      continue
    }
    const state = stateFor(observed, queue.needGb !== undefined && memoryBudget() !== null)
    const got = await queue.claimMachine(state.open, { override: overrideNow(override, state.reason), cpuBusy: state.reason === "cpu", memoryClosed: observed.reason === "memory" })
    if (got.ok) {
      if (got.first) say(`heavy-slot: 이 줄에 도는 검사가 없어 CPU 가 바빠도 시작한다(${busyText(observed, got.need)})`)
      break
    }
    if (stopSignal) return stopCode()
    if (got.need?.never) {
      process.stderr.write(`heavy-slot: ${neverText(got.need)}\n`)
      return 2
    }
    const reason = got.why === "busy" ? `이 컴퓨터가 바쁘다(${busyText(observed, got.need)})` : queue.waitReason
    if (got.why === "busy") say(`heavy-slot: ${reason}`)
    else say("heavy-slot: waiting")
    noteProgress(queue.waitAhead, reason)
    const sent = await retryRemote(true, observed)
    if (typeof sent === "number") return sent
    if (sent === "sent") continue
    const started = Date.now()
    await pause(pollMs)
    const rested = pausedMs(started, pollMs)
    if (stopSignal) return stopCode()
    if (got.memory) await waitedForMemory(rested, () => memAlertOf(got.need, () => freeText({ freePct: observed.memFreePct, limitBytes: observed.memLimitBytes })))
    if (got.why === "busy" && got.head && got.stateOnly && state.reason === "cpu" && got.need?.ok !== false) {
      stateMs += rested
      if (!override && stateMs >= stateLimitMs) {
        override = true
        say(`heavy-slot: 맥 상태 대기가 ${Math.round(stateLimitMs / 60_000)}분을 넘어 CPU 기준을 넘긴다`)
      }
    }
  }
  if (stopSignal) return stopCode()
  const gate = process.env.MEM_GATE || scriptPath("mem-gate")
  const needEnv = queue.needGb === undefined ? {} : { HEAVY_NEED_GB: String(queue.needGb), HEAVY_NEED_QUEUE: queue.root, HEAVY_NEED_PID: String(queue.pid) }
  const gated = runChild(scriptCommand(gate, []), { ...process.env, ...needEnv })
  let passed = false
  const settle = () => {
    passed = true
  }
  gated.then(settle, settle)
  // 메모리 대기는 메모리만 기다리므로 도는 시간을 모두 센다. 신호를 받으면 onSignal 이 끝낼 때까지 기다리기만 한다
  while (!passed && !stopSignal && !memoryTold) {
    const started = Date.now()
    const restMs = Math.max(pollMs, 100)
    await pause(restMs, gated)
    if (passed || stopSignal) break
    await waitedForMemory(pausedMs(started, restMs), () =>
      memAlertOf(queue.judge(), () => {
        const memory = readMemory()
        return memory ? freeText(memory) : "읽지 못함"
      }),
    )
  }
  const gateCode = await gated
  if (stopSignal) return stopCode()
  if (gateCode) return gateCode
  await queue.markStarted()
  const ranAt = Date.now()
  const code = await runChild(command, localEnv, true)
  if (stopSignal) return stopCode()
  recordLocalCheck(process.cwd(), queuedAt, ranAt, Date.now(), code, queue.mode === "machine" ? queue.lane : undefined)
  return code
}

// 맥에서 돈 실행 한 번을 그 저장소의 local-checks.jsonl 에 남긴다. 형식과 남기지 않는 실행은 local-checks.schema.ts 가 정의한다.
// 토큰 절약 진단의 「로컬 테스트 30분」 이 읽는다.
// 쓰기 실패는 LOCAL-CHECKS-FAIL 한 줄만 남기고 종료 코드를 바꾸지 않는다
export function recordLocalCheck(cwd: string, queuedAt: number, ranAt: number, endedAt: number, code: number, lane?: Lane): void {
  try {
    const top = git(cwd, ["rev-parse", "--show-toplevel"])
    const branch = git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"])
    if (top.code !== 0) return
    const worktree = real(top.stdout.trim())
    const line: LocalCheck = {
      at: new Date(endedAt).toISOString(),
      worktree,
      branch: branch.code === 0 ? branch.stdout.trim() || null : null,
      ran_sec: Math.round((endedAt - ranAt) / 1000),
      waited_sec: Math.round((ranAt - queuedAt) / 1000),
      code,
      ...(lane ? { lane } : {}),
    }
    // orch 를 쓰지 않는 저장소에는 폴더를 만들지 않는다. state 폴더가 이미 있을 때만 남긴다
    if (!readState(worktree, (state) => state.exists)) return
    stateFile(worktree, "local-checks.jsonl").write((path) => appendFileSync(path, `${JSON.stringify(line)}\n`))
  } catch (e) {
    process.stderr.write(`LOCAL-CHECKS-FAIL ${String((e as Error).message).replace(/\s+/g, " ")}\n`)
  }
}

// given 은 테스트가 바꿔 넣는 동작이다(SlotDeps). 부를 때마다 신호 상태를 비우고 시작한다
export async function main(argv: string[], given: Partial<SlotDeps> = {}): Promise<number> {
  deps = { ...REAL, ...given }
  stopSignal = null
  running = null
  clearTimeout(killTimer)
  clearInterval(watchTimer)
  wakers.clear()
  let args: Parsed | "help"
  try {
    args = parse(argv)
  } catch (e) {
    if (!(e instanceof Usage)) throw e
    process.stderr.write(`${USAGE}\nheavy-slot: error: ${e.message}\n다음: orch slot heavy --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (args === "help") {
    process.stdout.write(`${renderHelp(SLOT_HEAVY)}\n`)
    return 0
  }
  if (process.platform === "darwin") process.env.TMPDIR = `${realPath(process.env.TMPDIR || "/tmp")}/`
  if (process.env.HEAVY_SLOT_HELD) return deps.exec(args.command, "heavy-slot")
  let heavy: Heavy
  try {
    heavy = compileHeavy(loadConfig(process.cwd()).heavy)
  } catch (e) {
    if (!(e instanceof ConfigError || e instanceof Usage)) throw e
    process.stderr.write(`heavy-slot: ${e.message}\n`)
    return 2
  }
  const kind = classify(args.command, heavy)
  const exclusive = args.exclusive || process.env.HEAVY_EXCLUSIVE === "1" || kind === "exclusive"
  if (!exclusive && kind === "light") return deps.exec(args.command, "heavy-slot")
  const shared = machineSlotDir()
  mkdirSync(shared, { recursive: true, mode: 0o700 })
  const dir = args.slotDir || shared
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const mode: Mode = real(dir) === real(shared) ? "machine" : "fixed"
  let slotMaxValue = 1
  try {
    if (mode === "machine") slotMaxValue = slotMax()
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    process.stderr.write(`heavy-slot: ${e.message}\n`)
    return 2
  }
  let slots = 3
  let weight = 1
  if (mode === "fixed") {
    process.stderr.write(`heavy-slot: 맥 공용 대기열이 아닌 ${dir} 를 쓴다\n`)
    slots = args.slots ?? 3
  } else {
    const given = args.slots !== undefined ? { source: args.slotSource, value: args.slots } : heavy.slots !== undefined ? { source: "heavy.slots", value: heavy.slots } : null
    if (given) process.stderr.write(`heavy-slot: 경고: 맥 공용 대기열은 자리 수를 맥 상태와 안전 상한으로 정한다. ${given.source} 값 ${given.value} 은 쓰지 않는다\n`)
    const got = weightOf(args.command, heavy, slotMaxValue)
    if (got.warning) process.stderr.write(`${got.warning}\n`)
    weight = got.weight
  }
  const cwd = process.cwd()
  const top = git(cwd, ["rev-parse", "--show-toplevel"])
  const topDir = top.stdout.replace(/\n$/, "")
  const worktree = top.code === 0 && topDir ? real(topDir) : undefined
  let remote: Remote | null = null
  let localOnly: RegExp[] = []
  try {
    ;({ remote, localOnly } = loadRemote(cwd))
  } catch (e) {
    if (!(e instanceof ConfigError || e instanceof Usage)) throw e
    process.stderr.write(`heavy-slot: ${e.message}\n`)
    return 2
  }
  const target: Target = remoteTarget(partsFor(args.command, heavy), remote, localOnly, process.env.HEAVY_LOCAL === "1")
  if (!target.remote && target.why === "local-only") process.stderr.write("heavy-slot: heavy.local_only 에 맞아 원격으로 보내지 않는다\n")
  if (!target.remote && target.why === "forced-local") process.stderr.write("heavy-slot: HEAVY_LOCAL=1 이라 원격으로 보내지 않는다\n")
  let plan: RemotePlan | null = null
  if (target.remote && remote && worktree) {
    const sent = remoteArgv(args.command, worktree, cwd)
    if ("reason" in sent) process.stderr.write(`heavy-slot: ${sent.reason}. 원격 경로로 바꿀 수 없어 원격으로 보내지 않는다\n`)
    else plan = { remote, worktree, cwd, ...sent }
  }
  const queue = new Queue(dir, slots, {
    command: args.command.join(" "),
    worktree,
    mode,
    weight,
    lane: args.long ? "long" : laneOf(args.command, heavy),
    needGb: needOf(args.command, heavy),
    slotMax: slotMaxValue,
    raiseMs: seconds("HEAVY_RAISE_SEC", RAISE_SEC) * 1000,
    alive: deps.alive,
  })
  const ahead = !exclusive && !args.long && worktree !== undefined && mayGoAhead(args.command, heavy) && docsOnly(worktree)
  if (ahead) process.stderr.write(`heavy-slot: 바뀐 파일이 모두 Markdown 이라 ${DOCS_AHEAD_MIN}분 안에 온 검사보다 먼저 돈다\n`)
  deps.onSignals(onSignal)
  try {
    return await waitAndRun(queue, exclusive, heavy, args.command, plan, ahead)
  } catch (e) {
    if (e instanceof Stopped) return stopCode()
    throw e
  } finally {
    clearInterval(watchTimer)
    await queue.cleanup()
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e: Error) => {
      process.stderr.write(`heavy-slot: ${e.message}\n`)
      process.exitCode = 1
    },
  )
}
