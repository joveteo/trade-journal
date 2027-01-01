import { describe, expect, it } from "vitest";
import { parseIbkrFlexSync, parseIbkrFlexXmlImport } from "../src/server/ibkr-flex-sync";
import { looksLikeFlexXml } from "../src/server/ibkr-flex-xml-import";

const statement = (body: string) =>
  `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1">${body}</FlexStatement></FlexStatements></FlexQueryResponse>`;

describe("IBKR Flex sync enrichment", () => {
  const trade = (fields: string) =>
    statement(
      `<Trades><Trade accountId="U1" assetCategory="STK" symbol="AAPL" dateTime="20261201;100000" buySell="SELL" quantity="-10" tradePrice="210" ibCommission="-1" tradeID="t9" openCloseIndicator="C" multiplier="1" ${fields} /></Trades>`,
    );
  const bought = {
    symbol: "AAPL",
    side: "buy" as const,
    quantity: 10,
    executedAt: "2026-10-01T14:00:00Z",
    importMetadata: {
      id: "earlier",
      order: 0,
      broker: { provider: "ibkr-flex" as const, kind: "trade" as const, accountId: "U1" },
    },
  };

  it("closes a position the journal already holds from before the statement", () => {
    const alone = parseIbkrFlexSync(trade(""), {});
    expect(alone.executions).toHaveLength(0);
    expect(alone.warnings.join()).toContain("neither in this statement nor in the journal");
    const known = parseIbkrFlexSync(trade(""), { stored: [bought] });
    expect(known.executions).toMatchObject([{ side: "sell", quantity: 10 }]);
    expect(known.warnings).toEqual([]);
    // Another account's shares, or ones already sold, do not count.
    const other = {
      ...bought,
      importMetadata: {
        ...bought.importMetadata,
        broker: { ...bought.importMetadata.broker, accountId: "U2" },
      },
    };
    expect(parseIbkrFlexSync(trade(""), { stored: [other] }).executions).toHaveLength(0);
    const sold = { ...bought, side: "sell" as const, executedAt: "2026-10-02T14:00:00Z" };
    expect(parseIbkrFlexSync(trade(""), { stored: [bought, sold] }).executions).toHaveLength(0);
    // The same fill, stored by an earlier sync of this statement, is not counted twice.
    const again = { ...bought, side: "sell" as const, executedAt: "2026-12-01T10:00:00Z" };
    expect(parseIbkrFlexSync(trade(""), { stored: [bought, again] }).executions).toHaveLength(1);
  });

  it("counts a commission rebate as income", () => {
    const fee = (value: string) =>
      parseIbkrFlexSync(trade("").replace('ibCommission="-1"', `ibCommission="${value}"`), {
        stored: [bought],
      }).executions[0]!.fee;
    expect(fee("-1")).toBe(1);
    expect(fee("0.50")).toBe(-0.5);
    expect(Object.is(fee("0"), 0)).toBe(true);
  });

  it("passes on contract sizes that differ from the default", () => {
    const future = statement(
      `<Trades><Trade accountId="U1" assetCategory="FUT" symbol="MNQZ6" dateTime="20261201;100000" buySell="BUY" quantity="1" tradePrice="21000" ibCommission="-1" tradeID="t9" openCloseIndicator="O" multiplier="2" /></Trades>`,
    );
    expect(parseIbkrFlexSync(future, {}).multipliers).toEqual({ MNQZ6: 2 });
    expect(parseIbkrFlexXmlImport(future).multipliers).toEqual({ MNQZ6: 2 });
    expect(parseIbkrFlexSync(trade(""), { stored: [bought] }).multipliers).toEqual({});
  });

  it("groups vertical legs and closes zero-value expirations", () => {
    const result = parseIbkrFlexSync(
      statement(`
        <Trades>
          <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260102C06000000" dateTime="20260102;100000" buySell="SELL" quantity="-1" tradePrice="2.00" ibCommission="-1.20" ibOrderID="42" brokerageOrderID="combo-1" tradeID="t1" openCloseIndicator="O" notes="CP" />
          <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260102C06015000" dateTime="20260102;100000" buySell="BUY" quantity="1" tradePrice="0.50" ibCommission="-1.10" ibOrderID="43" brokerageOrderID="combo-1" tradeID="t2" openCloseIndicator="O" notes="CP" />
        </Trades>
        <OptionEAE>
          <OptionEAE accountId="U1" assetCategory="OPT" symbol="SPXW  260102C06000000" date="2026-01-02" transactionType="Expiration" quantity="1" tradePrice="0" realizedPnl="198.80" multiplier="100" />
          <OptionEAE accountId="U1" assetCategory="OPT" symbol="SPXW  260102C06015000" date="2026-01-02" transactionType="Expiration" quantity="1" tradePrice="0" realizedPnl="-51.10" multiplier="100" />
        </OptionEAE>
        <OpenPositions />
      `),
      new Date("2026-01-03T00:00:00Z"),
    );

    expect(result.warnings).toEqual([]);
    expect(result.stats).toMatchObject({
      trades: 2,
      lifecycleEvents: 2,
      lifecycleClosures: 2,
      unresolvedLifecycleEvents: 0,
      expiredContractsWithoutLifecycle: 0,
      identifiedSpreadOrders: 1,
    });
    expect(result.executions).toHaveLength(4);
    expect(result.executions.slice(0, 2).map((row) => row.importMetadata?.broker)).toEqual([
      expect.objectContaining({
        orderId: "42",
        brokerageOrderId: "combo-1",
        openCloseIndicator: "O",
        notes: "CP",
        strategyGroupId: "ibkr-order:U1:combo-1",
      }),
      expect.objectContaining({ orderId: "43", strategyGroupId: "ibkr-order:U1:combo-1" }),
    ]);
    expect(result.executions.slice(2).map((row) => [row.side, row.price])).toEqual([
      ["buy", 0],
      ["sell", 0],
    ]);
  });

  it("groups same-second partial fills of both vertical legs", () => {
    const result = parseIbkrFlexSync(
      statement(`
        <Trades>
          <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  251113C06800000" dateTime="20251113;104027" buySell="SELL" quantity="-1" tradePrice="1.32" ibCommission="-1.64" taxes="-0.15" transactionID="a" openCloseIndicator="O" />
          <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  251113C06800000" dateTime="20251113;104027" buySell="SELL" quantity="-1" tradePrice="1.32" ibCommission="-0.94" taxes="-0.08" transactionID="b" openCloseIndicator="O" />
          <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  251113C06815000" dateTime="20251113;104027" buySell="BUY" quantity="1" tradePrice="0.62" ibCommission="-1.55" taxes="-0.14" transactionID="c" openCloseIndicator="O" />
          <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  251113C06815000" dateTime="20251113;104027" buySell="BUY" quantity="1" tradePrice="0.62" ibCommission="-0.85" taxes="-0.08" transactionID="d" openCloseIndicator="O" />
        </Trades>
      `),
    );
    expect(result.stats.identifiedSpreadOrders).toBe(1);
    expect(result.executions.map((row) => Number(row.fee.toFixed(2)))).toEqual([
      1.79, 1.02, 1.69, 0.93,
    ]);
    expect(
      new Set(result.executions.map((row) => row.importMetadata?.broker?.strategyGroupId)).size,
    ).toBe(1);
  });

  it("uses proceeds when lifecycle Trade Price is absent", () => {
    const result = parseIbkrFlexSync(
      statement(`
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260102C06000000" dateTime="20260102;100000" buySell="BUY" quantity="1" tradePrice="2" />
        <OptionEAE accountId="U1" assetCategory="OPT" symbol="SPXW  260102C06000000" date="20260102" transactionType="Cash Settlement" quantity="1" proceeds="500" multiplier="100" />
      `),
      new Date("2026-01-03T00:00:00Z"),
    );
    expect(result.executions[1]).toMatchObject({ side: "sell", price: 5 });
    expect(result.warnings).toEqual([]);
  });

  it("derives SPX cash settlement and clamps pre-window closing quantity", () => {
    const result = parseIbkrFlexSync(
      statement(`
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  250926C06655000" dateTime="20250926;104715" buySell="SELL" quantity="-1" tradePrice="2.22" ibCommission="-1.64" openCloseIndicator="O" />
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  250926C06655000" dateTime="20250926;162000" buySell="BUY" quantity="2" tradePrice="0" ibCommission="-0.20" multiplier="100" costBasis="441.180933" fifoPnlRealized="-1430.819067" transactionType="BookTrade" openCloseIndicator="C" notes="A" />
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  250926C06655000" dateTime="20250926;162000" buySell="BUY" quantity="2" tradePrice="0" multiplier="100" costBasis="441.180933" fifoPnlRealized="-1430.819067" transactionType="BookTrade" openCloseIndicator="C" notes="A" />
      `),
      new Date("2025-09-20T00:00:00Z"),
    );
    expect(result.executions).toHaveLength(2);
    expect(result.executions[1]).toMatchObject({
      side: "buy",
      quantity: 1,
      price: 9.36,
      importMetadata: {
        broker: { settlementPriceSource: "realized-pnl-basis" },
      },
    });
    expect(result.stats.expiredContractsWithoutLifecycle).toBe(0);
    expect(result.warnings.join(" ")).toMatch(/limited to the position known to the journal/);
  });

  it("reports when expired contracts have no lifecycle value", () => {
    const result = parseIbkrFlexSync(
      statement(`
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260102P05900000" dateTime="20260102;100000" buySell="SELL" quantity="-1" tradePrice="1.25" />
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260102P05885000" dateTime="20260102;100000" buySell="BUY" quantity="1" tradePrice="0.25" />
        <OpenPositions />
      `),
      new Date("2026-01-03T00:00:00Z"),
    );
    expect(result.stats.expiredContractsWithoutLifecycle).toBe(2);
    expect(result.warnings.join(" ")).toMatch(/P&L cannot be determined/);
  });

  it("does not fabricate a lifecycle close without price or proceeds", () => {
    const result = parseIbkrFlexSync(
      statement(`
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260102P05900000" dateTime="20260102;100000" buySell="SELL" quantity="-1" tradePrice="1.25" />
        <OptionEAE accountId="U1" assetCategory="OPT" symbol="SPXW  260102P05900000" date="20260102" transactionType="Expiration" quantity="1" realizedPnl="123.45" />
      `),
      new Date("2026-01-03T00:00:00Z"),
    );
    expect(result.executions).toHaveLength(1);
    expect(result.stats.unresolvedLifecycleEvents).toBe(1);
    expect(result.warnings.join(" ")).toMatch(/lacks enough.*Trade Price or Proceeds/);
  });

  it("retains a closing-only row for matching across uploaded file windows", () => {
    const xml = statement(`
      <Trade accountId="U1" assetCategory="STK" symbol="NVDA" dateTime="20260102;100000" buySell="SELL" quantity="-4" tradePrice="133.91" openCloseIndicator="C" transactionID="tx-close" />
    `);
    expect(looksLikeFlexXml(xml)).toBe(true);
    const result = parseIbkrFlexXmlImport(xml, "Asia/Singapore");
    expect(result.format).toBe("ibkr-flex-xml");
    expect(result.executions).toEqual([
      expect.objectContaining({
        symbol: "NVDA",
        side: "sell",
        quantity: 4,
        executedAt: "2026-01-02T02:00:00.000Z",
        importMetadata: expect.objectContaining({
          id: "ibkr-trade:U1:tx-close",
          group: "ibkr-account:U1",
        }),
      }),
    ]);
  });

  it("uses stable broker IDs across overlapping files and separates Flex accounts", () => {
    const trade =
      '<Trade assetCategory="STK" symbol="NVDA" dateTime="20260102;100000" buySell="BUY" quantity="1" tradePrice="100" transactionID="same-tx" />';
    const first = parseIbkrFlexXmlImport(
      `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1">${trade}</FlexStatement></FlexStatements></FlexQueryResponse>`,
    );
    const second = parseIbkrFlexXmlImport(
      `<FlexQueryResponse><FlexStatements>
        <FlexStatement accountId="U2"><Trade assetCategory="STK" symbol="OTHER" dateTime="20260101;100000" buySell="BUY" quantity="1" tradePrice="1" transactionID="other" /></FlexStatement>
        <FlexStatement accountId="U1">${trade}</FlexStatement>
      </FlexStatements></FlexQueryResponse>`,
    );
    expect(first.executions[0]!.importMetadata?.id).toBe(second.executions[1]!.importMetadata?.id);
    expect(second.executions.map((row) => row.importMetadata?.group)).toEqual([
      "ibkr-account:U2",
      "ibkr-account:U1",
    ]);
  });

  it("keeps same-second partial fills with different transaction ids during live sync", () => {
    const result = parseIbkrFlexSync(
      statement(`
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260211C06935000" dateTime="20260211;122146" buySell="SELL" quantity="-1" tradePrice="0.97" transactionID="a" openCloseIndicator="O" />
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260211C06935000" dateTime="20260211;122146" buySell="SELL" quantity="-1" tradePrice="0.97" transactionID="b" openCloseIndicator="O" />
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260211C06935000" dateTime="20260211;122146" buySell="SELL" quantity="-1" tradePrice="0.97" transactionID="c" openCloseIndicator="O" />
        <Trade accountId="U1" assetCategory="OPT" symbol="SPXW  260211C06935000" dateTime="20260211;162000" buySell="BUY" quantity="3" tradePrice="0" transactionID="exp" openCloseIndicator="C" notes="Ep" transactionType="BookTrade" multiplier="100" cost="291" fifoPnlRealized="291" />
      `),
      new Date("2026-02-05T00:00:00Z"),
    );
    expect(result.executions.map((row) => [row.side, row.quantity, row.price])).toEqual([
      ["sell", 1, 0.97],
      ["sell", 1, 0.97],
      ["sell", 1, 0.97],
      ["buy", 3, 0],
    ]);
    expect(result.warnings.join(" ")).not.toMatch(/limited to the position known to the journal/);
  });

  it("keeps economically identical partial fills when broker transaction IDs differ", () => {
    const result = parseIbkrFlexXmlImport(
      statement(`
        <Trade assetCategory="STK" symbol="NVDA" dateTime="20260102;100000" buySell="BUY" quantity="1" tradePrice="100" transactionID="partial-1" />
        <Trade assetCategory="STK" symbol="NVDA" dateTime="20260102;100000" buySell="BUY" quantity="1" tradePrice="100" transactionID="partial-2" />
      `),
    );
    expect(result.executions).toHaveLength(2);
    expect(result.executions.map((row) => row.importMetadata?.id)).toEqual([
      "ibkr-trade:U1:partial-1",
      "ibkr-trade:U1:partial-2",
    ]);
  });

  it("keeps identical live-sync partial fills when broker transaction IDs differ", () => {
    const result = parseIbkrFlexSync(
      statement(`
        <Trade assetCategory="STK" symbol="NVDA" dateTime="20260102;100000" buySell="BUY" quantity="1" tradePrice="100" transactionID="partial-1" />
        <Trade assetCategory="STK" symbol="NVDA" dateTime="20260102;100000" buySell="BUY" quantity="1" tradePrice="100" transactionID="partial-2" />
      `),
    );
    expect(result.executions).toHaveLength(2);
    expect(result.executions.map((row) => row.importMetadata?.id)).toEqual([
      "ibkr-trade:U1:partial-1",
      "ibkr-trade:U1:partial-2",
    ]);
  });
});
