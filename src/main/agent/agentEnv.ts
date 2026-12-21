/**
 * 어댑터와 로그인 CLI에 넘기는 환경은 허용 목록으로 만든다(B3). 사용자 셸의 `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
 * `CLAUDE_*`, `CODEX_*`, `NODE_OPTIONS` 같은 변수가 로그인 방식(구독에서 API 과금으로)이나 어댑터 코드를 바꾸지 못하게 한다.
 */
const ALLOWED =
  /^(PATH|Path|HOME|USER|LOGNAME|SHELL|LANG|LC_.*|TMPDIR|TERM|TZ|DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XDG_.*|(HTTP|HTTPS|NO|ALL)_PROXY|(http|https|no|all)_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|SystemRoot|SYSTEMROOT|SystemDrive|windir|APPDATA|LOCALAPPDATA|USERPROFILE|PATHEXT|ComSpec|COMSPEC|TEMP|TMP)$/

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
