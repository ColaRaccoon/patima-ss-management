-- Run separately outside a transaction on existing version 4 databases.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_order_items_cost_period
  ON order_items ((payload->>'storeId'), (payload->>'canonicalSalesUnitId'), (payload->>'paymentDate'));
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_order_items_with_raw
  ON order_items ((payload->>'storeId')) WHERE payload->>'rawPayload' IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_with_raw
  ON orders ((payload->>'storeId')) WHERE payload->>'rawPayload' IS NOT NULL;
