import { describe, expect, it } from "vitest";
import {
  formatOptionSymbol,
  optionVerticalStats,
  priceSign,
  unusualMultiplier,
  parseExpiry,
  parseOptionSymbol,
  parseVerticalSymbol,
  resolveContractMultiplier,
  resolveOptionInstrument,
} from "../src/options";

describe("option contract identity", () => {
  it("parses an OCC option ticker into strike, expiry and right", () => {
    const parsed = parseOptionSymbol("AAPL  250117C00150000");
    expect(parsed).toEqual({
      underlying: "AAPL",
      expiry: "2025-01-17",
      strike: 150,
      right: "C",
    });
    expect(formatOptionSymbol(parsed!)).toBe("AAPL 17JAN25 150 C");
    expect(formatOptionSymbol(parseOptionSymbol("SPXW  260417C06865000")!)).toBe(
      "SPXW 17APR26 6865 C",
    );
  });

  it("parses IBKR's readable option description", () => {
    expect(parseOptionSymbol("AAPL 17JAN25 150 C")).toMatchObject({
      underlying: "AAPL",
      expiry: "2025-01-17",
      strike: 150,
      right: "C",
    });
    expect(parseOptionSymbol("SPY 7JAN26 580.5 PUT")).toMatchObject({
      underlying: "SPY",
      expiry: "2026-01-07",
      strike: 580.5,
      right: "P",
    });
  });

  it("parses a journaled vertical and prices credit vs debit risk", () => {
    expect(parseVerticalSymbol("SPXW 13NOV25 6800/6815 C VERTICAL")).toMatchObject({
      underlying: "SPXW",
      expiry: "2025-11-13",
      lowStrike: 6800,
      highStrike: 6815,
      right: "C",
      width: 15,
    });
    const soldCall = optionVerticalStats({
      symbol: "SPXW 13NOV25 6800/6815 C VERTICAL",
      direction: "short",
      quantity: 2,
      avgEntry: 0.7,
      netPnl: 135.02,
      status: "win",
    });
    expect(soldCall).toMatchObject({ structure: "credit" });
    expect(soldCall!.maxProfit).toBeCloseTo(140, 9);
    expect(soldCall!.maxLoss).toBeCloseTo(2860, 9);
    expect(soldCall!.capturedMaxProfit).toBeCloseTo(135.02 / 140, 9);
    const soldPut = optionVerticalStats({
      symbol: "SPXW 12NOV25 6745/6760 P VERTICAL",
      direction: "long",
      quantity: 2,
      avgEntry: 1.15,
      netPnl: 224.44,
      status: "win",
    });
    expect(soldPut).toMatchObject({ structure: "credit" });
    expect(soldPut!.maxProfit).toBeCloseTo(230, 9);
    expect(soldPut!.maxLoss).toBeCloseTo(2770, 9);
  });

  it("knows a bought spread from a sold one, whatever its market view", () => {
    const call = "SPXW 13NOV25 6800/6815 C VERTICAL";
    const put = "SPXW 12NOV25 6745/6760 P VERTICAL";
    expect(priceSign(call, "long")).toBe(1); // bought
    expect(priceSign(call, "short")).toBe(-1); // sold
    expect(priceSign(put, "long")).toBe(-1); // sold, bullish
    expect(priceSign(put, "short")).toBe(1); // bought, bearish
    expect(priceSign("SPXW 12NOV25 6745 P", "long")).toBe(1);
    expect(priceSign("AAPL", "short")).toBe(-1);
  });

  it("reports only contract sizes the default gets wrong", () => {
    expect(unusualMultiplier("MNQZ6", "futures", 2)).toBe(2);
    expect(unusualMultiplier("ES 19DEC26 6800 C", "option", 50)).toBe(50);
    expect(unusualMultiplier("SPXW 12NOV25 6745 P", "option", 100)).toBeUndefined();
    expect(unusualMultiplier("AAPL", "equity", 1)).toBeUndefined();
    expect(unusualMultiplier("AAPL", "equity", Number.NaN)).toBeUndefined();
  });

  it("does not treat a stock or futures root as an option", () => {
    expect(parseOptionSymbol("AAPL")).toBeNull();
    expect(parseOptionSymbol("ES")).toBeNull();
    expect(parseOptionSymbol("ES 03-26")).toBeNull();
  });

  it("composes a contract from Flex Query columns when Symbol is only the underlying", () => {
    const resolved = resolveOptionInstrument({
      symbol: "AAPL",
      assetClass: "option",
      expiry: "20260117",
      strike: "150",
      right: "C",
    });
    expect(resolved).toMatchObject({
      symbol: "AAPL 17JAN26 150 C",
      assetClass: "option",
      composed: true,
      missingContract: false,
    });
  });

  it("flags an option that would otherwise net with the underlying ticker", () => {
    const resolved = resolveOptionInstrument({ symbol: "AAPL", assetClass: "option" });
    expect(resolved.symbol).toBe("AAPL");
    expect(resolved.missingContract).toBe(true);
  });

  it("leaves equities untouched", () => {
    expect(resolveOptionInstrument({ symbol: "AAPL", assetClass: "equity" })).toMatchObject({
      symbol: "AAPL",
      assetClass: "equity",
      missingContract: false,
    });
  });

  it("parses Flex expiry flavors", () => {
    expect(parseExpiry("20260117")).toBe("2026-01-17");
    expect(parseExpiry("20260117;093100")).toBe("2026-01-17");
    expect(parseExpiry("17JAN26")).toBe("2026-01-17");
  });
});

describe("option contract multiplier", () => {
  it("defaults equity options to 100 and keeps listed overrides", () => {
    expect(resolveContractMultiplier("AAPL 17JAN25 150 C", "option")).toBe(100);
    expect(
      resolveContractMultiplier("AAPL 17JAN25 150 C", "option", { "AAPL 17JAN25 150 C": 10 }),
    ).toBe(10);
    expect(resolveContractMultiplier("AAPL", "equity")).toBeUndefined();
    expect(resolveContractMultiplier("ES", "futures")).toBeUndefined();
  });
});
