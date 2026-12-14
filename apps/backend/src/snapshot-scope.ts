import type { DatabaseShape } from "@patima/shared";
import { formatDate } from "./helpers";

export interface SnapshotScope {
  tables?: ReadonlyArray<keyof DatabaseShape>;
  storeId?: string;
  dateFrom?: string;
  dateTo?: string;
  dateTables?: ReadonlyArray<keyof DatabaseShape>;
  costUsageOnly?: boolean;
  costUsageUnitId?: string;
  activeOperationsOnly?: boolean;
}

export const PROFIT_TABLES: ReadonlyArray<keyof DatabaseShape> = [
  "stores", "canonicalSalesUnits", "orderSourceSignatures", "orderItems",
  "adCampaignSignatures", "adExcelUploads", "adCampaignDailyCosts",
  "salesUnitCostSettings", "salesUnitCostSnapshots", "salesUnitCostSnapshotEntries",
  "dailyFakePurchases", "dailySalesUnitProfits", "dailyStoreSummaries",
];

/** Explicit read dependencies. Mutation scopes deliberately keep complete store history. */
export function requestSnapshotScope(request: {
  method: string; path: string; query?: Record<string, unknown>; params?: Record<string, unknown>;
  body?: Record<string, unknown>;
}): SnapshotScope {
  const q = request.query ?? {};
  const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
  const storeId = text(q.storeId) ?? text(request.params?.storeId) ?? text(request.body?.storeId);
  const path = request.path.replace(/^\/api\/v1\/?/, "").replace(/\/$/, "");
  const scope: SnapshotScope = { storeId };
  if (path === "health") return { tables: [] };
  const queueTables: ReadonlyArray<keyof DatabaseShape> = ["stores", "commerceCredentials", "operations", "orderSyncBatches", "orderSyncBatchItems", "orderSyncStates"];
  if (request.method !== "GET" && (path.startsWith("order-sync-batches") || /^stores\/(?:order-sync-all|[^/]+\/order-sync)$/.test(path) || /^operations\/[^/]+\/retry$/.test(path))) {
    return { tables: queueTables };
  }
  if (/^stores\/[^/]+\/commerce-credentials(?:\/test)?$/.test(path)) return { tables: ["stores", "commerceCredentials", "operations"], activeOperationsOnly: true };
  if (request.method !== "GET") {
    // Upload admission already reads/locks its affected dates in the SQL commit.
    if (path === "ad-uploads/batch" || path === "ad-uploads/preview") {
      return { tables: ["stores", "commerceCredentials", "canonicalSalesUnits", "campaignMappings", "adCampaignSignatures", "operations"], activeOperationsOnly: true };
    }
    return scope;
  }
  if (path === "stores") return { tables: ["stores"] };
  if (/^operations(?:\/[^/]+)?$/.test(path) || path === "profits/latest-date") return { tables: [] };
  if (path === "canonical-sales-units") return { ...scope, tables: ["canonicalSalesUnits"] };
  if (path === "campaign-mappings") return { ...scope, tables: ["campaignMappings"] };
  if (path === "ad-uploads") return { ...scope, tables: ["adExcelUploads"] };
  if (/^ad-uploads\/[^/]+\/preview-rows$/.test(path)) return { tables: ["adExcelUploads", "adUploadPreviewRows"] };
  if (path === "ad-campaign-costs" || path === "ad-campaign-signatures") return {
    ...scope, tables: ["stores", "canonicalSalesUnits", "adCampaignSignatures", "adExcelUploads", "adCampaignDailyCosts", "campaignMappings"],
  };
  if (path === "order-items") return { ...scope, tables: ["stores", "canonicalSalesUnits", "orderSourceSignatures"] };
  if (path === "order-source-signatures" || path === "product-registrations/order-context") {
    return { ...scope, tables: ["stores", "canonicalSalesUnits", "orderSourceSignatures", "products"] };
  }
  if (path === "sales-unit-cost-settings" || path.startsWith("sales-unit-cost-snapshots")) {
    return { ...scope, tables: ["stores", "canonicalSalesUnits", "salesUnitCostSettings", "salesUnitCostSnapshots", "salesUnitCostSnapshotEntries"] };
  }
  if (path === "product-registrations/cost-coverage") return {
    ...scope, tables: ["stores", "canonicalSalesUnits", "salesUnitCostSettings", "salesUnitCostSnapshots", "salesUnitCostSnapshotEntries"],
  };
  if (/^product-registrations\/[^/]+\/edit$/.test(path)) return {
    ...scope, tables: ["stores", "canonicalSalesUnits", "salesUnitCostSettings", "salesUnitCostSnapshots", "salesUnitCostSnapshotEntries", "orderItems"], costUsageOnly: true,
    costUsageUnitId: text(request.params?.salesUnitId),
  };
  if (/^product-registrations\/[^/]+\/status$/.test(path)) {
    const date = text(q.date) ?? formatDate(new Date());
    return { ...scope, tables: [...PROFIT_TABLES, "campaignMappings"], dateFrom: date, dateTo: date,
      dateTables: ["orderItems", "dailySalesUnitProfits", "dailyStoreSummaries", "dailyFakePurchases"] };
  }
  if (path === "daily-fake-purchases") return { ...scope, tables: ["stores", "dailyFakePurchases"], dateFrom: text(q.date), dateTo: text(q.date) };
  if (path.startsWith("order-sync-batches")) return { tables: [] };
  if (path === "dashboard/summary" || path.startsWith("profits/")) {
    const dateFrom = text(q.dateFrom) ?? text(q.date);
    const dateTo = text(q.dateTo) ?? text(q.date);
    // Missing dates must never accidentally become an unbounded historical load.
    if (!storeId || !dateFrom || !dateTo || !/^\d{4}-\d{2}-\d{2}$/.test(dateFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
      throw new Error("PROFIT_QUERY_REQUIRES_STORE_AND_DATE_RANGE");
    }
    return { ...scope, tables: PROFIT_TABLES, dateFrom, dateTo };
  }
  return scope;
}
