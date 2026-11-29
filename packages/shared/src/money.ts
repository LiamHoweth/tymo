/**
 * Money in integer minor units for any ISO 4217 currency. Never use floats
 * for amounts: parse decimal strings with toMinorUnits, format with
 * formatMoney. Currency codes are stored lower case ("usd").
 *
 * Lists follow Stripe's currency docs (docs.stripe.com/currencies):
 * zero-decimal currencies charge in whole units; three-decimal currencies
 * must be charged in multiples of 10 minor units.
 */

const ZERO_DECIMAL = new Set([
  "bif",
  "clp",
  "djf",
  "gnf",
  "jpy",
  "kmf",
  "krw",
  "mga",
  "pyg",
  "rwf",
  "ugx",
  "vnd",
  "vuv",
  "xaf",
  "xof",
  "xpf",
]);

const THREE_DECIMAL = new Set(["bhd", "jod", "kwd", "omr", "tnd"]);

/** Stripe's minimum charge per currency, in minor units (docs.stripe.com/currencies#minimum-and-maximum-charge-amounts). */
const MINIMUM_CHARGE: Record<string, number> = {
  usd: 50,
  aed: 200,
  aud: 50,
  bgn: 100,
  brl: 50,
  cad: 50,
  chf: 50,
  czk: 1500,
  dkk: 250,
  eur: 50,
  gbp: 30,
  hkd: 400,
  huf: 17500,
  inr: 50,
  jpy: 50,
  mxn: 1000,
  myr: 200,
  nok: 300,
  nzd: 50,
  pln: 200,
  ron: 200,
  sek: 300,
  sgd: 50,
  thb: 1000,
};

export function normalizeCurrency(currency: string): string {
  return (currency || "").trim().toLowerCase();
}

/** Number of minor-unit digits: 0 (JPY), 2 (USD) or 3 (KWD). */
export function currencyExponent(currency: string): 0 | 2 | 3 {
  const c = normalizeCurrency(currency);
  if (ZERO_DECIMAL.has(c)) return 0;
  if (THREE_DECIMAL.has(c)) return 3;
  return 2;
}

export function isZeroDecimal(currency: string): boolean {
  return currencyExponent(currency) === 0;
}

/** Smallest amount Stripe will charge in this currency (minor units). Unknown currencies default to 50. */
export function minimumChargeMinor(currency: string): number {
  return MINIMUM_CHARGE[normalizeCurrency(currency)] ?? 50;
}

/**
 * Parse a user-typed decimal amount ("12", "12.5", "1,250.00") into minor
 * units without floating point. Returns null for anything malformed or with
 * more decimals than the currency allows.
 */
export function toMinorUnits(input: string, currency: string): number | null {
  const exp = currencyExponent(currency);
  const cleaned = String(input ?? "")
    .trim()
    .replace(/^[^\d.-]+/, "")
    .replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const [whole, frac = ""] = cleaned.split(".");
  if (frac.length > exp) return null;
  const minor = Number(whole) * 10 ** exp + Number((frac + "000").slice(0, exp) || "0");
  if (!Number.isSafeInteger(minor)) return null;
  return minor;
}

/** "$12.50", "¥1,200", "12,50 €" (locale-aware). */
export function formatMoney(minor: number, currency: string, locale = "en-US"): string {
  const c = normalizeCurrency(currency) || "usd";
  const exp = currencyExponent(c);
  const value = minor / 10 ** exp;
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: c.toUpperCase(),
      minimumFractionDigits: exp,
      maximumFractionDigits: exp,
    }).format(value);
  } catch {
    return `${value.toFixed(exp)} ${c.toUpperCase()}`;
  }
}

/** Plain decimal string for CSV exports: 1250 usd -> "12.50", 1200 jpy -> "1200". */
export function minorToDecimalString(minor: number, currency: string): string {
  const exp = currencyExponent(currency);
  if (exp === 0) return String(minor);
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 10 ** exp);
  const frac = String(abs % 10 ** exp).padStart(exp, "0");
  return `${sign}${whole}.${frac}`;
}

/**
 * Three-decimal currencies must be charged in multiples of 10 minor units;
 * round half up to the nearest valid amount. Other currencies pass through.
 */
export function roundToChargeable(minor: number, currency: string): number {
  if (currencyExponent(currency) !== 3) return minor;
  return Math.floor((minor + 5) / 10) * 10;
}

/**
 * Monthly-equivalent of a recurring price, rounded half up (for MRR).
 * week: ×52/12, month: ÷count, year: ÷(12×count).
 */
export function monthlyEquivalentMinor(priceMinor: number, interval: "week" | "month" | "year", intervalCount = 1): number {
  const count = Math.max(1, Math.floor(intervalCount));
  switch (interval) {
    case "week":
      return Math.floor((priceMinor * 52 * 2 + 12 * count) / (2 * 12 * count));
    case "month":
      return Math.floor((priceMinor * 2 + count) / (2 * count));
    case "year":
      return Math.floor((priceMinor * 2 + 12 * count) / (2 * 12 * count));
  }
}

/** "month" -> "/month", 3 months -> "every 3 months". */
export function intervalLabel(interval: "week" | "month" | "year", intervalCount = 1): string {
  return intervalCount <= 1 ? `/${interval}` : `every ${intervalCount} ${interval}s`;
}
