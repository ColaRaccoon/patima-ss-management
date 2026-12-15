import type { DatabaseShape } from "@patima/shared";
import { formatDate } from "./helpers";

export interface SnapshotScope {
  tables: ReadonlyArray<keyof DatabaseShape>;
  storeId?: string;
  dateFrom?: string;
  dateTo?: string;
  dateTables?: ReadonlyArray<keyof DatabaseShape>;
  owner?: { table: "canonical_sales_units" | "ad_excel_uploads" | "sales_unit_cost_settings" | "sales_unit_cost_snapshots"; id: string };
  uploadId?: string;
  targetIds?: string[];
  auditTarget?: string;
  batchId?: string;
  operationId?: string;
  mappingGroups?: boolean;
  syncRecovery?: boolean;
  dates?: string[];
  costCounts?: boolean;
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


const guard = ["stores", "operations"] as const;
const units = [...guard, "canonicalSalesUnits"] as const;
const ads = [...units, "campaignMappings", "adCampaignSignatures", "adCampaignDailyCosts"] as const;
const mapping = [...ads, "orderSourceSignatures", "orderItems"] as const;
const costs = [...units, "salesUnitCostSettings", "salesUnitCostSnapshots", "salesUnitCostSnapshotEntries"] as const;
const queue = ["stores", "operations", "orderSyncBatches", "orderSyncBatchItems", "orderSyncStates"] as const;

export function productMappingScope(storeId: string, auditTarget = ""): SnapshotScope {
  return { tables: [...mapping, "salesUnitCostSettings", "salesUnitCostSnapshots", "salesUnitCostSnapshotEntries", "auditLogs"],
    activeOperationsOnly: true, storeId, mappingGroups: true, auditTarget };
}

export function workerSnapshotScope(op: import("@patima/shared").OperationRecord): SnapshotScope {
  const storeId = op.storeId;
  if (!storeId) throw new Error("MISSING_OPERATION_STORE");
  const common = { storeId, operationId: op.id, activeOperationsOnly: true };
  switch (op.operationType) {
    case "ORDER_SYNC": return { ...common, tables: [...queue, "commerceCredentials", "canonicalSalesUnits", "products", "orderSourceSignatures", "orderItems"],
      batchId: String(op.requestJson?.batchId ?? ""), syncRecovery: true };
    case "AD_UPLOAD_CONFIRM": return { ...common, tables: [...ads, "adExcelUploads", "adUploadPreviewRows"], uploadId: String(op.requestJson?.uploadId ?? "") };
    case "RECALCULATE_ORDER_MAPPING": return { ...common, mappingGroups: true, tables: [...units, "orderSourceSignatures", "orderItems"] };
    case "RECALCULATE_AD_MAPPING": return { ...common, tables: ads };
    default: throw new Error("UNKNOWN_OPERATION_SCOPE");
  }
}

export function requestSnapshotScope(request: {
  method: string; path: string; query?: Record<string, unknown>; params?: Record<string, unknown>;
  body?: Record<string, unknown>;
}): SnapshotScope {
  const q = request.query ?? {};
  const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
  const storeId = text(q.storeId) ?? text(request.params?.storeId) ?? text(request.body?.storeId);
  const path = request.path.replace(/^\/api\/v1\/?/, "").replace(/\/$/, "");
  const scope = { storeId };
  if (path === "health") return { tables: [] };
  if (path === "daily-fake-purchases" && request.method === "PUT") {
    // The commit locks and reads the current amount itself. Only ensureWritable
    // needs a snapshot before the transaction, regardless of store history.
    return { tables: ["stores", "operations"], activeOperationsOnly: true };
  }
  const p = request.params ?? {};
  const body = request.body ?? {};
  const id = (value: unknown) => text(value) ?? "";
  const ids = (value: unknown) => Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
  const write = (tables: SnapshotScope["tables"]): SnapshotScope => ({ tables, activeOperationsOnly: true });
  if (/^stores\/[^/]+\/commerce-credentials(?:\/test)?$/.test(path)) return write([...guard, "commerceCredentials"]);
  if (request.method !== "GET") {
    if (path.startsWith("order-sync-batches/") || /^stores\/(?:order-sync-all|[^/]+\/order-sync)$/.test(path) || /^operations\/[^/]+\/retry$/.test(path)) {
      return { ...write([...queue, "commerceCredentials"]), batchId: id(p.id), operationId: id(p.operationId) };
    }
    if (path === "stores" || /^stores\/[^/]+(?:\/(?:activate|deactivate|set-primary))?$/.test(path) || /^stores\/[^/]+\/order-mapping\/recalculate$/.test(path)) return write(guard);
    if (path === "profits/daily-summaries/recalculate") return { tables: ["stores"] };
    if (path === "ad-uploads/batch" || path === "ad-uploads/preview") return { ...write([...units, "commerceCredentials", "campaignMappings", "adCampaignSignatures"]), storeId: text(body.storeId)?.trim() };
    if (path.startsWith("ad-uploads/")) {
      const uploadId = id(p.uploadId);
      return { ...write(request.method === "DELETE" ? [...ads, "adExcelUploads", "adUploadPreviewRows"] : [...guard, "adExcelUploads"]),
        uploadId, owner: { table: "ad_excel_uploads", id: uploadId } };
    }
    if (path.startsWith("order-source-signatures/")) return { ...write([...units, "orderSourceSignatures"]), targetIds: p.signatureId ? [id(p.signatureId)] : ids(body.signatureIds) };
    if (/^ad-campaign-(costs|signatures)\//.test(path)) return { ...write(ads), targetIds: p.adCostId ? [id(p.adCostId)] : ids(body.adCostIds ?? body.signatureIds) };
    if (path === "campaign-mappings" || path.startsWith("campaign-mappings/")) return write([...units, "campaignMappings"]);
    if (path.startsWith("sales-unit-cost-")) {
      if (p.costSettingId) return { ...write(costs), costCounts: true, owner: { table: "sales_unit_cost_settings", id: id(p.costSettingId) } };
      if (p.snapshotId) return { ...write(costs), owner: { table: "sales_unit_cost_snapshots", id: id(p.snapshotId) } };
      if (!text(body.storeId)) throw new Error("STORE_ID_REQUIRED");
      return { ...write(costs), storeId: text(body.storeId) };
    }
    if (path.startsWith("mapping-seed/")) return { ...write(mapping), mappingGroups: true, storeId: id(p.storeId) };
    if (path === "canonical-sales-units" || path.startsWith("canonical-sales-units/")) {
      if (p.salesUnitId) return { ...write(mapping), mappingGroups: true, owner: { table: "canonical_sales_units", id: id(p.salesUnitId) } };
      if (!text(body.storeId)) throw new Error("STORE_ID_REQUIRED");
      return { ...write(path.includes("/group/") ? ads : mapping), mappingGroups: !path.includes("/group/"), storeId: id(body.storeId) };
    }
    if (path === "product-registrations" || path.startsWith("product-registrations/")) {
      if (!text(body.storeId)) throw new Error("STORE_ID_REQUIRED");
      if (path.endsWith("/advertising")) return { ...write(units), storeId: id(body.storeId) };
      if (path.endsWith("/edit")) return { ...write([...costs, "orderItems"]), storeId: id(body.storeId),
        costUsageOnly: true, costUsageUnitId: id(p.salesUnitId) };
      return productMappingScope(id(body.storeId), id(body.requestId));
    }
    throw new Error("UNDECLARED_WRITE_SCOPE");
  }
  if (path === "stores") return { tables: ["stores"] };
  if (/^operations(?:\/[^/]+)?$/.test(path) || path === "profits/latest-date") return { tables: [] };
  if (path === "canonical-sales-units") return { ...scope, tables: ["canonicalSalesUnits"] };
  if (path === "campaign-mappings") return { ...scope, tables: ["campaignMappings"] };
  if (path === "ad-uploads" || path === "ad-campaign-costs") return { tables: [] };
  if (/^ad-uploads\/[^/]+\/preview-rows$/.test(path)) return { tables: ["adExcelUploads", "adUploadPreviewRows"], uploadId: id(p.uploadId) };
  if (path === "ad-campaign-signatures") return { ...scope, tables: q.q ? ["adCampaignSignatures"] : [] };
  if (path === "order-items") return { ...scope, tables: ["stores", "canonicalSalesUnits", "orderSourceSignatures"] };
  if (path === "order-source-signatures" || path === "product-registrations/order-context") {
    return { ...scope, tables: ["stores", "canonicalSalesUnits", "orderSourceSignatures", "products"] };
  }
  if (path === "sales-unit-cost-settings") return { ...scope, tables: ["salesUnitCostSettings"], costCounts: true };
  if (path.startsWith("sales-unit-cost-snapshots")) {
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
  if (path === "daily-fake-purchases" && (!storeId || !text(q.date))) throw new Error("STORE_AND_DATE_REQUIRED");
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
  throw new Error("UNDECLARED_READ_SCOPE");
}
