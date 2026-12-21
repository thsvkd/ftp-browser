import { AsyncLocalStorage } from 'async_hooks'

/**
 * 이 요청의 HTTP 연결이 끊기면 abort되는 신호. 노드 핸들러가 웹 요청을 만들 때 연결 종료를 신호에 잇지 않으므로
 * 서버가 요청 처리를 이 범위 안에서 시작하고, 도구 호출이 `signal()`로 읽는다.
 */
const scope = new AsyncLocalStorage<AbortSignal>()

export const runWithDrop = <T>(signal: AbortSignal, work: () => T): T => scope.run(signal, work)
export const dropSignal = (): AbortSignal | undefined => scope.getStore()
