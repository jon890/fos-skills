// 자식 프로세스에서 raceWrites 를 켠다. BOARD_RACE 는 once|always|error|refuse-link, BOARD_RACE_LOG 는 쓰기 기록 파일이다
import { raceWrites, type RaceMode } from './board-write-race.ts'

raceWrites((process.env.BOARD_RACE ?? 'once') as RaceMode, process.env.BOARD_RACE_LOG)
