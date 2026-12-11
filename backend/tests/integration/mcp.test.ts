import { expect, it } from 'vitest';
import { savedLibrary } from '../../src/mcp/library';
import { getTestPool } from '../setup/testContainers';

it('pages across saved shelves, filters literal matches, and reads detail for saved albums only', async () => {
  const pool = getTestPool();
  const records = await pool.query<{ id: number; title: string }>(`
    WITH artist AS (INSERT INTO artists (name) VALUES ('Broadcast') RETURNING id)
    INSERT INTO albums (artist_id, title, year)
    SELECT artist.id, title, 2005
    FROM artist CROSS JOIN (VALUES ('Tender Buttons'), ('Future Crayon'), ('Removed')) AS records(title)
    RETURNING id, title
  `);
  const owned = records.rows.find((row) => row.title === 'Tender Buttons')!;
  const wanted = records.rows.find((row) => row.title === 'Future Crayon')!;
  const removed = records.rows.find((row) => row.title === 'Removed')!;
  await pool.query(`
    INSERT INTO collections (album_id, status, added_at, notes)
    VALUES ($1, 'collection', '2026-01-01', 'First pressing'), ($2, 'wishlist', '2026-02-01', NULL)
  `, [owned.id, wanted.id]);

  const first = await savedLibrary.find({ query: 'broadcast', limit: 1, offset: 0 });
  const second = await savedLibrary.find({ query: 'broadcast', limit: 1, offset: first.nextOffset! });
  expect(first).toMatchObject({ albums: [{ id: wanted.id, status: 'wishlist' }], nextOffset: 1 });
  expect(second).toMatchObject({ albums: [{ id: owned.id, status: 'collection' }], nextOffset: null });
  expect(await savedLibrary.find({ shelf: 'wishlist', query: 'Tender', limit: 20, offset: 0 }))
    .toEqual({ albums: [], nextOffset: null });
  expect(await savedLibrary.find({ query: '%', limit: 20, offset: 0 })).toEqual({ albums: [], nextOffset: null });
  expect(await savedLibrary.get(owned.id)).toMatchObject({ id: owned.id, notes: 'First pressing', year: 2005 });
  expect(await savedLibrary.get(removed.id)).toBe(null);
});

it('saves albums to both shelves and returns the original shelf for a concurrent or cross-shelf retry', async () => {
  const artist = 'MCP Save Fixture';
  const wanted = await savedLibrary.save({ artist, title: 'Wishlist Fixture', shelf: 'wishlist', year: 2005 });
  expect(wanted).toMatchObject({ outcome: 'saved', album: { status: 'wishlist', year: 2005 } });

  const collectionInput = { artist, title: 'Collection Fixture', shelf: 'collection' as const };
  const simultaneous = await Promise.all([savedLibrary.save(collectionInput), savedLibrary.save(collectionInput)]);
  expect(simultaneous.map(({ outcome }) => outcome).sort()).toEqual(['already_saved', 'saved']);
  expect(simultaneous[0].album).toEqual(simultaneous[1].album);
  expect(simultaneous[0].album.status).toBe('collection');

  const requestedOnOtherShelf = await savedLibrary.save({
    artist: artist.toLowerCase(), title: 'wishlist fixture', shelf: 'collection', year: 2010,
  });
  expect(requestedOnOtherShelf).toEqual({ outcome: 'already_saved', album: wanted.album });
  expect(await savedLibrary.get(wanted.album.id)).toMatchObject({ status: 'wishlist', year: 2005 });
  expect((await savedLibrary.find({ query: artist, limit: 20, offset: 0 })).albums).toHaveLength(2);
});
