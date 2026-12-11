import pool from '../config/database';
import { saveAlbum } from '../controllers/albumController';
import type { AlbumWithArtist } from '../types';

type SavedAlbum = Pick<AlbumWithArtist,
  'id' | 'artist_name' | 'title' | 'year' | 'status' | 'added_at' | 'discogs_id' | 'catalog_listing'>;
type AlbumDetails = SavedAlbum & Pick<AlbumWithArtist, 'notes'>;

export interface LibrarySearch {
  query?: string;
  shelf?: SavedAlbum['status'];
  limit: number;
  offset: number;
}

interface LibrarySave {
  artist: string;
  title: string;
  shelf: SavedAlbum['status'];
  year?: number;
}

const savedAlbumsFrom = `
  FROM collections
  JOIN albums ON collections.album_id = albums.id
  JOIN artists ON albums.artist_id = artists.id
`;

const albumFields = `
  albums.id, artists.name AS artist_name, albums.title, albums.year,
  collections.status, collections.added_at, albums.discogs_id, albums.catalog_listing
`;

export const savedLibrary = {
  async find({ query, shelf, limit, offset }: LibrarySearch) {
    const { rows } = await pool.query<SavedAlbum>(`
      SELECT ${albumFields}
      ${savedAlbumsFrom}
      WHERE ($1::text IS NULL OR collections.status = $1)
        AND ($2::text IS NULL OR strpos(lower(artists.name || ' ' || albums.title), lower($2)) > 0)
      ORDER BY collections.added_at DESC NULLS LAST, albums.id DESC
      LIMIT $3 OFFSET $4
    `, [shelf ?? null, query ?? null, limit + 1, offset]);

    return {
      albums: rows.slice(0, limit),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  },

  async get(id: number) {
    const { rows } = await pool.query<AlbumDetails>(`
      SELECT ${albumFields}, collections.notes
      ${savedAlbumsFrom}
      WHERE albums.id = $1
    `, [id]);
    return rows[0] ?? null;
  },

  async save({ artist, title, shelf, year }: LibrarySave) {
    const result = await saveAlbum({ artist, album: title, status: shelf, year });
    if (!result.album) throw new Error('Saved album was no longer available when read back');

    const { id, artist_name, title: savedTitle, status, year: savedYear } = result.album;
    return { outcome: result.outcome, album: { id, artist_name, title: savedTitle, status, year: savedYear } };
  },
};
