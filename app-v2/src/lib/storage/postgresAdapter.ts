import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { merchantApplications, appSettings } from "@/lib/db/schema";
import type { IStorage, StorageScope, CustomerApplicationPatch, ObCallWriter } from "./storageInterface";
import { rowToApp, appToRow } from "./applicationRow";
import type { MerchantApplication, AppSettings, HandoffSurvey, ObCall } from "@/types/merchant";
import { DEFAULT_PROCESSOR } from "@/lib/defaults";

/**
 * Wraps a write so a driver failure doesn't reach the caller verbatim.
 *
 * Drizzle's DrizzleQueryError puts the whole statement AND every bound
 * parameter in `message`, and callers render `err.message` straight into the
 * UI. For merchant_applications those parameters are the merchant's legal
 * name, address, phone and email, so a foreign-key violation printed all of it
 * on a rep's screen. The driver's own message — the part that actually says
 * what went wrong — lives on `cause` and carries none of that, so keep it and
 * drop the rest. The full error still goes to the server log.
 */
async function dbWrite<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    console.error(`[storage] ${what} failed`, err);
    const cause = (err as { cause?: { message?: string } })?.cause?.message;
    throw new Error(`Couldn't ${what}.${cause ? ` ${cause}` : ""}`);
  }
}

export class PostgresAdapter implements IStorage {
  async listApplications(scope: StorageScope): Promise<MerchantApplication[]> {
    const rows = scope.role === "admin"
      ? await db.select().from(merchantApplications)
      : await db.select().from(merchantApplications).where(eq(merchantApplications.ownerUserId, scope.userId));
    return rows.map(rowToApp);
  }

  async getApplication(scope: StorageScope, id: string): Promise<MerchantApplication | null> {
    const [row] = await db.select().from(merchantApplications).where(eq(merchantApplications.id, id)).limit(1);
    if (!row) return null;
    if (scope.role !== "admin" && row.ownerUserId !== scope.userId) return null;
    return rowToApp(row);
  }

  async saveApplication(scope: StorageScope, app: MerchantApplication): Promise<void> {
    if (scope.role !== "admin") {
      if (app.ownerUserId !== scope.userId) return;
      // The stored owner decides, not the one the browser sent: a rep whose
      // account was reassigned must not be able to write it (or take it back).
      const [existing] = await db.select({ ownerUserId: merchantApplications.ownerUserId })
        .from(merchantApplications).where(eq(merchantApplications.id, app.id)).limit(1);
      if (existing && existing.ownerUserId !== scope.userId) return;
    }
    const values = appToRow(app);
    await dbWrite("save this application", () =>
      db
        .insert(merchantApplications)
        .values(values)
        .onConflictDoUpdate({ target: merchantApplications.id, set: values })
    );
  }

  /**
   * Writes ONLY the handoff survey column, so it can't clobber (or be
   * clobbered by) a quote save. Same ownership rule as the getters: a rep
   * writes only their own row. Returns false when no row was written.
   */
  async saveHandoffSurvey(scope: StorageScope, id: string, survey: HandoffSurvey): Promise<boolean> {
    const where = scope.role === "admin"
      ? eq(merchantApplications.id, id)
      : and(eq(merchantApplications.id, id), eq(merchantApplications.ownerUserId, scope.userId));
    const rows = await dbWrite("save the handoff survey", () =>
      db
        .update(merchantApplications)
        .set({ handoffSurvey: survey, updatedAt: new Date() })
        .where(where)
        .returning({ id: merchantApplications.id })
    );
    return rows.length > 0;
  }

  /**
   * Writes ONLY the ob_call column (see saveHandoffSurvey for why). A rep
   * writes only their own row; a customer only a row linked to them.
   */
  async saveObCall(writer: ObCallWriter, id: string, obCall: ObCall): Promise<boolean> {
    const where = writer.kind === "customer"
      ? and(eq(merchantApplications.id, id), eq(merchantApplications.customerUserId, writer.userId))
      : writer.scope.role === "admin"
        ? eq(merchantApplications.id, id)
        : and(eq(merchantApplications.id, id), eq(merchantApplications.ownerUserId, writer.scope.userId));
    const rows = await dbWrite("save the onboarding call", () =>
      db
        .update(merchantApplications)
        .set({ obCall, updatedAt: new Date() })
        .where(where)
        .returning({ id: merchantApplications.id })
    );
    return rows.length > 0;
  }

  async deleteApplication(scope: StorageScope, id: string): Promise<void> {
    const [row] = await db.select().from(merchantApplications).where(eq(merchantApplications.id, id)).limit(1);
    if (!row) return;
    if (scope.role !== "admin" && row.ownerUserId !== scope.userId) return;
    await dbWrite("delete this application", () =>
      db.delete(merchantApplications).where(eq(merchantApplications.id, id))
    );
  }

  async getSettings(): Promise<AppSettings> {
    const [row] = await db.select().from(appSettings).limit(1);
    if (!row) return { processors: [DEFAULT_PROCESSOR] };
    return { processors: row.processors, adyenConfig: row.adyenConfig ?? undefined };
  }

  async saveSettings(_scope: StorageScope, s: AppSettings): Promise<void> {
    // AppSettings (processors/adyenConfig) stays rep-editable — the admin-only
    // padding/margin policy lives in a separate table (margin_policy).
    const [existing] = await db.select({ id: appSettings.id }).from(appSettings).limit(1);
    const values = {
      processors: s.processors,
      adyenConfig: s.adyenConfig ?? null,
      updatedAt: new Date(),
    };
    await dbWrite("save these settings", () =>
      existing
        ? db.update(appSettings).set(values).where(eq(appSettings.id, existing.id))
        : db.insert(appSettings).values(values)
    );
  }

  async listApplicationsForCustomer(customerUserId: string): Promise<MerchantApplication[]> {
    const rows = await db
      .select()
      .from(merchantApplications)
      .where(eq(merchantApplications.customerUserId, customerUserId));
    return rows.map(rowToApp);
  }

  async getApplicationForCustomer(customerUserId: string, id: string): Promise<MerchantApplication | null> {
    const [row] = await db
      .select()
      .from(merchantApplications)
      .where(and(eq(merchantApplications.id, id), eq(merchantApplications.customerUserId, customerUserId)))
      .limit(1);
    return row ? rowToApp(row) : null;
  }

  async updateApplicationAsCustomer(
    customerUserId: string,
    id: string,
    patch: CustomerApplicationPatch
  ): Promise<MerchantApplication> {
    const [updated] = await dbWrite("save your details", () =>
      db
        .update(merchantApplications)
        .set({ ...patch, updatedAt: new Date() })
        .where(and(eq(merchantApplications.id, id), eq(merchantApplications.customerUserId, customerUserId)))
        .returning()
    );
    if (!updated) throw new Error("Application not found or not owned by this customer");
    return rowToApp(updated);
  }
}

export const postgresStorage = new PostgresAdapter();
