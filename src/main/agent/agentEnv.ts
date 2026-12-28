/**
 * 어댑터와 로그인 CLI에 넘기는 환경은 허용 목록으로 만든다(B3). 사용자 셸의 `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
 * `CLAUDE_*`, `CODEX_*`, `NODE_OPTIONS` 같은 변수가 로그인 방식(구독에서 API 과금으로)이나 어댑터 코드를 바꾸지 못하게 한다.
 */
const ALLOWED = new RegExp(
  '^(' +
    [
      // 실행 파일 찾기, 사용자와 로케일
      'PATH|Path|HOME|USER|USERNAME|LOGNAME|SHELL|LANG|LC_.*|TMPDIR|TERM|TZ',
      // 프록시와 사설 CA(`CODEX_CA_CERTIFICATE`는 Codex 전용 이름이다)
      '(HTTP|HTTPS|NO|ALL)_PROXY|(http|https|no|all)_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|CODEX_CA_CERTIFICATE',
      // 리눅스 데스크톱(브라우저 로그인 창과 키 저장소)
      'DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|BROWSER|DBUS_SESSION_BUS_ADDRESS',
      'XDG_RUNTIME_DIR|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME',
      // 윈도우
      'SystemRoot|SYSTEMROOT|SystemDrive|windir|APPDATA|LOCALAPPDATA|USERPROFILE|HOMEDRIVE|HOMEPATH',
      'PATHEXT|ComSpec|COMSPEC|TEMP|TMP|ProgramFiles|ProgramData|CLAUDE_CODE_GIT_BASH_PATH'
    ].join('|') +
    ')$'
)

export function agentEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> = {}
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && ALLOWED.test(key)) env[key] = value
  }
  // 앱이 정한 값(CODEX_HOME 등)은 사용자 환경보다 앞선다
  return { ...env, ...extra }
}
