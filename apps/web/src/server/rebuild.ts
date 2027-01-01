import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { buildRoundTrips, type Execution, type ProfitCalcMethod } from "@luxalgo/journal-core";
import {
  db,
  executions,
  trades,
  accounts,
  settings,
  attachments,
  notes,
  tradeRuleChecks,
} from "@/db";
import { getMultipliers, getJournalDefaults } from "./settings";
import { defaultRisk } from "@/lib/journal-defaults";

const TRADE_MATERIALIZATION_KEY = "ibkr_vertical_materialization_version";
const TRADE_MATERIALIZATION_VERSION = "3";

/**
 * Rebuild the materialized round trips for an account from its executions.
 * Computed columns are overwritten; annotation columns are untouched because
 * rows are upserted by their rebuild-stable key. Trades whose key no longer
 * exists are removed. When their fills live on under another key (two legs were
 * joined, a spread was split, a fill's time was corrected), the annotations and
 * the attachments, rule checks and linked notes move to the trades holding them.
 */
export const rebuildAccount = (accountId: string): void => {
  const account = db.select().from(accounts).where(eq(accounts.id, accountId)).get();
  if (!account) return;

  const rows = db.select().from(executions).where(eq(executions.accountId, accountId)).all();
  const executionInputs: Execution[] = rows.map((row) => ({
    id: row.id,
    accountId: row.accountId,
    symbol: row.symbol,
    side: row.side,
    quantity: row.quantity,
    price: row.price,
    fee: row.fee,
    executedAt: row.executedAt,
    assetClass: (row.assetClass ?? undefined) as Execution["assetClass"],
    source: row.source,
    importMetadata: row.importMetadataJson ? JSON.parse(row.importMetadataJson) : undefined,
  }));

  const trips = buildRoundTrips(executionInputs, {
    method: account.profitCalcMethod as ProfitCalcMethod,
    multipliers: getMultipliers(),
  });
  const existing = db.select().from(trades).where(eq(trades.accountId, accountId)).all();
  const existingKeys = new Set(existing.map((row) => row.key));
  const obsolete = new Set(existingKeys);
  const parseIds = (json: string): string[] => {
    try {
      const parsed = JSON.parse(json) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === "string")
        : [];
    } catch {
      return [];
    }
  };
  const existingWithIds = existing.map((row) => ({
    row,
    executionIds: new Set(parseIds(row.executionIdsJson)),
  }));
  const nextKeys = new Set(trips.map((trip) => trip.key));
  /** Old key -> the trades that took over its fills; more than one when it was split. */
  const successors = new Map<string, string[]>();
  for (const { row, executionIds: priorIds } of existingWithIds) {
    if (nextKeys.has(row.key) || priorIds.size === 0) continue;
    const sharing = trips.filter((trip) => trip.executionIds.some((id) => priorIds.has(id)));
    const whole = sharing.filter((trip) => {
      const ids = new Set(trip.executionIds);
      return [...priorIds].every((id) => ids.has(id));
    });
    const next = (whole.length > 0 ? whole : sharing).map((trip) => trip.key).sort();
    if (next.length > 0) successors.set(row.key, next);
  }
  const mergedAnnotations = (key: string) => {
    const sources = existing
      .filter((row) => successors.get(row.key)?.includes(key))
      .sort((left, right) => left.key.localeCompare(right.key));
    if (sources.length === 0) return {};
    const split = (row: (typeof sources)[number]) => successors.get(row.key)!.length > 1;
    // A spread's stop and target are net prices, which mean nothing for one leg.
    const unsplit = sources.filter((row) => !split(row));
    const netPrices = (row: (typeof sources)[number]) =>
      split(row) && (row.stopLoss !== null || row.profitTarget !== null)
        ? `${row.symbol}: stop ${row.stopLoss ?? "none"}, target ${row.profitTarget ?? "none"}`
        : null;
    const mergeArray = (values: Array<string | null>): string | null => {
      const merged = [
        ...new Set(
          values.flatMap((value) => {
            if (!value) return [];
            try {
              const parsed = JSON.parse(value) as unknown;
              return Array.isArray(parsed)
                ? parsed.filter((item): item is string => typeof item === "string")
                : [];
            } catch {
              return [];
            }
          }),
        ),
      ];
      return merged.length > 0 ? JSON.stringify(merged) : null;
    };
    const text = [
      ...new Set(sources.flatMap((row) => [row.notes, netPrices(row)]).filter(Boolean)),
    ].join("\n\n");
    return {
      notes: text || null,
      tagsJson: mergeArray(sources.map((row) => row.tagsJson)),
      mistakesJson: mergeArray(sources.map((row) => row.mistakesJson)),
      playbookId: sources.find((row) => row.playbookId)?.playbookId ?? null,
      rating: sources.find((row) => row.rating !== null)?.rating ?? null,
      stopLoss: unsplit.find((row) => row.stopLoss !== null)?.stopLoss ?? null,
      profitTarget: unsplit.find((row) => row.profitTarget !== null)?.profitTarget ?? null,
      reviewedAt: sources.find((row) => row.reviewedAt !== null)?.reviewedAt ?? null,
    };
  };
  const defaults = getJournalDefaults();
  const values = trips.map((trip) => {
    obsolete.delete(trip.key);
    const migrated = existingKeys.has(trip.key) ? {} : mergedAnnotations(trip.key);
    return {
      key: trip.key,
      accountId: trip.accountId,
      symbol: trip.symbol,
      assetClass: trip.assetClass ?? null,
      direction: trip.direction,
      status: trip.status,
      openedAt: trip.openedAt,
      closedAt: trip.closedAt ?? null,
      quantity: trip.quantity,
      openQuantity: trip.openQuantity,
      avgEntry: trip.avgEntry,
      avgExit: trip.avgExit ?? null,
      grossPnl: trip.grossPnl,
      fees: trip.fees,
      netPnl: trip.netPnl,
      executionCount: trip.executionCount,
      executionIdsJson: JSON.stringify(trip.executionIds),
      exitsJson: JSON.stringify(trip.exits),
      durationMs: trip.durationMs ?? null,
      ...defaultRisk(trip.avgEntry, trip.direction, accountId, trip.symbol, defaults),
      ...migrated,
    };
  });

  db.transaction((tx) => {
    // Keep batches below SQLite's bind-parameter limit. User annotations are
    // intentionally absent from the conflict update and therefore survive.
    for (let i = 0; i < values.length; i += 25) {
      tx.insert(trades)
        .values(values.slice(i, i + 25))
        .onConflictDoUpdate({
          target: trades.key,
          set: {
            accountId: sql`excluded.account_id`,
            symbol: sql`excluded.symbol`,
            assetClass: sql`excluded.asset_class`,
            direction: sql`excluded.direction`,
            status: sql`excluded.status`,
            openedAt: sql`excluded.opened_at`,
            closedAt: sql`excluded.closed_at`,
            quantity: sql`excluded.quantity`,
            openQuantity: sql`excluded.open_quantity`,
            avgEntry: sql`excluded.avg_entry`,
            avgExit: sql`excluded.avg_exit`,
            grossPnl: sql`excluded.gross_pnl`,
            fees: sql`excluded.fees`,
            netPnl: sql`excluded.net_pnl`,
            executionCount: sql`excluded.execution_count`,
            executionIdsJson: sql`excluded.execution_ids_json`,
            exitsJson: sql`excluded.exits_json`,
            durationMs: sql`excluded.duration_ms`,
          },
        })
        .run();
    }
    for (const [key, next] of successors) {
      const [first, ...others] = next as [string, ...string[]];
      tx.update(attachments)
        .set({ ownerId: first })
        .where(and(eq(attachments.ownerType, "trade"), eq(attachments.ownerId, key)))
        .run();
      tx.update(notes).set({ tradeKey: first }).where(eq(notes.tradeKey, key)).run();
      const checks = tx
        .select()
        .from(tradeRuleChecks)
        .where(eq(tradeRuleChecks.tradeKey, key))
        .all();
      if (checks.length === 0) continue;
      tx.delete(tradeRuleChecks).where(eq(tradeRuleChecks.tradeKey, key)).run();
      for (const target of [first, ...others]) {
        const present = new Set(
          tx
            .select()
            .from(tradeRuleChecks)
            .where(eq(tradeRuleChecks.tradeKey, target))
            .all()
            .map((check) => `${check.playbookId}\u0000${check.rule}`),
        );
        for (const check of checks)
          if (!present.has(`${check.playbookId}\u0000${check.rule}`))
            tx.insert(tradeRuleChecks)
              .values({
                ...check,
                id: target === first ? check.id : randomUUID(),
                tradeKey: target,
              })
              .run();
      }
    }
    const vanished = [...obsolete];
    // Keep each statement below SQLite's bind-parameter limit, even for long histories.
    for (let i = 0; i < vanished.length; i += 500) {
      tx.delete(trades)
        .where(
          and(eq(trades.accountId, accountId), inArray(trades.key, vanished.slice(i, i + 500))),
        )
        .run();
    }
  });
};

/**
 * Rebuild existing journals once when round-trip materialization rules change.
 * This is intentionally lazy: the first trade-backed request performs the
 * synchronous migration, then the persisted version makes later requests free.
 */
export const ensureTradeMaterialization = (): void => {
  const current = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, TRADE_MATERIALIZATION_KEY))
    .get()?.value;
  if (current === TRADE_MATERIALIZATION_VERSION) return;

  const affectedAccounts = new Set(
    db
      .select({ accountId: executions.accountId })
      .from(executions)
      .all()
      .map((row) => row.accountId),
  );
  for (const accountId of affectedAccounts) {
    rebuildAccount(accountId);
  }
  db.insert(settings)
    .values({ key: TRADE_MATERIALIZATION_KEY, value: TRADE_MATERIALIZATION_VERSION })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: TRADE_MATERIALIZATION_VERSION },
    })
    .run();
};
