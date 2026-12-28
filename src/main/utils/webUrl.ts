/** 새 창 요청이 가리키는 주소가 브라우저로 열어도 되는 http(s)인가. 다른 스킴(`file:`, `smb:`, 앱 등록 스킴)은 운영체제가 앱을 띄우므로 막는다. */
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}
