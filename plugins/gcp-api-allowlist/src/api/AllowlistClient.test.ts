import { ID_A } from '../testing/fixtures';
import { AllowlistApiError, GcpApiAllowlistClient } from './AllowlistClient';

const BASE = 'https://backstage.example.com/api/gcp-api-allowlist';

function json(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function client(...responses: Response[]) {
  const fetch = jest.fn();
  responses.forEach(r => fetch.mockResolvedValueOnce(r));
  const discoveryApi = { getBaseUrl: jest.fn(async () => BASE) };
  return {
    fetch,
    discoveryApi,
    api: new GcpApiAllowlistClient({ discoveryApi, fetchApi: { fetch } }),
  };
}

describe('GcpApiAllowlistClient', () => {
  it('reads the projects from the plugin base URL found through discovery', async () => {
    const body = { items: [], shadowMode: true };
    const { api, fetch, discoveryApi } = client(json(200, body));
    await expect(api.listProjects()).resolves.toEqual(body);
    expect(discoveryApi.getBaseUrl).toHaveBeenCalledWith('gcp-api-allowlist');
    expect(fetch).toHaveBeenCalledWith(`${BASE}/v1/projects`, undefined);
  });

  it('encodes the project id in the path', async () => {
    const { api, fetch } = client(json(200, { items: [] }));
    await api.getHistory('a/b?c');
    expect(fetch).toHaveBeenCalledWith(
      `${BASE}/v1/projects/a%2Fb%3Fc/history`,
      undefined,
    );
  });

  it('posts a batch of toggles as JSON', async () => {
    const { api, fetch } = client(json(201, { request: {}, diff: {} }));
    await api.submitChanges(ID_A, {
      toggles: [{ service: 'a.googleapis.com', enable: true }],
      reason: 'why',
    });
    expect(fetch).toHaveBeenCalledWith(`${BASE}/v1/projects/${ID_A}/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        toggles: [{ service: 'a.googleapis.com', enable: true }],
        reason: 'why',
      }),
    });
  });

  it('asks what a batch would decide on the preview route', async () => {
    const { api, fetch } = client(json(200, { autoMerge: { mayMerge: true } }));
    await expect(
      api.previewChanges(ID_A, {
        toggles: [{ service: 'a.googleapis.com', enable: true }],
      }),
    ).resolves.toEqual({ autoMerge: { mayMerge: true } });
    expect(fetch).toHaveBeenCalledWith(
      `${BASE}/v1/projects/${ID_A}/changes/preview`,
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('refuses a blank justification before calling the backend', async () => {
    const { api, fetch } = client();
    await expect(
      api.requestException(ID_A, {
        service: 'r.googleapis.com',
        justification: '  ',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('posts an exception request with the trimmed justification', async () => {
    const { api, fetch } = client(json(201, { request: { id: '1' } }));
    await api.requestException(ID_A, {
      service: 'r.googleapis.com',
      justification: ' why ',
    });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      service: 'r.googleapis.com',
      justification: 'why',
    });
  });

  it('turns the error envelope into an AllowlistApiError with code, status and details', async () => {
    const { api } = client(
      json(409, {
        error: {
          code: 'CONFLICT',
          message: 'the same batch is already pending',
          details: { reason: 'duplicate-pending' },
        },
      }),
    );
    const error = await api
      .submitChanges(ID_A, {
        toggles: [{ service: 'a.googleapis.com', enable: true }],
      })
      .catch(e => e);
    expect(error).toBeInstanceOf(AllowlistApiError);
    expect(error).toMatchObject({
      code: 'CONFLICT',
      status: 409,
      message: 'the same batch is already pending',
      details: { reason: 'duplicate-pending' },
    });
  });

  it('reports a response without an envelope (proxy, missing backend) as UNAVAILABLE', async () => {
    const { api } = client({
      ok: false,
      status: 404,
      json: async () => {
        throw new SyntaxError('not json');
      },
    } as unknown as Response);
    await expect(api.listProjects()).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      status: 404,
    });
  });
});
