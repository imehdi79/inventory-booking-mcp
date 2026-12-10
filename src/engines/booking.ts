import { z } from 'zod';
import type { EngineClient } from './client.js';
import {
  AvailabilityResult,
  Property,
  PropertyDetail,
  type AvailabilityOption,
  type Me,
} from './schemas.js';

/** The booking engine endpoints this server uses. */
export class BookingApi {
  constructor(private readonly client: EngineClient) {}

  whoAmI(): Promise<Me> {
    return this.client.whoAmI();
  }

  /** Properties the user can see: a hotel group sees its own, an agency the ones it is contracted with. */
  properties(): Promise<Property[]> {
    return this.client.get('/properties', z.array(Property));
  }

  property(id: string): Promise<PropertyDetail> {
    return this.client.get(`/properties/${encodeURIComponent(id)}`, PropertyDetail);
  }

  /** GET /availability. Money fields are already filtered by the engine for the user's role. */
  async availability(query: {
    propertyId: string;
    checkIn: string;
    checkOut: string;
    rooms: number;
  }): Promise<AvailabilityOption[]> {
    const result = await this.client.get('/availability', AvailabilityResult, query);
    return result.options;
  }
}
