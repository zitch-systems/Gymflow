import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetConfigForTests, loadConfig } from '../src/config.js';

const API_KEY = 'connector-api-key-at-least-24-chars';
const BASE_ENV = {
  CONNECTOR_API_KEY: API_KEY,
  META_ACCESS_TOKEN: 'meta-token',
  META_WABA_ID: '123',
  META_PHONE_NUMBER_ID: '456',
};

describe('OAUTH_LOGIN_PASSWORD', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    _resetConfigForTests();
    delete process.env.OAUTH_LOGIN_PASSWORD;
    Object.assign(process.env, BASE_ENV);
  });

  afterEach(() => {
    process.env = { ...saved };
    _resetConfigForTests();
  });

  it('defaults to the connector API key when unset', () => {
    expect(loadConfig().oauthLoginPassword).toBe(API_KEY);
  });

  it('refuses to start with a password shorter than 16 characters', () => {
    process.env.OAUTH_LOGIN_PASSWORD = 'short-passwd-15';
    expect(() => loadConfig()).toThrow(/OAUTH_LOGIN_PASSWORD is too short \(< 16 chars\)/);
  });

  it('accepts a password of at least 16 characters', () => {
    process.env.OAUTH_LOGIN_PASSWORD = 'sixteen-chars-ok';
    expect(loadConfig().oauthLoginPassword).toBe('sixteen-chars-ok');
  });
});
