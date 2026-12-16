import { z } from 'zod';

/*
 * The parts of the engines' HTTP contract this server reads, mirrored from @repo/contracts in
 * github.com/imehdi79/inventory-booking-engines. Responses are parsed with these schemas so a
 * contract change fails loudly (EngineContractError) instead of reaching the model half-understood.
 * Restricted fields (costs, prices, margins) are optional: the engine drops them for roles that
 * may not see them, and this server passes that decision through untouched.
 */

export const Money = z.object({ amountMinor: z.number().int(), currency: z.string().length(3) });
export type Money = z.infer<typeof Money>;

export const Problem = z.object({
  code: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  reasons: z.array(z.string()).optional(),
});
export type Problem = z.infer<typeof Problem>;

// ---- auth (same on both engines) ----

export const Me = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  orgName: z.string(),
  roles: z.array(
    z.object({
      role: z.string(),
      scope: z.object({ type: z.string(), id: z.string() }).nullable(),
    }),
  ),
  permissions: z.array(z.string()),
});
export type Me = z.infer<typeof Me>;

export const LoginResponse = z.object({
  token: z.string().min(1),
  expiresAt: z.string(),
  user: Me,
});
export type LoginResponse = z.infer<typeof LoginResponse>;

export const DemoUser = z.object({ id: z.string(), email: z.string() });

// ---- inventory ----

export const Warehouse = z.object({ id: z.string(), code: z.string(), name: z.string() });
export type Warehouse = z.infer<typeof Warehouse>;

export const StockRow = z.object({
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  unit: z.string(),
  warehouseId: z.string(),
  warehouseCode: z.string(),
  onHand: z.number().int(),
  reserved: z.number().int(),
  available: z.number().int(),
  reorderPoint: z.number().int().nullable(),
  low: z.boolean(),
  /** Restricted. Minor units per unit as a decimal string, e.g. "1850.000000" = 18.50 EUR. */
  avgCost: z.string().optional(),
  /** Restricted. onHand x avgCost. */
  value: Money.optional(),
});
export type StockRow = z.infer<typeof StockRow>;

// ---- booking ----

export const Property = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  timeZone: z.string(),
  currency: z.string(),
});
export type Property = z.infer<typeof Property>;

export const PropertyDetail = z.object({
  property: Property,
  roomTypes: z.array(
    z.object({
      id: z.string(),
      code: z.string(),
      name: z.string(),
      maxOccupancy: z.number().int(),
    }),
  ),
  ratePlans: z.array(
    z.object({
      id: z.string(),
      code: z.string(),
      name: z.string(),
      cancellationPolicy: z.string(),
    }),
  ),
});
export type PropertyDetail = z.infer<typeof PropertyDetail>;

const PricedNight = z.object({
  night: z.string(),
  price: Money.optional(),
  net: Money.optional(),
  sell: Money.optional(),
  margin: Money.optional(),
});

export const AvailabilityOption = z.object({
  roomTypeId: z.string(),
  roomTypeName: z.string(),
  ratePlanId: z.string(),
  ratePlanCode: z.string(),
  cancellationPolicy: z.string(),
  bookable: z.boolean(),
  /** STOP_SELL | NO_AVAILABILITY | CTA | CTD | MIN_LOS today; kept open so a new code is not a crash. */
  reasons: z.array(z.string()),
  roomsLeft: z.number().int(),
  nights: z.array(PricedNight),
  priceTotal: Money.optional(),
  netTotal: Money.optional(),
  sellTotal: Money.optional(),
  marginTotal: Money.optional(),
});
export type AvailabilityOption = z.infer<typeof AvailabilityOption>;

export const AvailabilityResult = z.object({ options: z.array(AvailabilityOption) });

export const BookingStatus = z.enum(['held', 'confirmed', 'cancelled', 'expired']);
export type BookingStatus = z.infer<typeof BookingStatus>;

/** POST /bookings body. */
export interface HoldRequest {
  propertyId: string;
  roomTypeId: string;
  ratePlanId: string;
  checkIn: string;
  checkOut: string;
  rooms: number;
  guestName: string;
}

/** What hold, confirm and cancel return. */
export const Booking = z.object({
  id: z.string(),
  ref: z.string(),
  hotelOrgId: z.string(),
  agencyOrgId: z.string(),
  propertyId: z.string(),
  roomTypeId: z.string(),
  ratePlanId: z.string(),
  contractId: z.string(),
  checkIn: z.string(),
  checkOut: z.string(),
  rooms: z.number().int(),
  guestName: z.string(),
  status: BookingStatus,
  holdExpiresAt: z.string(),
  currency: z.string().length(3),
  /** Restricted: the hotel's public price. */
  priceTotal: Money.optional(),
  /** Restricted: price minus the contract discount. */
  netTotal: Money.optional(),
  /** Restricted: net plus the agency markup; what confirming charges. */
  sellTotal: Money.optional(),
  /** Restricted: sell minus net. */
  marginTotal: Money.optional(),
  penaltyNet: Money.nullable().optional(),
  penaltySell: Money.nullable().optional(),
  paymentChargeId: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  confirmedAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  expiredAt: z.string().nullable(),
});
export type Booking = z.infer<typeof Booking>;

/** GET /bookings/:id; nights and audit events are not read here. */
export const BookingDetail = z.object({ booking: Booking });

export const BookingSummary = z.object({
  id: z.string(),
  ref: z.string(),
  propertyId: z.string(),
  propertyName: z.string(),
  checkIn: z.string(),
  checkOut: z.string(),
  rooms: z.number().int(),
  guestName: z.string(),
  status: BookingStatus,
  holdExpiresAt: z.string(),
  currency: z.string().length(3),
  priceTotal: Money.optional(),
  netTotal: Money.optional(),
  sellTotal: Money.optional(),
  marginTotal: Money.optional(),
});
export type BookingSummary = z.infer<typeof BookingSummary>;

export const BookingPage = z.object({
  items: z.array(BookingSummary),
  nextCursor: z.string().nullable(),
});
