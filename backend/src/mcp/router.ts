import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { savedLibrary } from './library';

const digest = (value: string) => createHash('sha256').update(value).digest();

const resultText = (text: string) => [{ type: 'text' as const, text }];
const toolError = (message: string) => ({ isError: true, content: resultText(message) });

const handleBodyError: ErrorRequestHandler = (error, _req, res, next) => {
  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  if (error.status === 413 || error.status === 415) {
    return res.sendStatus(error.status);
  }
  next(error);
};

async function readLibrary(read: () => Promise<Record<string, unknown> | null>) {
  try {
    const data = await read();
    return data
      ? { structuredContent: data, content: resultText(JSON.stringify(data)) }
      : toolError('No saved album has that ID.');
  } catch {
    console.error('MCP library read failed');
    return toolError('Side A could not read the library. Try again later.');
  }
}

function createMcpServer(library: typeof savedLibrary) {
  const server = new McpServer({ name: 'side-a-vinyl-collector', version: '1.0.0' });

  server.registerTool('find_albums', {
    title: 'Find saved albums',
    description: 'Browse the collection and wishlist by most recently saved, or filter by a case-insensitive artist or title phrase. Use nextOffset to fetch another page.',
    inputSchema: {
      query: z.string().trim().min(1).max(255).optional().describe('Artist or title phrase. Omit it to browse.'),
      shelf: z.enum(['collection', 'wishlist']).optional().describe('Omit it to search both shelves.'),
      limit: z.number().int().min(1).max(50).default(20),
      offset: z.number().int().min(0).max(2_147_483_647).default(0),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (input) => readLibrary(() => library.find(input)));

  server.registerTool('get_album', {
    title: 'Get saved album details',
    description: 'Read a saved album by its Side A ID, including any collection or wishlist notes and catalog reference.',
    inputSchema: { id: z.number().int().min(1).max(2_147_483_647).describe('Side A ID returned by find_albums.') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ id }) => readLibrary(async () => {
    const album = await library.get(id);
    return album ? { album } : null;
  }));

  return server;
}

export function createMcpRouter(token?: string, library = savedLibrary) {
  const router = express.Router();
  const expectedToken = token ? digest(token) : undefined;

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!expectedToken) return res.sendStatus(404);

    // The endpoint serves native MCP clients. Reject every browser origin.
    if (req.get('Origin') !== undefined) return res.sendStatus(403);

    const authorization = req.get('Authorization')?.match(/^Bearer ([\w.~+/-]+=*)$/i);
    if (!authorization?.[1] || !timingSafeEqual(digest(authorization[1]), expectedToken)) {
      return res.set('WWW-Authenticate', 'Bearer realm="side-a-vinyl-collector"').sendStatus(401);
    }
    next();
  });

  router.post('/', express.json({ limit: '16kb', strict: false }), async (req, res) => {
    const server = createMcpServer(library);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.once('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body ?? null);
  });

  router.all('/', (_req, res) => res.set('Allow', 'POST').sendStatus(405));
  router.use((_req, res) => res.sendStatus(404));
  router.use(handleBodyError);

  return router;
}
