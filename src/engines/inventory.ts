import { z } from 'zod';
import type { EngineClient } from './client.js';
import { StockRow, Warehouse, type Me } from './schemas.js';

/** The inventory engine endpoints this server uses. */
export class InventoryApi {
  constructor(private readonly client: EngineClient) {}

  whoAmI(): Promise<Me> {
    return this.client.whoAmI();
  }

  warehouses(): Promise<Warehouse[]> {
    return this.client.get('/warehouses', z.array(Warehouse));
  }

  /** GET /stock. The engine leaves out avgCost and value for roles that may not see costs. */
  stock(query: { warehouseId?: string | undefined; lowOnly?: boolean }): Promise<StockRow[]> {
    return this.client.get('/stock', z.array(StockRow), {
      warehouseId: query.warehouseId,
      lowOnly: query.lowOnly ? 'true' : undefined,
    });
  }
}
