/** 눈속임이 되는 문자: 제어·서식(방향 바꿈, 폭 없는 문자, 태그), 줄·문단 구분, 보이지 않는 채움 문자, 변이 선택자, ASCII 공백이 아닌 공백 */
const UNSAFE =
  // 결합 문자(U+034F, 변이 선택자)를 일부러 문자 집합에 넣는다
  // eslint-disable-next-line no-misleading-character-class
  /(?! )[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}͏ᅟᅠ឴឵\p{Default_Ignorable_Code_Point}⠀ㅤﾠ￼︀-️\u{e0100}-\u{e01ef}]/gu

/**
 * 사람이 읽는 화면에 경로를 보이기 전에 눈속임이 되는 문자를 `\u{202E}` 꼴로 바꾼다(builtin-agent B11). 승인
 * 카드의 경로는 main이 이 함수를 거쳐 보내고, 줄이기 전의 전체 경로(`fullPaths`)는 렌더러가 같은 함수를 거쳐 보인다.
 */
export const escapeUnsafe = (text: string): string =>
  text.replace(UNSAFE, (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`)
