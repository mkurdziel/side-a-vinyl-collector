import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { discogsPressingSearch } from '../albumDisplay';
import { usePressingPreparation } from '../hooks/usePressingPreparation';
import type { Album, DiscogsAlbum, PressingDetails } from '../services/api';
import { catalogNumberKey, createPressingDetailsLoader, distinguishingPressingClue, matchesPressingFilters, withPressingEvidence } from '../services/pressingEvidence';
import { ModalDialog } from './ModalDialog';
import { PressingCandidates, PressingSelectionSummary, type PressingCandidate } from './PressingCandidates';
import './PressingReview.css';

interface Props {
  album: DiscogsAlbum;
  destination: Album['status'];
  searchedNumber?: string;
  issue?: string;
  duplicate?: boolean;
  onClose: () => void;
  onSave: (release: DiscogsAlbum) => Promise<boolean>;
  onSaveWithoutPressing?: () => Promise<boolean>;
  onOpenDuplicate?: (opener: HTMLButtonElement) => void;
  opener: RefObject<HTMLButtonElement | null>;
  fallback: RefObject<HTMLElement | null>;
}

type EvidenceCheck = 'ready' | 'failed';

export function CatalogPressingPicker({ album, destination, searchedNumber, issue, duplicate, onClose, onSave,
  onSaveWithoutPressing, onOpenDuplicate, opener, fallback }: Props) {
  const headingId = useId();
  const issueId = useId();
  const saveGuidanceId = useId();
  const selectionSummaryId = useId();
  const evidenceStatusId = useId();
  const sampleNoticeId = useId();
  const openDuplicate = useRef<HTMLButtonElement>(null);
  const evidenceRegion = useRef<HTMLDivElement>(null);
  const evidenceStatus = useRef<HTMLParagraphElement>(null);
  const saveInProgress = useRef(false);
  const [selectedId, setSelectedId] = useState<number>();
  const [verifiedAlias, setVerifiedAlias] = useState<string>();
  const [evidence, setEvidence] = useState<Partial<Record<number, PressingDetails>>>({});
  const [checks, setChecks] = useState<Partial<Record<number, EvidenceCheck>>>({});
  const [loadDetails] = useState(createPressingDetailsLoader);
  const [saving, setSaving] = useState<'pressing' | 'album'>();
  const [unexpectedIssue, setUnexpectedIssue] = useState<string>();
  const releases = album.pressingChoices?.length ? album.pressingChoices : [album];
  const choices: PressingCandidate[] = releases.map(release => ({
    releaseId: release.discogsId,
    pressing: release.pressing,
    year: release.year,
    catalogNumberMatch: release.catalogNumberMatch,
  }));
  const reviewKey = JSON.stringify(['catalog', album.artist, album.album,
    searchedNumber ? catalogNumberKey(searchedNumber) : album.masterId || album.discogsId || album.id]);
  const preparation = usePressingPreparation(reviewKey, choices, evidence);
  const { medium, releaseType } = preparation;
  const pressing = releases.find(release => release.discogsId === selectedId);
  const releaseId = pressing?.discogsId;
  const check = releaseId ? checks[releaseId] : undefined;
  const selectedChoice = choices.find(choice => choice.releaseId === selectedId);
  const clue = releaseId && check === 'ready' ? distinguishingPressingClue(evidence[releaseId],
    choices.filter(choice => choice.releaseId !== releaseId), id => evidence[id],
    { searchedNumber, sampled: album.pressingSampled, listed: selectedChoice }) : undefined;
  const alias = clue?.sharedNumber ? clue : undefined;
  const aliasKey = alias ? JSON.stringify([reviewKey, releaseId, catalogNumberKey(alias.value), catalogNumberKey(alias.sharedNumber ?? '')]) : undefined;
  const aliasVerified = !!aliasKey && aliasKey === verifiedAlias;
  const incompleteCheck = check === 'failed' ? 'failed'
    : check === 'ready' && (!clue || (alias && !aliasVerified)) ? 'inconclusive' : undefined;
  const selectedWithEvidence = selectedChoice && withPressingEvidence(selectedChoice, evidence[selectedChoice.releaseId], 'release');
  const morePressingsUrl = album.pressingSampled ? discogsPressingSearch(album.artist, album.album, searchedNumber) : undefined;
  const selectionOutsideFilters = !!selectedChoice &&
    !matchesPressingFilters(withPressingEvidence(selectedChoice, evidence[selectedChoice.releaseId]), medium, releaseType);
  const shelf = destination === 'collection' ? 'Collection' : 'Wishlist';
  const saveIssue = unexpectedIssue ?? issue;
  const recordEvidence = useCallback((releaseId: number, details: PressingDetails | null) => {
    const checked = details ?? undefined;
    setEvidence(current => current[releaseId] === checked ? current : { ...current, [releaseId]: checked });
    setChecks(current => current[releaseId] === 'ready' ? current : { ...current, [releaseId]: 'ready' });
  }, []);

  useEffect(() => {
    if (!releaseId || check || duplicate) return;
    const request = new AbortController();
    void loadDetails(releaseId, request.signal).then(({ pressing: details }) => {
      if (request.signal.aborted) return;
      recordEvidence(releaseId, details);
    }, () => {
      if (!request.signal.aborted) setChecks(current => ({ ...current, [releaseId]: 'failed' }));
    });
    return () => request.abort();
  }, [check, duplicate, loadDetails, recordEvidence, releaseId]);

  useEffect(() => {
    if (duplicate && !saving) openDuplicate.current?.focus();
  }, [duplicate, saving]);

  useLayoutEffect(() => {
    if (selectedId === undefined) return;
    const region = evidenceRegion.current;
    const focused = region?.ownerDocument?.activeElement;
    if (focused?.matches('input[type="radio"]') && region?.contains(focused)) {
      focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [selectedId]);

  const close = () => {
    if (!saveInProgress.current) onClose();
  };

  const save = async (release?: DiscogsAlbum, acceptIncomplete?: 'inconclusive' | 'failed') => {
    if (saveInProgress.current || duplicate) return;
    if (release ? (release !== pressing || selectionOutsideFilters || !check || incompleteCheck !== acceptIncomplete) : !onSaveWithoutPressing) return;
    saveInProgress.current = true;
    setUnexpectedIssue(undefined);
    setSaving(release ? 'pressing' : 'album');
    try {
      const saved = release ? await onSave(release) : await onSaveWithoutPressing?.();
      if (saved) onClose();
    } catch {
      setUnexpectedIssue('Couldn’t save this album. Try again.');
    } finally {
      saveInProgress.current = false;
      setSaving(undefined);
    }
  };
  const exactAction = incompleteCheck === 'failed' ? 'Save pressing without full evidence' : 'Save pressing without a distinguishing clue';
  const exactDisabled = !pressing || !!saving || selectionOutsideFilters || !check;

  return (
    <ModalDialog labelledBy={headingId} onClose={close} returnFocusTo={opener} fallbackFocusTo={fallback}>
      <div className="rh-dialog-panel rh-pressing-review max-w-xl">
        <header className="rh-dialog-header flex items-center justify-between gap-2 border-b border-gray-200 px-4 py-2 sm:px-6 sm:py-3">
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <h2 id={headingId} className="text-xl font-semibold">Review pressings</h2>
            <p className="rh-pressing-identity text-sm text-gray-600">{album.album} · {album.artist}</p>
          </div>
          <button type="button" className="rh-dialog-close" aria-label="Close pressing review" onClick={close} aria-disabled={!!saving}>
            <svg aria-hidden="true" className="size-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </header>
        <form className="rh-pressing-review__content" onSubmit={event => {
          event.preventDefault();
          if (pressing) return save(pressing);
        }}>
          <div ref={evidenceRegion} className="rh-pressing-review__evidence px-4 py-2 sm:px-6 sm:py-4" role="region" aria-label="Pressing evidence" tabIndex={0}>
            <PressingCandidates choices={choices} searchedNumber={searchedNumber} selectedId={selectedId}
              onSelect={id => {
                if (id !== selectedId) setVerifiedAlias(undefined);
                setSelectedId(id);
              }} onChangeFilters={() => setVerifiedAlias(undefined)} onReadEvidence={recordEvidence} loadDetails={loadDetails}
              disabled={!!saving || duplicate} preparation={preparation}
              morePressingsUrl={morePressingsUrl}
              uncertainAction={onSaveWithoutPressing ? 'If you’re unsure, choose Save album only.' : undefined} />
          </div>
          <footer className="rh-pressing-review__footer grid gap-2 px-4 py-2 sm:px-6" role="group" aria-label={duplicate ? 'Saved album' : 'Save album'}>
            {!duplicate && <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <p className="text-xs font-semibold text-gray-900">Save to {shelf}</p>
              {selectedWithEvidence && <PressingSelectionSummary identityOnly id={selectionSummaryId} searchedNumber={searchedNumber}
                choice={selectedWithEvidence} clue={clue && !alias ? `Check your copy · ${clue.label} · ${clue.value}` : undefined} />}
              {!pressing && <p id={saveGuidanceId} role="status" className="text-xs text-gray-600">Choose a pressing to save it.</p>}
            </div>}
            {!duplicate && selectionOutsideFilters && <p id={saveGuidanceId} role="status" className="text-xs text-gray-600">
              The selected pressing is outside the current filters. Show it or choose another pressing.
            </p>}
            {!duplicate && pressing && <p id={evidenceStatusId} ref={evidenceStatus} tabIndex={-1} role="status"
              className={clue ? 'sr-only focus:not-sr-only' : 'text-xs text-gray-600'}>
              {!check ? 'Checking Discogs evidence…' : check === 'failed' ? 'Discogs evidence couldn’t load.'
                : alias && !aliasVerified ? 'Verify the additional catalog number on your copy before saving this pressing.'
                  : clue ? `Discogs evidence check complete. Check your copy for ${clue.value}.` : 'The checked details don’t identify this pressing.'}
            </p>}
            {!duplicate && alias && !selectionOutsideFilters && <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" className="size-4 shrink-0 accent-blue-600" checked={aliasVerified} disabled={!!saving}
                onChange={event => setVerifiedAlias(event.currentTarget.checked ? aliasKey : undefined)} />
              <span>{alias.sharedNumber} is shared. My copy also shows <strong>{alias.value}</strong> on the sleeve or label.</span>
            </label>}
            {morePressingsUrl && pressing && !duplicate && <p id={sampleNoticeId} className="text-xs text-gray-600">Only part of the Discogs results are shown.</p>}
            {saveIssue && <p id={issueId} role="alert" className="text-sm text-red-600">{saveIssue}</p>}
            <div className="rh-pressing-review__actions">
              {(duplicate || !onSaveWithoutPressing) && <button type="button" className="rh-lookup-link aria-disabled:opacity-60" onClick={close}
                aria-disabled={!!saving}>Back to results</button>}
              {duplicate ? onOpenDuplicate && (
                <button ref={openDuplicate} type="button" className="rh-primary-action px-3 text-sm font-semibold"
                  aria-describedby={saveIssue ? issueId : undefined} onClick={event => onOpenDuplicate(event.currentTarget)}>Open saved album</button>
              ) : (
                <>
                  {onSaveWithoutPressing && <button type="button" className={incompleteCheck
                    ? 'rh-primary-action px-3 text-sm font-semibold aria-disabled:opacity-60' : 'rh-lookup-link aria-disabled:opacity-60'} onClick={() => save()}
                    aria-disabled={!!saving} aria-busy={saving === 'album'} aria-describedby={saveIssue ? issueId : undefined}
                    aria-label={saving === 'album' ? undefined : `Save album only to ${shelf}`}>
                    {saving === 'album' ? 'Saving album…' : 'Save album only'}
                  </button>}
                  {releaseId && check === 'failed' && <button type="button" className="rh-lookup-link" disabled={!!saving}
                    onClick={() => {
                      evidenceStatus.current?.focus();
                      setChecks(current => ({ ...current, [releaseId]: undefined }));
                    }}>Retry Discogs evidence</button>}
                  <button type={incompleteCheck ? 'button' : 'submit'}
                    className={incompleteCheck ? 'rh-lookup-link' : 'rh-primary-action px-3 text-sm font-semibold disabled:opacity-60'}
                    disabled={exactDisabled && saving !== 'pressing'} aria-disabled={exactDisabled} aria-busy={saving === 'pressing'}
                    onClick={incompleteCheck ? () => { if (pressing) void save(pressing, incompleteCheck); } : undefined}
                    aria-describedby={[saveIssue && issueId, (!pressing || selectionOutsideFilters) && saveGuidanceId,
                      selectedWithEvidence && selectionSummaryId, pressing && (!clue || alias) && evidenceStatusId,
                      morePressingsUrl && pressing && sampleNoticeId].filter(Boolean).join(' ') || undefined}
                    aria-label={saving === 'pressing' ? undefined : `${incompleteCheck ? exactAction : 'Save pressing'} to ${shelf}`}>
                    {saving === 'pressing' ? 'Saving pressing…' : incompleteCheck ? exactAction : 'Save pressing'}
                  </button>
                </>
              )}
            </div>
          </footer>
        </form>
      </div>
    </ModalDialog>
  );
}
