import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createMcpRouter } from '../../src/mcp/router';

const token = 'test-only-token';
const version = '2025-11-25';
const album = { id: 42, artist_name: 'Broadcast', title: 'Tender Buttons', status: 'wishlist' as const };

function createTestApp(bearerToken?: string) {
  const library = {
    find: vi.fn().mockResolvedValue({ albums: [album], nextOffset: null }),
    get: vi.fn().mockResolvedValue({ ...album, notes: 'Look for the original.' }),
    save: vi.fn().mockResolvedValue({ outcome: 'saved', album }),
  };
  const app = request(express().use('/mcp', createMcpRouter(bearerToken, library)));
  function post() {
    return app.post('/mcp').set('Accept', 'application/json, text/event-stream');
  }
  return {
    app, library, post,
    rpc(method: string, params?: object) {
      return post().auth(token, { type: 'bearer' })
        .set('MCP-Protocol-Version', version)
        .send({ jsonrpc: '2.0', id: 1, method, params });
    },
  };
}

describe('Streamable HTTP MCP endpoint', () => {
  it('authenticates before parsing, rejects browser origins, and fails closed without a token', async () => {
    const { app, post, library } = createTestApp(token);
    await createTestApp().post().expect(404);
    await post().type('json').send('{').expect('WWW-Authenticate', /^Bearer /).expect(401);
    await post().auth('incorrect', { type: 'bearer' }).expect(401);
    await post().auth(token, { type: 'bearer' }).set('Origin', 'https://example.test').expect(403);
    await app.get('/mcp').auth(token, { type: 'bearer' }).expect('Allow', 'POST').expect(405);
    await post().send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'save_album', arguments: { artist: 'Broadcast', title: 'Tender Buttons', shelf: 'wishlist' },
    } }).expect(401);
    expect(library.find).not.toHaveBeenCalled();
    expect(library.save).not.toHaveBeenCalled();
  });

  it('initializes, lists the tools, and reads the library without a session', async () => {
    const { rpc, post, library } = createTestApp(token);
    const initialized = await rpc('initialize', {
      protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' },
    }).expect(200);
    expect(initialized.headers['mcp-session-id']).toBeUndefined();
    expect(initialized.body.result).toMatchObject({
      protocolVersion: version, serverInfo: { name: 'side-a-vinyl-collector' },
    });
    await post().auth(token, { type: 'bearer' })
      .send({ jsonrpc: '2.0', method: 'notifications/initialized' }).expect(202);

    const list = await rpc('tools/list').expect(200);
    expect(list.body.result.tools).toMatchObject([
      { name: 'find_albums', annotations: { readOnlyHint: true } },
      { name: 'get_album', annotations: { readOnlyHint: true } },
      { name: 'save_album', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
    ]);
    const found = await rpc('tools/call', {
      name: 'find_albums', arguments: { query: ' Broadcast ', shelf: 'wishlist' },
    }).expect(200);
    expect(library.find).toHaveBeenCalledWith({ query: 'Broadcast', shelf: 'wishlist', limit: 20, offset: 0 });
    expect(found.body.result.structuredContent).toEqual({ albums: [album], nextOffset: null });

    const details = await rpc('tools/call', { name: 'get_album', arguments: { id: 42 } }).expect(200);
    expect(library.get).toHaveBeenCalledWith(42);
    expect(details.body.result.structuredContent.album).toMatchObject({ id: 42, notes: 'Look for the original.' });
  });

  it('rejects malformed, oversized, and invalid requests before reading the library', async () => {
    const { post, rpc, library } = createTestApp(token);
    const malformed = await post().auth(token, { type: 'bearer' }).type('json').send('{').expect(400);
    expect(malformed.body.error.code).toBe(-32700);
    await post().auth(token, { type: 'bearer' }).send({ large: 'x'.repeat(17_000) }).expect(413);
    const invalid = await rpc('tools/call', { name: 'find_albums', arguments: { limit: 51 } }).expect(200);
    expect(invalid.body.result?.isError ?? invalid.body.error?.code).toBeTruthy();
    expect(library.find).not.toHaveBeenCalled();
  });

  it('returns a tool error for an album absent from both shelves', async () => {
    const { rpc, library } = createTestApp(token);
    library.get.mockResolvedValue(null);
    const details = await rpc('tools/call', { name: 'get_album', arguments: { id: 404 } }).expect(200);
    expect(details.body.result).toMatchObject({ isError: true, content: [{ text: 'No saved album has that ID.' }] });
  });

  it('saves to the requested shelf and reports the existing shelf on duplicate requests', async () => {
    const { rpc, library } = createTestApp(token);
    const save = (shelf: string) => rpc('tools/call', {
      name: 'save_album', arguments: { artist: ' Broadcast ', title: 'Tender Buttons', shelf, year: 2005 },
    });

    const added = await save('wishlist').expect(200);
    expect(library.save).toHaveBeenCalledWith({ artist: 'Broadcast', title: 'Tender Buttons', shelf: 'wishlist', year: 2005 });
    expect(added.body.result.structuredContent).toMatchObject({ outcome: 'saved', album });

    library.save.mockResolvedValue({ outcome: 'already_saved', album });
    const duplicate = await save('collection').expect(200);
    expect(duplicate.body.result.structuredContent).toMatchObject({ outcome: 'already_saved', album });
  });

  it.each([{}, { shelf: 'archive' }, { shelf: 'wishlist', year: 2.5 }, { shelf: 'collection', discogsId: 123 }])(
    'rejects invalid save options %j before writing', async (options) => {
      const { rpc, library } = createTestApp(token);
      const invalid = await rpc('tools/call', {
        name: 'save_album', arguments: { artist: 'Broadcast', title: 'Tender Buttons', ...options },
      }).expect(200);
      expect(invalid.body.result?.isError ?? invalid.body.error?.code).toBeTruthy();
      expect(library.save).not.toHaveBeenCalled();
    },
  );
});
