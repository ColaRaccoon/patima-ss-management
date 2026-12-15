import { ParsedUploadScopeInterceptor } from "./database-scope.interceptor";
import {
  Body,
  HttpCode,
  BadRequestException,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor, FilesInterceptor } from "@nestjs/platform-express";
import type { Response } from "express";
import type { MappingStatusFilter } from "@patima/shared";
import { AdsService } from "./ads.service";
import { CampaignMappingService } from "./campaign-mapping.service";
import { CostService } from "./cost.service";
import { CredentialService } from "./credential.service";
import { DatabaseService } from "./database.service";
import { FakePurchaseService } from "./fake-purchase.service";
import { MappingSeedService } from "./mapping-seed.service";
import { OrderMappingService } from "./order-mapping.service";
import {
  OrderSyncBatchService,
  OrderSyncRequest,
} from "./order-sync-batch.service";
import { OrderSyncService } from "./order-sync.service";
import { OperationService } from "./operation.service";
import { ProfitService } from "./profit.service";
import { ProfitSummaryService } from "./profit-summary.service";
import { SalesUnitService } from "./sales-unit.service";
import { StoreService } from "./store.service";
import { ensureStoreExists, formatApiSuccess } from "./helpers";

const formatCompactExportDate = (date: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) {
    return date.replace(/\D/g, "").slice(-6) || date;
  }

  return `${match[1].slice(2)}${match[2]}${match[3]}`;
};

const sanitizeExportFilenamePart = (
  value: string | null | undefined,
  fallback: string,
) => {
  const sanitized = (value ?? fallback)
    .trim()
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/[\r\n\t]/g, " ")
    .replace(/\s+/g, " ");

  return sanitized || fallback;
};

const buildExportContentDisposition = (filename: string) => {
  const fallback = filename
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");

  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
};

const normalizeFakePurchaseAmount = (
  value: number | string | null | undefined,
): number => {
  if (value == null || value === "") {
    return 0;
  }

  const amount = Number(value);
  if (!Number.isFinite(amount)) {
    throw new BadRequestException({
      success: false,
      message: "가구매 금액은 0 이상의 정수여야 합니다.",
      errors: [{ field: "amount", reason: "INVALID_AMOUNT" }],
    });
  }

  return Math.floor(amount);
};

@Controller("api/v1")
export class AppController {
  constructor(
    private readonly storeService: StoreService,
    private readonly credentialService: CredentialService,
    private readonly orderSyncService: OrderSyncService,
    private readonly salesUnitService: SalesUnitService,
    private readonly orderMappingService: OrderMappingService,
    private readonly adsService: AdsService,
    private readonly campaignMappingService: CampaignMappingService,
    private readonly costService: CostService,
    private readonly fakePurchaseService: FakePurchaseService,
    private readonly profitService: ProfitService,
    private readonly profitSummaryService: ProfitSummaryService,
    private readonly operationService: OperationService,
    private readonly mappingSeedService: MappingSeedService,
    private readonly databaseService: DatabaseService,
    private readonly orderSyncBatchService: OrderSyncBatchService = new OrderSyncBatchService(
      databaseService,
    ),
  ) {}

  @Get("health")
  async health() {
    await this.databaseService.assertStatusReadable();
    return formatApiSuccess({
      ok: true,
      persistence: this.databaseService.getPersistenceStatus(),
    });
  }

  @Get("stores")
  getStores() {
    return this.storeService.list();
  }

  @Post("stores")
  createStore(
    @Body()
    body: {
      name: string;
      sellerAccountId: string;
      channelNo: string;
      platformType?: "NAVER_SMARTSTORE";
    },
  ) {
    return this.storeService.create(body);
  }

  @Patch("stores/:storeId")
  updateStore(
    @Param("storeId") storeId: string,
    @Body()
    body: {
      name: string;
      sellerAccountId: string;
      channelNo: string;
      memo?: string | null;
      deliveryUnitCost?: number;
    },
  ) {
    return this.storeService.update(storeId, body);
  }

  @Post("stores/:storeId/set-primary")
  setPrimary(@Param("storeId") storeId: string) {
    return this.storeService.setPrimary(storeId);
  }

  @Post("stores/:storeId/deactivate")
  deactivateStore(@Param("storeId") storeId: string) {
    return this.storeService.deactivate(storeId);
  }

  @Post("stores/:storeId/activate")
  activateStore(@Param("storeId") storeId: string) {
    return this.storeService.activate(storeId);
  }

  @Post("stores/:storeId/commerce-credentials")
  upsertCredentials(
    @Param("storeId") storeId: string,
    @Body()
    body: { clientId: string; clientSecret: string; accessType?: "SELLER" },
  ) {
    return this.credentialService.upsert(storeId, body);
  }

  @Get("stores/:storeId/commerce-credentials")
  getCredentials(@Param("storeId") storeId: string) {
    return this.credentialService.get(storeId);
  }

  @Post("stores/:storeId/commerce-credentials/test")
  testCredentials(@Param("storeId") storeId: string) {
    return this.credentialService.test(storeId);
  }

  @Post("stores/order-sync-all")
  @HttpCode(202)
  orderSyncAll(@Body() body: OrderSyncRequest) {
    return this.orderSyncService.enqueueSyncAll(
      body.dateFrom,
      body.dateTo,
      body,
    );
  }

  @Post("stores/:storeId/order-sync")
  @HttpCode(202)
  orderSync(@Param("storeId") storeId: string, @Body() body: OrderSyncRequest) {
    return this.orderSyncService.enqueueSync(
      storeId,
      body.dateFrom,
      body.dateTo,
      body,
    );
  }

  @Get("order-sync-batches")
  async listOrderSyncBatches(
    @Query("active") active?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    await this.databaseService.assertStatusReadable();
    if (this.databaseService.usesScopedPostgres()) {
      const selectedPage = Number.isFinite(Number(page)) ? Math.max(1, Math.floor(Number(page))) : 1;
      const selectedSize = Number.isFinite(Number(pageSize)) ? Math.min(50, Math.max(1, Math.floor(Number(pageSize)))) : 20;
      return this.databaseService.withOrderSyncBatchPage({ active: active === "true", page: selectedPage, pageSize: selectedSize }, (ids, total) =>
        formatApiSuccess({ items: ids.map((id) => this.orderSyncBatchService.get(id)), total, page: selectedPage, pageSize: selectedSize }));
    }
    return formatApiSuccess(
      this.orderSyncBatchService.list(
        active === "true",
        Number(page ?? 1),
        Number(pageSize ?? 20),
      ),
    );
  }

  @Get("order-sync-batches/:id")
  async getOrderSyncBatch(@Param("id") id: string) {
    await this.databaseService.assertStatusReadable();
    if (this.databaseService.usesScopedPostgres()) {
      return this.databaseService.withOrderSyncBatchPage({ id, page: 1, pageSize: 1 }, () => formatApiSuccess(this.orderSyncBatchService.get(id)));
    }
    return formatApiSuccess(this.orderSyncBatchService.get(id));
  }

  @Post("order-sync-batches/:id/retry-failed")
  @HttpCode(202)
  async retryOrderSyncBatch(
    @Param("id") id: string,
    @Body() body: { idempotencyKey: string },
  ) {
    if (!body.idempotencyKey)
      throw new BadRequestException("IDEMPOTENCY_KEY_REQUIRED");
    return formatApiSuccess(
      await this.orderSyncBatchService.enqueue(
        { idempotencyKey: body.idempotencyKey },
        undefined,
        id,
      ),
    );
  }

  @Post("order-sync-batches/:id/acknowledge-coverage-gap")
  async acknowledgeOrderSyncCoverage(
    @Param("id") id: string,
    @Body() body: { acknowledge?: boolean },
  ) {
    if (body.acknowledge !== true)
      throw new BadRequestException("COVERAGE_ACKNOWLEDGEMENT_REQUIRED");
    return formatApiSuccess(
      await this.orderSyncBatchService.acknowledgeCoverageGap(id),
    );
  }

  @Post("order-sync-batches/:id/retry-summary")
  async retryOrderSyncSummary(@Param("id") id: string) {
    const service = this.orderSyncBatchService;
    const batch = service.get(id);
    for (const item of batch.items) {
      if (item.result?.summaryStatus !== "WARNING" || !item.operationId)
        continue;
      const dates = Array.isArray(item.result.affectedDates)
        ? item.result.affectedDates.filter(
            (date): date is string => typeof date === "string",
          )
        : [];
      const result =
        await this.profitSummaryService.refreshStoreDateListBestEffort({
          storeId: item.storeId,
          dates,
          reason: "ORDER_SYNC",
        });
      if (result)
        await this.databaseService.commitOrderSync((draft) => {
          const operation = draft.operations.find(
            (candidate) => candidate.id === item.operationId,
          );
          if (operation?.resultJson)
            Object.assign(operation.resultJson, {
              summaryStatus: "SUCCEEDED",
              summaryWarning: null,
              summaryRecalculation: result,
              summaryUpdatedAt: new Date().toISOString(),
            });
        });
    }
    return formatApiSuccess(service.get(id));
  }

  @Get("order-items")
  getOrderItems(
    @Query("storeId") storeId: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
    @Query("productName") productName?: string,
    @Query("optionInfo") optionInfo?: string,
    @Query("mappingStatus")
    mappingStatus?: "ALL" | "MAPPED" | "UNMAPPED" | "CONFLICT",
    @Query("orderStatus") orderStatus?: string,
    @Query("saleStatus") saleStatus?: string,
    @Query("paymentDateStatus")
    paymentDateStatus?: "ALL" | "PRESENT" | "MISSING",
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.orderSyncService.listOrderItems({
      storeId,
      dateFrom,
      dateTo,
      productName,
      optionInfo,
      mappingStatus,
      orderStatus,
      saleStatus,
      paymentDateStatus,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Get("order-source-signatures")
  async getOrderSourceSignatures(
    @Query("storeId") storeId: string,
    @Query("mappingStatus")
    mappingStatus?: MappingStatusFilter,
    @Query("q") q?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.orderSyncService.listOrderSourceSignatures({
      storeId,
      mappingStatus,
      q,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Post("order-source-signatures/:signatureId/mapping")
  saveOrderMapping(
    @Param("signatureId") signatureId: string,
    @Body()
    body:
      | { canonicalSalesUnitId: string }
      | {
          displayName: string;
          matchAliases?: string[] | null;
          memo?: string | null;
        },
  ) {
    if ("canonicalSalesUnitId" in body) {
      return this.orderMappingService.saveMapping(signatureId, body);
    }
    return this.orderMappingService.createAndMap(signatureId, body);
  }

  @Post("order-source-signatures/batch-mapping")
  saveOrderMappings(
    @Body()
    body:
      | { signatureIds: string[]; canonicalSalesUnitId: string; requireUnmapped?: boolean }
      | {
          signatureIds: string[];
          displayName: string;
          matchAliases?: string[] | null;
          linkedProductIds?: string[] | null;
          linkedOptionCodes?: string[] | null;
          memo?: string | null;
        },
  ) {
    if ("canonicalSalesUnitId" in body) {
      return this.orderMappingService.saveMappings(body.signatureIds, body);
    }
    return this.orderMappingService.createAndMapMany(body.signatureIds, body);
  }

  @Post("stores/:storeId/order-mapping/recalculate")
  recalculateOrderMappings(@Param("storeId") storeId: string) {
    return this.orderMappingService.enqueueRecalculate(storeId);
  }

  @Post("mapping-seed/:storeId")
  async generateInitialMappingSeed(@Param("storeId") storeId: string) {
    const result =
      await this.mappingSeedService.generateInitialMappings(storeId);
    return formatApiSuccess(result);
  }

  @Get("canonical-sales-units")
  getSalesUnits(
    @Query("storeId") storeId: string,
    @Query("q") q?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.salesUnitService.list(
      storeId,
      q,
      page ? Number(page) : undefined,
      pageSize ? Number(pageSize) : undefined,
    );
  }

  @Post("canonical-sales-units")
  createSalesUnit(
    @Body()
    body: {
      storeId: string;
      displayName: string;
      matchAliases?: string[] | null;
      linkedProductIds?: string[] | null;
      linkedOptionCodes?: string[] | null;
      memo?: string | null;
    },
  ) {
    return this.salesUnitService.create(body);
  }

  @Patch("canonical-sales-units/:salesUnitId")
  updateSalesUnit(
    @Param("salesUnitId") salesUnitId: string,
    @Body()
    body: {
      displayName: string;
      matchAliases?: string[] | null;
      linkedProductIds?: string[] | null;
      linkedOptionCodes?: string[] | null;
      memo?: string | null;
    },
  ) {
    return this.salesUnitService.update(salesUnitId, body);
  }

  @Post("canonical-sales-units/:salesUnitId/deactivate")
  deactivateSalesUnit(@Param("salesUnitId") salesUnitId: string) {
    return this.salesUnitService.deactivate(salesUnitId);
  }

  @Post("canonical-sales-units/:salesUnitId/activate")
  activateSalesUnit(@Param("salesUnitId") salesUnitId: string) {
    return this.salesUnitService.activate(salesUnitId);
  }

  @Post("canonical-sales-units/group/create")
  createSalesUnitGroup(
    @Body()
    body: {
      storeId: string;
      displayName: string;
      childSalesUnitIds: string[];
    },
  ) {
    return this.salesUnitService.createSalesUnitGroup(
      body.storeId,
      body.displayName,
      body.childSalesUnitIds,
    );
  }

  @Post("canonical-sales-units/group/:groupId/attach-child")
  attachChildToGroup(
    @Param("groupId") groupId: string,
    @Body() body: { storeId: string; childId: string },
  ) {
    return this.salesUnitService.attachChildToGroup(
      body.storeId,
      groupId,
      body.childId,
    );
  }

  @Post("canonical-sales-units/group/:childId/detach-child")
  detachChildFromGroup(
    @Param("childId") childId: string,
    @Body() body: { storeId: string },
  ) {
    return this.salesUnitService.detachChildFromGroup(body.storeId, childId);
  }

  @Post("canonical-sales-units/group/:groupId/dissolve")
  dissolveGroup(
    @Param("groupId") groupId: string,
    @Body() body: { storeId: string },
  ) {
    return this.salesUnitService.dissolveGroup(body.storeId, groupId);
  }

  @Post("ad-uploads/batch")
  @UseInterceptors(FilesInterceptor("files", 100, { limits: { fileSize: 10 * 1024 * 1024 } }), ParsedUploadScopeInterceptor)
  uploadAdBatch(
    @UploadedFiles() files: Express.Multer.File[],
    @Body("storeId") storeId?: string,
    @Body("reportDate") reportDate?: string,
  ) {
    if (storeId !== undefined || reportDate !== undefined) {
      if (typeof storeId !== "string" || !storeId.trim() || typeof reportDate !== "string" || !reportDate) {
        throw new BadRequestException("직접 지정할 때는 스토어와 보고일을 모두 입력하세요.");
      }
      return this.adsService.previewUploads(storeId.trim(), reportDate, files);
    }
    return this.adsService.uploadBatch(files);
  }

  @Post("ad-uploads/preview")
  @UseInterceptors(FileInterceptor("file"), ParsedUploadScopeInterceptor)
  previewAdUpload(
    @UploadedFile() file: Express.Multer.File,
    @Body("storeId") storeId: string,
    @Body("reportDate") reportDate: string,
  ) {
    return this.adsService.previewUpload(storeId, reportDate, file);
  }

  @Get("ad-uploads/:uploadId/preview-rows")
  getPreviewRows(
    @Param("uploadId") uploadId: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.adsService.listPreviewRows(
      uploadId,
      page ? Number(page) : undefined,
      pageSize ? Number(pageSize) : undefined,
    );
  }

  @Get("ad-uploads")
  getAdUploads(
    @Query("storeId") storeId: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.adsService.listUploads(
      storeId,
      page ? Number(page) : undefined,
      pageSize ? Number(pageSize) : undefined,
    );
  }

  @Post("ad-uploads/:uploadId/confirm")
  confirmUpload(@Param("uploadId") uploadId: string) {
    return this.adsService.enqueueConfirm(uploadId);
  }

  @Delete("ad-uploads/:uploadId")
  deleteUpload(@Param("uploadId") uploadId: string) {
    return this.adsService.deleteUpload(uploadId);
  }

  @Get("ad-campaign-costs")
  getAdCampaignCosts(
    @Query("storeId") storeId: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
    @Query("mappingStatus")
    mappingStatus?: "ALL" | "MAPPED" | "UNMAPPED" | "CONFLICT",
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.adsService.listAdCosts({
      storeId,
      dateFrom,
      dateTo,
      mappingStatus,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Post("ad-campaign-costs/:adCostId/intentional-unmapped")
  setIntentionalUnmapped(
    @Param("adCostId") adCostId: string,
    @Body() body: { reasonNote: string },
  ) {
    return this.adsService.setIntentionalUnmapped(adCostId, body);
  }

  @Post("ad-campaign-costs/batch-intentional-unmapped")
  setIntentionalUnmappedMany(
    @Body() body: { adCostIds: string[]; reasonNote: string },
  ) {
    return this.adsService.setIntentionalUnmappedMany(body.adCostIds, body);
  }

  @Post("ad-campaign-costs/:adCostId/mapping")
  saveAdCampaignMapping(
    @Param("adCostId") adCostId: string,
    @Body() body: { canonicalSalesUnitId: string },
  ) {
    return this.adsService.saveManualMapping(adCostId, body);
  }

  @Post("ad-campaign-costs/batch-mapping")
  saveAdCampaignMappings(
    @Body() body: { adCostIds: string[]; canonicalSalesUnitId: string; requireUnmapped?: boolean },
  ) {
    return this.adsService.saveManualMappings(body.adCostIds, body);
  }

  @Post("ad-campaign-costs/:adCostId/recalculate-mapping")
  recalculateAdCampaignMapping(@Param("adCostId") adCostId: string) {
    return this.adsService.recalculateMapping(adCostId);
  }

  @Post("ad-campaign-costs/batch-recalculate-mapping")
  recalculateAdCampaignMappings(@Body() body: { adCostIds: string[] }) {
    return this.adsService.recalculateMappings(body.adCostIds);
  }

  @Get("ad-campaign-signatures")
  getAdCampaignSignatures(
    @Query("storeId") storeId: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
    @Query("mappingStatus")
    mappingStatus?: MappingStatusFilter,
    @Query("q") q?: string,
    @Query("excludeZeroCost") excludeZeroCost?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.adsService.listAdCampaignSignatures({
      storeId,
      dateFrom,
      dateTo,
      mappingStatus,
      q,
      excludeZeroCost: excludeZeroCost === "true",
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Post("ad-campaign-signatures/batch-mapping")
  saveAdCampaignSignatureMappings(
    @Body() body: { signatureIds: string[]; canonicalSalesUnitId: string },
  ) {
    return this.adsService.saveManualMappings(body.signatureIds, body);
  }

  @Post("ad-campaign-signatures/batch-intentional-unmapped")
  setAdCampaignSignaturesIntentionalUnmapped(
    @Body() body: { signatureIds: string[]; reasonNote: string },
  ) {
    return this.adsService.setIntentionalUnmappedMany(body.signatureIds, body);
  }

  @Post("ad-campaign-signatures/batch-recalculate-mapping")
  recalculateAdCampaignSignatureMappings(
    @Body() body: { signatureIds: string[] },
  ) {
    return this.adsService.recalculateMappings(body.signatureIds);
  }

  @Get("campaign-mappings")
  getCampaignMappings(
    @Query("storeId") storeId: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.campaignMappingService.list(
      storeId,
      page ? Number(page) : undefined,
      pageSize ? Number(pageSize) : undefined,
    );
  }

  @Post("campaign-mappings")
  createCampaignMapping(
    @Body()
    body: {
      storeId: string;
      canonicalSalesUnitId: string;
      campaignPattern: string;
    },
  ) {
    return this.campaignMappingService.create(body);
  }

  @Post("campaign-mappings/batch")
  createCampaignMappingsBatch(
    @Body() body: {
      storeId: string;
      rules: Array<{ canonicalSalesUnitId: string; campaignPattern: string }>;
    },
  ) {
    return this.campaignMappingService.createBatch(body);
  }

  @Patch("campaign-mappings/:mappingId")
  updateCampaignMapping(
    @Param("mappingId") mappingId: string,
    @Body() body: { canonicalSalesUnitId: string; campaignPattern: string },
  ) {
    return this.campaignMappingService.update(mappingId, body);
  }

  @Post("campaign-mappings/:mappingId/deactivate")
  deactivateCampaignMapping(@Param("mappingId") mappingId: string) {
    return this.campaignMappingService.deactivate(mappingId);
  }

  @Post("campaign-mappings/:mappingId/activate")
  activateCampaignMapping(@Param("mappingId") mappingId: string) {
    return this.campaignMappingService.activate(mappingId);
  }

  @Get("sales-unit-cost-settings")
  getCostSettings(
    @Query("storeId") storeId: string,
    @Query("canonicalSalesUnitId") canonicalSalesUnitId?: string,
  ) {
    return this.costService.list(storeId, canonicalSalesUnitId);
  }

  @Post("sales-unit-cost-settings")
  createCostSetting(
    @Body()
    body: {
      storeId: string;
      canonicalSalesUnitId: string;
      unitCost: number;
      feeRate: number | null;
      otherCost: number;
      effectiveFrom: string;
    },
  ) {
    return this.costService.create(body);
  }

  @Patch("sales-unit-cost-settings/:costSettingId")
  updateCostSetting(
    @Param("costSettingId") costSettingId: string,
    @Body()
    body: {
      unitCost: number;
      feeRate: number | null;
      otherCost: number;
      effectiveFrom: string;
    },
  ) {
    return this.costService.update(costSettingId, body);
  }

  @Post("sales-unit-cost-settings/:costSettingId/close")
  closeCostSetting(
    @Param("costSettingId") costSettingId: string,
    @Body() body: { effectiveTo: string },
  ) {
    return this.costService.close(costSettingId, body);
  }

  @Post("sales-unit-cost-settings/:costSettingId/deactivate")
  deactivateCostSetting(@Param("costSettingId") costSettingId: string) {
    return this.costService.deactivate(costSettingId);
  }

  @Post("sales-unit-cost-snapshots/preview")
  @UseInterceptors(FileInterceptor("file"), ParsedUploadScopeInterceptor)
  previewCostSnapshot(
    @Body() body: { storeId: string; effectiveFrom: string },
    @UploadedFile() file: Express.Multer.File,
  ) {
    return formatApiSuccess(this.costService.previewExcelSnapshot(
      body.storeId,
      body.effectiveFrom,
      file,
    ));
  }

  @Post("sales-unit-cost-snapshots/import")
  @UseInterceptors(FileInterceptor("file"), ParsedUploadScopeInterceptor)
  async importCostSnapshot(
    @Body() body: { storeId: string; effectiveFrom: string; previewToken?: string },
    @UploadedFile() file: Express.Multer.File,
  ) {
    const result = await this.costService.importExcelSnapshot(
      body.storeId,
      body.effectiveFrom,
      file,
      body.previewToken,
    );
    return formatApiSuccess(result);
  }

  @Get("sales-unit-cost-snapshots")
  listCostSnapshots(
    @Query("storeId") storeId: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    const result = this.costService.listSnapshots(
      storeId,
      page ? Number(page) : undefined,
      pageSize ? Number(pageSize) : undefined,
    );
    return formatApiSuccess(result);
  }

  @Get("sales-unit-cost-snapshots/export")
  exportCostSnapshot(
    @Query("storeId") storeId: string,
    @Res() res: Response,
    @Query("effectiveFrom") effectiveFrom?: string,
  ) {
    const buffer = this.costService.exportExcel(storeId, effectiveFrom);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=cost-snapshot-${storeId}-${effectiveFrom ?? "current"}.xlsx`,
    );
    res.setHeader("Content-Length", buffer.length.toString());
    res.end(buffer);
  }

  @Delete("sales-unit-cost-snapshots/:snapshotId")
  async deleteCostSnapshot(@Param("snapshotId") snapshotId: string) {
    const result = await this.costService.deleteSnapshot(snapshotId);
    return formatApiSuccess(result);
  }

  @Get("daily-fake-purchases")
  getDailyFakePurchase(
    @Query("storeId") storeId: string,
    @Query("date") date: string,
  ) {
    return formatApiSuccess(this.fakePurchaseService.get(storeId, date));
  }

  @Put("daily-fake-purchases")
  async upsertDailyFakePurchase(
    @Body()
    body: {
      storeId: string;
      date: string;
      amount?: number | string | null;
    },
  ) {
    return formatApiSuccess(
      await this.fakePurchaseService.upsert({
        storeId: body.storeId,
        date: body.date,
        amount: normalizeFakePurchaseAmount(body.amount),
      }),
    );
  }

  @Get("dashboard/summary")
  getDashboardSummary(
    @Query("storeId") storeId: string,
    @Query("date") date: string,
  ) {
    return this.profitService.getDashboardSummary(storeId, date);
  }

  @Get("profits/latest-date")
  getLatestProfitDate(@Query("storeId") storeId: string) {
    if (this.databaseService.usesScopedPostgres()) {
      return this.databaseService.queryLatestActivityDate(storeId).then(formatApiSuccess);
    }
    return this.profitService.getLatestActivityDate(storeId);
  }

  @Get("profits/daily-sales-units")
  getDailySalesUnits(
    @Query("storeId") storeId: string,
    @Query("dateFrom") dateFrom: string,
    @Query("dateTo") dateTo: string,
    @Query("canonicalSalesUnitId") canonicalSalesUnitId?: string,
    @Query("includeGroupChildren") includeGroupChildren?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.profitService.listDailySalesUnits({
      storeId,
      dateFrom,
      dateTo,
      canonicalSalesUnitId,
      includeGroupChildren: includeGroupChildren === "true",
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Get("profits/daily-sales-units/export")
  exportDailySalesUnits(
    @Query("storeId") storeId: string,
    @Query("dateFrom") dateFrom: string,
    @Query("dateTo") dateTo: string,
    @Res() res: Response,
    @Query("canonicalSalesUnitId") canonicalSalesUnitId?: string,
  ) {
    const buffer = this.profitService.exportDailySalesUnitsExcel({
      storeId,
      dateFrom,
      dateTo,
      canonicalSalesUnitId,
    });
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      buildExportContentDisposition(
        `${formatCompactExportDate(dateTo)}_${sanitizeExportFilenamePart(
          ensureStoreExists(this.databaseService.getSnapshot(), storeId).name,
          storeId,
        )}_성과.xlsx`,
      ),
    );
    res.setHeader("Content-Length", buffer.length.toString());
    res.end(buffer);
  }

  @Post("profits/daily-summaries/recalculate")
  recalculateDailyProfitSummaries(
    @Body()
    body: {
      storeId: string;
      dateFrom: string;
      dateTo: string;
      reason?:
        | "ORDER_SYNC"
        | "AD_UPLOAD"
        | "COST_CHANGE"
        | "MAPPING_CHANGE"
        | "MANUAL";
    },
  ) {
    return this.profitSummaryService.recalculateStoreDates({
      storeId: body.storeId,
      dateFrom: body.dateFrom,
      dateTo: body.dateTo,
      reason: body.reason ?? "MANUAL",
    });
  }

  @Get("profits/daily-sales-units/:salesUnitId")
  getDailySalesUnitDetail(
    @Param("salesUnitId") salesUnitId: string,
    @Query("storeId") storeId: string,
    @Query("date") date: string,
  ) {
    return this.profitService.getDailySalesUnitDetail(
      storeId,
      salesUnitId,
      date,
    );
  }

  @Get("profits/unmapped-summary")
  getUnmappedSummary(
    @Query("storeId") storeId: string,
    @Query("dateFrom") dateFrom: string,
    @Query("dateTo") dateTo: string,
  ) {
    return this.profitService.getUnmappedSummary(storeId, dateFrom, dateTo);
  }

  @Get("operations")
  getOperations(
    @Query("storeId") storeId: string,
    @Query("operationType")
    operationType?:
      | "ORDER_SYNC"
      | "AD_UPLOAD_CONFIRM"
      | "RECALCULATE_ORDER_MAPPING"
      | "RECALCULATE_AD_MAPPING",
    @Query("status") status?: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED",
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.operationService.list(
      storeId,
      status,
      operationType,
      page ? Number(page) : undefined,
      pageSize ? Number(pageSize) : undefined,
    );
  }

  @Get("operations/:operationId")
  getOperation(@Param("operationId") operationId: string) {
    return this.operationService.get(operationId);
  }

  @Post("operations/:operationId/retry")
  retryOperation(
    @Param("operationId") operationId: string,
    @Body() body?: { idempotencyKey?: string },
  ) {
    return this.operationService.retry(operationId, body?.idempotencyKey);
  }
}
