import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), del: vi.fn(), multipart: vi.fn() }));
vi.mock('../src/metaClient.js', () => ({
  graphGet: mocks.get,
  graphPost: mocks.post,
  graphDelete: mocks.del,
  graphPostMultipart: mocks.multipart,
}));

import {
  NotGymflowFlowError,
  createFlow,
  deprecateFlow,
  publishFlow,
  updateFlowJson,
} from '../src/tools/writes.js';
import { renderConsentPage } from '../src/oauth/consent.js';

const config = {
  metaWabaId: 'gymflow-waba',
  readOnly: false,
  requireWriteConfirmation: true,
} as Config;

const GYMFLOW_FLOW = '2673634899718616';

beforeEach(() => {
  mocks.get.mockReset();
  mocks.post.mockReset();
  mocks.multipart.mockReset();
  mocks.multipart.mockResolvedValue({ success: true, validation_errors: [] });
  mocks.get.mockResolvedValue({
    data: [{ id: GYMFLOW_FLOW, name: 'GymFlow Member Portal', status: 'PUBLISHED' }],
  });
  mocks.post.mockResolvedValue({ success: true, id: 'new-flow' });
});

describe('Flow writes are pinned to the GymFlow WhatsApp account', () => {
  it('publishes a Flow listed under the GymFlow WABA', async () => {
    const res = await publishFlow(config, { flowId: GYMFLOW_FLOW, confirm: GYMFLOW_FLOW });
    expect(res.success).toBe(true);
    expect(mocks.get).toHaveBeenCalledWith(config, 'gymflow-waba/flows', expect.anything());
    expect(mocks.post).toHaveBeenCalledWith(config, `${GYMFLOW_FLOW}/publish`, {});
  });

  it('refuses to publish a Flow that is not GymFlow’s, without calling Meta', async () => {
    await expect(publishFlow(config, { flowId: '999', confirm: '999' })).rejects.toBeInstanceOf(
      NotGymflowFlowError,
    );
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('follows the paging cursor when looking a Flow up', async () => {
    mocks.get
      .mockResolvedValueOnce({ data: [{ id: 'a' }], paging: { cursors: { after: 'c1' }, next: 'more' } })
      .mockResolvedValueOnce({ data: [{ id: GYMFLOW_FLOW }] });
    await publishFlow(config, { flowId: GYMFLOW_FLOW, confirm: GYMFLOW_FLOW });
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.post).toHaveBeenCalledOnce();
  });

  it('refuses to deprecate or re-upload a foreign Flow', async () => {
    await expect(deprecateFlow(config, { flowId: '999', confirm: '999' })).rejects.toBeInstanceOf(
      NotGymflowFlowError,
    );
    await expect(
      updateFlowJson(config, {
        flowId: '999',
        confirm: '999',
        flowJson: JSON.stringify({ version: '6.0', screens: [{ id: 'A' }] }),
      }),
    ).rejects.toBeInstanceOf(NotGymflowFlowError);
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.multipart).not.toHaveBeenCalled();
  });

  it('uploads Flow JSON as a file part, setting the endpoint first when given', async () => {
    const flowJson = JSON.stringify({ version: '7.1', screens: [{ id: 'A' }] });
    const res = await updateFlowJson(config, {
      flowId: GYMFLOW_FLOW,
      confirm: GYMFLOW_FLOW,
      flowJson,
      endpointUri: 'https://gymflow.example/api/whatsapp/flow',
    });
    expect(res.success).toBe(true);
    expect(mocks.post).toHaveBeenCalledWith(config, GYMFLOW_FLOW, {
      endpoint_uri: 'https://gymflow.example/api/whatsapp/flow',
    });
    const [, path, fields, fileField, blob, fileName] = mocks.multipart.mock.calls[0]!;
    expect(path).toBe(`${GYMFLOW_FLOW}/assets`);
    expect(fields).toEqual({ name: 'flow.json', asset_type: 'FLOW_JSON' });
    expect([fileField, fileName]).toEqual(['file', 'flow.json']);
    expect(await (blob as Blob).text()).toBe(flowJson);
  });

  it('creates Flows only under the GymFlow WABA', async () => {
    const res = await createFlow(config, { name: 'GymFlow Sign-up v2', categories: ['SIGN_UP'], confirm: 'GymFlow Sign-up v2' });
    expect(res.wabaId).toBe('gymflow-waba');
    expect(mocks.post).toHaveBeenCalledWith(config, 'gymflow-waba/flows', expect.anything());

    await expect(
      createFlow(config, {
        name: 'x',
        categories: ['OTHER'],
        confirm: 'x',
        wabaId: 'someone-else',
      }),
    ).rejects.toThrow(/GymFlow/);
    expect(mocks.post).toHaveBeenCalledOnce();
  });
});

describe('consent page write opt-in', () => {
  const base = { clientName: 'Claude', redirectUri: 'https://claude.ai/cb', request: 'r' };

  it('offers an unticked write box on a write-enabled instance', () => {
    const html = renderConsentPage({ ...base, scope: 'mcp:read', offerWrite: true });
    expect(html).toContain('name="allow_write"');
    expect(html).not.toMatch(/name="allow_write"[^>]*checked/);
  });

  it('offers nothing on a read-only instance or when write was already requested', () => {
    expect(renderConsentPage({ ...base, scope: 'mcp:read', offerWrite: false })).not.toContain('allow_write');
    expect(renderConsentPage({ ...base, scope: 'mcp:read mcp:write', offerWrite: true })).not.toContain(
      'allow_write',
    );
  });
});
