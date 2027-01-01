import type { AssetClass, TradeDirection } from "./types";

/** Standard US equity/index option contract size. Override per symbol in settings. */
export const EQUITY_OPTION_MULTIPLIER = 100;

export type OptionRight = "C" | "P";

export interface OptionContract {
  underlying: string;
  /** Calendar date of expiry, `YYYY-MM-DD`. */
  expiry: string;
  strike: number;
  right: OptionRight;
}

export interface OptionInstrumentInput {
  symbol?: string;
  description?: string;
  underlying?: string;
  expiry?: string;
  strike?: string | number;
  right?: string;
  assetClass?: AssetClass;
}

export interface ResolvedInstrument {
  symbol: string;
  assetClass?: AssetClass;
  /** True when strike/expiry/right had to be composed onto the ticker. */
  composed: boolean;
  /** Option asset with no contract identity — will net with the underlying. */
  missingContract: boolean;
}

const MONTHS = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
] as const;

const MONTH_INDEX: Record<string, number> = Object.fromEntries(
  MONTHS.map((name, index) => [name, index]),
);

const OCC_SYMBOL = /^([A-Z0-9][A-Z0-9.\-]{0,9}?)\s+(\d{6})([CP])(\d{8})$/;
const IBKR_SYMBOL =
  /^([A-Z0-9][A-Z0-9.\-]{0,9}?)\s+(\d{1,2})([A-Z]{3})(\d{2})\s+(\d+(?:\.\d+)?)\s+(C|P|CALL|PUT)$/;
const IBKR_VERTICAL =
  /^([A-Z0-9][A-Z0-9.\-]{0,9}?)\s+(\d{1,2})([A-Z]{3})(\d{2})\s+(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\s+(C|P|CALL|PUT)\s+VERTICAL$/;

export const collapseSymbol = (value: string): string =>
  value.trim().replace(/\s+/g, " ").toUpperCase();

const pad2 = (value: number): string => String(value).padStart(2, "0");

const formatStrike = (strike: number): string => {
  if (!Number.isFinite(strike) || strike <= 0) return "";
  const rounded = Math.round(strike * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
};

const expiryParts = (isoDate: string): { year: number; month: number; day: number } | null => {
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
};

export const parseExpiry = (raw: string | undefined): string | null => {
  if (!raw) return null;
  const text = collapseSymbol(raw);
  let match = text.match(/^(\d{4})(\d{2})(\d{2})(?:[;,\s].*)?$/);
  if (match) {
    const iso = `${match[1]}-${match[2]}-${match[3]}`;
    return expiryParts(iso) ? iso : null;
  }
  match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    const iso = `${match[1]}-${match[2]}-${match[3]}`;
    return expiryParts(iso) ? iso : null;
  }
  match = text.match(/^(\d{1,2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{2})$/);
  if (match) {
    const day = Number(match[1]);
    const month = (MONTH_INDEX[match[2]!] ?? -1) + 1;
    const year = 2000 + Number(match[3]);
    const iso = `${year}-${pad2(month)}-${pad2(day)}`;
    return expiryParts(iso) ? iso : null;
  }
  match = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);
  if (match) {
    const month = Number(match[1]);
    const day = Number(match[2]);
    const yearRaw = Number(match[3]);
    const year = yearRaw < 100 ? 2000 + yearRaw : yearRaw;
    const iso = `${year}-${pad2(month)}-${pad2(day)}`;
    return expiryParts(iso) ? iso : null;
  }
  return null;
};

export const parseOptionRight = (raw: string | undefined): OptionRight | null => {
  if (!raw) return null;
  const text = collapseSymbol(raw);
  if (text === "C" || text === "CALL") return "C";
  if (text === "P" || text === "PUT") return "P";
  return null;
};

const parseStrike = (raw: string | number | undefined): number | null => {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (!raw) return null;
  const value = Number(String(raw).replace(/,/g, "").trim());
  return Number.isFinite(value) && value > 0 ? value : null;
};

export const formatOptionSymbol = (contract: OptionContract): string => {
  const parts = expiryParts(contract.expiry);
  const strike = formatStrike(contract.strike);
  if (!parts || !strike) return collapseSymbol(contract.underlying);
  const month = MONTHS[parts.month - 1];
  return `${collapseSymbol(contract.underlying)} ${pad2(parts.day)}${month}${String(parts.year).slice(2)} ${strike} ${contract.right}`;
};

export interface OptionVertical {
  underlying: string;
  expiry: string;
  lowStrike: number;
  highStrike: number;
  right: OptionRight;
  width: number;
}

export const parseVerticalSymbol = (symbol: string): OptionVertical | null => {
  const text = collapseSymbol(symbol);
  const match = text.match(IBKR_VERTICAL);
  if (!match) return null;
  const expiry = parseExpiry(`${match[2]}${match[3]}${match[4]}`);
  const lowStrike = Number(match[5]);
  const highStrike = Number(match[6]);
  const right = parseOptionRight(match[7]);
  if (
    !expiry ||
    !right ||
    !Number.isFinite(lowStrike) ||
    !Number.isFinite(highStrike) ||
    lowStrike <= 0 ||
    highStrike <= lowStrike
  ) {
    return null;
  }
  return {
    underlying: match[1]!,
    expiry,
    lowStrike,
    highStrike,
    right,
    width: highStrike - lowStrike,
  };
};

export interface OptionVerticalStats {
  width: number;
  right: OptionRight;
  structure: "credit" | "debit";
  netPremium: number;
  maxProfit: number;
  maxLoss: number;
  capturedMaxProfit: number | null;
}

/**
 * +1 when the trade gains as its own price rises (it was bought), -1 when it was sold.
 * A put vertical's direction is its market view: a sold one is "long" (bullish) and a
 * bought one "short", so for those the direction says the opposite of bought or sold.
 */
export const priceSign = (symbol: string | undefined, direction: string): 1 | -1 => {
  const bought = direction === "long";
  const putVertical = symbol !== undefined && parseVerticalSymbol(symbol)?.right === "P";
  return bought !== putVertical ? 1 : -1;
};

/**
 * Selling a call vertical is short (bearish credit). Selling a put vertical is
 * long (bullish credit). Max profit/loss use the strike width and net premium.
 */
export const optionVerticalStats = (input: {
  symbol: string;
  direction: TradeDirection;
  quantity: number;
  avgEntry: number;
  netPnl?: number;
  status?: string;
  contractMultiplier?: number | null;
}): OptionVerticalStats | null => {
  const vertical = parseVerticalSymbol(input.symbol);
  if (!vertical || input.quantity <= 0 || input.avgEntry < 0) return null;
  const structure: "credit" | "debit" =
    (vertical.right === "C" && input.direction === "short") ||
    (vertical.right === "P" && input.direction === "long")
      ? "credit"
      : "debit";
  const multiplier = input.contractMultiplier ?? EQUITY_OPTION_MULTIPLIER;
  const contracts = input.quantity * multiplier;
  const creditOrDebit = input.avgEntry * contracts;
  const widthValue = vertical.width * contracts;
  const maxProfit =
    structure === "credit" ? creditOrDebit : Math.max(widthValue - creditOrDebit, 0);
  const maxLoss = structure === "credit" ? Math.max(widthValue - creditOrDebit, 0) : creditOrDebit;
  const capturedMaxProfit =
    input.status && input.status !== "open" && maxProfit > 0 && input.netPnl !== undefined
      ? input.netPnl / maxProfit
      : null;
  return {
    width: vertical.width,
    right: vertical.right,
    structure,
    netPremium: input.avgEntry,
    maxProfit,
    maxLoss,
    capturedMaxProfit,
  };
};

export const parseOptionSymbol = (symbol: string): OptionContract | null => {
  const text = collapseSymbol(symbol);
  const occ = text.match(OCC_SYMBOL);
  if (occ) {
    const yy = occ[2]!.slice(0, 2);
    const mm = occ[2]!.slice(2, 4);
    const dd = occ[2]!.slice(4, 6);
    const expiry = `20${yy}-${mm}-${dd}`;
    const strike = Number(occ[4]) / 1000;
    if (!expiryParts(expiry) || !Number.isFinite(strike) || strike <= 0) return null;
    return {
      underlying: occ[1]!,
      expiry,
      strike,
      right: occ[3] as OptionRight,
    };
  }
  const ibkr = text.match(IBKR_SYMBOL);
  if (ibkr) {
    const expiry = parseExpiry(`${ibkr[2]}${ibkr[3]}${ibkr[4]}`);
    const strike = Number(ibkr[5]);
    const right = parseOptionRight(ibkr[6]);
    if (!expiry || !right || !Number.isFinite(strike) || strike <= 0) return null;
    return { underlying: ibkr[1]!, expiry, strike, right };
  }
  return null;
};

const composeContract = (input: OptionInstrumentInput): OptionContract | null => {
  const fromSymbol = parseOptionSymbol(input.symbol ?? "");
  if (fromSymbol) return fromSymbol;
  const fromDescription = parseOptionSymbol(input.description ?? "");
  if (fromDescription) return fromDescription;
  const underlying = collapseSymbol(input.underlying || input.symbol || "");
  const expiry = parseExpiry(input.expiry);
  const strike = parseStrike(input.strike);
  const right = parseOptionRight(input.right);
  if (!underlying || parseOptionSymbol(underlying) || !expiry || strike == null || !right)
    return null;
  return { underlying, expiry, strike, right };
};

export const resolveOptionInstrument = (input: OptionInstrumentInput): ResolvedInstrument => {
  const collapsed = collapseSymbol(input.symbol ?? "");
  const optionAsset = input.assetClass === "option";
  const contract = composeContract(input);
  if (contract) {
    const formatted = formatOptionSymbol(contract);
    return {
      symbol: formatted,
      assetClass: "option",
      composed: formatted !== collapsed,
      missingContract: false,
    };
  }
  if (optionAsset) {
    return { symbol: collapsed, assetClass: "option", composed: false, missingContract: true };
  }
  return {
    symbol: collapsed,
    assetClass: input.assetClass,
    composed: false,
    missingContract: false,
  };
};

/**
 * Settings win. Equity/index options default to 100 so premium P&L is in
 * dollars, not dollars-per-share. Futures, forex and CFDs stay unset until
 * configured — guessing those point values is worse than leaving them blank.
 */
export const resolveContractMultiplier = (
  symbol: string,
  assetClass?: AssetClass,
  configured: Record<string, number> = {},
): number | undefined => {
  const listed = configured[symbol];
  if (typeof listed === "number" && Number.isFinite(listed) && listed > 0) return listed;
  if (assetClass === "futures" || assetClass === "forex" || assetClass === "cfd") return undefined;
  if (assetClass === "option" || parseOptionSymbol(symbol)) return EQUITY_OPTION_MULTIPLIER;
  return undefined;
};

/** A contract size a broker states, when the journal's default for the symbol differs from it. */
export const unusualMultiplier = (
  symbol: string,
  assetClass: AssetClass | undefined,
  stated: number | undefined,
): number | undefined => {
  if (stated === undefined || !Number.isFinite(stated) || stated <= 0) return undefined;
  const usual =
    resolveContractMultiplier(symbol, assetClass) ?? (assetClass === "futures" ? undefined : 1);
  return stated === usual ? undefined : stated;
};
