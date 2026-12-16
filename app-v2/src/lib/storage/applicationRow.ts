// The row ⇄ MerchantApplication projection, kept out of postgresAdapter.ts for
// one reason: that file is `server-only`, and the token-authenticated lead
// routes need `rowToApp` for rows they read by link token rather than by scope
// (so they can't go through the adapter's scoped getters). Same rationale as
// lib/leadQuote.ts — pure mapping, no DB handle, unit-testable.
//
// Both directions live together on purpose: a new column has to be added to
// each, and splitting the pair across files is how one of them gets forgotten.
import { merchantApplications } from "@/lib/db/schema";
import type { MerchantApplication, DealStage, PricingModel, QuoteStatus } from "@/types/merchant";

export type ApplicationRow = typeof merchantApplications.$inferSelect;

export function rowToApp(row: ApplicationRow): MerchantApplication {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    customerUserId: row.customerUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    stage: row.stage as DealStage,
    hubspotDealId: row.hubspotDealId,
    dealLink: row.dealLink,
    tenantLink: row.tenantLink,
    adyenIds: row.adyenIds,
    adyenOnboardingUrl: row.adyenOnboardingUrl,
    aioTenant: row.aioTenant,
    checkIds: row.checkIds,
    foodbuyIds: row.foodbuyIds,
    hubspotIds: row.hubspotIds,
    hubspotInvoice: row.hubspotInvoice,
    handoffSurvey: row.handoffSurvey ?? null,
    obCall: row.obCall ?? null,
    quoteStatus: (row.quoteStatus as QuoteStatus | null) ?? null,
    quoteApproval: row.quoteApproval ?? null,
    pendingDealChoice: row.pendingDealChoice ?? null,
    quoteType: row.quoteType,
    quoteConfig: row.quoteConfig,
    quoteLines: row.quoteLines,
    orderPoints: row.orderPoints,
    quoteAcceptedAt: row.quoteAcceptedAt ? row.quoteAcceptedAt.toISOString() : null,
    lastEditedAt: row.lastEditedAt ? row.lastEditedAt.toISOString() : null,
    detailsConfirmedAt: row.detailsConfirmedAt ? row.detailsConfirmedAt.toISOString() : null,
    quoteNote: row.quoteNote,
    quoteRates: row.quoteRates,
    targetMargin: row.targetMargin != null ? Number(row.targetMargin) : null,
    pricingModel: row.pricingModel as PricingModel | null,
    customerLinkToken: row.customerLinkToken,
    customerLinkPurpose: row.customerLinkPurpose as "lead_upload" | "kyc_handoff" | null,
    customerLinkSentAt: row.customerLinkSentAt ? row.customerLinkSentAt.toISOString() : null,
    customerLinkExpiresAt: row.customerLinkExpiresAt ? row.customerLinkExpiresAt.toISOString() : null,
    analysis: row.analysis,
    proposal: row.proposal,
    business: row.business,
    ownerContact: row.ownerContact,
    billingContact: row.billingContact,
    processing: row.processing,
    agreement: row.agreement,
  };
}

export function appToRow(app: MerchantApplication) {
  return {
    id: app.id,
    ownerUserId: app.ownerUserId,
    customerUserId: app.customerUserId,
    stage: app.stage,
    hubspotDealId: app.hubspotDealId,
    dealLink: app.dealLink,
    tenantLink: app.tenantLink,
    adyenIds: app.adyenIds,
    adyenOnboardingUrl: app.adyenOnboardingUrl,
    aioTenant: app.aioTenant,
    checkIds: app.checkIds,
    foodbuyIds: app.foodbuyIds,
    hubspotIds: app.hubspotIds,
    // hubspotInvoice deliberately absent: only oneTimeInvoice.ts writes it.
    // handoffSurvey likewise: only actions/handoffSurvey.ts writes it, so a
    // quote save from a stale copy of the row can't erase a survey.
    // obCall likewise: only actions/obCall.ts writes it.
    quoteStatus: app.quoteStatus ?? null,
    quoteApproval: app.quoteApproval ?? null,
    pendingDealChoice: app.pendingDealChoice ?? null,
    quoteType: app.quoteType,
    quoteConfig: app.quoteConfig,
    quoteLines: app.quoteLines,
    orderPoints: app.orderPoints,
    quoteAcceptedAt: app.quoteAcceptedAt ? new Date(app.quoteAcceptedAt) : null,
    lastEditedAt: app.lastEditedAt ? new Date(app.lastEditedAt) : null,
    detailsConfirmedAt: app.detailsConfirmedAt ? new Date(app.detailsConfirmedAt) : null,
    quoteNote: app.quoteNote ?? null,
    quoteRates: app.quoteRates,
    targetMargin: app.targetMargin != null ? String(app.targetMargin) : null,
    pricingModel: app.pricingModel,
    customerLinkToken: app.customerLinkToken,
    customerLinkPurpose: app.customerLinkPurpose,
    customerLinkSentAt: app.customerLinkSentAt ? new Date(app.customerLinkSentAt) : null,
    customerLinkExpiresAt: app.customerLinkExpiresAt ? new Date(app.customerLinkExpiresAt) : null,
    analysis: app.analysis,
    proposal: app.proposal,
    business: app.business,
    ownerContact: app.ownerContact,
    billingContact: app.billingContact ?? null,
    processing: app.processing,
    agreement: app.agreement,
    updatedAt: new Date(),
  };
}
