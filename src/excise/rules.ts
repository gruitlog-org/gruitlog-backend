// Belgian beer excise. Integers only: millilitres, hundredths of a degree,
// cents, 1/10000 euro. Every rule set says where it comes from; explained in
// the docs repo, EXCISE.md. A change of rates is a new rule set with its
// first day, never a change of an old one.
import type { LevyKind } from './types';

// By yearly production in hectolitres, up to and including; 'normal' for
// everyone else.
export const BRACKETS = ['12500', '25000', '50000', '75000', '200000', 'normal'] as const;
export type Bracket = (typeof BRACKETS)[number];

export interface Rate {
  // Per hl degree Plato.
  excise: number;
  special: number;
}
export interface Rules {
  version: string;
  source: string;
  from: string;
  rates: Record<Bracket, Rate>;
  // Per hl.
  levy: Record<LevyKind, number>;
}

const SINCE_NOVEMBER_2015: Rules = {
  version: 'be-2015-11-01',
  source: 'FOD Financiën, tarieftabel "Communautaire accijnzen" (24 juli 2019), 2. Bier: KB van 26 oktober 2015, van kracht sinds 1 november 2015. Gewoon tarief ook in de brochure van 2023.',
  from: '2015-11-01',
  rates: {
    normal: { excise: 7933, special: 12110 },
    '12500': { excise: 3966, special: 13462 },
    '25000': { excise: 3966, special: 14044 },
    '50000': { excise: 3966, special: 14624 },
    '75000': { excise: 4462, special: 14710 },
    '200000': { excise: 4462, special: 15292 },
  },
  levy: { single_use: 98600, reusable: 14100, none: 0 },
};
// Newest first.
const RULES = [SINCE_NOVEMBER_2015];
export const rulesFor = (day: string): Rules => RULES.find((r) => r.from <= day) ?? RULES[RULES.length - 1];

// Degrees Plato to the category it is taxed as. The upper limit belongs to
// the lower category: 11.00 is taxed as 10, 11.01 as 12. Null: not in the table.
export function platoBand(platoC: number): number | null {
  if (platoC <= 100) return null;
  return platoC > 2900 ? 30 : Math.ceil((platoC - 100) / 200) * 2;
}

// 1/10000 euro to cents, half up.
const cents = (tenThousandths: number) => Math.floor((tenThousandths + 50) / 100);

export interface Amounts {
  litres: number;
  band: number;
  hlPlato: number;
  exciseCents: number;
  specialCents: number;
  levyCents: number;
}
// Null: a person has to decide (0.5% vol or less is not taxed as beer, 1
// degree or less is not in the table).
export function amounts(product: { units: number; unitMl: number; platoC: number; abvC: number; levy: LevyKind }, rules: Rules, bracket: Bracket): Amounts | null {
  const band = platoBand(product.platoC);
  if (band === null || product.abvC <= 50) return null;
  const rate = rules.rates[bracket];
  const litres = Math.floor((product.units * product.unitMl) / 1000);
  const hlPlato = Math.floor((litres * band) / 100);
  return { litres, band, hlPlato, exciseCents: cents(hlPlato * rate.excise), specialCents: cents(hlPlato * rate.special), levyCents: cents(Math.round((litres * rules.levy[product.levy]) / 100)) };
}
