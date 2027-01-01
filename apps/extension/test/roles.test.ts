import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { roleOf, yearsOfExpiry, type Control } from '../src/content/roles.js';

const range = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
/** The clock's years these rules are held to: a rule that leans on the year it was written in fails one of them. */
const YEARS = [2026, 2027, 2028, 2031, 2040];

describe('a list of years is a card’s expiry by where it ends', () => {
  it.each(YEARS)('takes a checkout’s list wherever it starts, in %i', (now) => {
    for (const first of [now, now - 1, now - 2, now - 5, now - 12, now - 20]) {
      for (const last of [now + 4, now + 8, now + 11, now + 20]) expect(yearsOfExpiry(range(first, last), now), `${first}–${last}`).toBe(true);
    }
    // The order it is written in, and a year written twice, change nothing.
    expect(yearsOfExpiry([...range(now - 2, now + 10)].reverse(), now)).toBe(true);
    expect(yearsOfExpiry([now, ...range(now - 2, now + 10)], now)).toBe(true);
  });

  it('takes one list, never touched again, for as long as it can hold a card', () => {
    const written = range(2025, 2036);
    for (const now of range(2025, 2033)) expect(yearsOfExpiry(written, now), String(now)).toBe(true);
    expect(yearsOfExpiry(written, 2036)).toBe(false);
  });

  it.each(YEARS)('never takes a birthday’s, in %i', (now) => {
    for (const first of [1900, now - 120, now - 100, now - 80, now - 18, now - 12]) {
      for (const last of [now - 18, now - 13, now - 1, now, now + 1]) {
        if (last > first) expect(yearsOfExpiry(range(first, last), now), `${first}–${last}`).toBe(false);
      }
    }
  });

  it.each(YEARS)('never takes a list that only looks like one, in %i', (now) => {
    // Any date at all: birthdays among them.
    expect(yearsOfExpiry(range(1900, 2100), now)).toBe(false);
    expect(yearsOfExpiry(range(now - 90, now + 10), now)).toBe(false);
    // A trip's years, a car's, the years of some papers.
    expect(yearsOfExpiry(range(now, now + 2), now)).toBe(false);
    expect(yearsOfExpiry(range(now - 30, now + 1), now)).toBe(false);
    // Numbers that are no years: prices, sizes, seats.
    expect(yearsOfExpiry([2000, 2500, 3000, 3500, 4000, 5000], now)).toBe(false);
    expect(yearsOfExpiry([1024, 2048, 4096, 8192, 16384], now)).toBe(false);
    expect(yearsOfExpiry([], now)).toBe(false);
  });
});

// --- the fields themselves ------------------------------------------------------------

/** As much of a form as roles.ts reads: no browser here, and the clock has to be ours. e2e/wallet.spec.ts has the real one. */
class Field {
  form: unknown = null;
  labels: { textContent: string }[];
  id = '';
  name = '';
  ownerDocument = { getElementById: () => null };
  constructor(label: string, readonly placeholder = '') {
    this.labels = label ? [{ textContent: label }] : [];
  }
  getAttribute(name: string) {
    return name === 'placeholder' ? this.placeholder : null;
  }
}
class Input extends Field {
  type = 'text';
}
class TextArea extends Field {}
class Select extends Field {
  options: { value: string; text: string }[];
  constructor(label: string, options: (number | string | { value: string; text: string })[]) {
    super(label);
    this.options = [{ value: '', text: '--' }, ...options.map((option) => (typeof option === 'object' ? option : { value: String(option), text: String(option) }))];
  }
}

const rolesIn = (...fields: Field[]) => {
  const form = { querySelectorAll: () => fields };
  for (const field of fields) field.form = form;
  return fields.map((field) => roleOf(field as unknown as Control));
};
const months = (label: string) => new Select(label, range(1, 12));
const days = (label: string) => new Select(label, range(1, 31));
const number = () => new Input('', 'Số thẻ');

describe('a month and a year named no more than that', () => {
  beforeEach(() => {
    vi.stubGlobal('HTMLInputElement', Input);
    vi.stubGlobal('HTMLSelectElement', Select);
    vi.stubGlobal('HTMLTextAreaElement', TextArea);
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const at = (year: number, month = 0, day = 1) => vi.setSystemTime(new Date(year, month, day, 0, 0, 1));

  it.each(YEARS)('are a card’s expiry at a checkout, on the first and the last day of %i', (year) => {
    for (const [month, day] of [[0, 1], [11, 31]] as const) {
      at(year, month, day);
      for (const [monthLabel, yearLabel] of [['Tháng', 'Năm'], ['Month', 'Year'], ['Monat', 'Jahr']] as const) {
        expect(rolesIn(number(), months(monthLabel), new Select(yearLabel, range(year - 2, year + 9)))).toEqual(['cc-number', 'cc-exp-month', 'cc-exp-year']);
      }
    }
  });

  it('are taken where the option’s value is not the year and its words are', () => {
    at(2027);
    const short = range(2025, 2036).map((year) => ({ value: String(year % 100), text: String(year) }));
    const indexed = range(2025, 2036).map((year, index) => ({ value: `${index}: ${year}`, text: String(year) }));
    const ended = [...range(2025, 2036), { value: '9999', text: 'Không thời hạn' }, '0000'];
    for (const options of [short, indexed, ended]) expect(rolesIn(number(), months('Month'), new Select('Year', options))).toEqual(['cc-number', 'cc-exp-month', 'cc-exp-year']);
  });

  it.each(YEARS)('are nobody’s card in a birthday, in any order, in %i', (year) => {
    at(year);
    const born = () => new Select('Năm', range(year - 100, year));
    expect(rolesIn(days('Ngày'), months('Tháng'), born())).toEqual([null, null, null]);
    expect(rolesIn(months('Tháng'), days('Ngày'), born())).toEqual([null, null, null]);
    expect(rolesIn(born(), months('Tháng'), days('Ngày'))).toEqual([null, null, null]);
    // A list padded with years to come, beside a day.
    expect(rolesIn(days('Ngày'), months('Tháng'), new Select('Năm', range(year - 30, year + 10)))).toEqual([null, null, null]);
    // Typed, not chosen.
    expect(rolesIn(new Input('', 'DD'), new Input('', 'MM'), new Input('', 'YYYY'))).toEqual([null, null, null]);
    expect(rolesIn(new Input('', 'MM'), new Input('', 'DD'), new Input('', 'YYYY'))).toEqual([null, null, null]);
  });

  it('are told apart on a form that asks for a birthday and a card', () => {
    at(2027);
    expect(
      rolesIn(days('Ngày'), months('Tháng'), new Select('Năm', range(1927, 2027)), number(), months('Tháng'), new Select('Năm', range(2025, 2036)), new Input('', 'CVV')),
    ).toEqual([null, null, null, 'cc-number', 'cc-exp-month', 'cc-exp-year', 'cc-csc']);
    expect(rolesIn(number(), months('Tháng'), new Select('Năm', range(2025, 2036)), new Input('Email'), days('Ngày'), months('Tháng'), new Select('Năm', range(1927, 2027)))).toEqual([
      'cc-number',
      'cc-exp-month',
      'cc-exp-year',
      'email',
      null,
      null,
      null,
    ]);
    expect(rolesIn(number(), new Input('', 'MM'), new Input('', 'YY'), new Input('', 'CVV'))).toEqual(['cc-number', 'cc-exp-month', 'cc-exp-year', 'cc-csc']);
  });

  it('are not a course’s years, which run past this one too', () => {
    at(2027);
    for (const label of ['Graduation year', 'Năm tốt nghiệp', 'Năm học', 'Class of']) expect(rolesIn(new Select(label, range(2017, 2035)))).toEqual([null]);
    expect(rolesIn(new Select('Year of birth', range(2017, 2035)))).toEqual([null]);
  });
});
