import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { ImportedExecution } from "@luxalgo/journal-importers";

const originalDir = process.env.JOURNAL_DATA_DIR;
const scratch = mkdtempSync(join(tmpdir(), "journal-storage-test-"));
process.env.JOURNAL_DATA_DIR = scratch;
const { db, accounts, attachments, executions, folders, notes, settings, tradeRuleChecks, trades } =
  await import("../src/db");
const { insertExecutions, normalizeStoredOptionExecutions } =
  await import("../src/server/executions");
const { ensureTradeMaterialization, rebuildAccount } = await import("../src/server/rebuild");
const { POST } = await import("../src/app/api/executions/route");
const { GET: getTrade } = await import("../src/app/api/trades/[key]/route");
const rows: ImportedExecution[] = [
  {
    symbol: "TEST",
    side: "buy",
    quantity: 10,
    price: 100,
    fee: 0,
    executedAt: "2026-09-01T10:00:00Z",
  },
  {
    symbol: "TEST",
    side: "sell",
    quantity: 10,
    price: 102,
    fee: 0,
    executedAt: "2026-09-01T11:00:00Z",
  },
];

beforeEach(() => {
  vi.stubEnv("JOURNAL_PASSWORD", "");
  db.delete(trades).run();
  db.delete(executions).run();
  db.delete(accounts).run();
  db.delete(attachments).run();
  db.delete(tradeRuleChecks).run();
  db.delete(notes).run();
  db.insert(accounts)
    .values({ id: "test", name: "Test", kind: "manual", createdAt: "2026-01-01" })
    .run();
});
afterAll(() => {
  vi.unstubAllEnvs();
  db.$client.close();
  if (originalDir === undefined) delete process.env.JOURNAL_DATA_DIR;
  else process.env.JOURNAL_DATA_DIR = originalDir;
  rmSync(scratch, { recursive: true, force: true });
});

describe("execution storage preserves a coherent journal", () => {
  it("rejects missing accounts and invalid fills before inserting data", () => {
    expect(() => insertExecutions("missing", rows, "manual")).toThrow("Account not found");
    for (const invalid of [
      { quantity: Infinity },
      { quantity: 0 },
      { fee: NaN },
      { executedAt: "invalid" },
      { side: "hold" },
      { symbol: " " },
    ]) {
      expect(() =>
        insertExecutions(
          "test",
          [rows[0]!, { ...rows[1]!, ...invalid } as ImportedExecution],
          "manual",
        ),
      ).toThrow();
    }
    expect(db.select().from(executions).all()).toHaveLength(0);
  });

  it("rolls back the fills if calculating their trades fails", () => {
    db.$client.exec(
      "CREATE TRIGGER fail_trade BEFORE INSERT ON trades BEGIN SELECT RAISE(FAIL, 'test storage failure'); END",
    );
    try {
      expect(() => insertExecutions("test", rows, "manual")).toThrow();
      expect(db.select().from(executions).all()).toHaveLength(0);
      expect(db.select().from(trades).all()).toHaveLength(0);
    } finally {
      db.$client.exec("DROP TRIGGER fail_trade");
    }
  });

  it("deduplicates repeated imports while keeping the calculated total", () => {
    expect(insertExecutions("test", rows, "manual")).toMatchObject({ inserted: 2, duplicates: 0 });
    expect(insertExecutions("test", rows, "manual")).toMatchObject({ inserted: 0, duplicates: 2 });
    expect(db.select().from(executions).all()).toHaveLength(2);
    expect(db.select().from(trades).all()[0]?.netPnl).toBe(20);
  });

  it("merges legacy OCC and canonical option fills from repeated broker syncs", () => {
    const common = {
      side: "buy" as const,
      quantity: 1,
      price: 0.62,
      fee: 1.55,
      executedAt: "2026-04-17T14:30:00Z",
    };
    insertExecutions(
      "test",
      [
        { ...common, symbol: "SPXW  260417C06865000" },
        { ...common, symbol: "SPXW 17APR26 6865 C", assetClass: "option" },
      ],
      "sync",
    );
    expect(db.select().from(executions).all()).toHaveLength(2);
    expect(db.select().from(trades).all()).toHaveLength(2);
    const legacyTrade = db
      .select()
      .from(trades)
      .all()
      .find((trade) => trade.symbol.includes("260417C"))!;
    db.update(trades)
      .set({ notes: "Keep the pre-migration review", tagsJson: '["spread"]' })
      .where(eq(trades.key, legacyTrade.key))
      .run();

    expect(normalizeStoredOptionExecutions("test")).toEqual({
      normalized: 0,
      duplicatesRemoved: 1,
    });
    expect(db.select().from(executions).all()).toEqual([
      expect.objectContaining({
        symbol: "SPXW 17APR26 6865 C",
        assetClass: "option",
      }),
    ]);
    expect(db.select().from(trades).all()).toEqual([
      expect.objectContaining({
        symbol: "SPXW 17APR26 6865 C",
        assetClass: "option",
        notes: "Keep the pre-migration review",
        tagsJson: '["spread"]',
      }),
    ]);
    expect(normalizeStoredOptionExecutions("test")).toEqual({
      normalized: 0,
      duplicatesRemoved: 0,
    });
  });

  it("drops a pre-id option twin once the canonical broker fill is stored", () => {
    const common = {
      side: "buy" as const,
      quantity: 1,
      price: 0.62,
      fee: 1.55,
      executedAt: "2026-04-17T14:30:00Z",
    };
    const metadata = {
      id: "ibkr-trade:U1:transaction-1",
      group: "ibkr-account:U1",
      order: 0,
      broker: {
        provider: "ibkr-flex" as const,
        kind: "trade" as const,
        transactionId: "transaction-1",
      },
    };
    insertExecutions("test", [{ ...common, symbol: "SPXW  260417C06865000" }], "sync");
    insertExecutions(
      "test",
      [
        {
          ...common,
          symbol: "SPXW 17APR26 6865 C",
          assetClass: "option",
          importMetadata: metadata,
        },
      ],
      "sync",
    );
    expect(db.select().from(executions).all()).toHaveLength(2);

    expect(normalizeStoredOptionExecutions("test")).toEqual({
      normalized: 0,
      duplicatesRemoved: 1,
    });
    const saved = db.select().from(executions).all();
    expect(saved).toEqual([
      expect.objectContaining({
        symbol: "SPXW 17APR26 6865 C",
        assetClass: "option",
      }),
    ]);
    expect(JSON.parse(saved[0]!.importMetadataJson!)).toMatchObject({
      id: "ibkr-trade:U1:transaction-1",
    });
  });

  it("keeps same-price option partials that have different broker ids", () => {
    const row = (id: string) => ({
      symbol: "SPXW 17APR26 6865 C",
      assetClass: "option" as const,
      side: "sell" as const,
      quantity: 1,
      price: 0.62,
      fee: 1.55,
      executedAt: "2026-04-17T14:30:00Z",
      importMetadata: {
        id: `ibkr-trade:U1:${id}`,
        group: "ibkr-account:U1",
        order: 0,
        broker: { provider: "ibkr-flex" as const, kind: "trade" as const, transactionId: id },
      },
    });
    expect(insertExecutions("test", [row("a"), row("b")], "sync")).toMatchObject({
      inserted: 2,
      duplicates: 0,
    });
    expect(normalizeStoredOptionExecutions("test")).toEqual({
      normalized: 0,
      duplicatesRemoved: 0,
    });
    expect(db.select().from(executions).all()).toHaveLength(2);
  });

  it("materializes an imported IBKR vertical as one trade", () => {
    const row = (
      id: string,
      symbol: string,
      side: "buy" | "sell",
      price: number,
      executedAt: string,
      order: number,
      openCloseIndicator: "O" | "C",
      strategyGroupId: string,
    ): ImportedExecution => ({
      symbol,
      side,
      quantity: 1,
      price,
      fee: 0.5,
      executedAt,
      assetClass: "option",
      importMetadata: {
        id,
        group: "ibkr-account:U1",
        order,
        broker: {
          provider: "ibkr-flex",
          kind: "trade",
          openCloseIndicator,
          strategyGroupId,
        },
      },
    });
    insertExecutions(
      "test",
      [
        row(
          "long-open",
          "GOOGL 25SEP26 337.5 P",
          "buy",
          3.35,
          "2026-09-11T11:24:44Z",
          0,
          "O",
          "open-combo",
        ),
        row(
          "short-open",
          "GOOGL 25SEP26 340 P",
          "sell",
          4.35,
          "2026-09-11T11:24:44Z",
          1,
          "O",
          "open-combo",
        ),
        row(
          "long-close",
          "GOOGL 25SEP26 337.5 P",
          "sell",
          1.6,
          "2026-09-21T09:56:57Z",
          2,
          "C",
          "close-combo",
        ),
        row(
          "short-close",
          "GOOGL 25SEP26 340 P",
          "buy",
          2.27,
          "2026-09-21T09:56:57Z",
          3,
          "C",
          "close-combo",
        ),
      ],
      "import",
    );

    const saved = db.select().from(trades).all();
    expect(saved).toEqual([
      expect.objectContaining({
        symbol: "GOOGL 25SEP26 337.5/340 P VERTICAL",
        direction: "long",
        status: "win",
        executionCount: 4,
        fees: 2,
      }),
    ]);
    expect(saved[0]!.grossPnl).toBeCloseTo(33, 9);
    expect(saved[0]!.netPnl).toBeCloseTo(31, 9);
  });

  it("preserves leg annotations when a rebuild first groups an existing vertical", () => {
    const imported = (
      id: string,
      symbol: string,
      side: "buy" | "sell",
      price: number,
      executedAt: string,
      order: number,
      openCloseIndicator: "O" | "C",
    ): ImportedExecution => ({
      symbol,
      side,
      quantity: 1,
      price,
      fee: 0,
      executedAt,
      assetClass: "option",
      importMetadata: {
        id,
        group: "ibkr-account:U1",
        order,
        broker: { provider: "ibkr-flex", kind: "trade", openCloseIndicator },
      },
    });
    insertExecutions(
      "test",
      [
        imported("long-open", "GOOGL 25SEP26 337.5 P", "buy", 3.35, "2026-09-11T11:24:44Z", 0, "O"),
        imported("short-open", "GOOGL 25SEP26 340 P", "sell", 4.35, "2026-09-11T11:34:44Z", 1, "O"),
        imported(
          "long-close",
          "GOOGL 25SEP26 337.5 P",
          "sell",
          1.6,
          "2026-09-21T09:56:57Z",
          2,
          "C",
        ),
        imported("short-close", "GOOGL 25SEP26 340 P", "buy", 2.27, "2026-09-21T09:56:57Z", 3, "C"),
      ],
      "import",
    );
    const legs = db.select().from(trades).all();
    expect(legs).toHaveLength(2);
    db.update(trades)
      .set({ notes: "Vertical review", tagsJson: '["spread"]' })
      .where(eq(trades.key, legs[0]!.key))
      .run();

    for (const execution of db.select().from(executions).all()) {
      if (!execution.executedAt.startsWith("2026-09-11")) continue;
      const metadata = JSON.parse(execution.importMetadataJson!) as {
        broker: { strategyGroupId?: string };
      };
      metadata.broker.strategyGroupId = "open-combo";
      db.update(executions)
        .set({ importMetadataJson: JSON.stringify(metadata) })
        .where(eq(executions.id, execution.id))
        .run();
    }
    db.delete(settings).where(eq(settings.key, "ibkr_vertical_materialization_version")).run();
    ensureTradeMaterialization();

    expect(db.select().from(trades).all()).toEqual([
      expect.objectContaining({
        symbol: "GOOGL 25SEP26 337.5/340 P VERTICAL",
        notes: "Vertical review",
        tagsJson: '["spread"]',
      }),
    ]);
  });

  it("keeps everything attached to a spread when its legs close apart", () => {
    const leg = (
      id: string,
      strike: string,
      side: "buy" | "sell",
      price: number,
      executedAt: string,
      openCloseIndicator: "O" | "C",
    ): ImportedExecution => ({
      symbol: `GOOGL 25SEP26 ${strike} P`,
      side,
      quantity: 1,
      price,
      fee: 0,
      executedAt,
      assetClass: "option",
      importMetadata: {
        id,
        group: "ibkr-account:U1",
        order: id.charCodeAt(0) - 97,
        broker: {
          provider: "ibkr-flex",
          kind: "trade",
          openCloseIndicator,
          ...(openCloseIndicator === "O" ? { strategyGroupId: "combo" } : {}),
        },
      },
    });
    const opened = "2026-09-11T11:24:44Z";
    insertExecutions(
      "test",
      [leg("a", "337.5", "buy", 3.35, opened, "O"), leg("b", "340", "sell", 4.35, opened, "O")],
      "import",
    );
    const spread = db.select().from(trades).get()!;
    expect(spread.symbol).toContain("VERTICAL");
    db.update(trades)
      .set({ notes: "Why I sold it", tagsJson: '["spread"]', rating: 4, stopLoss: 2 })
      .where(eq(trades.key, spread.key))
      .run();
    const at = "2026-09-11T12:00:00Z";
    db.insert(attachments)
      .values({
        id: "picture",
        ownerType: "trade",
        ownerId: spread.key,
        name: "chart.png",
        mime: "image/png",
        size: 1,
        data: Buffer.from("x"),
        createdAt: at,
      })
      .run();
    db.insert(tradeRuleChecks)
      .values({ id: "check", tradeKey: spread.key, playbookId: "p", rule: "r", followed: true })
      .run();
    db.insert(folders).values({ id: "f", name: "F", kind: "user", createdAt: at }).run();
    db.insert(notes)
      .values({ id: "note", folderId: "f", tradeKey: spread.key, createdAt: at, updatedAt: at })
      .run();

    insertExecutions("test", [leg("c", "340", "buy", 1, "2026-09-15T14:00:00Z", "C")], "import");

    const legs = db.select().from(trades).all();
    expect(legs).toHaveLength(2);
    for (const row of legs) {
      expect(row.symbol).not.toContain("VERTICAL");
      expect(row).toMatchObject({ tagsJson: '["spread"]', rating: 4, stopLoss: null });
      // The stop was a net price of the spread, so it is kept as text.
      expect(row.notes).toBe(`Why I sold it\n\n${spread.symbol}: stop 2, target none`);
    }
    const keys = legs.map((row) => row.key).sort();
    expect(db.select().from(attachments).get()!.ownerId).toBe(keys[0]);
    expect(db.select().from(notes).get()!.tradeKey).toBe(keys[0]);
    const checks = db.select().from(tradeRuleChecks).all();
    expect(checks.map((check) => check.tradeKey).sort()).toEqual(keys);

    // Both closed on one day: joined again, and nothing is doubled.
    insertExecutions(
      "test",
      [leg("d", "337.5", "sell", 0.5, "2026-09-15T15:00:00Z", "C")],
      "import",
    );
    const joined = db.select().from(trades).all();
    expect(joined).toHaveLength(1);
    expect(db.select().from(tradeRuleChecks).all()).toHaveLength(1);
    expect(db.select().from(attachments).get()!.ownerId).toBe(joined[0]!.key);
    expect(joined[0]!.notes).toBe(legs[0]!.notes);
  });

  it("moves what belongs to a trade when a correction changes its key", () => {
    insertExecutions("test", rows, "manual");
    const before = db.select().from(trades).get()!;
    db.update(trades).set({ stopLoss: 95 }).run();
    db.insert(tradeRuleChecks)
      .values({ id: "check", tradeKey: before.key, playbookId: "p", rule: "r", followed: false })
      .run();
    db.update(executions)
      .set({ executedAt: "2026-09-01T09:30:00Z" })
      .where(eq(executions.executedAt, db.select().from(executions).all()[0]!.executedAt))
      .run();
    rebuildAccount("test");
    const after = db.select().from(trades).get()!;
    expect(after.key).not.toBe(before.key);
    expect(after.stopLoss).toBe(95);
    expect(db.select().from(tradeRuleChecks).get()!.tradeKey).toBe(after.key);
  });

  it("saves Markdown notes with manual trades and preserves them through a rebuild and retry", async () => {
    const notes = "## Setup\n\nWaited for **confirmation**.\n- Followed the plan.";
    const response = await POST(
      new Request("http://localhost/api/executions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "test", executions: rows, notes }),
      }),
    );
    expect(response.status).toBe(200);
    const trade = db.select().from(trades).get()!;
    const detail = await getTrade(new Request("http://localhost/api/trades/fixture"), {
      params: Promise.resolve({ key: trade.key }),
    });
    expect((await detail.json()).trade.notes).toBe(notes);
    rebuildAccount("test");
    expect(insertExecutions("test", rows, "manual", notes)).toMatchObject({
      inserted: 0,
      duplicates: 2,
    });
    expect(db.select().from(trades).get()?.notes).toBe(notes);
  });

  it("appends exit notes to the correct position without changing unrelated trade notes", () => {
    insertExecutions("test", [rows[0]!], "manual", "Entry plan");
    insertExecutions(
      "test",
      rows.map((row) => ({ ...row, symbol: "OTHER" })),
      "manual",
      "Unrelated note",
    );
    insertExecutions("test", [rows[1]!], "manual", "Exit review");
    const saved = db.select().from(trades).all();
    expect(saved.find((row) => row.symbol === "TEST")).toMatchObject({
      notes: "Entry plan\n\nExit review",
      netPnl: 20,
    });
    expect(saved.find((row) => row.symbol === "OTHER")?.notes).toBe("Unrelated note");
  });

  it("keeps existing notes when a manual exit has no notes", () => {
    insertExecutions("test", [rows[0]!], "manual", "Keep this plan");
    insertExecutions("test", [rows[1]!], "manual", "   ");
    expect(db.select().from(trades).get()?.notes).toBe("Keep this plan");
  });

  it("saves notes for an already-recorded trade without duplicating fills or repeated notes", () => {
    insertExecutions("test", rows, "manual", "Entry plan");
    expect(insertExecutions("test", rows, "manual", "Later review")).toMatchObject({
      inserted: 0,
      duplicates: 2,
    });
    insertExecutions("test", rows, "manual", "Later review");
    expect(db.select().from(executions).all()).toHaveLength(2);
    expect(db.select().from(trades).get()?.notes).toBe("Entry plan\n\nLater review");
  });

  it("attaches a batch note to each trade formed by its new executions", () => {
    insertExecutions(
      "test",
      [
        ...rows,
        ...rows.map((row) => ({ ...row, executedAt: row.executedAt.replace("09-01", "09-02") })),
      ],
      "manual",
      "Session review",
    );
    const saved = db.select().from(trades).all();
    expect(saved).toHaveLength(2);
    expect(saved.every((row) => row.notes === "Session review")).toBe(true);
  });

  it("rejects invalid notes before inserting executions", async () => {
    for (const notes of [null, 42, {}, ["note"], "a".repeat(100001)]) {
      const response = await POST(
        new Request("http://localhost/api/executions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountId: "test", executions: rows, notes }),
        }),
      );
      expect(response.status).toBe(400);
    }
    expect(db.select().from(executions).all()).toHaveLength(0);
    expect(db.select().from(trades).all()).toHaveLength(0);
  });

  it("rolls back new executions if appending notes exceeds the existing notes limit", () => {
    const existing = "a".repeat(100000);
    insertExecutions("test", [rows[0]!], "manual", existing);
    expect(() => insertExecutions("test", [rows[1]!], "manual", "Exit review")).toThrow(
      "Combined trade notes",
    );
    expect(db.select().from(executions).all()).toHaveLength(1);
    expect(db.select().from(trades).get()).toMatchObject({ notes: existing, status: "open" });
  });

  it("closes a manual trade whose profit targets fill at the same price in the same minute", () => {
    const at = (minute: string) => `2026-09-01T10:${minute}:00.000Z`;
    const trade: ImportedExecution[] = [
      { symbol: "TEST", side: "buy", quantity: 3, price: 100, fee: 0, executedAt: at("00") },
      { symbol: "TEST", side: "sell", quantity: 1, price: 102, fee: 0, executedAt: at("05") },
      { symbol: "TEST", side: "sell", quantity: 1, price: 102, fee: 0, executedAt: at("05") },
      { symbol: "TEST", side: "sell", quantity: 1, price: 103, fee: 0, executedAt: at("15") },
    ];
    expect(insertExecutions("test", trade, "manual")).toMatchObject({ inserted: 4, duplicates: 0 });
    expect(db.select().from(trades).all()).toEqual([
      expect.objectContaining({ status: "win", openQuantity: 0, netPnl: 7 }),
    ]);
    // Saving the same form again records nothing new.
    expect(insertExecutions("test", trade, "manual")).toMatchObject({ inserted: 0, duplicates: 4 });
    expect(db.select().from(executions).all()).toHaveLength(4);
  });
});
