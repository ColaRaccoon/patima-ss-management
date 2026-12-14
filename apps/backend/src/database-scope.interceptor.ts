import { BadRequestException, CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { from, lastValueFrom } from "rxjs";
import { DatabaseService } from "./database.service";
import { requestSnapshotScope } from "./snapshot-scope";

@Injectable()
export class DatabaseScopeInterceptor implements NestInterceptor {
  constructor(private readonly database: DatabaseService) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    if (!this.database.usesScopedPostgres()) return next.handle();
    let scope;
    try { scope = requestSnapshotScope(context.switchToHttp().getRequest()); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : "INVALID_QUERY"); }
    // Subscribe inside AsyncLocalStorage; creating the Observable alone does not
    // run the controller in the request's isolated snapshot context.
    return from(this.database.withSnapshot(scope, () => lastValueFrom(next.handle())));
  }
}
