// Install as one transaction. The lock prevents a concurrent order write from
// falling between the initial count and trigger installation. Readers continue.
export function orderUsageMigration(schema: "public" | "pg_temp" = "public") {
  return `
    LOCK TABLE ${schema}.order_items IN SHARE ROW EXCLUSIVE MODE;
    CREATE TABLE IF NOT EXISTS ${schema}.order_unit_daily_usage (
      store_id text NOT NULL, unit_id text NOT NULL, paid text NOT NULL,
      quantity bigint NOT NULL CHECK (quantity >= 0), PRIMARY KEY(store_id, unit_id, paid)
    );
    ALTER TABLE ${schema}.order_unit_daily_usage ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON ${schema}.order_unit_daily_usage FROM PUBLIC;
    CREATE OR REPLACE FUNCTION ${schema}.maintain_order_unit_daily_usage() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog AS $body$
    DECLARE prior text[]; following_row text[];
    BEGIN
      IF TG_OP = 'TRUNCATE' THEN
        DELETE FROM ${schema}.order_unit_daily_usage;
        RETURN NULL;
      END IF;
      IF TG_OP <> 'INSERT' THEN
        prior := ARRAY[OLD.payload->>'storeId', OLD.payload->>'canonicalSalesUnitId', OLD.payload->>'paymentDate'];
      END IF;
      IF TG_OP <> 'DELETE' THEN
        following_row := ARRAY[NEW.payload->>'storeId', NEW.payload->>'canonicalSalesUnitId', NEW.payload->>'paymentDate'];
      END IF;
      IF prior IS NOT DISTINCT FROM following_row THEN RETURN NULL; END IF;
      IF prior[3] <> '' AND prior[2] <> '' AND prior[1] IS NOT NULL THEN
        UPDATE ${schema}.order_unit_daily_usage SET quantity=quantity-1
          WHERE store_id=prior[1] AND unit_id=prior[2] AND paid=prior[3];
        IF NOT FOUND THEN RAISE EXCEPTION 'Missing order usage counter'; END IF;
      END IF;
      IF following_row[3] <> '' AND following_row[2] <> '' AND following_row[1] IS NOT NULL THEN
        INSERT INTO ${schema}.order_unit_daily_usage AS usage VALUES (following_row[1], following_row[2], following_row[3], 1)
        ON CONFLICT (store_id,unit_id,paid) DO UPDATE SET quantity=usage.quantity+1;
      END IF;
      RETURN NULL;
    END $body$;
    REVOKE ALL ON FUNCTION ${schema}.maintain_order_unit_daily_usage() FROM PUBLIC;
    DO $permissions$
    DECLARE api_role text;
    BEGIN
      FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
        EXECUTE format('REVOKE ALL ON ${schema}.order_unit_daily_usage FROM %I', api_role);
        EXECUTE format('REVOKE ALL ON FUNCTION ${schema}.maintain_order_unit_daily_usage() FROM %I', api_role);
      END LOOP;
    END $permissions$;
    DELETE FROM ${schema}.order_unit_daily_usage;
    INSERT INTO ${schema}.order_unit_daily_usage
      SELECT payload->>'storeId',payload->>'canonicalSalesUnitId',payload->>'paymentDate',count(*)
      FROM ${schema}.order_items WHERE payload->>'storeId' IS NOT NULL
        AND payload->>'canonicalSalesUnitId' <> '' AND payload->>'paymentDate' <> '' GROUP BY 1,2,3;
    CREATE OR REPLACE TRIGGER order_unit_usage_change AFTER INSERT OR UPDATE OR DELETE ON ${schema}.order_items
      FOR EACH ROW EXECUTE FUNCTION ${schema}.maintain_order_unit_daily_usage();
    CREATE OR REPLACE TRIGGER order_unit_usage_reset AFTER TRUNCATE ON ${schema}.order_items
      FOR EACH STATEMENT EXECUTE FUNCTION ${schema}.maintain_order_unit_daily_usage();
  `;
}
