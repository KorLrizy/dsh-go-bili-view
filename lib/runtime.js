export const MB = 1_000_000
export const name = 'local-bili-view'
export class Notice extends Error {}
export const reason = (e) => (e instanceof Notice ? e.message : '请求未完成，请检查网络或稍后重试')
export const clock = (sec) =>
  [sec >= 3600 ? Math.floor(sec / 3600) : null, Math.floor(sec / 60) % 60, Math.floor(sec) % 60]
    .filter((i) => i !== null)
    .map((i) => String(i).padStart(2, '0'))
    .join(':')
export const clean = (s, n = 160) =>
  String(s ?? '')
    .replace(/[\s\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .trim()
    .slice(0, n)
    .toWellFormed()
