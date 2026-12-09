const JALALI_EPOCH = 1948320.5;

function gregorianToJD(year: number, month: number, day: number): number {
  if (month <= 2) {
    year -= 1;
    month += 12;
  }
  const A = Math.floor(year / 100);
  const B = 2 - A + Math.floor(A / 4);
  const JD =
    Math.floor(365.25 * (year + 4716)) +
    Math.floor(30.6001 * (month + 1)) +
    day +
    B -
    1524.5;
  return Math.floor(JD + 0.5);
}

function jdToGregorian(JD: number): { year: number; month: number; day: number } {
  const jd = JD + 0.5;
  const Z = Math.floor(jd);
  const F = jd - Z;
  let A: number;
  if (Z < 2299161) {
    A = Z;
  } else {
    const alpha = Math.floor((Z - 1867216.25) / 36524.25);
    A = Z + 1 + alpha - Math.floor(alpha / 4);
  }
  const B = A + 1524;
  const C = Math.floor((B - 122.1) / 365.25);
  const D = Math.floor(365.25 * C);
  const E = Math.floor((B - D) / 30.6001);
  const day = B - D - Math.floor(30.6001 * E) + F;
  let month: number;
  if (E < 14) month = E - 1;
  else month = E - 13;
  let year: number;
  if (month > 2) year = C - 4716;
  else year = C - 4715;
  return { year, month, day: Math.floor(day) };
}

export function isJalaliLeapYear(jy: number): boolean {
  let jy2 = jy;
  if (jy2 <= 0) jy2++;
  const cycle = jy2 % 33;
  return (
    cycle === 1 ||
    cycle === 5 ||
    cycle === 9 ||
    cycle === 13 ||
    cycle === 17 ||
    cycle === 22 ||
    cycle === 26 ||
    cycle === 30
  );
}

export function jalaliMonthLength(jy: number, jm: number): number {
  if (jm <= 6) return 31;
  if (jm <= 11) return 30;
  return isJalaliLeapYear(jy) ? 30 : 29;
}

export function jalaliToJD(jy: number, jm: number, jd: number): number {
  let jy2 = jy;
  if (jy2 <= 0) jy2++;

  let days = 0;
  const cycles = Math.floor((jy2 - 1) / 33);
  days += cycles * 12053;

  const remainingYears = (jy2 - 1) % 33;
  for (let i = 0; i < remainingYears; i++) {
    const year = cycles * 33 + i + 1;
    days += isJalaliLeapYear(year) ? 366 : 365;
  }

  for (let m = 1; m < jm; m++) {
    days += jalaliMonthLength(jy2, m);
  }

  days += jd - 1;

  return Math.floor(JALALI_EPOCH + days);
}

export function jdToJalali(JD: number): { jy: number; jm: number; jd: number } {
  const daysSinceEpoch = Math.floor(JD - JALALI_EPOCH);

  let jy = Math.floor(daysSinceEpoch / 365);
  while (true) {
    const startJD = jalaliToJD(jy, 1, 1);
    const endJD = jalaliToJD(jy + 1, 1, 1);
    if (JD >= startJD && JD < endJD) break;
    if (JD < startJD) jy--;
    else jy++;
  }

  const yearStartJD = jalaliToJD(jy, 1, 1);
  let dayOfYear = Math.floor(JD - yearStartJD) + 1;

  let jm = 1;
  while (jm <= 12) {
    const daysInMonth = jalaliMonthLength(jy, jm);
    if (dayOfYear <= daysInMonth) break;
    dayOfYear -= daysInMonth;
    jm++;
  }

  return { jy, jm, jd: dayOfYear };
}

export function gregorianToJalali(
  year: number,
  month: number,
  day: number
): { jy: number; jm: number; jd: number } {
  return jdToJalali(gregorianToJD(year, month, day));
}

export function jalaliToGregorian(
  jy: number,
  jm: number,
  jd: number
): { year: number; month: number; day: number } {
  return jdToGregorian(jalaliToJD(jy, jm, jd));
}

export function jalaliMonthStart(
  jy: number,
  jm: number
): { year: number; month: number; day: number } {
  return jalaliToGregorian(jy, jm, 1);
}

export function jalaliMonthEnd(
  jy: number,
  jm: number
): { year: number; month: number; day: number } {
  return jalaliToGregorian(jy, jm, jalaliMonthLength(jy, jm));
}
