// config 묶음의 도움말과 거절 뒤의 `다음:`. 값 검사와 동작은 config/orch-config.ts 머리 주석, 키의 설명은 `orch config show --all <절>` 이 갖는다.
import { SECTIONS } from "../../core/config.ts"
import type { HelpDoc } from "./format.ts"

const REPO: [string, string] = ["--repo", "대상 저장소(기본 작업 폴더)"]
const MACHINE: [string, string] = ["--machine", "저장소 대신 이 머신의 설정(ORCH_MACHINE_CONFIG, 기본 ~/.config/orch/config.json). 키의 뜻은 scripts/lib/machine/machine-config.schema.ts"]
const EXIT = "0 성공, 1 거절, 2 인자 오류"

export const SHOW: HelpDoc = {
  command: "orch config show",
  purpose: "설정 파일에 적힌 값을 JSON 으로 보인다. 키의 뜻은 --all 로 본다.",
  args: "[--all] [<절>|<절.키>] [--repo <폴더> | --machine]",
  options: [["--all", "키마다 현재 값, 기본값, 재정의 여부, 설명의 표. 절이나 절.키를 주면 타입, 조건, 하위 키 설명까지 보인다"], REPO, MACHINE],
  exit: EXIT,
}

export const GET: HelpDoc = {
  command: "orch config get",
  purpose: "적힌 값 하나를 JSON 으로 보인다. 기본값은 보이지 않는다(`show --all <절.키>`).",
  args: "<절.키> [--repo <폴더> | --machine]",
  options: [REPO, MACHINE],
  exit: "0 성공, 1 모르는 키나 적히지 않은 값, 2 인자 오류",
}

export const SET: HelpDoc = {
  command: "orch config set",
  purpose:
    "설정 값을 바꾼다. 여러 쌍은 함께 검사하고 하나라도 거절되면 파일을 바꾸지 않는다. 짝 조건이 있는 키는 한 호출에 준다. 객체 값은 `절.키.하위키` 로 하나만 바꿀 수 있다. 점이 든 이름과 목록 항목은 윗 객체를 --json 으로 바꾼다. 워크트리에서도 주 checkout 의 설정을 바꾼다. worker 는 부르지 않는다.",
  args: "<절.키> <값> [<절.키> <값>...] [--json] [--repo <폴더> | --machine]",
  options: [
    ["--json", "모든 값을 JSON 으로 읽는다(숫자, true/false, 목록, 객체). 없으면 문자열이다. --machine 은 --json 이 없어도 정수와 true/false 를 그 타입으로 읽는다"],
    ["--", "`--` 로 시작하는 값은 뒤에 둔다. --json 은 앞에 둔다"],
    REPO,
    MACHINE,
    ["machine.docker_cache_gb", "--machine 의 키. 상주 루프가 하루 한 번 Docker 빌드 캐시가 이 크기(GB)를 넘지 않게 줄인다. 항목을 통째로 지워 더 줄 수 있다. 기본 꺼짐(false), 권하는 값 20"],
  ],
  exit: EXIT,
}

export const UNSET: HelpDoc = {
  command: "orch config unset",
  purpose: "설정 키나 절을 지워 기본값으로 돌린다. 오타 키와 모르는 절도 지운다.",
  args: "<경로>... [--repo <폴더> | --machine]",
  options: [REPO, MACHINE],
  exit: EXIT,
}

// 거절 뒤에 낼 `다음:`. 아는 키면 그 키의 설명을, 아니면 절의 표를 보게 한다
export function configNext(path: string, known: boolean): string {
  const parts = path.split(".")
  if (!(SECTIONS as readonly string[]).includes(parts[0])) return "`orch config show --all` 로 절과 키를 확인한다"
  return known ? `\`orch config show --all ${parts.slice(0, 2).join(".")}\` 로 넣을 값과 조건을 본다` : `\`orch config show --all ${parts[0]}\` 로 키 이름을 확인한다`
}
