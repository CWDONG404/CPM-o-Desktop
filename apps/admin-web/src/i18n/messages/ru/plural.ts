/**
 * Склонение существительного по числу для русских строк: plural(n, 'задача', 'задачи', 'задач').
 * Формы: one (1, 21, 31…), few (2–4, 22–24…), many (0, 5–20, 25–30…).
 */
export function plural(n: number, one: string, few: string, many: string): string {
  const abs = Math.abs(Math.trunc(n));
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

/** Нужна ли форма единственного числа для согласования глагола/прилагательного (1, 21, 31…). */
export function isOne(n: number): boolean {
  return plural(n, 'one', 'few', 'many') === 'one';
}
