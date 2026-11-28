import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { Toaster, toast } from 'react-hot-toast';
import api, { ApiError, type Album, type DiscogsAlbum, type SavedTitleMatch, type SearchResult, getCoverArtUrl, isExactSavedMatch } from './services/api';
import { applyLookupShelfEdits, catalogAlbumReference, catalogRecordLabel, catalogSaveReference, catalogSource, listingEvidence, savedCopyLabel, type LookupShelfEdits } from './albumDisplay';
import { PressingComparison, type LookupPressing, type OpenSavedAlbum, type SavePressing, type SavedAlbumOutcome, type UndoPressing } from './components/PressingComparison';
import { AddMenu } from './components/AddMenu';
import { BarcodeScanner } from './components/BarcodeScanner';
import { ImageUploader } from './components/ImageUploader';
import { DiscogsImporter } from './components/DiscogsImporter';
import { AlbumDetailModal } from './components/AlbumDetailModal';
import { SettingsModal } from './components/SettingsModal';
import { SaveDestinationActions, SaveShelfSelect, type DestinationAction } from './components/SaveDestinationActions';
import { ModalDialog } from './components/ModalDialog';
import { ManualAlbumDialog, type ManualAlbumDraft } from './components/ManualAlbumDialog';
import type { StoredManualAlbumDraft } from './services/manualAlbumDrafts';
import { formatUndoDeadline } from './services/undoDeadline';
import { CatalogPressingPicker } from './components/CatalogPressingPicker';
import { RemovalHistory, type CatalogAdditionControls, type CatalogAdditionRecovery, type RemovalHistoryHandle } from './components/RemovalHistory';
import { isSingleCharacterName, lookupMode, readSearchSession, searchesCatalog, writeSearchSession, type AddSearchOrigin, type LookupAnchor, type LookupMode, type LookupNavigation, type NameSearchScope, type ResultKind, type SearchScope } from './services/searchSession';
import { barcodeFromSearch } from './services/barcodeInput';

type Shelf = Album['status'];
type SortBy = 'title' | 'artist' | 'date';
type ShelfRequest = { view: Shelf; revision: number };
type ShelfResult = { request: ShelfRequest } & (
  { status: 'ready'; albums: Album[] } | { status: 'error' }
);
type SearchState =
  | { status: 'idle' | 'pending' | 'error' }
  | { status: 'ready'; results: SearchResult };
type SearchRequest = { controller: AbortController; timer?: number };
type SaveAction = DestinationAction | 'remove';
type ShelfMove = { albumId: number; title: string; from: Shelf; to: Shelf };
type DetailMove = ShelfMove & { expiresAt: string; issue?: string; undoing?: boolean };
type SaveIssue = { message: string; albumId?: number; stale?: boolean };
type LoadedPage = { target: string; message: string; trigger?: HTMLButtonElement; resuming?: boolean };
type LookupCache = {
  saved: SearchState;
  catalog: SearchState;
  detected?: ManualAlbumDraft;
  sort: SortBy;
  savedLoading: boolean;
  catalogLoading: boolean;
  pages: Partial<Record<ResultKind, 'pending' | 'error'>>;
  offsets: Record<ResultKind, number>;
  libraryVersion: number;
};
type LookupDraft = LookupNavigation & { cache?: LookupCache };
type AlbumReview = { album: Album; status: 'pending' | 'error' | 'ready'; choices: LookupPressing[]; removed?: boolean };

const catalogIdentity = (value: string) => value.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const shelves: Shelf[] = ['collection', 'wishlist'];
const resultKinds: ResultKind[] = ['saved', 'catalog'];
const sortLabels: Record<SortBy, string> = { title: 'Album title', artist: 'Artist name', date: 'Date added' };
const compactSortLabels: Record<SortBy, string> = { title: 'Title', artist: 'Artist', date: 'Added' };
const shelfLabel: Record<Shelf, string> = { collection: 'Collection', wishlist: 'Wishlist' };
const searchShelfLabel = { saved: 'Both shelves', ...shelfLabel };
const albumGrid = 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4';
const secondaryButton = 'min-h-11 rounded-lg border border-gray-300 bg-gray-100 px-3 text-sm font-semibold text-gray-900 hover:bg-gray-50';
const searchShelf = (scope: SearchScope): Shelf | undefined => {
  if (scope === 'collection' || scope === 'collection-catalog') return 'collection';
  if (scope === 'wishlist' || scope === 'wishlist-catalog') return 'wishlist';
};

function nameSearchScope(shelf: Shelf | 'saved', includeCatalogs: boolean): NameSearchScope {
  if (!includeCatalogs) return shelf;
  return shelf === 'saved' ? 'catalog' : `${shelf}-catalog`;
}

function isApproximateSavedMatch(album: Album, query: string) {
  if (album.match_kind) return album.match_kind === 'approximate';
  // Older search responses and albums just added on this page may omit the match kind.
  return !`${album.artist_name} ${album.title}`.toLowerCase().includes(query.trim().toLowerCase());
}

function sortAlbums(albums: Album[], sort: SortBy) {
  return [...albums].sort((first, second) => {
    if (sort === 'artist') return first.artist_name.localeCompare(second.artist_name);
    if (sort === 'date') return new Date(second.added_at).getTime() - new Date(first.added_at).getTime();
    return first.title.localeCompare(second.title);
  });
}

function cancelSearch(request?: SearchRequest) {
  if (!request) return;
  window.clearTimeout(request.timer);
  request.controller.abort();
}

function catalogKey(album: DiscogsAlbum) {
  // Catalog providers supply different IDs. They are deduplicated by artist and title.
  return JSON.stringify([album.artist.toLowerCase(), album.album.toLowerCase()]);
}

function lookupPressing(album: DiscogsAlbum): LookupPressing {
  const source = catalogSource(album);
  return { artist: album.artist, year: album.year, source, pressing: album.pressing, catalogNumberMatch: album.catalogNumberMatch,
    pressingSampled: album.pressingSampled,
    releaseId: source?.kind === 'pressing' ? album.discogsId : undefined };
}

function savedPressingChoices(album: SavedTitleMatch, matches: DiscogsAlbum[]) {
  const title = catalogIdentity(album.title);
  const artist = catalogIdentity(album.artist_name);
  const choices = new Map<number, LookupPressing>();
  for (const match of matches) {
    if (match.existingAlbumId !== album.id && !match.titleMatches?.some(copy => copy.id === album.id) &&
        (catalogIdentity(match.album) !== title || catalogIdentity(match.artist) !== artist)) continue;
    for (const candidate of [match, ...match.pressingChoices ?? []]) {
      const pressing = lookupPressing(candidate);
      if (pressing.releaseId && !choices.has(pressing.releaseId)) choices.set(pressing.releaseId, pressing);
    }
  }
  return [...choices.values()];
}

function savedCatalogNumberMatches(matches: DiscogsAlbum[]) {
  const saved = new Map<number, { album: SavedTitleMatch; releaseNumberMatches: boolean }>();
  for (const listing of matches) {
    const shelf = listing.inCollection ? 'collection' : listing.inWishlist ? 'wishlist' : undefined;
    const copies = listing.titleMatches ?? (shelf && listing.existingAlbumId != null ? [{
      id: listing.existingAlbumId, title: listing.album, artist_name: listing.artist, status: shelf, year: listing.year,
      discogs_id: listing.existingMatch === 'release' ? listing.discogsId : undefined,
    } satisfies SavedTitleMatch] : []);
    for (const album of copies) {
      const releaseNumberMatches = [listing, ...listing.pressingChoices ?? []].some(candidate =>
        candidate.catalogNumberMatch === 'exact' && candidate.discogsId === album.discogs_id);
      const current = saved.get(album.id);
      if (!current || (releaseNumberMatches && !current.releaseNumberMatches)) saved.set(album.id, { album, releaseNumberMatches });
    }
  }
  return [...saved.values()].sort((a, b) => Number(b.releaseNumberMatches) - Number(a.releaseNumberMatches));
}

const savedAlbumKey = (id: number) => `saved:${id}`;
const savedResultTarget = (id: number) => `saved-result-${id}`;
const numberSavedResultTarget = (id: number) => `number-saved-result-${id}`;
const catalogResultTarget = (album: DiscogsAlbum) => `catalog-result-${encodeURIComponent(catalogKey(album))}`;

function appendSearchPage(data: SearchResult, page: SearchResult) {
  const localIds = new Set(data.local.map(album => album.id));
  const catalogKeys = new Set(data.discogs.map(catalogKey));
  const newSaved = page.local.filter(album => !localIds.has(album.id));
  const newCatalog = page.discogs.filter(album => !catalogKeys.has(catalogKey(album)));
  return { newSaved, newCatalog, results: { ...page, local: [...data.local, ...newSaved], discogs: [...data.discogs, ...newCatalog] } };
}

function hasSearchAnchor(results: SearchResult, anchor: LookupAnchor) {
  if (anchor.kind === 'saved') return results.local.some(album => savedResultTarget(album.id) === anchor.target);
  if (anchor.target.startsWith('number-saved-result-')) {
    return savedCatalogNumberMatches(results.discogs).some(({ album }) => numberSavedResultTarget(album.id) === anchor.target);
  }
  return results.discogs.some(album => catalogResultTarget(album) === anchor.target);
}

function draftForSearch(query: string, detected?: ManualAlbumDraft): ManualAlbumDraft {
  const text = query.trim();
  const explicit = /^(.*?)\s+[–—-]\s+(.+)$/.exec(text);
  if (explicit) return { artist: explicit[1].slice(0, 255), album: explicit[2].slice(0, 255) };
  const artist = detected?.artist?.trim();
  if (artist && text.toLowerCase() === artist.toLowerCase()) return { artist };
  if (artist && text.toLowerCase().startsWith(`${artist.toLowerCase()} `)) {
    return { artist, album: text.slice(artist.length).trim().slice(0, 255) };
  }
  return { searchText: text.slice(0, 255) };
}

function AlbumCover({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false);
  // This decorative cover is paired with the album title and artist on every card.
  return src && !failed ? (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      className="size-full object-cover"
      onError={() => setFailed(true)}
    />
  ) : (
    <svg aria-hidden="true" className="size-10 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3" />
    </svg>
  );
}

function AlbumMeta({ title, artist, year, shelf, resultId, artworkUnverified, approximateMatchId }: {
  title: string; artist: string; year?: number; shelf?: Shelf; resultId?: string; artworkUnverified: boolean; approximateMatchId?: string;
}) {
  return (
    <div className="rh-album-meta p-3">
      <h3 id={resultId} tabIndex={resultId ? -1 : undefined} aria-describedby={approximateMatchId}
        className={`${shelf ? 'rh-result-heading' : 'line-clamp-2'} text-sm text-gray-900`} title={title}>{title}</h3>
      <p className={`mt-0.5 ${shelf ? '' : 'truncate'} text-xs`} title={artist}>{artist}</p>
      {(year || shelf) && <p className="rh-album-year text-xs">{[year, shelf && shelfLabel[shelf]].filter(Boolean).join(' · ')}</p>}
      {approximateMatchId && <p id={approximateMatchId} className="rh-approximate-match text-xs">Approximate match</p>}
      {artworkUnverified && <p className="rh-artwork-status">Unverified artwork</p>}
    </div>
  );
}

function SortControl({ sort, onChange, placement }: { sort: SortBy; onChange: (sort: SortBy) => void; placement?: 'shelf' }) {
  return (
    <div className={`ml-auto flex items-center gap-2${placement === 'shelf' ? ' rh-shelf-sort' : ''}`}>
      <label htmlFor="sort-select" className="text-sm text-gray-600">Sort</label>
      {placement === 'shelf' && <span className="rh-compact-sort-value" aria-hidden="true">{compactSortLabels[sort]}</span>}
      <select id="sort-select" value={sort} onChange={event => onChange(event.target.value as SortBy)}
        className="min-h-11 rounded-lg border border-gray-300 bg-white px-2.5">
        {Object.entries(sortLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </div>
  );
}

function SaveIssueNotice({ issue, issueKey, loadingAlbumId, onOpen }: {
  issue?: SaveIssue;
  issueKey: string;
  loadingAlbumId?: number;
  onOpen: (id: number, key: string) => void;
}) {
  if (!issue) return null;
  const id = issue.albumId;
  return (
    <div className="space-y-1">
      <p role="alert" className="text-sm text-red-600">{issue.message}</p>
      {id !== undefined && (
        <button type="button" autoFocus={!issue.stale} className={secondaryButton} disabled={loadingAlbumId !== undefined}
          onClick={() => onOpen(id, issueKey)}>
          {loadingAlbumId === id ? 'Opening album…' : issue.stale ? 'Open current album' : 'Open saved album'}
        </button>
      )}
    </div>
  );
}

function ShelfActions({ album, detailed = false, card = false, pending, issue, loadingAlbumId, onMove, onRemove, onOpenIssue }: {
  album: Album;
  detailed?: boolean;
  card?: boolean;
  pending?: SaveAction;
  issue?: SaveIssue;
  loadingAlbumId?: number;
  onMove: (album: Album, button: HTMLButtonElement, detailed: boolean) => Promise<void>;
  onRemove: (album: Album) => void;
  onOpenIssue: (id: number, key: string) => void;
}) {
  const inWishlist = album.status === 'wishlist';
  const moveLabel = inWishlist ? 'Move to Collection' : 'Move to Wishlist';
  const blocked = !!pending || !!issue?.stale;
  const move = (
    <button type="button" className={secondaryButton} aria-label={`${moveLabel} — ${album.title}`}
      aria-disabled={blocked} aria-busy={!!pending && pending !== 'remove'}
      onClick={event => void onMove(album, event.currentTarget, detailed)}>
      {pending && pending !== 'remove' ? 'Moving…' : moveLabel}
    </button>
  );
  const remove = (
    <button type="button" className="min-h-11 rounded-lg px-2 text-sm font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900"
      aria-label={`Remove from ${shelfLabel[album.status]} — ${album.title}`} aria-haspopup="dialog"
      aria-disabled={blocked} onClick={() => onRemove(album)}>
      Remove from {shelfLabel[album.status]}
    </button>
  );
  return (
    <div className={card ? 'rh-shelf-card-controls' : 'grid gap-1.5'}>
      {detailed ? <>{move}{remove}</> : (
        <>
          {inWishlist && move}
          <details className={card ? 'rh-shelf-card-menu' : 'min-w-0'} name={card ? 'shelf-card-actions' : undefined}
            onKeyDown={card ? event => {
              if (event.key !== 'Escape' || !event.currentTarget.open) return;
              event.preventDefault();
              event.currentTarget.open = false;
              event.currentTarget.querySelector('summary')?.focus();
            } : undefined}>
            <summary className={card ? 'rh-shelf-card-menu-trigger' : 'flex min-h-11 cursor-pointer items-center justify-between gap-1 rounded-lg px-1 text-xs font-semibold text-gray-600 hover:bg-gray-100'}
              title={card ? 'Shelf actions' : undefined} aria-label={`Shelf actions for ${savedCopyLabel(album)}`}>
              {card ? <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" />
              </svg> : <>
                Actions
                <svg aria-hidden="true" className="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                  <path strokeLinecap="round" strokeWidth="2" d="m6 9 6 6 6-6" />
                </svg>
              </>}
            </summary>
            <div className={card ? 'rh-shelf-card-menu-panel' : 'grid gap-1.5'}>{!inWishlist && move}{remove}</div>
          </details>
        </>
      )}
      <SaveIssueNotice issue={issue} issueKey={savedAlbumKey(album.id)} loadingAlbumId={loadingAlbumId} onOpen={onOpenIssue} />
    </div>
  );
}

function App() {
  const [initialSession] = useState(readSearchSession);
  const initialLookup = initialSession?.drafts[initialSession.mode];
  const [shelfRequest, setShelfRequest] = useState<ShelfRequest>({ view: initialSession?.shelf ?? 'collection', revision: 0 });
  const [shelfResult, setShelfResult] = useState<ShelfResult | null>(null);
  const [searchQuery, setSearchQuery] = useState(initialLookup?.query ?? '');
  const [searchScope, setSearchScope] = useState<SearchScope>(initialLookup?.scope ?? 'saved');
  const [showLookupOptions, setShowLookupOptions] = useState(false);
  const [exactNameActive, setExactNameActive] = useState(initialLookup?.exactName === true);
  const [addOrigin, setAddOrigin] = useState<AddSearchOrigin | undefined>(initialSession?.addOrigin);
  const [searchState, setSearchState] = useState<SearchState>({ status: 'idle' });
  const [catalogState, setCatalogState] = useState<SearchState>({ status: 'idle' });
  const [savedLoading, setSavedLoading] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [saveShelf, setSaveShelf] = useState<Shelf>(initialLookup?.destination ?? initialSession?.shelf ?? 'collection');
  const [loadingMore, setLoadingMore] = useState<Partial<Record<ResultKind, 'pending' | 'error'>>>({});
  const [loadedPage, setLoadedPage] = useState<LoadedPage>();
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [manualEntry, setManualEntry] = useState<{ draft: ManualAlbumDraft; shelf: Shelf; resumeDraft?: StoredManualAlbumDraft }>();
  const [detectedDraft, setDetectedDraft] = useState<ManualAlbumDraft>();
  const [pressingReview, setPressingReview] = useState<{ album: DiscogsAlbum; destination: Shelf; searchedNumber?: string }>();
  const [albumReview, setAlbumReview] = useState<AlbumReview>();
  const [recentCatalogSaves, setRecentCatalogSaves] = useState<Set<number>>(() => new Set());
  const [additionReceipts, setAdditionReceipts] = useState<CatalogAdditionRecovery[]>([]);
  const [barcodeLookup, setBarcodeLookup] = useState<{
    origin: 'add' | 'search'; destination: Shelf; initialBarcode?: string; unrecognizedSearchQuery: boolean;
  }>();
  const showBarcodeScanner = !!barcodeLookup;
  const [showImageUploader, setShowImageUploader] = useState(false);
  const [showDiscogsImporter, setShowDiscogsImporter] = useState(false);
  const [discogsImporting, setDiscogsImporting] = useState(false);
  const [selectedAlbum, setSelectedAlbum] = useState<Album | null>(null);
  const [detailBackToMatches, setDetailBackToMatches] = useState(false);
  const [restoredDetailShelf, setRestoredDetailShelf] = useState<Shelf>();
  const restoredDetailNotice = useRef<HTMLParagraphElement>(null);
  const [lookupShelfEdits, setLookupShelfEdits] = useState<LookupShelfEdits>({});
  const [lookupPressingEdits, setLookupPressingEdits] = useState<Partial<Record<number, SavedTitleMatch>>>({});
  const albumDetailOpener = useRef<HTMLButtonElement | null>(null);
  const [albumToRemove, setAlbumToRemove] = useState<Album | null>(null);
  const [detailMove, setDetailMove] = useState<DetailMove>();
  useEffect(() => {
    if (!detailMove || detailMove.undoing) return;
    const timer = window.setTimeout(() => setDetailMove(current => current === detailMove ? undefined : current),
      Math.max(0, Date.parse(detailMove.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [detailMove]);
  const [showSettings, setShowSettings] = useState(false);
  const [discogsConfigured, setDiscogsConfigured] = useState<boolean | null>(null);
  const [discogsCheckFailed, setDiscogsCheckFailed] = useState(false);
  const [pendingSaves, setPendingSaves] = useState<Partial<Record<string, SaveAction>>>({});
  const [saveErrors, setSaveErrors] = useState<Partial<Record<string, SaveIssue>>>({});
  const [loadingAlbumId, setLoadingAlbumId] = useState<number>();
  const [artworkRevisions, setArtworkRevisions] = useState<Partial<Record<number, string>>>({});
  const [libraryArtworkRevision, setLibraryArtworkRevision] = useState<number>();
  const [sortBy, setSortBy] = useState<SortBy>(() => {
    try {
      const saved = localStorage.getItem('albumSortBy');
      if (saved === 'artist' || saved === 'date') return saved;
    } catch {
      // The default sort is available without browser storage.
    }
    return 'title';
  });
  const inFlightSaves = useRef(new Set<string>());
  const openingSavedAlbum = useRef(false);
  const searchRequests = useRef<Partial<Record<ResultKind, SearchRequest>>>({});
  const pageRequests = useRef<Partial<Record<ResultKind, AbortController>>>({});
  const albumReviewRequest = useRef<AbortController>(null);
  const albumReviewOpener = useRef<HTMLButtonElement>(null);
  const lookupDrafts = useRef<Partial<Record<LookupMode, LookupDraft>>>({ ...initialSession?.drafts });
  const lookupAnchor = useRef(initialSession?.anchor);
  const resultOffsets = useRef<Record<ResultKind, number>>({ saved: 0, catalog: 0 });
  const libraryVersion = useRef(0);
  const latestQuery = useRef(initialLookup?.query ?? '');
  const latestScope = useRef<SearchScope>(initialLookup?.scope ?? 'saved');
  const nameCatalogDestination = useRef<Shelf>(initialSession?.nameCatalogDestination);
  const exactNameSubmitted = useRef(initialLookup?.exactName === true);
  const searchSort = useRef(sortBy);
  const searchInput = useRef<HTMLInputElement>(null);
  const pressingReviewOpener = useRef<HTMLButtonElement>(null);
  const pressingReviewFallback = useRef<HTMLElement>(null);
  const catalogHeading = useRef<HTMLHeadingElement>(null);
  const savedHeading = useRef<HTMLHeadingElement>(null);
  const activeShelfButton = useRef<HTMLButtonElement>(null);
  const returnFocusShelf = useRef<Shelf>(undefined);
  const removalHistory = useRef<RemovalHistoryHandle>(null);
  const additionRecovery: CatalogAdditionControls = {
    receipts: additionReceipts,
    record: (album, receipt) => removalHistory.current?.recordAddition(album, receipt),
    undo: (id, token) => removalHistory.current?.undoAddition(id, token) ?? Promise.resolve(false),
  };

  const viewMode = shelfRequest.view;
  const currentShelf = shelfResult?.request.view === viewMode &&
    (shelfResult.status === 'ready' || shelfResult.request.revision === shelfRequest.revision)
    ? shelfResult
    : null;

  useEffect(() => {
    try {
      localStorage.setItem('albumSortBy', sortBy);
    } catch {
      // Sorting stays available for the current page.
    }
  }, [sortBy]);

  useEffect(() => {
    const controller = new AbortController();
    api.getAlbums(shelfRequest.view, controller.signal)
      .then(({ albums }) => {
        if (!controller.signal.aborted) setShelfResult({ request: shelfRequest, status: 'ready', albums });
      })
      .catch(() => {
        if (!controller.signal.aborted) setShelfResult({ request: shelfRequest, status: 'error' });
      });
    return () => controller.abort();
  }, [shelfRequest]);

  useEffect(() => {
    let active = true;
    api.checkDiscogsConfig()
      .then(config => {
        if (active) setDiscogsConfigured(config.configured);
      })
      .catch(() => {
        if (active) setDiscogsCheckFailed(true);
      });
    return () => { active = false; };
  }, []);

  useLayoutEffect(() => {
    if (loadedPage?.resuming) {
      if (savedLoading || catalogLoading) return;
      const doc = searchInput.current?.ownerDocument;
      if (doc && doc.activeElement === doc.body) doc.getElementById(loadedPage.target)?.focus();
      return;
    }
    if (!loadedPage?.trigger) return;
    const { target, trigger } = loadedPage;
    const doc = trigger.ownerDocument;
    if (doc.activeElement === trigger || (!trigger.isConnected && doc.activeElement === doc.body)) {
      doc.getElementById(target)?.focus();
    }
  }, [loadedPage, savedLoading, catalogLoading]);

  useLayoutEffect(() => {
    if (returnFocusShelf.current !== viewMode || searchQuery || addOrigin) return;
    returnFocusShelf.current = undefined;
    activeShelfButton.current?.focus();
  }, [addOrigin, searchQuery, viewMode]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.code !== 'KeyF' || !event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
      const source = event.target;
      if (source instanceof Element && source.closest('input, textarea, select, [contenteditable], dialog')) return;
      if (!searchInput.current || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      searchInput.current.focus();
    };
    window.addEventListener?.('keydown', shortcut);
    return () => window.removeEventListener?.('keydown', shortcut);
  }, []);

  const refreshShelf = () => {
    libraryVersion.current += 1;
    setShelfRequest(request => ({ ...request, revision: request.revision + 1 }));
  };

  const searchResults = (query: string, signal: AbortSignal, kind: ResultKind, scope: SearchScope, offset: number, sort: SortBy) => (
    scope === 'catalog-number' && kind === 'catalog'
      ? api.searchCatalogNumber(query, signal, offset)
      : api.search(query, signal, kind, kind === 'saved' ? searchShelf(scope) : undefined, offset, sort)
  );

  const runSearch = (value: string, { delay = 0, keepResults = false, only, retryFrom, resumeAt }: {
    delay?: number; keepResults?: boolean; only?: ResultKind; retryFrom?: HTMLButtonElement; resumeAt?: LookupAnchor;
  } = {}) => {
    const query = value.trim();
    const scope = latestScope.current;
    const sort = searchSort.current;
    const exactName = isSingleCharacterName(query, scope);
    const canSearch = exactName ? exactNameSubmitted.current : query.length >= 2;
    const partialKind = canSearch && (!exactName || only === 'saved') ? only : undefined;
    const kinds = partialKind ? [partialKind] : resultKinds;
    for (const kind of kinds) {
      cancelSearch(searchRequests.current[kind]);
      delete searchRequests.current[kind];
      pageRequests.current[kind]?.abort();
      delete pageRequests.current[kind];
      resultOffsets.current[kind] = 0;
    }
    setLoadingMore(current => partialKind ? { ...current, [partialKind]: undefined } : {});
    setLoadedPage(undefined);
    if (!canSearch) {
      setSearchState({ status: 'idle' });
      setCatalogState({ status: 'idle' });
      setSavedLoading(false);
      setCatalogLoading(false);
      return;
    }

    for (const kind of kinds) {
      const setResult = kind === 'saved' ? setSearchState : setCatalogState;
      const setLoading = kind === 'saved' ? setSavedLoading : setCatalogLoading;
      if ((kind === 'catalog' && (exactName || !searchesCatalog(scope))) || (kind === 'saved' && scope === 'catalog-number')) {
        setResult({ status: 'idle' });
        setLoading(false);
        continue;
      }

      const request: SearchRequest = { controller: new AbortController() };
      searchRequests.current[kind] = request;
      if (!keepResults) setResult({ status: 'pending' });
      setLoading(true);

      const fetchResults = async () => {
        try {
          let results = await searchResults(query, request.controller.signal, kind, scope, 0, sort);
          if (resumeAt?.kind === kind) {
            // Rebuild a small window of previously viewed pages without retaining their contents.
            for (let page = 0; page < 4 && !request.controller.signal.aborted && !hasSearchAnchor(results, resumeAt); page++) {
              const offset = results.nextOffset;
              if (offset === undefined || offset > resumeAt.throughOffset || results.errors?.length) break;
              const next = await searchResults(query, request.controller.signal, kind, scope, offset, sort).catch(() => undefined);
              if (!next || next.errors?.length || request.controller.signal.aborted) break;
              results = appendSearchPage(results, next).results;
              resultOffsets.current[kind] = offset;
            }
            if (!request.controller.signal.aborted && hasSearchAnchor(results, resumeAt)) {
              setLoadedPage({ target: resumeAt.target, message: 'Search resumed at your last result.', resuming: true });
            } else if (lookupAnchor.current === resumeAt && !request.controller.signal.aborted) {
              lookupAnchor.current = undefined;
            }
          }
          if (request.controller.signal.aborted) return;
          if (!results.errors?.length && retryFrom && retryFrom.ownerDocument.activeElement === retryFrom) {
            const heading = kind === 'catalog' ? catalogHeading : savedHeading;
            // The retry button is about to disappear. Use a stable destination only if it still has focus.
            (heading.current ?? searchInput.current)?.focus({ preventScroll: true });
          }
          setResult({ status: 'ready', results });
        } catch {
          if (!request.controller.signal.aborted) setResult({ status: 'error' });
        } finally {
          if (searchRequests.current[kind] === request) {
            delete searchRequests.current[kind];
            setLoading(false);
          }
        }
      };
      if (delay) request.timer = window.setTimeout(() => void fetchResults(), delay);
      else void fetchResults();
    }
  };

  const loadMore = async (kind: ResultKind, data: SearchResult, offset: number, trigger?: HTMLButtonElement) => {
    if (pageRequests.current[kind] || searchRequests.current[kind]) return;
    const request = new AbortController();
    pageRequests.current[kind] = request;
    setLoadingMore(current => ({ ...current, [kind]: 'pending' }));
    const scope = latestScope.current;
    const setResults = kind === 'saved' ? setSearchState : setCatalogState;
    try {
      const page = await searchResults(latestQuery.current.trim(), request.signal, kind, scope, offset, searchSort.current);
      if (request.signal.aborted) return;
      if (page.errors?.length) throw new Error('Search continuation unavailable');
      const { newSaved, newCatalog } = appendSearchPage(data, page);
      const count = kind === 'saved' ? newSaved.length : newCatalog.length;
      const target = kind === 'saved'
        ? (newSaved[0] ? savedResultTarget(newSaved[0].id) : 'saved-results-title')
        : (newCatalog[0] ? catalogResultTarget(newCatalog[0]) : 'catalog-results-title');
      const stillFocused = trigger?.ownerDocument.activeElement === trigger;
      resultOffsets.current[kind] = offset;
      setLoadedPage({ target, trigger: stillFocused ? trigger : undefined,
        message: count ? `Loaded ${count} more ${kind} ${count === 1 ? 'match' : 'matches'}.` : `No more ${kind} matches on this page.` });
      setResults(current => {
        if (current.status !== 'ready' || current.results.nextOffset !== offset) return current;
        return { status: 'ready', results: { ...page,
          local: [...current.results.local, ...newSaved], discogs: [...current.results.discogs, ...newCatalog] } };
      });
      setLoadingMore(current => ({ ...current, [kind]: undefined }));
    } catch {
      if (!request.signal.aborted) setLoadingMore(current => ({ ...current, [kind]: 'error' }));
    } finally {
      if (pageRequests.current[kind] === request) delete pageRequests.current[kind];
    }
  };

  const setExactName = (active: boolean) => {
    exactNameSubmitted.current = active;
    setExactNameActive(active);
  };

  const changeSearch = (value: string) => {
    lookupAnchor.current = undefined;
    setShowLookupOptions(false);
    if (value.trim() !== latestQuery.current.trim()) setExactName(false);
    latestQuery.current = value;
    setSearchQuery(value);
    if (!value.trim()) setDetectedDraft(undefined);
    setSaveErrors({});
    runSearch(value, { delay: 400 });
  };

  const showShelf = (view: Shelf) => {
    setShelfRequest(request => request.view === view ? request : { view, revision: request.revision + 1 });
  };

  const changeScope = (scope: SearchScope, destination?: Shelf) => {
    const previous = latestScope.current;
    if (searchesCatalog(scope) && (!searchesCatalog(previous) || destination)) setSaveShelf(destination ?? viewMode);
    if (previous === scope) return;
    if (lookupMode(previous) === 'name' && searchesCatalog(previous) && !searchesCatalog(scope)) {
      nameCatalogDestination.current = saveShelf;
    }
    lookupAnchor.current = undefined;
    latestScope.current = scope;
    setSearchScope(scope);
    const withinNameSearch = lookupMode(previous) === 'name' && lookupMode(scope) === 'name';
    const only = !withinNameSearch ? undefined
      : searchShelf(previous) === searchShelf(scope) ? 'catalog'
      : searchesCatalog(previous) === searchesCatalog(scope) ? 'saved' : undefined;
    runSearch(latestQuery.current, { only });
  };

  const focusSearch = () => {
    window.requestAnimationFrame(() => searchInput.current?.focus());
  };

  const openBarcodeLookup = (origin: 'add' | 'search') => {
    setLookupShelfEdits({});
    setLookupPressingEdits({});
    const fromSearch = origin === 'search';
    const destination = fromSearch && searchesCatalog(latestScope.current) ? saveShelf : viewMode;
    const query = fromSearch ? latestQuery.current.trim() : '';
    const barcode = barcodeFromSearch(query);
    setBarcodeLookup({
      origin,
      destination,
      initialBarcode: fromSearch ? barcode ?? '' : undefined,
      unrecognizedSearchQuery: !!query && !barcode,
    });
  };

  const parkLookupDraft = (mode: LookupMode) => {
    lookupDrafts.current[mode] = {
      scope: latestScope.current, query: latestQuery.current, destination: saveShelf,
      ...(exactNameSubmitted.current ? { exactName: true } : {}),
      cache: { saved: searchState, catalog: catalogState, detected: detectedDraft,
        sort: searchSort.current, savedLoading, catalogLoading, pages: loadingMore,
        offsets: { ...resultOffsets.current }, libraryVersion: libraryVersion.current },
    };
  };

  const changeLookupMethod = (method: LookupMode, nameScope?: NameSearchScope, destination?: Shelf) => {
    setShowLookupOptions(false);
    const previous = lookupMode(latestScope.current);
    if (method === previous) {
      if (nameScope) changeScope(nameScope);
      focusSearch();
      return;
    }
    const defaultDestination = destination ?? (searchesCatalog(latestScope.current) ? saveShelf : viewMode);
    parkLookupDraft(previous);
    lookupAnchor.current = undefined;
    runSearch(''); // Cancel requests for the method being parked, including pagination.
    const draft = lookupDrafts.current[method];
    const cache = draft?.cache;
    const scope = nameScope ?? draft?.scope ?? (method === 'name' ? 'saved' : 'catalog-number');
    const query = draft?.query ?? '';
    latestScope.current = scope;
    latestQuery.current = query;
    setExactName(draft?.exactName === true);
    setSearchScope(scope);
    setSearchQuery(query);
    setSaveShelf(draft?.scope === scope ? draft.destination : defaultDestination);
    setDetectedDraft(cache?.detected);
    setSaveErrors({});
    if (cache && cache.libraryVersion === libraryVersion.current && draft.scope === scope && cache.sort === searchSort.current) {
      resultOffsets.current = { ...cache.offsets };
      setSearchState(cache.saved);
      setCatalogState(cache.catalog);
      for (const kind of resultKinds) {
        const wasLoading = kind === 'saved' ? cache.savedLoading : cache.catalogLoading;
        const previousState = kind === 'saved' ? cache.saved : cache.catalog;
        if (wasLoading) runSearch(query, { only: kind, keepResults: previousState.status === 'ready' });
        else if (cache.pages[kind] === 'error') setLoadingMore(current => ({ ...current, [kind]: 'error' }));
      }
    } else if (query.trim()) {
      runSearch(query);
    }
    focusSearch();
  };

  const returnToShelf = () => {
    returnFocusShelf.current = addOrigin?.shelf ?? viewMode;
    if (addOrigin || latestScope.current === 'catalog-number') {
      if (addOrigin && latestScope.current === 'catalog-number') parkLookupDraft('catalog-number');
      const scope = addOrigin?.scope ?? 'saved';
      latestScope.current = scope;
      setSearchScope(scope);
      if (addOrigin) {
        setSaveShelf(addOrigin.destination);
        showShelf(addOrigin.shelf);
      }
    }
    changeSearch('');
    setAddOrigin(undefined);
  };

  const startAddSearch = (method: LookupMode, destination?: Shelf) => {
    if (!addOrigin) {
      const scope = latestScope.current;
      const parked = lookupDrafts.current.name;
      const nameScope = scope === 'catalog-number' ? parked?.scope ?? 'saved' : scope;
      setAddOrigin({ shelf: viewMode, scope: nameScope === 'catalog-number' ? 'saved' : nameScope,
        destination: scope === 'catalog-number' ? parked?.destination ?? viewMode : saveShelf });
    }
    changeLookupMethod(method, method === 'name' ? 'catalog' : undefined, destination);
  };

  const anchorAt = (element?: HTMLElement | null): LookupAnchor | undefined => {
    const kind = element?.dataset.lookupResult;
    const target = element?.dataset.lookupTarget;
    if (target && (kind === 'saved' || kind === 'catalog')) return { kind, target, throughOffset: resultOffsets.current[kind] };
  };

  const persistLookup = () => {
    const mode = lookupMode(searchScope);
    const drafts: Partial<Record<LookupMode, LookupNavigation>> = {};
    for (const method of ['name', 'catalog-number'] as const) {
      const draft = lookupDrafts.current[method];
      if (draft) drafts[method] = { scope: draft.scope, query: draft.query, destination: draft.destination,
        ...(draft.exactName ? { exactName: true } : {}) };
    }
    drafts[mode] = { scope: searchScope, query: searchQuery, destination: saveShelf,
      ...(exactNameSubmitted.current ? { exactName: true } : {}) };
    writeSearchSession({ mode, drafts, shelf: viewMode, nameCatalogDestination: nameCatalogDestination.current,
      addOrigin, anchor: lookupAnchor.current });
  };

  const rememberLookupResult = (target: EventTarget) => {
    const anchor = anchorAt((target as Element).closest?.<HTMLElement>('[data-lookup-result]'));
    if (!anchor || (lookupAnchor.current?.target === anchor.target && lookupAnchor.current.throughOffset === anchor.throughOffset)) return;
    lookupAnchor.current = anchor;
    persistLookup();
  };

  const persistCurrentLookup = useEffectEvent((capturePosition = false) => {
    const doc = searchInput.current?.ownerDocument;
    if (capturePosition && doc && !doc.querySelector('dialog[open]')) {
      const center = window.innerHeight / 2;
      let closest: HTMLElement | undefined;
      let distance = Infinity;
      for (const element of doc.querySelectorAll<HTMLElement>('[data-lookup-result]')) {
        const rect = element.getBoundingClientRect();
        if (rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
        const candidateDistance = Math.abs((rect.top + rect.bottom) / 2 - center);
        if (candidateDistance >= distance) continue;
        closest = element;
        distance = candidateDistance;
      }
      lookupAnchor.current = anchorAt(closest) ?? lookupAnchor.current;
    }
    persistLookup();
  });

  useEffect(() => {
    persistCurrentLookup();
  }, [addOrigin, saveShelf, searchQuery, searchScope, viewMode]);

  const requeryInitialLookup = useEffectEvent(() => {
    if (initialLookup?.query.trim()) runSearch(initialLookup.query, { resumeAt: initialSession?.anchor });
  });

  useEffect(() => {
    let mounted = true;
    const searches = searchRequests.current;
    const pages = pageRequests.current;
    queueMicrotask(() => { if (mounted) requeryInitialLookup(); });
    const onPageHide = () => persistCurrentLookup(true);
    window.addEventListener?.('pagehide', onPageHide);
    return () => {
      mounted = false;
      window.removeEventListener?.('pagehide', onPageHide);
      for (const request of Object.values(searches)) cancelSearch(request);
      for (const request of Object.values(pages)) request.abort();
      albumReviewRequest.current?.abort();
    };
  }, []);

  const openNameSearch = (query?: string, draft?: ManualAlbumDraft, destination?: Shelf) => {
    if (latestScope.current === 'catalog-number') changeLookupMethod('name', 'catalog');
    if (query) {
      if (!searchesCatalog(latestScope.current) || destination) setSaveShelf(destination ?? viewMode);
      latestScope.current = 'catalog';
      setSearchScope('catalog');
      changeSearch(query);
      setDetectedDraft(draft);
    } else {
      changeScope('catalog', destination);
      setDetectedDraft(undefined);
    }
    focusSearch();
  };

  const refreshLibrary = (updatedArtwork?: Album) => {
    if (updatedArtwork) {
      const revision = updatedArtwork.local_cover_path ?? updatedArtwork.cover_image_url ?? 'no-artwork';
      setArtworkRevisions(prev => ({ ...prev, [updatedArtwork.id]: revision }));
    }
    refreshShelf();
    if (latestQuery.current.trim()) runSearch(latestQuery.current, { keepResults: true });
  };

  const reflectArtwork = (updatedArtwork?: Album) => {
    if (updatedArtwork) {
      const { id, cover_image_url, local_cover_path, cover_art_fetched, cover_art_provenance } = updatedArtwork;
      setSelectedAlbum(current => current?.id === id
        ? { ...current, cover_image_url, local_cover_path, cover_art_fetched, cover_art_provenance } : current);
    }
    refreshLibrary(updatedArtwork);
  };

  const updateSearchMembership = (albumId: number, status: Shelf, addition?: { key: string; album: Album }) => {
    setSearchState(current => {
      if (current.status !== 'ready') return current;
      const shelf = searchShelf(latestScope.current);
      const local = current.results.local.map(album => album.id === albumId ? { ...album, status } : album);
      const withAddition = addition && !local.some(album => album.id === albumId)
        ? sortAlbums([...local, addition.album], searchSort.current) : local;
      return {
        status: 'ready',
        results: { ...current.results, local: shelf ? withAddition.filter(album => album.status === shelf) : withAddition },
      };
    });
    setCatalogState(current => {
      if (current.status !== 'ready') return current;
      return {
        status: 'ready',
        results: {
          ...current.results,
          discogs: current.results.discogs.map(match => {
            if (addition && catalogKey(match) === addition.key) {
              const exact = match.discogsListing === 'release' && match.discogsId > 0 && match.discogsId === addition.album.discogs_id;
              return { ...match, existingAlbumId: albumId, existingMatch: exact ? 'release' : 'title',
                inCollection: status === 'collection', inWishlist: status === 'wishlist',
                titleMatches: exact ? undefined : [addition.album] };
            }
            if (match.titleMatches?.some(album => album.id === albumId)) {
              const titleMatches = match.titleMatches.map(album => album.id === albumId ? { ...album, status } : album);
              return { ...match, titleMatches, inCollection: titleMatches.some(album => album.status === 'collection'),
                inWishlist: titleMatches.some(album => album.status === 'wishlist') };
            }
            if (match.existingAlbumId === albumId) {
              return { ...match, inCollection: status === 'collection', inWishlist: status === 'wishlist' };
            }
            return match;
          }),
        },
      };
    });
  };

  const reflectSavedPressing = (album: Album) => {
    libraryVersion.current += 1;
    if (showBarcodeScanner || showImageUploader) setLookupPressingEdits(current => ({ ...current, [album.id]: album }));
    const replace = (current: Album) => current.id === album.id ? { ...current, discogs_id: album.discogs_id, catalog_listing: album.catalog_listing } : current;
    setShelfResult(current => current?.status === 'ready' ? { ...current, albums: current.albums.map(replace) } : current);
    setSelectedAlbum(current => current && replace(current));
    setAlbumReview(current => current?.album.id === album.id ? { ...current, album: replace(current.album) } : current);
    setSearchState(current => current.status === 'ready' ? {
      ...current, results: { ...current.results, local: current.results.local.map(replace) },
    } : current);
    setCatalogState(current => current.status === 'ready' ? {
      ...current,
      results: { ...current.results, discogs: current.results.discogs.map(match => {
        const copies = match.titleMatches ?? [];
        if (match.existingAlbumId !== album.id && !copies.some(copy => copy.id === album.id)) return match;
        const titleMatches = copies.length ? copies.map(copy => copy.id === album.id ? album : copy) : [album];
        const exactCopy = match.discogsListing === 'release' && titleMatches.find(copy => copy.discogs_id === match.discogsId);
        return {
          ...match,
          existingAlbumId: exactCopy ? exactCopy.id : titleMatches.length === 1 ? titleMatches[0].id : null,
          existingMatch: exactCopy ? 'release' : 'title',
          inCollection: exactCopy ? exactCopy.status === 'collection' : titleMatches.some(copy => copy.status === 'collection'),
          inWishlist: exactCopy ? exactCopy.status === 'wishlist' : titleMatches.some(copy => copy.status === 'wishlist'),
          titleMatches,
        };
      }) },
    } : current);
  };

  const updateSavedPressing = async <T extends { album: Album }>(id: number, request: () => Promise<T>): Promise<T> => {
    try {
      const result = await request();
      reflectSavedPressing(result.album);
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        const latest = await api.getAlbum(id).catch(() => undefined);
        if (latest) reflectSavedPressing(latest.album);
      }
      throw error;
    }
  };

  const confirmSavedPressing: SavePressing = async (copy, releaseId) => {
    const result = await updateSavedPressing(copy.id, () => api.updatePressing(copy.id, releaseId, copy.discogs_id ?? null));
    if (result.expiresAt) removalHistory.current?.recordPressing(result.album, result);
    return result;
  };

  const undoSavedPressing: UndoPressing = async (copy, undoToken) => {
    try {
      const { album } = await updateSavedPressing(copy.id, () => api.undoPressing(copy.id, undoToken));
      removalHistory.current?.forgetPressing(copy.id, undoToken);
      return album;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 400 || error.status === 404 || error.status === 409)) {
        removalHistory.current?.forgetPressing(copy.id, undoToken);
      }
      throw error;
    }
  };

  const closeAlbumReview = () => {
    albumReviewRequest.current?.abort();
    if (albumReview?.removed && selectedAlbum?.id === albumReview.album.id) setSelectedAlbum(null);
    setAlbumReview(undefined);
  };

  const reviewSavedAlbum = async (album: Album, opener?: HTMLButtonElement) => {
    if (opener) albumReviewOpener.current = opener;
    albumReviewRequest.current?.abort();
    const controller = new AbortController();
    albumReviewRequest.current = controller;
    setAlbumReview({ album, status: 'pending', choices: [] });
    try {
      const result = await api.search(`${album.artist_name} ${album.title}`, controller.signal, 'catalog', undefined, 0);
      if (controller.signal.aborted) return;
      const choices = savedPressingChoices(album, result.discogs);
      setAlbumReview({ album, status: choices.length || !result.errors?.length ? 'ready' : 'error', choices });
    } catch {
      if (!controller.signal.aborted) setAlbumReview({ album, status: 'error', choices: [] });
    }
  };

  const saveRecord = async (key: string, action: SaveAction, save: () => Promise<void>, savedId?: number) => {
    if (inFlightSaves.current.has(key) || saveErrors[key]?.stale) return false;
    inFlightSaves.current.add(key);
    setPendingSaves(prev => ({ ...prev, [key]: action }));
    setSaveErrors(prev => ({ ...prev, [key]: undefined }));
    try {
      await save();
      refreshShelf();
      // A search that started before this save can carry the old membership. Deletion always needs a
      // refresh because there may be other saved records matching the same catalog result.
      if (Object.keys(searchRequests.current).length || Object.keys(pageRequests.current).length || action === 'remove' || searchShelf(latestScope.current)) {
        runSearch(latestQuery.current, { keepResults: true });
      }
      return true;
    } catch (error) {
      const conflict = error instanceof Error && 'status' in error && error.status === 409;
      const duplicateId = conflict && 'existingAlbumId' in error && typeof error.existingAlbumId === 'number'
        ? error.existingAlbumId : undefined;
      const issue: SaveIssue = conflict
        ? savedId !== undefined
          ? { message: 'This album’s shelf changed. Open the current record before trying again.', albumId: savedId, stale: true }
          : { message: 'This album is already saved.', albumId: duplicateId }
        : { message: error instanceof Error ? error.message : 'Could not save this change. Try again.' };
      setSaveErrors(prev => ({ ...prev, [key]: issue }));
      return false;
    } finally {
      inFlightSaves.current.delete(key);
      setPendingSaves(prev => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const handleCatalogAdd = async (album: DiscogsAlbum, destination: Shelf, confirmed?: DiscogsAlbum) => {
    const key = catalogKey(album);
    const query = latestQuery.current.trim();
    const saved = await saveRecord(key, destination, async () => {
      const { album: saved, undoToken, expiresAt } = await api.addAlbum({
        artist: album.artist,
        album: album.album,
        year: catalogSource(album)?.kind === 'album' ? album.year : undefined,
        coverImageUrl: confirmed?.coverImageUrl ?? album.coverImageUrl,
        ...(confirmed ? catalogSaveReference(confirmed) : catalogAlbumReference(album)),
        applyCatalogReference: true,
        allowUndo: true,
        status: destination,
      });
      if (undoToken && expiresAt) removalHistory.current?.recordAddition(saved, { undoToken, expiresAt });
      setRecentCatalogSaves(current => new Set(current).add(saved.id));
      updateSearchMembership(saved.id, saved.status, latestQuery.current.trim() === query ? { key, album: saved } : undefined);
    });
    if (saved) toast.success(`“${album.album}” added to ${shelfLabel[destination]}.`);
    return saved;
  };

  const openPressingReview = (album: DiscogsAlbum, destination: Shelf, opener: HTMLButtonElement) => {
    const key = catalogKey(album);
    setSaveErrors(current => ({ ...current, [key]: undefined }));
    pressingReviewOpener.current = opener;
    pressingReviewFallback.current = opener.closest('article')?.querySelector('[data-catalog-primary]') ?? searchInput.current;
    setPressingReview({ album, destination,
      searchedNumber: latestScope.current === 'catalog-number' || album.catalogNumberMatch === 'exact' ? latestQuery.current.trim() : undefined });
  };

  const saveReviewedAlbum = async (release?: DiscogsAlbum) => {
    if (!pressingReview || !await handleCatalogAdd(pressingReview.album, pressingReview.destination, release)) return false;
    window.requestAnimationFrame(() => {
      const target = pressingReviewFallback.current;
      (target?.isConnected ? target : searchInput.current)?.focus();
    });
    return true;
  };

  const excludeFromShelf = (albumId: number, keepOn?: Shelf) => {
    setShelfResult(current => current?.status === 'ready' && current.request.view !== keepOn
      ? { ...current, albums: current.albums.filter(album => album.id !== albumId) }
      : current);
  };

  const reflectShelfMove = (albumId: number, to: Shelf) => {
    excludeFromShelf(albumId, to);
    updateSearchMembership(albumId, to);
    if (showBarcodeScanner || showImageUploader) setLookupShelfEdits(current => ({ ...current, [albumId]: to }));
  };

  const moveRecord = async (move: ShelfMove, stayInDetails = false) => {
    const { albumId, from, to } = move;
    let receipt: Awaited<ReturnType<typeof api.updateStatus>> | undefined;
    const saved = await saveRecord(savedAlbumKey(albumId), to === 'collection' ? 'move' : 'wishlist', async () => {
      receipt = await api.updateStatus(albumId, to, from);
      reflectShelfMove(albumId, to);
    }, albumId);
    if (!saved) return false;

    removalHistory.current?.recordMove(move, receipt);
    const expiresAt = receipt?.expiresAt;
    setDetailMove(current => stayInDetails && expiresAt ? { ...move, expiresAt }
      : current?.albumId === albumId ? undefined : current);
    return true;
  };

  const moveWishlistAlbum = (albumId: number, title: string) =>
    moveRecord({ albumId, title, from: 'wishlist', to: 'collection' });

  const moveLookupAlbum = async (albumId: number, title: string) => {
    const moved = await moveWishlistAlbum(albumId, title);
    if (!moved) toast.error('Could not move the album. Check its current shelf and try again.');
    return moved;
  };

  const moveScannedAlbum = async (albumId: number, title: string) => {
    const moved = await moveLookupAlbum(albumId, title);
    if (moved) window.requestAnimationFrame(() => removalHistory.current?.focusMove(albumId));
    return moved;
  };

  const undoShelfMove = (albumId: number) => removalHistory.current?.undoMove(albumId) ?? Promise.resolve(false);

  const openManualEntry = () => setManualEntry({
    draft: searchActive && searchScope !== 'catalog-number' ? draftForSearch(searchQuery, detectedDraft) : {},
    shelf: searchActive ? (searchesCatalog(searchScope) ? saveShelf : searchShelf(searchScope) ?? viewMode) : viewMode,
  });

  const showAlbumDetails = (album: Album, opener?: HTMLButtonElement, backToMatches = false) => {
    albumDetailOpener.current = opener ?? null;
    setDetailBackToMatches(backToMatches);
    setRestoredDetailShelf(undefined);
    setDetailMove(undefined);
    setSelectedAlbum(album);
  };

  const forgetSavedCopy = (albumId: number) => {
    removalHistory.current?.forgetAlbumChanges(albumId);
    setDetailMove(current => current?.albumId === albumId ? undefined : current);
    if (showBarcodeScanner || showImageUploader) {
      setLookupShelfEdits(current => ({ ...current, [albumId]: null }));
    }
    excludeFromShelf(albumId);
    setSearchState(current => current.status === 'ready'
      ? { ...current, results: { ...current.results, local: current.results.local.filter(album => album.id !== albumId) } }
      : current);
    setCatalogState(current => current.status === 'ready' ? {
      ...current,
      results: { ...current.results, discogs: current.results.discogs.map(match => {
        if (match.existingAlbumId !== albumId && !match.titleMatches?.some(copy => copy.id === albumId)) return match;
        const updated = applyLookupShelfEdits({
          ...match, existingStatus: match.inCollection ? 'collection' as const : match.inWishlist ? 'wishlist' as const : undefined,
        }, { [albumId]: null });
        return {
          ...match, existingMatch: updated.existingMatch, existingAlbumId: updated.existingAlbumId, titleMatches: updated.titleMatches,
          inCollection: updated.existingStatus === 'collection' || updated.titleMatches?.some(copy => copy.status === 'collection'),
          inWishlist: updated.existingStatus === 'wishlist' || updated.titleMatches?.some(copy => copy.status === 'wishlist'),
        };
      }) },
    } : current);
  };

  const pressingCopyRemoved = (albumId: number) => {
    forgetSavedCopy(albumId);
    setAlbumReview(current => current?.album.id === albumId ? { ...current, removed: true } : current);
    refreshShelf();
  };

  const openSavedAlbum = async (albumId: number, {
    closeLookup, issueKey, opener, fromLookup, inlineError,
  }: {
    closeLookup?: () => void;
    issueKey?: string;
    opener?: HTMLButtonElement;
    fromLookup?: boolean;
    inlineError?: boolean;
  } = {}): Promise<SavedAlbumOutcome> => {
    if (openingSavedAlbum.current) return 'unavailable';
    openingSavedAlbum.current = true;
    setLoadingAlbumId(albumId);
    try {
      const { album } = await api.getAlbum(albumId);
      if (opener && !opener.isConnected) return 'unavailable';
      closeLookup?.();
      if (issueKey && selectedAlbum?.id === albumId) setSelectedAlbum(album);
      else showAlbumDetails(album, opener, fromLookup);
      if (issueKey || saveErrors[savedAlbumKey(albumId)]?.stale) {
        setAlbumToRemove(current => current?.id === albumId ? null : current);
        setDetailMove(current => current?.albumId === albumId ? undefined : current);
        setSaveErrors(current => ({ ...current, [issueKey ?? savedAlbumKey(albumId)]: undefined }));
        refreshLibrary();
      }
      return 'opened';
    } catch (error) {
      const missing = error instanceof Error && 'status' in error && error.status === 404;
      if (fromLookup && missing) {
        forgetSavedCopy(albumId);
        refreshShelf();
        if (!inlineError) toast.error('This album is no longer saved.');
        return 'removed';
      }
      if (issueKey && missing) {
        setAlbumToRemove(current => current?.id === albumId ? null : current);
        setSelectedAlbum(current => current?.id === albumId ? null : current);
        forgetSavedCopy(albumId);
        setSaveErrors(current => ({ ...current, [issueKey]: undefined }));
        refreshLibrary();
        toast.error('This album is no longer saved.');
        focusSearch();
      } else if (!inlineError) {
        toast.error('Could not open this saved album. Try again.');
      }
      return 'unavailable';
    } finally {
      openingSavedAlbum.current = false;
      setLoadingAlbumId(undefined);
    }
  };

  const inspectSavedAlbum: OpenSavedAlbum = (id, opener, inlineError) =>
    openSavedAlbum(id, { opener, inlineError, fromLookup: true });

  const moveAlbum = async (album: Album, button: HTMLButtonElement, fromDetails: boolean) => {
    const hadFocus = button.ownerDocument.activeElement === button;
    const to = album.status === 'collection' ? 'wishlist' : 'collection';
    const saved = await moveRecord({ albumId: album.id, title: album.title, from: album.status, to }, fromDetails && detailBackToMatches);
    if (!saved) return;

    if (fromDetails && detailBackToMatches) {
      setRestoredDetailShelf(undefined);
      setSelectedAlbum(current => current?.id === album.id ? { ...current, status: to } : current);
      return;
    }
    if (fromDetails) setSelectedAlbum(current => current?.id === album.id ? null : current);
    if (hadFocus || fromDetails) {
      window.requestAnimationFrame(() => {
        removalHistory.current?.focusMove(album.id);
      });
    }
  };

  const undoDetailMove = async (move: DetailMove) => {
    if (move.undoing) return;
    setDetailMove({ ...move, undoing: true, issue: undefined });
    if (!await undoShelfMove(move.albumId)) {
      setDetailMove(current => current?.albumId === move.albumId ? { ...current, undoing: false, issue: 'Couldn’t undo this move. Check Recent library changes after closing this album.' } : current);
      return;
    }
    setRestoredDetailShelf(move.from);
    window.requestAnimationFrame(() => restoredDetailNotice.current?.focus({ preventScroll: true }));
  };

  const closeRemoval = () => {
    if (!albumToRemove || loadingAlbumId === albumToRemove.id || inFlightSaves.current.has(savedAlbumKey(albumToRemove.id))) return;
    setAlbumToRemove(null);
  };

  const removeAlbum = async (album: Album) => {
    const key = savedAlbumKey(album.id);
    let receipt: Awaited<ReturnType<typeof api.deleteAlbum>> | undefined;
    const removed = await saveRecord(key, 'remove', async () => {
      receipt = await api.deleteAlbum(album.id, album.status);
      forgetSavedCopy(album.id);
    }, album.id);
    if (!removed) return;

    setAlbumToRemove(null);
    setSelectedAlbum(current => current?.id === album.id ? null : current);
    removalHistory.current?.recordRemoval(album, receipt);
  };

  const results = searchState.status === 'ready' ? searchState.results : null;
  const catalogResults = catalogState.status === 'ready' ? catalogState.results : null;
  const savedCount = results?.local.length ?? 0;
  const approximateSavedIds = new Set(results?.local.filter(album => isApproximateSavedMatch(album, searchQuery)).map(album => album.id));
  const approximateCount = approximateSavedIds.size;
  const directCount = savedCount - approximateCount;
  const relevanceSummary = approximateCount
    ? `${directCount} direct ${directCount === 1 ? 'match' : 'matches'} · ${approximateCount} approximate ${approximateCount === 1 ? 'match' : 'matches'}.`
    : undefined;
  const catalogCount = catalogResults?.discogs.length ?? 0;
  const hasNewCatalogAlbums = catalogResults?.discogs.some(album => !album.inCollection && !album.inWishlist);
  const queryLength = searchQuery.trim().length;
  const numberSearch = searchScope === 'catalog-number';
  const shortName = isSingleCharacterName(searchQuery, searchScope);
  const singleNameShelf = searchShelf(searchScope);
  const singleNameScope = singleNameShelf ? `in ${shelfLabel[singleNameShelf]}` : 'on both shelves';
  const searchActive = shortName ? exactNameActive : queryLength >= 2;
  const lookupMethodLabel = numberSearch ? 'Catalog number' : shortName ? 'Exact name' : 'Name search';
  const lookupSource = numberSearch ? 'Discogs' : searchShelfLabel[singleNameShelf ?? 'saved'];
  const catalogActive = !shortName && searchesCatalog(searchScope);
  const lookupSummary = !numberSearch && catalogActive ? `${lookupSource} and online catalogs` : lookupSource;
  const numberShelfMatches = numberSearch && catalogResults ? savedCatalogNumberMatches(catalogResults.discogs) : [];
  const catalogUnavailable = catalogState.status === 'error' || !!catalogResults?.errors?.length;
  const nameCatalogStatus = !numberSearch && catalogActive
    ? !searchActive ? 'Search now includes online catalogs.'
      : catalogLoading && !catalogUnavailable ? 'Searching online catalogs…' : undefined
    : undefined;
  const pressingReviewIssue = pressingReview && saveErrors[catalogKey(pressingReview.album)];
  const pressingReviewDuplicate = pressingReviewIssue?.albumId;
  const shelfAlbums = currentShelf?.status === 'ready' ? currentShelf.albums : [];
  const sortedAlbums = results?.local ?? sortAlbums(shelfAlbums, sortBy);

  const changeSort = (next: SortBy) => {
    searchSort.current = next;
    setSortBy(next);
    if (searchActive) runSearch(latestQuery.current, { keepResults: true, only: 'saved' });
  };

  const startRemoval = (album: Album) => {
    const key = savedAlbumKey(album.id);
    if (inFlightSaves.current.has(key) || saveErrors[key]?.stale) return;
    setSaveErrors(prev => ({ ...prev, [key]: undefined }));
    setAlbumToRemove(album);
  };

  const openSaveIssue = (id: number, key: string) => void openSavedAlbum(id, { issueKey: key });

  const savedGrid = (savedCount > 0 || (!searchActive && currentShelf?.status === 'ready')) && (
    <div className={searchActive ? 'rh-saved-results' : albumGrid}>
      {sortedAlbums.map(album => {
        const revision = artworkRevisions[album.id] ?? album.local_cover_path ?? libraryArtworkRevision;
        const src = `${getCoverArtUrl(album.id)}${revision ? `?v=${encodeURIComponent(revision)}` : ''}`;
        const key = savedAlbumKey(album.id);
        const pending = pendingSaves[key];
        const approximateMatchId = searchActive && approximateSavedIds.has(album.id) ? `saved-result-match-${album.id}` : undefined;
        const availablePressings = catalogResults?.discogs.length ? savedPressingChoices(album, catalogResults.discogs) : [];
        const canCompare = availablePressings.some(pressing => pressing.releaseId !== album.discogs_id);
        return (
          <article key={album.id} data-shelf={searchActive ? undefined : album.status} data-lookup-result={searchActive ? 'saved' : undefined}
            data-lookup-target={searchActive ? savedResultTarget(album.id) : undefined}
            className={searchActive ? 'rh-saved-result' : 'rh-album-card relative flex flex-col rounded-xl border border-gray-200'}>
            <div className="rh-album-cover relative flex aspect-square items-center justify-center overflow-hidden">
              <AlbumCover key={src} src={src} />
            </div>
            <AlbumMeta title={album.title} artist={album.artist_name} year={album.year} shelf={searchActive ? album.status : undefined}
              resultId={searchActive ? savedResultTarget(album.id) : undefined} artworkUnverified={!album.cover_art_fetched}
              approximateMatchId={approximateMatchId} />
            <button
              type="button"
              className={searchActive ? 'rh-lookup-link rh-saved-open' : 'absolute inset-0 z-10 cursor-pointer rounded-[inherit]'}
              aria-label={`Open ${savedCopyLabel(album)}`}
              aria-describedby={approximateMatchId}
              aria-haspopup="dialog"
              aria-disabled={!!pending}
              onClick={event => {
                if (!pending) showAlbumDetails(album, event.currentTarget);
              }}
            >{searchActive && 'Open album'}</button>
            <div className={searchActive ? 'rh-saved-actions' : 'rh-shelf-card-actions'}>
              <ShelfActions album={album} card={!searchActive} pending={pending} issue={saveErrors[key]}
                loadingAlbumId={loadingAlbumId}
                onMove={moveAlbum} onRemove={startRemoval} onOpenIssue={openSaveIssue} />
            </div>
            {searchActive && canCompare && <button type="button" className="rh-lookup-link rh-saved-compare"
              aria-label={`Review for saved ${album.title}`} aria-haspopup="dialog" disabled={!!pending}
              onClick={event => {
                albumReviewOpener.current = event.currentTarget;
                setAlbumReview({ album, status: 'ready', choices: availablePressings });
              }}>Review for saved album</button>}
          </article>
        );
      })}
    </div>
  );

  const renderContinuation = (kind: ResultKind, data: SearchResult) => {
    const more = data.nextOffset;
    const state = loadingMore[kind];
    const label = kind === 'saved' ? 'saved albums' : 'catalog albums';
    if (more === undefined && state !== 'error') return null;
    return (
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-gray-600">
        {more !== undefined && (
          <button type="button" className={secondaryButton} aria-disabled={state === 'pending' || (kind === 'saved' ? savedLoading : catalogLoading)}
            onClick={event => void loadMore(kind, data, more, event?.currentTarget)}>
            {state === 'pending' ? 'Loading…' : state === 'error' ? `Retry loading ${label}` : `Load more ${label}`}
          </button>
        )}
        {state === 'error' && <p role="alert">Could not load the next results. Try again.</p>}
      </div>
    );
  };

  return (
    <div className="rh-app min-h-screen">
      <div className="rh-page-toaster">
        <Toaster
          position="top-right"
          toastOptions={{
            style: {
              background: 'var(--rh-surface-2)',
              color: 'var(--rh-ink)',
              border: '1px solid var(--rh-edge)',
              boxShadow: 'var(--rh-shadow-panel)',
            },
          }}
        />
      </div>

      <header className="rh-header border-b">
        <div className="rh-shell rh-header-layout mx-auto px-6">
          <h1>Vinyl Collector</h1>

          {!searchActive && <div className="rh-library-tools rh-shelf-toolbar">
            <div className="rh-shelf-controls">
              <div className="rh-view-switcher flex" role="group" aria-label="Browse shelf">
                {shelves.map(shelf => (
                  <button
                    key={shelf}
                    ref={viewMode === shelf ? activeShelfButton : undefined}
                    type="button"
                    className="rh-view-tab text-sm font-medium text-gray-500 transition-colors"
                    onClick={() => {
                      if (viewMode !== shelf) nameCatalogDestination.current = undefined;
                      showShelf(shelf);
                    }}
                    aria-pressed={viewMode === shelf}
                  >
                    {shelfLabel[shelf]}
                  </button>
                ))}
              </div>
            </div>
            <div className="rh-library-count text-sm" role="status" aria-atomic="true">
              {!currentShelf && `Loading ${shelfLabel[viewMode]}…`}
              {currentShelf?.status === 'ready' && (
                <span>{shelfAlbums.length} {shelfAlbums.length === 1 ? 'album' : 'albums'}<span className="sr-only lg:not-sr-only"> in {shelfLabel[viewMode]}</span></span>
              )}
            </div>
            <SortControl placement="shelf" sort={sortBy} onChange={changeSort} />
          </div>}
          <button
            type="button"
            onClick={() => setShowSettings(true)}
            className="rh-icon-button rh-settings-button rounded-lg border text-gray-500 transition-colors"
            title="Settings"
            aria-label="Open settings"
            aria-haspopup="dialog"
          >
            <svg aria-hidden="true" className="size-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
          </button>
        </div>
      </header>

      <main className="rh-main rh-shell mx-auto px-6 py-3 sm:py-6"
        onClickCapture={event => rememberLookupResult(event.target)} onFocusCapture={event => rememberLookupResult(event.target)}>
        <div className="rh-command-bar" id="search-controls">
          <form
            role="search"
            className="rh-search-form min-w-0 flex-1"
            onSubmit={event => {
              event.preventDefault();
              setShowLookupOptions(false);
              if (shortName) {
                setExactName(true);
                persistLookup();
              }
              runSearch(searchQuery);
              window.requestAnimationFrame(() => (numberSearch ? catalogHeading : savedHeading).current?.focus());
            }}
          >
            <label htmlFor="album-search" className="sr-only">{numberSearch ? 'Search catalog number' : 'Search by album or artist'}</label>
            <div className="rh-query-controls flex min-w-0 gap-1.5 sm:gap-2">
              <div className="rh-search relative min-w-0 flex-1">
                <input
                  ref={searchInput}
                  id="album-search"
                  type="text"
                  enterKeyHint="search"
                  aria-keyshortcuts="Alt+Shift+F"
                  aria-describedby={numberSearch ? 'number-lookup-source' : shortName ? 'short-search-scope' : 'lookup-source'}
                  className={`w-full border px-2 py-2 sm:px-3 ${searchQuery ? 'pr-11 sm:pr-12' : ''}`}
                  placeholder={numberSearch ? 'Catalog number' : 'Title or artist'}
                  value={searchQuery}
                  onChange={event => changeSearch(event.target.value)}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="absolute right-0 top-1/2 grid size-11 -translate-y-1/2 place-items-center rounded-lg text-gray-500 hover:bg-gray-100 hover:text-gray-900 sm:right-1"
                    aria-label="Clear search"
                    title="Clear search"
                    onClick={() => {
                      changeSearch('');
                      searchInput.current?.focus();
                    }}
                  >
                    <svg aria-hidden="true" className="size-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                )}
              </div>
              <button type="submit" className={`${secondaryButton} rh-search-submit min-w-11 disabled:opacity-60`} aria-label={numberSearch ? 'Look up in Discogs' : 'Search'} disabled={!shortName && !searchActive}>
                {numberSearch ? <>Look up<span className="hidden sm:inline"> in Discogs</span></> : 'Search'}
              </button>
            </div>
            <button
              type="button"
              className="rh-primary-action rh-add-trigger flex shrink-0 items-center justify-center gap-1 px-2.5 py-2 text-sm font-semibold sm:gap-2 sm:px-4"
              aria-label="Add Album"
              aria-haspopup="dialog"
              onClick={() => setShowAddMenu(true)}
            >
              <svg aria-hidden="true" className="size-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              Add<span className="hidden sm:inline"> Album</span>
            </button>
            {shortName && <p id="short-search-scope" role="status" className="rh-short-search-scope text-xs text-gray-600">
              {searchesCatalog(searchScope) ? `Exact names in ${singleNameShelf ? shelfLabel[singleNameShelf] : 'Collection and Wishlist'}. Online catalogs need two characters.`
                : `One character checks for an exact title or artist ${singleNameScope}.`}
            </p>}
            <div className="rh-search-options">
              <div className="rh-lookup-quick-controls">
                <button type="button" className="rh-lookup-options-toggle" aria-expanded={showLookupOptions} aria-controls="lookup-options"
                  aria-label={`Search options, ${lookupMethodLabel}, ${lookupSummary}`}
                  onClick={() => setShowLookupOptions(open => !open)}>
                  <span className="rh-lookup-method">{numberSearch ? 'Catalog no.' : shortName ? 'Exact name' : 'Name'}</span>
                  <span id="lookup-source" className="rh-lookup-source">
                    {lookupSource}{!numberSearch && catalogActive && <span className="sr-only"> and online catalogs</span>}
                  </span>
                  <svg aria-hidden="true" className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                    <path strokeLinecap="round" strokeWidth="2" d="m6 9 6 6 6-6" />
                  </svg>
                </button>
                {!numberSearch && !shortName && (
                  <button type="button" className="rh-include-catalogs" aria-pressed={catalogActive} aria-label="Search catalogs too"
                    onClick={() => {
                      const includeCatalogs = !searchesCatalog(latestScope.current);
                      changeScope(nameSearchScope(searchShelf(latestScope.current) ?? 'saved', includeCatalogs),
                        includeCatalogs ? nameCatalogDestination.current : undefined);
                      if (includeCatalogs) {
                        setShowLookupOptions(false);
                        focusSearch();
                      }
                    }}>
                    {catalogActive && <svg className="rh-catalog-included" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor">
                      <path d="m3 8 3 3 7-7" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>}
                    Search catalogs too
                  </button>
                )}
              </div>
              <div id="lookup-options" className="rh-lookup-settings" data-expanded={showLookupOptions}>
                {!numberSearch && <div className="rh-search-scope">
                  <label htmlFor="search-scope" className="text-xs text-gray-600 lg:text-sm">Search shelves</label>
                  <select id="search-scope" value={singleNameShelf ?? 'saved'}
                    onChange={event => changeScope(nameSearchScope(event.target.value as Shelf | 'saved', searchesCatalog(latestScope.current)))}
                    className="max-w-full rounded-lg border border-gray-300 px-2 text-sm">
                    {Object.entries(searchShelfLabel).map(([shelf, label]) => <option key={shelf} value={shelf}>{label}</option>)}
                  </select>
                </div>}
                <div className="rh-search-modes" role="group" aria-label="Search by">
                  <button type="button" aria-pressed={!numberSearch} onClick={() => changeLookupMethod('name')}>Name</button>
                  <button type="button" aria-pressed={numberSearch} aria-describedby="catalog-number-clue" title="Number on the sleeve or label"
                    onClick={() => changeLookupMethod('catalog-number')}>Catalog number</button>
                  <button type="button" aria-haspopup="dialog" aria-describedby="barcode-clue" title="Digits below the barcode"
                    onClick={() => openBarcodeLookup('search')}>Barcode</button>
                </div>
                <p className="rh-lookup-clues text-xs text-gray-600 sm:sr-only">
                  <span id="catalog-number-clue">Catalog number on the sleeve or label.</span>{' '}
                  <span id="barcode-clue">Digits printed below the barcode.</span>
                </p>
                <details className="rh-search-tips">
                  <summary aria-label="Search tips"><span className="hidden lg:inline">Search </span>Tips</summary>
                  <div>
                    <p><strong>See several pressings?</strong> Compare the center label and sleeve with the listings. Save the album without a pressing if you’re unsure. Each artist and title has one shelf entry.</p>
                    <p className="rh-keyboard-tip">Focus search with <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>F</kbd>.</p>
                  </div>
                </details>
                {numberSearch && <p className="rh-number-scope text-xs text-gray-600" id="number-lookup-source">Discogs · Number on the sleeve or label</p>}
              </div>
            </div>
          </form>
        </div>

        <DiscogsImporter
          open={showDiscogsImporter}
          onOpen={() => setShowDiscogsImporter(true)}
          onClose={() => setShowDiscogsImporter(false)}
          onSuccess={refreshLibrary}
          onImportingChange={setDiscogsImporting}
          viewMode={viewMode}
        />

        <RemovalHistory ref={removalHistory} onRestored={refreshLibrary} fallbackFocus={searchInput}
          onAdditionsChanged={setAdditionReceipts}
          onAdditionUndone={album => {
            forgetSavedCopy(album.id);
            setRecentCatalogSaves(current => new Set([...current].filter(id => id !== album.id)));
            refreshLibrary();
          }}
          onMovedBack={album => {
            reflectShelfMove(album.id, album.status);
            setSelectedAlbum(current => current?.id === album.id ? { ...current, status: album.status } : current);
            setDetailMove(current => current?.albumId === album.id ? undefined : current);
            setSaveErrors(current => ({ ...current, [savedAlbumKey(album.id)]: undefined }));
            refreshLibrary();
          }}
          onPressingUndone={reflectSavedPressing}
          onArtworkUndone={reflectArtwork}
          onExternalChange={() => {
            setArtworkRevisions({});
            refreshLibrary();
          }} />

        <div role="status" className="text-sm text-gray-600" aria-atomic="true">
          {numberSearch && queryLength === 1 && <p className="mb-4">Enter at least two characters for a catalog number.</p>}
        </div>

        <div role="status" className="sr-only">{loadedPage?.message ?? nameCatalogStatus}</div>
        {(searchActive || addOrigin) && (
          <div className="rh-result-tools">
            <nav className="rh-result-nav" aria-label={searchActive ? 'Search results' : 'Add search'}>
              <button type="button" onClick={returnToShelf}>{addOrigin ? 'Return to' : 'Back to'} {shelfLabel[addOrigin?.shelf ?? viewMode]}</button>
              {searchActive && <>
                {!numberSearch && catalogActive && <a href="#saved-results-title">Saved</a>}
                {numberShelfMatches.length > 0 && <a href="#number-saved-results-title">On your shelves</a>}
                {catalogActive && <a href="#catalog-results-title">{numberSearch ? 'Discogs' : 'Catalogs'}</a>}
              </>}
            </nav>
          </div>
        )}

        {searchActive && !numberSearch && (
            <section className="rh-saved-section" aria-labelledby="saved-results-title">
              <div className="rh-saved-heading-row mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <h2 ref={savedHeading} id="saved-results-title" tabIndex={-1} className="rh-result-heading text-lg font-semibold">Saved albums</h2>
                {(savedCount > 1 || results?.nextOffset !== undefined) && <SortControl sort={sortBy} onChange={changeSort} />}
              </div>
              {searchState.status === 'error' && (
                <div className="rh-search-recovery">
                  <p role="status" className="text-sm">{savedLoading ? 'Retrying saved albums…' : 'Saved album search couldn’t finish.'}</p>
                  <button type="button" className={secondaryButton} aria-disabled={savedLoading}
                    onClick={event => {
                      if (!savedLoading) runSearch(searchQuery, { keepResults: true, only: 'saved', retryFrom: event.currentTarget });
                    }}>Retry saved search</button>
                </div>
              )}
              {!results && searchState.status !== 'error' && <p role="status" className="text-sm text-gray-600">Searching saved albums…</p>}
              {results && savedCount > 0 && <>
                <p role="status" aria-atomic="true" className="mb-2 text-sm text-gray-600">
                  {savedLoading ? `Updating saved results by ${sortLabels[sortBy].toLowerCase()}…`
                    : relevanceSummary ? `${relevanceSummary}${results.nextOffset !== undefined ? ' More available.' : ''}`
                    : savedCount === 1 && results.nextOffset === undefined ? '1 saved match.'
                      : `Showing ${results.nextOffset !== undefined ? 'the first ' : ''}${savedCount} saved ${savedCount === 1 ? 'match' : 'matches'}, sorted by ${sortLabels[sortBy].toLowerCase()}.`}
                </p>
                <div aria-busy={savedLoading}>{savedGrid}</div>
                {renderContinuation('saved', results)}
              </>}
              {results && savedCount === 0 && <>
                <p role="status" className="text-sm text-gray-600 [overflow-wrap:anywhere]">
                  {shortName ? `No exact title or artist matches “${searchQuery.trim()}” ${singleNameScope}.`
                    : `No saved albums match “${searchQuery.trim()}”.`}
                </p>
                {!searchesCatalog(searchScope) && <div className="flex flex-wrap items-center gap-x-2">
                  <button type="button" className="rh-lookup-link" aria-describedby="catalog-number-clue"
                    onClick={() => changeLookupMethod('catalog-number')}>Look up a catalog number</button>
                  <button type="button" className="rh-lookup-link" aria-haspopup="dialog" aria-describedby="barcode-clue"
                    onClick={() => openBarcodeLookup('search')}>Look up a barcode</button>
                </div>}
              </>}
            </section>
        )}

        {searchActive && numberShelfMatches.length > 0 && (
          <section className="rh-saved-section" aria-labelledby="number-saved-results-title">
            <h2 id="number-saved-results-title" className="rh-result-heading mb-2 text-lg font-semibold">On your shelves</h2>
            <ul className="rh-number-saved-list">
              {numberShelfMatches.map(({ album, releaseNumberMatches }) => (
                <li key={album.id} data-lookup-result="catalog" data-lookup-target={numberSavedResultTarget(album.id)}>
                  <div className="min-w-0">
                    <h3 id={numberSavedResultTarget(album.id)} tabIndex={-1} className="rh-result-heading text-sm font-semibold [overflow-wrap:anywhere]">{album.title}</h3>
                    <p className="text-xs text-gray-600">{album.artist_name} · {shelfLabel[album.status]}</p>
                    <p className="text-xs text-gray-600">{releaseNumberMatches
                      ? 'Discogs lists this number for your saved release.'
                      : album.discogs_id ? 'Same album. This number is unverified for your saved release.'
                        : 'Same album on your shelf. Its pressing is unconfirmed.'}</p>
                  </div>
                  <button type="button" className="rh-lookup-link text-left" aria-label={`Open ${savedCopyLabel(album)}`}
                    aria-haspopup="dialog" aria-disabled={loadingAlbumId === album.id}
                    onClick={event => void inspectSavedAlbum(album.id, event.currentTarget)}>Open saved album</button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {searchActive && catalogActive && (
          <section aria-labelledby="catalog-results-title">
            <div className={`rh-catalog-bar${catalogCount > 0 ? ' rh-catalog-bar-sticky' : ''}`}>
              <div className="min-w-0">
                <h2 ref={catalogHeading} id="catalog-results-title" tabIndex={-1} className="rh-result-heading text-lg font-semibold">{numberSearch ? 'Discogs results' : 'Catalog albums'}</h2>
                {!!catalogCount && catalogResults && <p role="status" className="text-xs text-gray-600">
                  {catalogResults.nextOffset !== undefined ? `Showing the first ${catalogCount} ${catalogCount === 1 ? 'match' : 'matches'}. More available.`
                    : `${catalogCount} ${catalogCount === 1 ? 'match' : 'matches'}.`}
                  {catalogResults.catalogSampled && catalogResults.nextOffset === undefined && (
                    numberSearch ? ' Discogs returned a partial list.' : ' Online catalogs returned a partial list. Try a more specific name.'
                  )}
                </p>}
              </div>
              {hasNewCatalogAlbums && <SaveShelfSelect label="Save new matches to" value={saveShelf} onChange={setSaveShelf} />}
            </div>
            {!!catalogCount && (numberSearch || hasNewCatalogAlbums) && <p className="rh-catalog-guidance text-sm text-gray-600">{numberSearch
              ? <>{numberShelfMatches.length === 0 && 'These matches aren’t linked to albums on your shelves. '}Several releases can share a number. Compare your copy before confirming a pressing.</>
              : 'New albums go to the shelf you choose here. You can identify a pressing later.'}</p>}
            {catalogLoading && !catalogUnavailable && <p role={numberSearch ? 'status' : undefined} className="mb-3 text-sm text-gray-600">{numberSearch ? 'Looking up the number in Discogs…' : 'Searching online catalogs…'}</p>}
            {catalogUnavailable && (
              <div className="rh-search-recovery mb-3">
                <p role="status" className="text-sm">{catalogLoading ? 'Retrying catalogs…' : catalogCount > 0
                  ? 'Some catalogs couldn’t respond. These matches are still available.' : 'Catalog search couldn’t finish.'}</p>
                <button type="button" className={secondaryButton} aria-disabled={catalogLoading} onClick={event => {
                  if (!catalogLoading) runSearch(searchQuery, { keepResults: true, only: 'catalog', retryFrom: event.currentTarget });
                }}>Retry catalogs</button>
              </div>
            )}
            {!catalogLoading && !catalogCount && (catalogResults || catalogState.status === 'error') && (
              <div className="rounded-xl border border-gray-300 px-4 py-5">
                {catalogResults && !catalogResults.errors?.length && (
                  <p role="status" className="mb-2 text-sm text-gray-600 [overflow-wrap:anywhere]">
                    {catalogResults.catalogSampled ? `No match for “${searchQuery.trim()}” in the results returned. Check the sleeve or try a more specific name.`
                      : numberSearch ? `Discogs found no catalog number matching “${searchQuery.trim()}”. Check the sleeve or label. For digits below the bars, use barcode lookup.`
                        : `No catalog albums match “${searchQuery.trim()}”.`}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="rh-lookup-link" onClick={() => searchInput.current?.focus()}>{numberSearch ? 'Edit catalog number' : 'Refine search'}</button>
                  <button type="button" className="rh-lookup-link" aria-describedby={numberSearch ? undefined : 'catalog-number-clue'}
                    onClick={() => numberSearch ? changeLookupMethod('name', 'catalog') : changeLookupMethod('catalog-number')}>
                    {numberSearch ? 'Search by name' : 'Look up a catalog number'}
                  </button>
                  <button type="button" className="rh-lookup-link" aria-haspopup="dialog" aria-describedby="barcode-clue"
                    onClick={() => openBarcodeLookup('search')}>Look up a barcode</button>
                  <button type="button" className={secondaryButton} onClick={openManualEntry}>Add album manually</button>
                </div>
              </div>
            )}
            {!!catalogCount && catalogResults && (
                <div className="rh-catalog-grid">
                  {catalogResults.discogs.map(album => {
                    const key = catalogKey(album);
                    const savedShelf = album.inCollection ? 'collection' : album.inWishlist ? 'wishlist' : undefined;
                    const albumId = album.existingAlbumId;
                    const saveKey = albumId == null ? key : savedAlbumKey(albumId);
                    const pending = pendingSaves[saveKey];
                    const source = catalogSource(album);
                    const catalogLabel = catalogRecordLabel(album, source);
                    const hasPressings = source?.kind === 'pressing' || !!album.pressingChoices?.length;
                    const addition = additionReceipts.find(receipt => receipt.id === albumId && receipt.status === savedShelf);
                    const addedReleaseId = album.titleMatches?.find(match => match.id === albumId)?.discogs_id
                      ?? (album.existingMatch === 'release' ? album.discogsId : undefined);
                    const pressingLabel = [album.pressing?.catalogNumber, album.pressing?.format, album.pressing?.country].filter(Boolean).join(' · ');
                    return (
                      <article key={key} data-lookup-result="catalog" data-lookup-target={catalogResultTarget(album)}
                        className="rh-album-card rh-catalog-card rounded-xl border border-gray-200">
                        <div className="rh-album-cover rh-catalog-cover flex aspect-square items-center justify-center overflow-hidden">
                          <AlbumCover key={album.coverImageUrl} src={album.coverImageUrl} />
                        </div>
                        <div className="rh-catalog-identity">
                          <h3 id={catalogResultTarget(album)} tabIndex={-1} className="rh-result-heading text-sm font-semibold">{album.album}</h3>
                          <p className="mt-0.5 text-xs text-gray-600">{album.artist}{album.year ? ` · ${album.year}` : ''}</p>
                          <p className="rh-catalog-edition">{source?.kind === 'pressing' ? pressingLabel || `Discogs release ${album.discogsId}` : listingEvidence(source)}</p>
                          {album.catalogNumberMatch === 'exact' && <p className="text-xs text-gray-600">Discogs lists this catalog number</p>}
                          {album.catalogNumberMatch === 'unverified' && <p className="text-xs text-gray-600">Catalog number unverified</p>}
                        </div>
                        <div className="rh-catalog-actions grid gap-1.5">
                          {(saveErrors[saveKey]?.albumId === undefined || savedShelf) && <SaveDestinationActions
                            albumTitle={album.album}
                            catalogLabel={catalogLabel}
                            sharedDestination
                            preferred={saveShelf}
                            existingStatus={savedShelf}
                            existingMatch={album.existingMatch}
                            existingAlbumId={albumId}
                            savedHere={albumId != null && recentCatalogSaves.has(albumId)}
                            titleMatches={album.titleMatches}
                            lookup={lookupPressing(album)}
                            lookupChoices={album.pressingChoices?.map(lookupPressing)}
                            searchedNumber={numberSearch || album.catalogNumberMatch === 'exact' ? searchQuery.trim() : undefined}
                            onSavePressing={confirmSavedPressing}
                            onUndoPressing={undoSavedPressing}
                            onSavedCopyRemoved={pressingCopyRemoved}
                            onReviewPressings={hasPressings ? (destination, opener) => openPressingReview(album, destination, opener) : undefined}
                            onSearch={focusSearch}
                            searchLabel={numberSearch ? 'Edit catalog number' : 'Edit album search'}
                            pending={pending === 'remove' ? undefined : pending}
                            disabled={pending === 'remove' || !!saveErrors[saveKey]?.stale}
                            openingSaved={loadingAlbumId !== undefined && (loadingAlbumId === albumId ||
                              album.titleMatches?.some(match => match.id === loadingAlbumId))}
                            onOpenSaved={inspectSavedAlbum}
                            onSelect={(action, opener) => {
                              if (action === 'move') {
                                if (albumId != null && isExactSavedMatch(album.existingMatch)) void moveWishlistAlbum(albumId, album.album);
                              } else {
                                const primary = opener?.closest('article')?.querySelector<HTMLElement>('[data-catalog-primary]');
                                void handleCatalogAdd(album, action).then(done => {
                                  if (done && primary && opener) window.requestAnimationFrame(() => {
                                    const owner = opener.ownerDocument;
                                    if (owner.activeElement === opener || owner.activeElement === owner.body) {
                                      (primary.isConnected ? primary : searchInput.current)?.focus({ preventScroll: true });
                                    }
                                  });
                                });
                              }
                            }}
                          />}
                          {addition && <div className="grid gap-1">
                            <button type="button" className="rh-lookup-link text-left" aria-busy={!!addition.undoing}
                              aria-disabled={!!addition.undoing || !!pending}
                              aria-label={`Undo adding ${album.album} by ${album.artist}${addedReleaseId ? `, Discogs release ${addedReleaseId}` : ''} to ${shelfLabel[addition.status]}`}
                              onClick={event => {
                                if (addition.undoing || pending) return;
                                const button = event.currentTarget;
                                const target = button.closest('article')?.querySelector<HTMLElement>('[data-catalog-primary]');
                                void removalHistory.current?.undoAddition(addition.id, addition.undoToken).then(done => {
                                  if (done) window.requestAnimationFrame(() => {
                                    const owner = button.ownerDocument;
                                    if (owner && (owner.activeElement === button || owner.activeElement === owner.body)) {
                                      (target?.isConnected ? target : searchInput.current)?.focus({ preventScroll: true });
                                    }
                                  });
                                });
                              }}>{addition.undoing ? 'Undoing add…' : 'Undo add'}</button>
                            {addition.issue && <p role="alert" className="text-xs text-gray-600">{addition.issue}</p>}
                          </div>}
                          <SaveIssueNotice issue={saveErrors[saveKey]} issueKey={saveKey} loadingAlbumId={loadingAlbumId} onOpen={openSaveIssue} />
                        </div>
                        {source?.url && <a href={source.url} target="_blank" rel="noreferrer" className="rh-catalog-source">
                          View on {source.label}<span className="sr-only"> · {catalogLabel} (opens in a new tab)</span>
                        </a>}
                      </article>
                    );
                  })}
                </div>
            )}
            {!!catalogCount && catalogResults && (
              <>
                {renderContinuation('catalog', catalogResults)}
                <button type="button" className="rh-lookup-link mt-2" onClick={openManualEntry}>Add album manually</button>
              </>
            )}
          </section>
        )}

        {!searchActive && currentShelf?.status === 'error' && (
          <div className="flex flex-wrap items-center gap-3 py-5">
            <p role="alert" className="text-sm">Couldn’t load {shelfLabel[viewMode]}.</p>
            <button type="button" className={secondaryButton} onClick={refreshShelf}>Retry</button>
          </div>
        )}
        {!searchActive && currentShelf?.status === 'ready' && (
          sortedAlbums.length ? savedGrid : (
            <div className="py-10 text-center">
              <h2 className="text-lg font-semibold">Your {shelfLabel[viewMode].toLowerCase()} is empty</h2>
              <button type="button" className="rh-primary-action mt-3 px-4 text-sm font-semibold"
                onClick={() => openNameSearch()}>Find a record to add</button>
            </div>
          )
        )}
      </main>

      <footer className="rh-shell mx-auto px-6 py-4 text-center">
        <p className="text-xs text-gray-400">{__APP_VERSION__}</p>
      </footer>

      {showAddMenu && (
        <AddMenu
          onBarcodeClick={() => {
            setShowAddMenu(false);
            openBarcodeLookup('add');
          }}
          onImageClick={() => {
            setShowAddMenu(false);
            setLookupShelfEdits({});
            setLookupPressingEdits({});
            setShowImageUploader(true);
          }}
          onSearchClick={() => {
            setShowAddMenu(false);
            startAddSearch('name');
          }}
          onCatalogNumberClick={() => {
            setShowAddMenu(false);
            startAddSearch('catalog-number');
          }}
          onManualClick={() => {
            setShowAddMenu(false);
            openManualEntry();
          }}
          onResumeManualClick={resumeDraft => {
            setShowAddMenu(false);
            setManualEntry({ draft: {}, shelf: resumeDraft.shelf, resumeDraft });
          }}
          onImportClick={() => {
            setShowAddMenu(false);
            setShowDiscogsImporter(true);
          }}
          onClose={() => setShowAddMenu(false)}
          discogsConfigured={discogsConfigured}
          discogsCheckFailed={discogsCheckFailed}
          viewMode={viewMode}
        />
      )}

      {manualEntry && (
        <ManualAlbumDialog draft={manualEntry.draft} initialShelf={manualEntry.shelf} resumeDraft={manualEntry.resumeDraft}
          onClose={() => setManualEntry(undefined)}
          onSaved={refreshLibrary}
          onOpenSaved={async (id, opener) => { await openSavedAlbum(id, { opener, closeLookup: () => setManualEntry(undefined) }); }}
        />
      )}

      {pressingReview && (
        <CatalogPressingPicker album={pressingReview.album} destination={pressingReview.destination}
          searchedNumber={pressingReview.searchedNumber}
          opener={pressingReviewOpener} fallback={pressingReviewFallback} issue={pressingReviewIssue?.message} duplicate={pressingReviewDuplicate !== undefined}
          onOpenDuplicate={pressingReviewDuplicate === undefined ? undefined : () => void openSavedAlbum(pressingReviewDuplicate, {
            closeLookup: () => setPressingReview(undefined), issueKey: catalogKey(pressingReview.album),
          })}
          onClose={() => setPressingReview(undefined)}
          onSave={saveReviewedAlbum} onSaveWithoutPressing={() => saveReviewedAlbum()} />
      )}

      {showSettings && <SettingsModal restoreBlocked={discogsImporting} onClose={() => setShowSettings(false)} onRestore={restoredAt => {
        setDetailMove(undefined);
        removalHistory.current?.clear(restoredAt);
        setArtworkRevisions({});
        setLibraryArtworkRevision(Date.now());
        setShelfResult(null);
        setSaveErrors({});
        refreshLibrary();
      }} />}

      {barcodeLookup && (
        <BarcodeScanner
          initialBarcode={barcodeLookup.initialBarcode}
          unrecognizedSearchQuery={barcodeLookup.unrecognizedSearchQuery}
          backLabel={barcodeLookup.origin === 'search' ? 'Back to search' : undefined}
          onClose={() => setBarcodeLookup(undefined)}
          onBack={() => {
            setBarcodeLookup(undefined);
            if (barcodeLookup.origin === 'search') focusSearch();
            else setShowAddMenu(true);
          }}
          onSearchByCatalogNumber={() => {
            setBarcodeLookup(undefined);
            if (barcodeLookup.origin === 'search' && numberSearch) focusSearch();
            else if (barcodeLookup.origin === 'search') changeLookupMethod('catalog-number', undefined, barcodeLookup.destination);
            else startAddSearch('catalog-number', barcodeLookup.destination);
          }}
          onSearchByName={(query, draft) => {
            setBarcodeLookup(undefined);
            if (barcodeLookup.origin === 'search' && !query && !draft) {
              const nameScope = numberSearch && !lookupDrafts.current.name ? 'catalog' : undefined;
              changeLookupMethod('name', nameScope, barcodeLookup.destination);
            }
            else openNameSearch(query, draft, barcodeLookup.destination);
          }}
          onManual={draft => {
            setBarcodeLookup(undefined);
            setManualEntry({ draft: draft ?? {}, shelf: barcodeLookup.destination });
          }}
          onMoveSaved={moveLookupAlbum}
          onUndoMove={undoShelfMove}
          additionRecovery={additionRecovery}
          onOpenSaved={inspectSavedAlbum}
          onSavePressing={confirmSavedPressing}
          onUndoPressing={undoSavedPressing}
          onSavedCopyRemoved={pressingCopyRemoved}
          lookupShelfEdits={lookupShelfEdits}
          lookupPressingEdits={lookupPressingEdits}
          onSuccess={refreshLibrary}
          viewMode={barcodeLookup.destination}
        />
      )}

      {showImageUploader && (
        <ImageUploader
          onClose={() => setShowImageUploader(false)}
          onBack={() => {
            setShowImageUploader(false);
            setShowAddMenu(true);
          }}
          onSearchByName={(query, draft) => {
            setShowImageUploader(false);
            openNameSearch(query, draft, viewMode);
          }}
          onManual={draft => {
            setShowImageUploader(false);
            setManualEntry({ draft: draft ?? {}, shelf: viewMode });
          }}
          onMoveSaved={moveScannedAlbum}
          additionRecovery={additionRecovery}
          onOpenSaved={inspectSavedAlbum}
          onSavePressing={confirmSavedPressing}
          onUndoPressing={undoSavedPressing}
          onSavedCopyRemoved={pressingCopyRemoved}
          lookupShelfEdits={lookupShelfEdits}
          lookupPressingEdits={lookupPressingEdits}
          onSuccess={refreshLibrary}
          viewMode={viewMode}
        />
      )}

      {selectedAlbum && (
        <AlbumDetailModal
          album={selectedAlbum}
          returnFocusTo={albumDetailOpener}
          backToMatches={detailBackToMatches}
          onFindPressing={(album, opener) => void reviewSavedAlbum(album, opener)}
          onClose={() => {
            if (!inFlightSaves.current.has(savedAlbumKey(selectedAlbum.id))) setSelectedAlbum(null);
          }}
          onRefresh={reflectArtwork}
          onArtworkChanged={(album, receipt) => removalHistory.current?.recordArtwork(album, receipt)}
          onArtworkUndoClosed={(albumId, token) => removalHistory.current?.forgetArtwork(albumId, token)}
          shelfActions={<div className="grid gap-3">
            {detailBackToMatches && detailMove?.albumId === selectedAlbum.id && (
              <div className="rh-detail-move-feedback">
                <p role="status" className="text-sm font-medium">Moved to {shelfLabel[detailMove.to]}.</p>
                <p className="text-xs text-gray-600">Undo until <time dateTime={detailMove.expiresAt}>{formatUndoDeadline(detailMove.expiresAt)}</time>.</p>
                {detailMove.issue && <p role="alert" className="text-sm text-red-600">{detailMove.issue}</p>}
                <button type="button" className="rh-lookup-link"
                  aria-disabled={detailMove.undoing} aria-busy={detailMove.undoing} onClick={() => void undoDetailMove(detailMove)}>
                  {detailMove.undoing ? 'Undoing…' : 'Undo move'}
                </button>
              </div>
            )}
            {restoredDetailShelf && (
              <p ref={restoredDetailNotice} role="status" tabIndex={-1} className="rh-detail-move-feedback text-sm">
                Moved back to {shelfLabel[restoredDetailShelf]}.
              </p>
            )}
            <ShelfActions album={selectedAlbum} detailed
              pending={pendingSaves[savedAlbumKey(selectedAlbum.id)]} issue={saveErrors[savedAlbumKey(selectedAlbum.id)]}
              loadingAlbumId={loadingAlbumId} onMove={moveAlbum} onRemove={startRemoval} onOpenIssue={openSaveIssue} />
          </div>}
        />
      )}

      {albumReview && <PressingComparison
        title={albumReview.album.title}
        matches={albumReview.removed ? [] : [selectedAlbum?.id === albumReview.album.id ? selectedAlbum : albumReview.album]}
        lookup={albumReview.choices.find(choice => choice.releaseId !== albumReview.album.discogs_id) ?? albumReview.choices[0]}
        lookupChoices={albumReview.choices}
        lookupStatus={albumReview.status}
        onRetryLookup={() => void reviewSavedAlbum(albumReview.album)}
        onSavePressing={confirmSavedPressing}
        onUndoPressing={undoSavedPressing}
        onSavedCopyRemoved={pressingCopyRemoved}
        onOpenSaved={selectedAlbum ? undefined : inspectSavedAlbum}
        returnFocusTo={albumReviewOpener}
        fallbackFocusTo={searchInput}
        backLabel={selectedAlbum && !albumReview.removed ? 'Back to album' : 'Back to results'}
        onClose={closeAlbumReview}
        searchLabel="Search catalogs by name"
        onSearch={() => {
          closeAlbumReview();
          setSelectedAlbum(null);
          const album = albumReview.album;
          openNameSearch(`${album.artist_name} ${album.title}`, { artist: album.artist_name, album: album.title }, album.status);
        }}
      />}

      {albumToRemove && (
        <ModalDialog labelledBy="album-removal-title" onClose={closeRemoval}>
          <div className="rh-dialog-panel max-w-md p-4 sm:p-6">
            <h2 id="album-removal-title" className="text-lg font-semibold">Remove from {shelfLabel[albumToRemove.status]}?</h2>
            <p className="mt-2 text-sm text-gray-600 [overflow-wrap:anywhere]">
              “{albumToRemove.title}” and its notes will leave {shelfLabel[albumToRemove.status]}. You can undo the removal in Recent library changes in this browser for 10 minutes.
            </p>
            <div className="mt-3"><SaveIssueNotice issue={saveErrors[savedAlbumKey(albumToRemove.id)]} issueKey={savedAlbumKey(albumToRemove.id)} loadingAlbumId={loadingAlbumId} onOpen={openSaveIssue} /></div>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                className={secondaryButton}
                aria-disabled={!!pendingSaves[savedAlbumKey(albumToRemove.id)] || loadingAlbumId === albumToRemove.id}
                onClick={closeRemoval}
              >
                Cancel
              </button>
              <button
                type="button"
                className="min-h-11 rounded-lg bg-red-600 px-3 text-sm font-semibold rh-filled-action"
                aria-disabled={!!pendingSaves[savedAlbumKey(albumToRemove.id)] || !!saveErrors[savedAlbumKey(albumToRemove.id)]?.stale}
                aria-busy={!!pendingSaves[savedAlbumKey(albumToRemove.id)]}
                onClick={() => void removeAlbum(albumToRemove)}
              >
                {pendingSaves[savedAlbumKey(albumToRemove.id)] ? 'Removing…' : 'Remove album'}
              </button>
            </div>
          </div>
        </ModalDialog>
      )}

    </div>
  );
}

export default App;
