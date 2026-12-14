import { Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { DatabaseScopeInterceptor } from "./database-scope.interceptor";
import { AdsService } from "./ads.service";
import { AppController } from "./app.controller";
import { AuditLogService } from "./audit-log.service";
import { CampaignMappingService } from "./campaign-mapping.service";
import { CostService } from "./cost.service";
import { CredentialService } from "./credential.service";
import { CryptoService } from "./crypto.service";
import { DatabaseService } from "./database.service";
import { EnvironmentBootstrapService } from "./environment-bootstrap.service";
import { FakePurchaseService } from "./fake-purchase.service";
import { MappingSeedService } from "./mapping-seed.service";
import { NaverCommerceConfigService } from "./naver-commerce-config.service";
import { NaverCommerceService } from "./naver-commerce.service";
import { OperationService } from "./operation.service";
import { OperationWorkerService } from "./operation-worker.service";
import { OrderMappingService } from "./order-mapping.service";
import { OrderSyncBatchService } from "./order-sync-batch.service";
import { OrderSyncService } from "./order-sync.service";
import { ProductRegistrationController } from "./product-registration.controller";
import { ProductRegistrationService } from "./product-registration.service";
import { ProductStatusController } from "./product-status.controller";
import { ProductStatusService } from "./product-status.service";
import { ProfitService } from "./profit.service";
import { ProfitSummaryService } from "./profit-summary.service";
import { SalesUnitService } from "./sales-unit.service";
import { StoreService } from "./store.service";

@Module({
  imports: [],
  controllers: [AppController, ProductRegistrationController, ProductStatusController],
  providers: [
    { provide: APP_INTERCEPTOR, useClass: DatabaseScopeInterceptor },
    DatabaseService,
    AuditLogService,
    CryptoService,
    NaverCommerceConfigService,
    NaverCommerceService,
    EnvironmentBootstrapService,
    OperationService,
    StoreService,
    CredentialService,
    SalesUnitService,
    OrderSyncService,
    OrderSyncBatchService,
    OrderMappingService,
    AdsService,
    CampaignMappingService,
    CostService,
    FakePurchaseService,
    ProductRegistrationService,
    ProductStatusService,
    ProfitSummaryService,
    ProfitService,
    MappingSeedService,
    OperationWorkerService,
  ],
})
export class AppModule {}
