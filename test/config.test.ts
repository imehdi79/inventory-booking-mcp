import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('defaults to the public live demo as a clerk and an agency agent', () => {
    expect(loadConfig({})).toEqual({
      timeoutMs: 10_000,
      inventory: {
        baseUrl: 'https://inventory-api.mehdify.com',
        auth: { kind: 'demo', email: 'carl@kestrel.example' },
      },
      booking: {
        baseUrl: 'https://booking-api.mehdify.com',
        auth: { kind: 'demo', email: 'alex@bluefin.example' },
      },
      bookingWrites: { enabled: false },
    });
  });

  it('enables the booking write tools only when the operator asks, with a payment token', () => {
    expect(loadConfig({ BOOKING_PAYMENT_TOKEN: 'tok_ok' }).bookingWrites).toEqual({
      enabled: false,
    });
    expect(
      loadConfig({ BOOKING_WRITES: 'enabled', BOOKING_PAYMENT_TOKEN: 'tok_ok' }).bookingWrites,
    ).toEqual({ enabled: true, paymentToken: 'tok_ok' });
    expect(() => loadConfig({ BOOKING_WRITES: 'enabled' })).toThrow(
      /BOOKING_WRITES=enabled needs BOOKING_PAYMENT_TOKEN/,
    );
    expect(() => loadConfig({ BOOKING_WRITES: 'yes' })).toThrow(/BOOKING_WRITES/);
  });

  it('uses password login only when a password is set, and treats "" as unset', () => {
    const config = loadConfig({
      INVENTORY_USER: 'pat@example.com',
      INVENTORY_PASSWORD: 'pw',
      BOOKING_PASSWORD: '',
    });

    expect(config.inventory.auth).toEqual({
      kind: 'password',
      email: 'pat@example.com',
      password: 'pw',
    });
    expect(config.booking.auth.kind).toBe('demo');
  });

  it('drops trailing slashes from base URLs', () => {
    expect(loadConfig({ BOOKING_API_URL: 'http://localhost:4102/' }).booking.baseUrl).toBe(
      'http://localhost:4102',
    );
  });

  it('explains invalid settings', () => {
    expect(() => loadConfig({ INVENTORY_API_URL: 'not a url', REQUEST_TIMEOUT_MS: '5' })).toThrow(
      /Invalid configuration:[\s\S]*INVENTORY_API_URL[\s\S]*REQUEST_TIMEOUT_MS/,
    );
  });
});
