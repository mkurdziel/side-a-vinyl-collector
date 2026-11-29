import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { discogsReleaseSource } from '../albumDisplay';
import { pressingPinLimit as pinLimit, type usePressingPreparation } from '../hooks/usePressingPreparation';
import {
  catalogNumberKey,
  catalogNumberListKey,
  concisePressingValue,
  createPressingDetailsLoader,
  differingSameSideRunouts,
  matchesPressingFilters,
  matchesPressingMedium,
  physicalPressingLabels,
  preferredCatalogNumber,
  pressingFormatFacts,
  pressingLabelsDiffer,
  pressingMedia,
  pressingReleaseType,
  sharedCatalogNumber,
  summarizePressingFormat,
  withPressingEvidence,
  type LoadPressingDetails,
  type PressingCandidate,
} from '../services/pressingEvidence';
import type { PressingDetails } from '../services/api';

export type { PressingCandidate } from '../services/pressingEvidence';

const pageSize = 3;
const optionFields = ['format', 'country', 'year', 'label'] as const;
const pressingFieldLabels = {
  catalogNumber: 'Catalog number',
  label: 'Label',
  format: 'Format',
  country: 'Release country',
  year: 'Release year',
};
const fieldLimits = { label: 32, format: 36, country: 28, year: 4 };

type MatrixRunouts = NonNullable<PressingDetails['matrixRunouts']>;
type EvidenceResult = { status: 'error' } | { status: 'ready'; details: PressingDetails | null };
type EvidenceState = 'pending' | 'unavailable';
type OptionField = typeof optionFields[number];

interface Props {
  choices: readonly PressingCandidate[];
  selectedId?: number;
  onSelect: (id: number) => void;
  searchedNumber?: string;
  savedReleaseId?: number;
  savedEvidence?: PressingDetails;
  savedEvidenceState?: EvidenceState;
  selectedEvidence?: PressingDetails;
  selectedEvidenceState?: EvidenceState;
  disabled?: boolean;
  preparation: ReturnType<typeof usePressingPreparation>;
  onChangeFilters?: () => void;
  loadDetails?: LoadPressingDetails;
  onReadEvidence?: (releaseId: number, details: PressingDetails | null) => void;
  onReviewClue?: (releaseId: number, clue: string) => void;
  uncertainAction?: string;
  morePressingsUrl?: string;
  savedComparison?: ReactNode;
}

function choiceField(choice: PressingCandidate, field: OptionField | 'catalogNumber') {
  const value = choice.pressing?.[field] ?? (field === 'year' ? choice.year : undefined);
  return String(value ?? '').trim();
}

function summaryField(choice: PressingCandidate, field: OptionField, formats: readonly string[] = []) {
  const value = choiceField(choice, field);
  if (field === 'format') return summarizePressingFormat(value, formats, fieldLimits.format);
  // Discogs search labels may include a long list of company credits.
  return concisePressingValue(field === 'label' ? physicalPressingLabels(value)[0] ?? '' : value, fieldLimits[field]);
}

function candidateNumber(choice: PressingCandidate, searchedNumber?: string) {
  const number = preferredCatalogNumber(choiceField(choice, 'catalogNumber'), searchedNumber);
  return concisePressingValue(number ?? '', 26);
}

function candidateLabel(choice: PressingCandidate, searchedNumber: string | undefined, formats: readonly string[]) {
  return [
    candidateNumber(choice, searchedNumber),
    summaryField(choice, 'format', formats),
    summaryField(choice, 'country'),
    summaryField(choice, 'year'),
    `Discogs release ${choice.releaseId}`,
  ].filter(Boolean).join(', ');
}

function differingFields(choices: readonly PressingCandidate[]) {
  return new Set(optionFields.filter(field => {
    const values = choices.map(choice => choiceField(choice, field));
    if (field === 'format') {
      const formats = values.map(pressingFormatFacts);
      return (['format', 'size', 'type', 'mix', 'speed'] as const).some(key => hasKnownDifference(formats.map(format => format[key])));
    }
    if (field === 'label') {
      return values.some((value, index) => values.slice(index + 1).some(other => pressingLabelsDiffer(value, other)));
    }
    return hasKnownDifference(values);
  }));
}

function hasKnownDifference(values: readonly string[]) {
  return new Set(values.map(value => value.toLowerCase()).filter(Boolean)).size > 1;
}

function formatQualifiers(value: string) {
  return value.split('·').map(part => part.trim().toLowerCase()).filter(part => (
    part && part !== 'album' && !Object.values(pressingFormatFacts(part)).some(Boolean)
  )).sort().join('·');
}

const runoutClue = 'Look just inside the last track for etched or stamped marks.';

const comparisonFacts = [
  { label: 'Format', read: (choice: PressingCandidate) => pressingFormatFacts(choiceField(choice, 'format')).format },
  { label: 'Mix', read: (choice: PressingCandidate) => pressingFormatFacts(choiceField(choice, 'format')).mix },
  { label: 'Size', read: (choice: PressingCandidate) => pressingFormatFacts(choiceField(choice, 'format')).size },
  { label: 'Record type', read: (choice: PressingCandidate) => pressingFormatFacts(choiceField(choice, 'format')).type },
  { label: 'Speed', read: (choice: PressingCandidate) => pressingFormatFacts(choiceField(choice, 'format')).speed },
  { label: pressingFieldLabels.label, read: (choice: PressingCandidate) => summaryField(choice, 'label'),
    readFull: (choice: PressingCandidate) => choiceField(choice, 'label'),
    physicalValue: (value: string) => physicalPressingLabels(value).join(' · '),
    differs: ([left, right]: readonly string[]) => pressingLabelsDiffer(left, right) },
  { label: pressingFieldLabels.country, read: (choice: PressingCandidate) => choiceField(choice, 'country') },
  { label: pressingFieldLabels.year, read: (choice: PressingCandidate) => choiceField(choice, 'year') },
  { label: pressingFieldLabels.catalogNumber, read: candidateNumber,
    readFull: (choice: PressingCandidate) => choiceField(choice, 'catalogNumber').split('·')
      .map(number => preferredCatalogNumber(number)).filter(Boolean).join(' · '),
    differs: (values: readonly string[]) => hasKnownDifference(values.map(catalogNumberListKey)) },
];

function comparisonRows(left: PressingCandidate, right?: PressingCandidate, searchedNumber?: string, showAll = false, includeListedFormat = false) {
  const choices = right ? [left, right] : [left];
  const rows = comparisonFacts.map(({ label, read, readFull, physicalValue, differs: compare }) => {
    const compact = choices.map(choice => read(choice, searchedNumber));
    const full = readFull ? choices.map(readFull) : compact;
    const differs = compare ? compare(full) : hasKnownDifference(full);
    const prominent = physicalValue ? full.map(physicalValue) : full;
    return { label, values: showAll ? full : differs ? prominent : compact, differs };
  });
  const formats = choices.map(choice => choiceField(choice, 'format'));
  const qualifiersDiffer = !!right && formats.every(Boolean) && new Set(formats.map(formatQualifiers)).size > 1;
  if (includeListedFormat || qualifiersDiffer) rows.push({ label: 'Listed format', values: formats, differs: qualifiersDiffer });
  if (right && !showAll) {
    const pair = differingSameSideRunouts(left.pressing?.matrixRunouts ?? [], right.pressing?.matrixRunouts ?? []);
    if (pair) rows.push({ label: 'Runout marks', values: [pair.current.value, pair.proposed.value], differs: true });
  }
  return rows.filter(({ values }) => values.some(Boolean));
}

const exampleEvidencePriority = [
  { label: 'Runout marks', cue: runoutClue },
  { label: pressingFieldLabels.catalogNumber, cue: 'Check the sleeve or label.' },
  { label: pressingFieldLabels.label, cue: 'Check the center label.' },
  { label: 'Mix', cue: 'Check the sleeve or label.' },
  { label: 'Format', cue: 'Check your media.' },
  { label: 'Size', cue: 'Check the record size.' },
  { label: 'Speed', cue: 'Check the center label.' },
  { label: 'Record type', cue: 'Check the sleeve.' },
];
const listingEvidenceLabels = ['Listed format', pressingFieldLabels.country, pressingFieldLabels.year];
const evidenceOrder = [...exampleEvidencePriority.map(evidence => evidence.label), ...listingEvidenceLabels];

function isPhysicalDifference(fact: ReturnType<typeof comparisonRows>[number]) {
  return fact.differs && exampleEvidencePriority.some(evidence => evidence.label === fact.label);
}

function physicalEvidenceRank(label: string, sharesCatalogNumber: boolean) {
  // An additional number is useful, but the shared number cannot identify a copy.
  return sharesCatalogNumber && label === pressingFieldLabels.catalogNumber ? exampleEvidencePriority.length : evidenceOrder.indexOf(label);
}

function strongestDifference(left: PressingCandidate, right: PressingCandidate, searchedNumber?: string, includeRunouts = true) {
  const sharedNumber = sharedCatalogNumber([left, right], searchedNumber)?.number;
  const rank = (label: string) => physicalEvidenceRank(label, !!sharedNumber);
  const [fact] = comparisonRows(left, right, searchedNumber)
    .filter(row => isPhysicalDifference(row) && (includeRunouts || row.label !== 'Runout marks'))
    .sort((a, b) => rank(a.label) - rank(b.label));
  const evidence = exampleEvidencePriority.find(option => option.label === fact?.label);
  if (!evidence) return;
  return {
    ...evidence, values: fact.values, priority: rank(fact.label),
    sharedNumber: fact.label === pressingFieldLabels.catalogNumber ? sharedNumber : undefined,
  };
}

function firstAlternative(first: PressingCandidate, choices: readonly PressingCandidate[], searchedNumber?: string) {
  const number = preferredCatalogNumber(choiceField(first, 'catalogNumber'), searchedNumber);
  const media = pressingMedia(choiceField(first, 'format'));
  const options = choices.filter(choice => choice.releaseId !== first.releaseId);
  const sameMedium = options.filter(choice => pressingMedia(choiceField(choice, 'format')).some(value => media.includes(value)));
  const compatible = sameMedium.length ? sameMedium : options;
  const type = pressingReleaseType(choiceField(first, 'format'));
  const sameType = type ? compatible.filter(choice => pressingReleaseType(choiceField(choice, 'format')) === type) : [];
  const similar = sameType.length ? sameType : compatible;
  const withSharedNumber = similar.filter(choice => number &&
    catalogNumberKey(preferredCatalogNumber(choiceField(choice, 'catalogNumber'), searchedNumber) ?? '') === catalogNumberKey(number));
  const comparable = withSharedNumber.length ? withSharedNumber : similar;
  let best = comparable[0];
  let bestPriority = Infinity;
  for (const choice of comparable) {
    const priority = strongestDifference(first, choice, searchedNumber)?.priority ?? Infinity;
    if (priority < bestPriority) {
      best = choice;
      bestPriority = priority;
    }
  }
  return best;
}

function exampleCue(example: PressingCandidate, reference?: PressingCandidate, searchedNumber?: string) {
  const checkNumber = 'Look for the catalog number on your sleeve or center label.';
  if (!reference) return { guidance: checkNumber };
  const difference = strongestDifference(reference, example, searchedNumber);
  if (difference) {
    return {
      difference: `${difference.values.map(value => concisePressingValue(value, 20)).join(' / ')}.`,
      guidance: difference.cue,
    };
  }
  return { guidance: runoutClue };
}

interface PreviewColumn {
  choice: PressingCandidate;
  listing?: PressingCandidate;
  label: string;
  pairPosition?: 'A' | 'B';
  state?: EvidenceState;
}

export function PressingPreview({ reference, target, searchedNumber, showAll = false, physicalOnly, includeListedFormat = false, runoutRow, runoutFirst, renderAction }: {
  reference?: PreviewColumn;
  target: PreviewColumn;
  searchedNumber?: string;
  showAll?: boolean;
  physicalOnly?: boolean;
  includeListedFormat?: boolean;
  runoutRow?: ReactNode;
  runoutFirst?: boolean;
  renderAction?: (column: PreviewColumn) => ReactNode;
}) {
  const columns = reference ? [reference, target] : [target];
  const facts = comparisonRows(columns[0].choice, columns[1]?.choice, searchedNumber, showAll, includeListedFormat);

  // Keep true differences first. A shared number still allows an additional number to be compared.
  const hasSharedNumber = !!reference && !!sharedCatalogNumber([reference.choice, target.choice], searchedNumber);
  const physicalRank = (label: string) => physicalEvidenceRank(label, !!physicalOnly && hasSharedNumber);
  const differences = facts.filter(fact => physicalOnly
    ? isPhysicalDifference(fact) && fact.label !== 'Runout marks'
    : fact.differs);
  if (showAll || physicalOnly) differences.sort((a, b) => physicalRank(a.label) - physicalRank(b.label));
  const priority = [...differences, ...facts.filter(fact => !fact.differs && fact.values.every(Boolean)),
    ...facts.filter(fact => fact.values.some(value => !value))];
  const importantMissing = facts.find(fact => fact.values.some(value => !value) && fact.label !== pressingFieldLabels.year);
  const lead = reference && !showAll ? differences : priority;
  const rows = showAll ? priority : lead.slice(0, 3);
  if (rows.length < 3 && !showAll && !physicalOnly && importantMissing && !rows.includes(importantMissing)) rows.push(importantMissing);
  const checking = columns.some(column => column.state === 'pending');
  const unavailable = columns.some(column => column.state === 'unavailable');
  const comparedPair = reference && !showAll;

  return <table className="rh-pressing-table rh-pressing-preview">
    <caption className="sr-only">{showAll ? 'Full listing evidence' : 'Physical evidence'}</caption>
    <thead><tr>
      <th scope="col">Evidence</th>
      {columns.map(({ choice, label, pairPosition }) => <th key={choice.releaseId} scope="col">
        {pairPosition ? `Listing ${pairPosition}` : label}{' '}
        <span className="rh-pressing-preview__release">{choice.releaseId}</span>
        {pairPosition && label && <span className="rh-pressing-preview__release">{label}</span>}
      </th>)}
    </tr></thead>
    <tbody>{runoutFirst && runoutRow}{!runoutRow && (!rows.length || (comparedPair && !differences.length)) && <tr><td colSpan={columns.length + 1}>{checking
      ? 'Checking Discogs for listing evidence…' : unavailable ? 'Some Discogs evidence is unavailable.'
        : comparedPair ? 'No confirmed differences in the available facts.' : 'No physical details listed yet.'}</td></tr>}
    {rows.map(({ label, values, differs }) => <tr key={label} className={differs ? 'rh-evidence-priority' : undefined}>
      <th scope="row">{label}{differs && <span className="rh-pressing-difference">{physicalOnly && hasSharedNumber &&
        label === pressingFieldLabels.catalogNumber ? 'Lists differ' : 'Differs'}</span>}</th>
      {values.map((value, index) => <td key={index} className={value ? undefined : 'text-gray-600'}>
        {value || (columns[index].state === 'pending' ? 'Checking…' : columns[index].state === 'unavailable' ? 'Unavailable' : 'Unlisted')}
      </td>)}
    </tr>)}{!runoutFirst && runoutRow}</tbody>
    {renderAction && <tfoot><tr><th scope="row">Selection</th>
      {columns.map(column => <td key={column.choice.releaseId}>{renderAction(column)}</td>)}
    </tr></tfoot>}
  </table>;
}

export function PressingPairSelects({ choices, firstId, secondId, onChangeFirst, onChangeSecond, searchedNumber, savedReleaseId }: {
  choices: readonly PressingCandidate[];
  firstId: number;
  secondId: number;
  onChangeFirst: (releaseId: number) => void;
  onChangeSecond: (releaseId: number) => void;
  searchedNumber?: string;
  savedReleaseId?: number;
}) {
  const id = useId();
  const formats = choices.map(choice => choiceField(choice, 'format'));
  const choiceFacts = choices.map(choice => [
    summaryField(choice, 'label'),
    candidateNumber(choice, searchedNumber),
    summaryField(choice, 'format', formats),
    summaryField(choice, 'country'),
    summaryField(choice, 'year'),
  ]);
  const varying = choiceFacts[0]?.map((_, index) => hasKnownDifference(choiceFacts.map(facts => facts[index])));
  const options = choices.map(({ releaseId }, index) => {
    const facts = choiceFacts[index];
    return {
      id: releaseId,
      label: [
        ...facts.filter((_, index) => varying?.[index]),
        `Discogs ${releaseId}`,
        releaseId === savedReleaseId && 'Saved pressing',
        ...facts.filter((_, index) => !varying?.[index]),
      ].filter(Boolean).join(' · '),
    };
  });

  return (
    <div className="rh-pressing-pair" role="group" aria-label="Listings to compare">
      {[
        { label: 'First listing', value: firstId, excludedId: secondId, onChange: onChangeFirst },
        { label: 'Second listing', value: secondId, excludedId: firstId, onChange: onChangeSecond },
      ].map(({ label, value, excludedId, onChange }, index) => (
        <div key={label} className="grid min-w-0 gap-1">
          <label htmlFor={`${id}-${index}`} className="text-xs font-medium text-gray-600">{label}</label>
          <select id={`${id}-${index}`} value={value} className="min-h-11 w-full min-w-0 rounded-lg border border-gray-300 px-2 text-sm"
            onChange={event => onChange(Number(event.target.value))}>
            {options.filter(option => option.id !== excludedId).map(option => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
          </select>
        </div>
      ))}
    </div>
  );
}

function PressingFacts({ choice, varying, formats, searchedNumber, compact }: {
  choice: PressingCandidate;
  varying?: ReadonlySet<OptionField>;
  formats?: readonly string[];
  searchedNumber?: string;
  compact?: boolean;
}) {
  const number = candidateNumber(choice, searchedNumber);
  const label = summaryField(choice, 'label');
  const fact = (field: OptionField) => {
    const value = summaryField(choice, field, formats);
    if (!value) return null;
    return <span className={`min-w-0 max-w-full ${compact && field !== 'year' ? 'truncate' : 'shrink-0'} ${varying?.has(field) ? 'font-semibold text-gray-900' : ''}`}>
      <span className="sr-only">{pressingFieldLabels[field]} </span>{value}
    </span>;
  };
  const line = `flex min-w-0 gap-x-2 text-gray-600 ${compact ? '' : 'flex-wrap'}`;
  return <>
    <span className={line}>
      <span className={`min-w-0 max-w-full font-semibold text-gray-900 ${compact ? 'truncate' : ''}`}>
        {number ? <><span className="sr-only">Catalog number </span>{number}</> : 'Catalog number unavailable'}
      </span>
      {fact('format')}
    </span>
    <span className={line}>
      {fact('country')}
      {fact('year')}
      <span className="max-w-full shrink-0">Discogs<span className="sr-only"> release</span> {choice.releaseId}</span>
    </span>
    {!compact && label && <span className={`block ${varying?.has('label') ? 'font-semibold text-gray-900' : 'text-gray-600'}`}>
      <span className="sr-only">Label </span>{label}
    </span>}
  </>;
}

function PressingListingDetails({ choice }: { choice: PressingCandidate }) {
  const source = discogsReleaseSource(choice.releaseId);
  const rows = [
    { label: pressingFieldLabels.catalogNumber, value: choiceField(choice, 'catalogNumber') },
    ...optionFields.map(field => ({
      label: field === 'label' ? 'Labels and credits' : pressingFieldLabels[field],
      value: choiceField(choice, field),
    })),
  ].filter(({ value }) => value);
  if (!source && !rows.length) return null;
  return (
    <details className="min-w-0 text-gray-600 open:basis-full">
      <summary className="min-h-11 cursor-pointer content-center px-2 text-sm">
        Listing details<span className="sr-only"> for Discogs release {choice.releaseId}</span>
      </summary>
      <div className="grid min-w-0 gap-2 px-2 pb-2 text-sm">
        {rows.length > 0 && <dl className="grid gap-2">
          {rows.map(({ label, value }) => <div key={label}>
            <dt className="text-xs">{label}</dt><dd className="text-gray-900">{value}</dd>
          </div>)}
        </dl>}
        {source?.url && <a className="rh-comparison-source w-fit max-w-full" href={source.url} target="_blank" rel="noreferrer">
          View on Discogs<span className="sr-only"> · release {choice.releaseId} (opens in a new tab)</span>
        </a>}
      </div>
    </details>
  );
}

export function PressingSelectionSummary({ choice, compact, formats, searchedNumber, id, identityOnly, clue }: {
  choice: PressingCandidate;
  compact?: boolean;
  formats?: readonly string[];
  searchedNumber?: string;
  id?: string;
  identityOnly?: boolean;
  clue?: string;
}) {
  if (identityOnly) {
    const number = candidateNumber(choice, searchedNumber);
    return <p id={id} className="text-xs text-gray-600">
      <span className="font-semibold text-gray-900">Selected pressing</span>
      {' · '}{number && <><span className="sr-only">Catalog number </span>{number} · </>}
      Discogs<span className="sr-only"> release</span> {choice.releaseId}
      {clue && <span className="rh-pressing-review-clue block">{clue}</span>}
    </p>;
  }

  const markings = choice.pressing?.matrixRunouts ?? [];
  return <div id={id} className={`min-w-0 text-gray-600 [overflow-wrap:anywhere] ${compact ? 'text-xs' : 'border-t border-gray-200 pt-2 text-sm'}`}>
    <p className="mb-0.5 text-xs font-semibold text-gray-900">Selected pressing</p>
    <PressingFacts choice={choice} compact={compact} formats={formats} searchedNumber={searchedNumber} />
    {compact && clue && <p className="rh-pressing-review-clue">{clue}</p>}
    {!compact && <>
      {markings.length > 0 && <div className="mt-1">
        <p className="mb-0.5 text-xs text-gray-600">Runout markings</p>
        <RunoutMarkings markings={markings} />
      </div>}
      <PressingListingDetails choice={choice} />
    </>}
  </div>;
}

function RunoutList({ markings }: { markings: MatrixRunouts }) {
  return <ul className="space-y-1">
    {markings.map(({ value, description }, index) => (
      <li key={`${index}-${value}`}>
        <span className="font-medium">{value}</span>
        {description && <span className="block text-xs text-gray-600">{description}</span>}
      </li>
    ))}
  </ul>;
}

function RunoutMarkings({ markings }: { markings: MatrixRunouts }) {
  return <>
    <RunoutList markings={markings.slice(0, 2)} />
    {markings.length > 2 && (
      <details className="mt-1">
        <summary className="min-h-11 cursor-pointer content-center text-sm">More markings</summary>
        <RunoutList markings={markings.slice(2)} />
      </details>
    )}
  </>;
}

function EvidenceRequest({ releaseId, loadDetails, onResult }: {
  releaseId: number;
  loadDetails: LoadPressingDetails;
  onResult: (releaseId: number, result: EvidenceResult) => void;
}) {
  useEffect(() => {
    const request = new AbortController();
    void loadDetails(releaseId, request.signal).then(({ pressing }) => {
      if (!request.signal.aborted) onResult(releaseId, { status: 'ready', details: pressing });
    }, () => {
      if (!request.signal.aborted) onResult(releaseId, { status: 'error' });
    });
    return () => request.abort();
  }, [loadDetails, onResult, releaseId]);
  return null;
}

function CandidateRunout({ choice, result, onRetry, disabled, inTable, highlight }: {
  choice: PressingCandidate;
  result?: EvidenceResult;
  onRetry: (releaseId: number) => void;
  disabled?: boolean;
  inTable?: boolean;
  highlight?: MatrixRunouts[number];
}) {
  const { releaseId } = choice;
  const heading = useRef<HTMLParagraphElement>(null);
  const markings = choice.pressing?.matrixRunouts ?? [];
  if (highlight) {
    const remaining = markings.filter(mark => mark.value.trim() !== highlight.value || mark.description !== highlight.description);
    return <div className="min-w-0 [overflow-wrap:anywhere]">
      <RunoutList markings={[highlight]} />
      {remaining.length > 0 && <details className="mt-1">
        <summary className="min-h-11 cursor-pointer content-center text-sm">Other markings
          <span className="sr-only"> for Discogs release {releaseId}</span>
        </summary>
        <RunoutList markings={remaining} />
      </details>}
    </div>;
  }

  const failed = result?.status === 'error';
  const message = markings.length ? 'Runout markings loaded.' : !result ? 'Checking Discogs…'
    : result.status === 'error' ? 'Couldn’t load runout markings.' : 'Discogs lists no runout markings for this release.';

  return (
    <div className={`min-w-0 [overflow-wrap:anywhere] ${inTable ? '' : 'px-2 py-2 text-sm'}`}>
      <p ref={heading} tabIndex={-1} className={inTable ? 'sr-only' : 'mb-0.5 font-semibold'}>
        Runout markings<span className="sr-only"> for Discogs release {releaseId}</span>
      </p>
      <p role="status" className={markings.length ? 'sr-only' : 'text-gray-600'}>
        <span className="sr-only">Discogs release {releaseId}. </span>{message}
      </p>
      {failed && !markings.length && (
        <button type="button" className="rh-lookup-link -ml-2" disabled={disabled}
          aria-label={`Retry runout markings for Discogs release ${releaseId}`}
          onClick={() => {
            heading.current?.focus({ preventScroll: true });
            onRetry(releaseId);
          }}>Retry runout markings</button>
      )}
      {markings.length > 0 && <RunoutMarkings markings={markings} />}
    </div>
  );
}

export function PressingPairEvidence({ reference, target, searchedNumber, loadDetails, onReadEvidence, onReviewClue, onLocate, canLocate, locateContext, unavailableLocation, renderAction, onToolsChange,
  disabled, uncertainAction, announceChanges, children }: {
  reference?: PreviewColumn;
  target: PreviewColumn;
  searchedNumber?: string;
  loadDetails?: LoadPressingDetails;
  onReadEvidence?: (releaseId: number, details: PressingDetails | null) => void;
  onReviewClue?: (releaseId: number, clue: string) => void;
  onLocate?: (releaseId: number) => void;
  canLocate?: (releaseId: number) => boolean;
  locateContext?: (releaseId: number) => string | undefined;
  unavailableLocation?: (releaseId: number) => string;
  renderAction?: (column: PreviewColumn) => ReactNode;
  onToolsChange?: (open: boolean) => void;
  disabled?: boolean;
  uncertainAction?: string;
  announceChanges?: boolean;
  children?: ReactNode;
}) {
  const runoutId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [runoutPreference, setRunoutPreference] = useState<boolean>();
  const [loadLocally] = useState(createPressingDetailsLoader);
  const [evidence, setEvidence] = useState<Partial<Record<number, EvidenceResult>>>({});
  const reportEvidence = useRef(onReadEvidence);
  useEffect(() => { reportEvidence.current = onReadEvidence; }, [onReadEvidence]);
  const record = useCallback((releaseId: number, result: EvidenceResult) => {
    setEvidence(current => ({ ...current, [releaseId]: result }));
    if (result.status === 'ready') reportEvidence.current?.(releaseId, result.details);
  }, []);
  const retry = (releaseId: number) => setEvidence(current => ({ ...current, [releaseId]: undefined }));
  const columns = reference ? [reference, target] : [target];
  const summaryDifference = reference && strongestDifference(reference.listing ?? reference.choice, target.listing ?? target.choice, searchedNumber);
  const checkReleaseDetails = !summaryDifference;
  const runoutsOpen = runoutPreference ?? checkReleaseDetails;
  const shouldLoad = checkReleaseDetails || detailsOpen || runoutsOpen;
  const full: PreviewColumn[] = columns.map(column => {
    const result = evidence[column.choice.releaseId];
    return {
      ...column,
      choice: withPressingEvidence(column.choice, result?.status === 'ready' ? result.details : undefined, 'release'),
      state: result ? (result.status === 'error' ? 'unavailable' : undefined) : shouldLoad ? 'pending' : column.state,
    };
  });
  const preview = shouldLoad || columns.some(column => evidence[column.choice.releaseId]) ? full : columns;
  const checkingOverview = shouldLoad && full.some(column => column.state === 'pending');
  const difference = reference && strongestDifference(preview[0].choice, preview[1].choice, searchedNumber, runoutsOpen);
  const runoutPair = difference?.label === 'Runout marks'
    ? differingSameSideRunouts(preview[0].choice.pressing?.matrixRunouts ?? [], preview[1].choice.pressing?.matrixRunouts ?? [])
    : undefined;
  const clueFor = (index: number) => {
    const column = preview[index];
    if (!column) return undefined;
    const release = column.choice;
    const marks = release.pressing?.matrixRunouts;
    if (runoutPair) return `${runoutPair.label} · ${(index === 0 ? runoutPair.current : runoutPair.proposed).value}`;
    const mark = marks?.find(item => item.value.trim())?.value;
    if (runoutsOpen && mark) return `Runout · ${mark}`;
    if (difference && difference.label !== 'Runout marks') {
      const value = difference.values[index];
      if (!difference.sharedNumber || catalogNumberListKey(value) !== catalogNumberKey(difference.sharedNumber)) {
        return `${difference.label} · ${value}`;
      }
    }
    if (!runoutsOpen) return undefined;
    if (column.state === 'pending') return 'Checking runouts…';
    if (column.state === 'unavailable') return 'Runouts unavailable';
    return 'No runouts listed';
  };
  const firstId = columns[0].choice.releaseId;
  const secondId = columns[1]?.choice.releaseId;
  const firstClue = clueFor(0);
  const secondClue = clueFor(1);
  useEffect(() => {
    if (firstClue) onReviewClue?.(firstId, firstClue);
    if (secondId !== undefined && secondClue) onReviewClue?.(secondId, secondClue);
  }, [firstClue, firstId, onReviewClue, secondClue, secondId]);
  const cue = reference ? difference?.cue ?? runoutClue : 'Check the sleeve or center label for the catalog number.';
  const diffSummary = difference ? `${runoutPair?.label ?? difference.label}${difference.sharedNumber ? ' lists differ' : ' differs'}, ${difference.values.map(value => concisePressingValue(value, 36)).join(' and ')}.`
    : 'The pressing is still uncertain.';
  const listSources = full.map(({ choice: { releaseId } }) => {
    const url = discogsReleaseSource(releaseId)?.url;
    return <div key={releaseId}>
      {url && <a className="rh-comparison-source text-xs" href={url} target="_blank" rel="noreferrer">
        Release {releaseId} on Discogs<span className="sr-only"> (opens in a new tab)</span>
      </a>}
      {!runoutsOpen && evidence[releaseId]?.status === 'error' && <button type="button" className="rh-lookup-link text-left" disabled={disabled}
        onClick={() => retry(releaseId)}>Retry details for release {releaseId}</button>}
    </div>;
  });

  return <>
    {shouldLoad && full.map(({ choice: { releaseId } }) => !evidence[releaseId] && <EvidenceRequest key={releaseId} releaseId={releaseId}
      loadDetails={loadDetails ?? loadLocally} onResult={record} />)}
    <p className="min-w-0 text-sm font-semibold">{cue}</p>
    {difference && difference.sharedNumber && <p className="text-xs text-gray-600">
      Both listings match {difference.sharedNumber}. Check whether your copy also shows the additional number.
    </p>}
    <PressingPreview reference={reference && preview[0]} target={reference ? preview[1] : preview[0]} searchedNumber={searchedNumber}
      renderAction={renderAction} physicalOnly={!!reference} runoutFirst={!!runoutPair} runoutRow={runoutsOpen ? <tr id={runoutId}
        className={runoutPair ? 'rh-evidence-priority' : undefined}
        aria-label={reference ? 'Runout marks for this pair' : 'Runout marks on this listing'}>
        <th scope="row">{runoutPair?.label ?? 'Runout marks'}{runoutPair && <span className="rh-pressing-difference">Differs</span>}</th>
        {full.map(({ choice }, index) => <td key={choice.releaseId}>
          <CandidateRunout inTable choice={choice} result={evidence[choice.releaseId]} onRetry={retry} disabled={disabled}
            highlight={index === 0 ? runoutPair?.current : runoutPair?.proposed} />
        </td>)}
      </tr> : undefined} />
    {runoutsOpen && cue !== runoutClue && <p className="text-xs text-gray-600">{runoutClue}</p>}
    {reference && checkReleaseDetails && !checkingOverview && !difference &&
      <p className="text-xs text-gray-600">{diffSummary} {uncertainAction}</p>}
    {reference && <p role="status" className="sr-only">{checkingOverview ? 'Checking Discogs for listing differences.'
      : (announceChanges || checkReleaseDetails) && `Comparing Discogs releases ${reference.choice.releaseId} and ${target.choice.releaseId}. ${diffSummary}`}</p>}
    <details className="rh-pressing-secondary" onToggle={event => onToolsChange?.(event.currentTarget.open)}>
      <summary>Comparison tools</summary>
      <div className="grid gap-2 pb-2">
        {children}
        {reference && <button type="button" className="rh-lookup-link justify-self-start" disabled={disabled}
          aria-expanded={runoutsOpen} aria-controls={runoutsOpen ? runoutId : undefined} aria-description={runoutClue}
          onClick={() => setRunoutPreference(!runoutsOpen)}>{runoutsOpen ? 'Hide pair runouts' : 'Check pair runouts'}</button>}
        {reference && onLocate && <div className="rh-pressing-pair" aria-label="Show the compared listings in the list" role="group">
          {columns.map(({ choice: { releaseId } }) => {
            const location = locateContext?.(releaseId);
            const text = `Show release ${releaseId} in list${location ? ` · ${location}` : ''}`;
            return !canLocate || canLocate(releaseId)
              ? <button key={releaseId} type="button" className="rh-lookup-link text-left" disabled={disabled}
                onClick={() => onLocate(releaseId)}>{text}</button>
              : <p key={releaseId} className="self-center text-xs text-gray-600">
                {unavailableLocation?.(releaseId) ?? `Release ${releaseId} is outside these choices.`}
              </p>;
          })}
        </div>}
        <details className="rh-pressing-secondary" onToggle={event => setDetailsOpen(event.currentTarget.open)}>
          <summary>Discogs listing details</summary>
          {detailsOpen && <div className="grid min-w-0 gap-2 pb-2">
            <PressingPreview reference={reference && full[0]} target={reference ? full[1] : full[0]} searchedNumber={searchedNumber} showAll includeListedFormat />
            <p className="text-xs text-gray-600">Edition labels describe the Discogs listing. The release market is where it was sold.</p>
            <div className={reference ? 'rh-pressing-pair' : undefined} role="group" aria-label="Discogs sources">{listSources}</div>
          </div>}
        </details>
      </div>
    </details>
  </>;
}

function allRunoutsMissing(choices: readonly PressingCandidate[], evidence: Partial<Record<number, EvidenceResult>>) {
  return choices.length > 0 && choices.every(choice => (
    !choice.pressing?.matrixRunouts?.length && evidence[choice.releaseId]?.status === 'ready'
  ));
}

function missingRunoutMessage(choices: readonly PressingCandidate[], scope: string, uncertainAction: string) {
  const differences = [...differingFields(choices)]
    .filter(field => field === 'format' || field === 'label')
    .map(field => pressingFieldLabels[field].toLowerCase());
  const next = differences.length
    ? `Compare the ${new Intl.ListFormat('en').format(differences)} on your sleeve or label.`
    : 'Check the catalog number and label on your copy.';
  return `Discogs lists no runout markings for ${scope}. ${next} ${uncertainAction}`;
}

function revealPressingEvidence(element: HTMLElement, align: 'start' | 'nearest') {
  const evidence = element.closest<HTMLElement>('.rh-pressing-review__evidence');
  if (!evidence) return;
  const scrollContainer = getComputedStyle(evidence).overflowY === 'visible'
    ? evidence.closest<HTMLElement>('.rh-pressing-review') : evidence;
  if (!scrollContainer) return;

  const style = getComputedStyle(scrollContainer);
  const viewTop = scrollContainer.getBoundingClientRect().top + scrollContainer.clientTop;
  const header = scrollContainer !== evidence ? scrollContainer.querySelector<HTMLElement>(':scope > .rh-dialog-header') : null;
  const start = viewTop + (header?.offsetHeight ?? 0) + (parseFloat(style.scrollPaddingBlockStart) || 0);
  const end = viewTop + scrollContainer.clientHeight - (parseFloat(style.scrollPaddingBlockEnd) || 0);
  const bounds = element.getBoundingClientRect();
  const top = bounds.top - (parseFloat(getComputedStyle(element).scrollMarginBlockStart) || 0);
  if (align === 'start' || top < start) scrollContainer.scrollTop += top - start;
  else if (bounds.bottom > end) scrollContainer.scrollTop += bounds.bottom - end;
}

export function PressingCandidates({
  choices, selectedId, onSelect, searchedNumber, savedReleaseId, savedEvidence, savedEvidenceState, selectedEvidence, selectedEvidenceState,
  disabled, loadDetails, onReadEvidence, onReviewClue,
  preparation, onChangeFilters, morePressingsUrl, savedComparison,
  uncertainAction = 'If you’re unsure, go back without choosing a pressing.',
}: Props) {
  const name = useId();
  const headingId = useId();
  const sharedNumberId = useId();
  const incompleteListId = useId();
  const candidatesId = useId();
  const comparisonId = useId();
  const comparisonHeadingId = useId();
  const runoutStatusId = useId();
  const runoutHelpId = useId();
  const mediumId = useId();
  const releaseTypeId = useId();
  const shortlistId = useId();
  const pinnedRunoutStatusId = useId();
  const pinHintId = useId();
  const shortlistHeading = useRef<HTMLHeadingElement>(null);
  const compareToggle = useRef<HTMLButtonElement>(null);
  const comparisonHeading = useRef<HTMLHeadingElement>(null);
  const runoutHeading = useRef<HTMLHeadingElement>(null);
  const candidateList = useRef<HTMLUListElement>(null);
  const { checkingRunouts: showRunouts, comparing: showComparison, page: requestedPage, medium, releaseType, pins: pinnedIds, update } = preparation;
  const [showTools, setShowTools] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ releaseId: number }>();
  const [chosenPair, setChosenPair] = useState<{ firstId: number; secondId: number; explicit?: boolean }>();
  const focusShortlist = useRef(false);
  const shortlistOrigin = useRef<number>(undefined);
  const focusComparison = useRef(false);
  const focusRunouts = useRef(false);
  const [loadLocally] = useState(createPressingDetailsLoader);
  const [evidence, setEvidence] = useState<Partial<Record<number, EvidenceResult>>>({});
  const [reviewClues, setReviewClues] = useState<Partial<Record<number, string>>>({});
  const recordReviewClue = useCallback((id: number, clue: string) => {
    setReviewClues(current => current[id] === clue ? current : { ...current, [id]: clue });
    onReviewClue?.(id, clue);
  }, [onReviewClue]);
  const reportEvidence = useRef(onReadEvidence);
  useEffect(() => { reportEvidence.current = onReadEvidence; }, [onReadEvidence]);
  const recordEvidence = useCallback((releaseId: number, result: EvidenceResult) => {
    setEvidence(current => ({ ...current, [releaseId]: result }));
    if (result.status === 'ready') reportEvidence.current?.(releaseId, result.details);
  }, []);
  const unique = choices.filter((choice, index) => choices.findIndex(other => other.releaseId === choice.releaseId) === index);
  const withDetails = unique.map(choice => {
    const result = evidence[choice.releaseId];
    return withPressingEvidence(choice, result?.status === 'ready' ? result.details : undefined);
  });
  const formats = withDetails.map(choice => choiceField(choice, 'format'));
  const media = [...new Set(formats.flatMap(pressingMedia))];
  const allowPairChoice = withDetails.length > 2;
  const allowPinning = withDetails.length > pageSize;
  const offerMediaFilter = media.length > 1;
  const mediaChoices = withDetails.filter(choice => matchesPressingMedium(choice, medium));
  const types = [...new Set(mediaChoices.map(choice => pressingReleaseType(choice.pressing?.format)))];
  const offerTypeFilter = types.length > 1;
  const available = mediaChoices.filter(choice => matchesPressingFilters(choice, '', releaseType));
  const lastPage = Math.max(0, Math.ceil(available.length / pageSize) - 1);
  const page = Math.min(requestedPage, lastPage);
  const start = page * pageSize;
  const visible = available.slice(start, start + pageSize);
  const pinned = pinnedIds.flatMap(id => withDetails.filter(choice => choice.releaseId === id));
  const [firstPin, secondPin] = pinned;
  const pinnedCue = firstPin && secondPin && strongestDifference(firstPin, secondPin, searchedNumber);
  const selection = withDetails.find(choice => choice.releaseId === selectedId);
  const selectedOutsideFilters = selection && !matchesPressingFilters(selection, medium, releaseType);
  const selectedOffPage = selection && !selectedOutsideFilters && !visible.includes(selection) && !pinned.includes(selection);
  const inlineRunouts = showRunouts ? visible.filter(choice => !showComparison || !pinnedIds.includes(choice.releaseId)) : [];
  const requests = showComparison || showRunouts ? withDetails.filter(choice => (
    !choice.pressing?.matrixRunouts?.length && !evidence[choice.releaseId] &&
    ((showComparison && pinnedIds.includes(choice.releaseId)) || inlineRunouts.includes(choice))
  )) : [];
  const compareGrid = showRunouts && visible.length > 1;
  const visibleMissing = allRunoutsMissing(inlineRunouts, evidence);
  const inlineRunoutScope = inlineRunouts.length === 1 ? `release ${inlineRunouts[0].releaseId}`
    : inlineRunouts.length === visible.length ? 'these pressings' : 'the unpinned pressings shown here';
  const pinnedMissing = pinned.length > 1 && allRunoutsMissing(pinned, evidence);
  const varying = differingFields(withDetails);
  // Keep the warning based on the search listing. Detailed release lookups can add more label numbers.
  const shared = sharedCatalogNumber(unique, searchedNumber);
  const savedChoice = withDetails.find(choice => choice.releaseId === savedReleaseId);
  const saved = savedReleaseId === undefined ? undefined : withPressingEvidence(savedChoice ?? { releaseId: savedReleaseId }, savedEvidence, 'release');
  const activeSelection = selectedOutsideFilters ? undefined : selection;
  const first = saved ?? visible[0];
  const example = !activeSelection && first ? firstAlternative(first, visible, searchedNumber) ?? (saved ? undefined : first) : undefined;
  const target = activeSelection ?? example ?? (visible.length ? saved : undefined);
  const reference = target
    ? (saved && saved.releaseId !== target.releaseId ? saved : firstAlternative(target, visible, searchedNumber))
    : undefined;
  const targetLabel = activeSelection ? (target?.releaseId === savedReleaseId ? 'Saved pressing selected' : 'Selected pressing')
      : example ? (reference ? 'Catalog example' : 'Catalog listing') : 'Saved pressing';
  const cue = example && exampleCue(example, reference, searchedNumber);
  const comparisonChoices = saved ? [saved, ...withDetails.filter(choice => choice.releaseId !== savedReleaseId)] : withDetails;
  const firstChoice = chosenPair && comparisonChoices.find(choice => choice.releaseId === chosenPair.firstId);
  const secondChoice = chosenPair && comparisonChoices.find(choice => choice.releaseId === chosenPair.secondId);
  const customPair = firstChoice && secondChoice ? { firstChoice, secondChoice } : undefined;
  const isExplicitPair = !!(customPair && chosenPair?.explicit);
  const rightListing = customPair?.secondChoice ?? target;
  const leftListing = customPair?.firstChoice ?? reference ?? (allowPairChoice && rightListing
    ? available.find(choice => choice.releaseId !== rightListing.releaseId) : undefined);
  const canChoosePair = allowPairChoice && leftListing && rightListing;
  const canCompare = !!(leftListing && rightListing);

  const choosePressing = (releaseId: number) => {
    if (showComparison && leftListing && rightListing && !isExplicitPair) {
      if (releaseId === leftListing.releaseId || releaseId === rightListing.releaseId) {
        if (!customPair) setChosenPair({ firstId: leftListing.releaseId, secondId: rightListing.releaseId });
      } else if (customPair) setChosenPair(undefined);
    }
    onSelect(releaseId);
  };

  useLayoutEffect(() => {
    if (!showComparison || !focusComparison.current) return;
    focusComparison.current = false;
    const heading = comparisonHeading.current;
    if (!heading) return;
    heading.focus({ preventScroll: true });
    revealPressingEvidence(heading, 'start');
  }, [showComparison]);

  useLayoutEffect(() => {
    if (!focusRequest) return;
    const radio = candidateList.current?.querySelector<HTMLInputElement>(`input[value="${focusRequest.releaseId}"]`);
    if (!radio) return;
    radio.focus({ preventScroll: true });
    revealPressingEvidence(radio.closest('label') ?? radio, 'nearest');
  }, [focusRequest]);

  useLayoutEffect(() => {
    if (!showComparison || !focusShortlist.current) return;
    focusShortlist.current = false;
    const heading = shortlistHeading.current;
    if (!heading) return;
    heading.focus({ preventScroll: true });
    revealPressingEvidence(heading, 'start');
  }, [showComparison]);

  useLayoutEffect(() => {
    if (!showRunouts || !focusRunouts.current) return;
    focusRunouts.current = false;
    const heading = runoutHeading.current;
    if (!heading) return;
    heading.focus({ preventScroll: true });
    revealPressingEvidence(heading, 'nearest');
  }, [showRunouts]);

  const toggleComparison = () => {
    focusComparison.current = !showComparison;
    if (showComparison) setShowTools(false);
    update({ comparing: !showComparison });
  };

  const toggleRunouts = () => {
    focusRunouts.current = !showRunouts;
    update({ checkingRunouts: !showRunouts });
  };

  const jumpToShortlist = (releaseId?: number) => {
    shortlistOrigin.current = releaseId;
    const heading = shortlistHeading.current;
    if (showComparison && heading) {
      heading.focus({ preventScroll: true });
      revealPressingEvidence(heading, 'start');
    } else {
      focusShortlist.current = true;
      update({ comparing: true });
    }
  };

  const goToPage = (next: number) => {
    update({ page: next });
    const firstChoice = available[next * pageSize];
    if (firstChoice) setFocusRequest({ releaseId: firstChoice.releaseId });
  };

  const returnToChoices = (releaseId = selectedId) => {
    const choice = visible.find(candidate => candidate.releaseId === releaseId) ?? visible[0];
    if (choice) setFocusRequest({ releaseId: choice.releaseId });
  };

  const togglePin = (id: number) => {
    if (pinnedIds.includes(id)) update({ pins: pinnedIds.filter(selected => selected !== id) });
    else if (pinnedIds.length < pinLimit) update({ pins: [...pinnedIds, id] });
  };

  const retry = (id: number) => setEvidence(current => ({ ...current, [id]: undefined }));
  const changeFilters = (nextMedium: string, nextType: string) => {
    update({ medium: nextMedium, releaseType: nextType, page: 0 });
    onChangeFilters?.();
  };
  const findChoice = (releaseId: number, clearFilters = false) => {
    const candidates = clearFilters ? withDetails : available;
    const index = candidates.findIndex(choice => choice.releaseId === releaseId);
    if (index < 0) return;
    update({ medium: clearFilters ? '' : medium, releaseType: clearFilters ? '' : releaseType, page: Math.floor(index / pageSize) });
    if (clearFilters) onChangeFilters?.();
    setFocusRequest({ releaseId });
  };
  const showSelection = () => {
    if (!selection) return;
    findChoice(selection.releaseId, true);
  };
  const evidenceState = (choice: PressingCandidate): EvidenceState | undefined => {
    if (choice.releaseId === savedReleaseId) return savedEvidenceState;
    if (evidence[choice.releaseId]?.status === 'ready' || (choice.releaseId === selectedId && selectedEvidence)) return undefined;
    if (evidence[choice.releaseId]?.status === 'error') return 'unavailable';
    if (requests.some(request => request.releaseId === choice.releaseId)) return 'pending';
    return choice.releaseId === selectedId || unique.length === 1 ? selectedEvidenceState : undefined;
  };
  const listingColumn = (choice: PressingCandidate, label: string): PreviewColumn => ({
    choice: choice.releaseId === selectedId || (unique.length === 1 && unique[0].releaseId === choice.releaseId)
      ? withPressingEvidence(choice, selectedEvidence, 'release') : choice,
    listing: unique.find(candidate => candidate.releaseId === choice.releaseId),
    label,
    state: evidenceState(choice),
  });
  const referenceColumnLabel = leftListing?.releaseId === savedReleaseId
    ? (leftListing?.releaseId === selectedId ? 'Saved pressing selected' : 'Saved pressing')
    : leftListing?.releaseId === selectedId ? 'Selected pressing' : '';
  const referenceColumn = leftListing && { ...listingColumn(leftListing, referenceColumnLabel),
    pairPosition: 'A' as const };
  const targetColumnLabel = !leftListing || rightListing?.releaseId === selectedId ? targetLabel
    : rightListing?.releaseId === savedReleaseId ? 'Saved pressing' : '';
  const targetColumn = rightListing && { ...listingColumn(rightListing.releaseId === savedReleaseId && saved ? saved : rightListing,
    targetColumnLabel),
    pairPosition: leftListing ? 'B' as const : undefined };
  const choiceLocation = (releaseId: number) => {
    const index = available.findIndex(choice => choice.releaseId === releaseId);
    if (index >= 0) return { page: Math.floor(index / pageSize), outsideFilters: false };
    const allIndex = withDetails.findIndex(choice => choice.releaseId === releaseId);
    return allIndex < 0 ? undefined : { page: Math.floor(allIndex / pageSize), outsideFilters: true };
  };
  const locateContext = (releaseId: number) => {
    const location = choiceLocation(releaseId);
    if (!location) return undefined;
    if (location.outsideFilters) return `clear filters · page ${location.page + 1}`;
    return location.page === page ? undefined : `page ${location.page + 1}`;
  };
  const selectComparedPressing = ({ choice }: PreviewColumn) => {
    const { releaseId } = choice;
    if (releaseId === savedReleaseId) return <span>Your saved pressing</span>;
    const location = choiceLocation(releaseId);
    if (!location) return null;
    const checked = releaseId === selectedId;
    return <div>
      <button type="button" className="rh-lookup-link -ml-2 text-left"
      disabled={disabled} aria-pressed={checked}
      aria-label={`Select this pressing · Discogs release ${releaseId}${location.outsideFilters ? ' · clear filters' : ''}`}
      onClick={() => {
        if (checked && !location.outsideFilters) return;
        if (location.outsideFilters) changeFilters('', '');
        choosePressing(releaseId);
      }}>Select this pressing</button>
      {checked && <span className="rh-pressing-candidate-role">Selected to save</span>}
    </div>;
  };
  const locateComparedChoice = (releaseId: number) => {
    const location = choiceLocation(releaseId);
    if (!location) return;
    if (!location.outsideFilters && location.page === page) {
      returnToChoices(releaseId);
      return;
    }
    if (!customPair && leftListing && rightListing) setChosenPair({ firstId: leftListing.releaseId, secondId: rightListing.releaseId });
    findChoice(releaseId, location.outsideFilters);
  };

  if (!unique.length) return null;

  return (
    <fieldset disabled={disabled} aria-labelledby={headingId}
      aria-describedby={[shared && sharedNumberId, morePressingsUrl && incompleteListId].filter(Boolean).join(' ') || undefined}
      className="@container min-w-0 space-y-2 [overflow-wrap:anywhere]">
      {requests.map(({ releaseId }) => <EvidenceRequest key={releaseId} releaseId={releaseId}
        loadDetails={loadDetails ?? loadLocally} onResult={recordEvidence} />)}
      <div className="grid gap-1">
        <p id={headingId} className={offerMediaFilter || offerTypeFilter ? 'text-sm font-semibold' : 'sr-only sm:not-sr-only'}>Choose a pressing</p>
        {(offerMediaFilter || offerTypeFilter) && <div className="rh-pressing-tools text-sm text-gray-600" role="group" aria-label="Filter pressings">
          {offerMediaFilter && <div>
            <label htmlFor={mediumId}>Media</label>
            <select id={mediumId} value={medium} aria-controls={candidatesId}
              className="min-h-11 min-w-0 rounded-lg border border-gray-300 px-2"
              onChange={event => changeFilters(event.target.value, releaseType)}>
              <option value="">All media</option>
              {media.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </div>}
          {offerTypeFilter && <div>
            <label htmlFor={releaseTypeId}>Release type</label>
            <select id={releaseTypeId} value={releaseType} aria-controls={candidatesId}
              className="min-h-11 min-w-0 rounded-lg border border-gray-300 px-2"
              onChange={event => changeFilters(medium, event.target.value)}>
              <option value="">All release types</option>
              {types.filter(Boolean).map(type => <option key={type} value={type}>{type}</option>)}
            </select>
          </div>}
        </div>}
        {(shared || morePressingsUrl) && <p className="text-xs text-gray-600">
          {shared && <span id={sharedNumberId} className="block">{shared.count} listings share {shared.number}.</span>}
          {morePressingsUrl && <span id={incompleteListId} className="block">
            {unique.length === 1 ? 'One listing shown from a partial Discogs result.' : 'Discogs returned a partial list for this album.'}
          </span>}
        </p>}
        {!showComparison && !showRunouts && <p className="rh-pressing-choice-clue text-sm">
          {cue?.guidance ?? 'Check the catalog number and label on your copy.'}
          {cue?.difference && <> <strong className="font-semibold">{cue.difference}</strong></>}
        </p>}
      </div>
      <div className="rh-pressing-step">
        <button type="button" ref={compareToggle} className="rh-lookup-link rh-pressing-compare rh-pressing-step__action"
          aria-expanded={showComparison} aria-controls={comparisonId} onClick={toggleComparison}>
          {canCompare ? 'Compare listings' : 'Inspect listing evidence'}
        </button>
        {firstPin && <button type="button" className="rh-lookup-link rh-pressing-compare" aria-controls={showComparison ? shortlistId : undefined}
          aria-label={secondPin ? 'Compare 2 pinned pressings' : 'Go to 1 pinned pressing'}
          onClick={() => jumpToShortlist()}>{secondPin ? 'Compare 2 pins' : '1 pinned'}</button>}
      </div>
      <div id={comparisonId} role="region" aria-labelledby={showComparison ? comparisonHeadingId : undefined} hidden={!showComparison}>
        {showComparison && <div className="rh-pressing-evidence-tools grid gap-2">
          <h3 id={comparisonHeadingId} ref={comparisonHeading} tabIndex={-1} className="text-sm font-semibold">Listing evidence</h3>
          {referenceColumn && targetColumn && selection &&
            selection.releaseId !== referenceColumn.choice.releaseId && selection.releaseId !== targetColumn.choice.releaseId &&
            <p className="text-xs text-gray-600">Selected to save · Discogs release {selection.releaseId}</p>}
          {referenceColumn && targetColumn ? (
            <PressingPairEvidence reference={referenceColumn} target={targetColumn} searchedNumber={searchedNumber}
              loadDetails={loadDetails ?? loadLocally} onReadEvidence={onReadEvidence} onReviewClue={recordReviewClue} onLocate={locateComparedChoice}
              canLocate={releaseId => !!choiceLocation(releaseId)} locateContext={locateContext} renderAction={selectComparedPressing} onToolsChange={setShowTools}
              unavailableLocation={releaseId => `Release ${releaseId} is the saved listing.`}
              disabled={disabled} uncertainAction={uncertainAction} announceChanges={isExplicitPair}>
              <button type="button" className="rh-lookup-link justify-self-start" aria-controls={candidatesId}
                onClick={() => returnToChoices()}>Jump to candidates</button>
              {canChoosePair && <PressingPairSelects choices={comparisonChoices} searchedNumber={searchedNumber} savedReleaseId={savedReleaseId}
                firstId={leftListing.releaseId} secondId={rightListing.releaseId}
                onChangeFirst={firstId => setChosenPair({ firstId, secondId: rightListing.releaseId, explicit: true })}
                onChangeSecond={secondId => setChosenPair({ firstId: leftListing.releaseId, secondId, explicit: true })} />}
            </PressingPairEvidence>
          ) : targetColumn && <PressingPairEvidence target={targetColumn} searchedNumber={searchedNumber}
            loadDetails={loadDetails ?? loadLocally} onReadEvidence={onReadEvidence} onReviewClue={recordReviewClue}
            disabled={disabled} uncertainAction={uncertainAction} onToolsChange={setShowTools} />}
        </div>}
      </div>
      {selectedOutsideFilters && <button type="button" className="rh-lookup-link -ml-2 text-left" onClick={showSelection}>Show selected pressing</button>}
      {showRunouts && <div>
        <h3 ref={runoutHeading} tabIndex={-1} className="text-sm font-semibold"
          aria-describedby={visibleMissing ? runoutStatusId : undefined}>Runout marks on these pressings</h3>
        <p id={runoutStatusId} role="status" aria-atomic="true" className="text-sm text-gray-600">
          {visibleMissing && missingRunoutMessage(inlineRunouts, inlineRunoutScope, uncertainAction)}
        </p>
        <p className="text-xs text-gray-600">{runoutClue}</p>
      </div>}
      {showComparison && canCompare && allowPinning && !firstPin && <p hidden={!showTools} id={pinHintId} className="text-xs text-gray-600">Pin two pressings to compare them across pages.</p>}
      <ul id={candidatesId} ref={candidateList} className={`min-w-0 divide-y divide-gray-200 border-y border-gray-200 ${compareGrid
        ? '@min-[30rem]:grid @min-[30rem]:grid-cols-2 @min-[30rem]:gap-2 @min-[30rem]:divide-y-0 @min-[30rem]:border-y-0' : ''}
        ${compareGrid && visible.length > 2 ? '@min-[40rem]:grid-cols-3' : ''}`}>
        {visible.map(choice => {
          const { releaseId } = choice;
          const checked = selectedId === releaseId;
          const isPinned = pinnedIds.includes(releaseId);
          const pairLabel = showComparison && leftListing && (leftListing.releaseId === releaseId ? 'Listing A'
            : rightListing?.releaseId === releaseId ? 'Listing B' : undefined);
          const roles = [
            checked ? (releaseId === savedReleaseId ? 'Saved pressing selected' : 'Selected pressing') : releaseId === savedReleaseId && 'Your saved pressing',
            pairLabel,
            isPinned && 'Pinned',
          ].filter(Boolean).join(' · ');
          return (
            <li key={releaseId} className={`min-w-0 ${checked ? 'bg-blue-50' : ''} ${compareGrid
              ? '@min-[30rem]:row-span-2 @min-[30rem]:grid @min-[30rem]:grid-rows-subgrid @min-[30rem]:rounded-lg @min-[30rem]:border @min-[30rem]:border-gray-200' : ''}`}>
              <div className={`grid min-w-0 items-start gap-x-2 ${showRunouts ? '' : 'sm:grid-cols-[minmax(0,1fr)_auto]'}`}>
                <label className="flex min-h-11 min-w-0 cursor-pointer items-start gap-2 px-2 py-2 text-sm">
                  <input type="radio" name={name} value={releaseId} checked={checked} onChange={() => choosePressing(releaseId)}
                    className="mt-1 shrink-0 accent-blue-600" />
                  <span className="min-w-0">
                    {roles && <span className="rh-pressing-candidate-role">{roles}</span>}
                    <PressingFacts choice={choice} varying={varying} formats={formats} searchedNumber={searchedNumber} />
                    {reviewClues[releaseId] && <span className="rh-pressing-review-clue block">{reviewClues[releaseId]}</span>}
                    {choice.catalogNumberMatch === 'unverified' && <span className="block text-gray-600">Check the number on the listing.</span>}
                  </span>
                </label>
                {showComparison && (canCompare || unique.length > 1) && <div hidden={!showTools} className={`rh-pressing-candidate-tools flex min-w-0 flex-wrap items-center gap-x-1 px-2 ${showRunouts ? '' : 'sm:max-w-64 sm:justify-end'}`}>
                  {allowPinning && <button type="button" className="rh-lookup-link aria-disabled:opacity-60"
                    aria-label={`${isPinned ? 'Unpin pressing' : 'Pin for comparison'} · ${candidateLabel(choice, searchedNumber, formats)}`}
                    aria-describedby={pinHintId} aria-disabled={!isPinned && pinned.length >= pinLimit}
                    onClick={() => togglePin(releaseId)}>{isPinned ? 'Unpin' : 'Pin'}</button>}
                  {releaseId === secondPin?.releaseId && <button type="button" className="rh-lookup-link" aria-controls={shortlistId}
                    onClick={() => jumpToShortlist(releaseId)}>Compare pinned pressings</button>}
                  <PressingListingDetails choice={choice} />
                </div>}
              </div>
              {inlineRunouts.includes(choice) && !visibleMissing && <CandidateRunout choice={choice} result={evidence[releaseId]} onRetry={retry} disabled={disabled} />}
            </li>
          );
        })}
      </ul>
      {(allowPinning || medium || releaseType) && (
        <div className="flex flex-wrap items-center gap-x-2 text-sm">
          <p role="status" className="mr-auto text-xs text-gray-600">
            {lastPage > 0
              ? `Pressings ${start + 1}–${start + visible.length} of ${available.length}`
              : `${available.length} ${medium ? `${medium} ` : ''}${available.length === 1 ? 'pressing' : 'pressings'}`}
          </p>
          {page > 0 && <button type="button" className="rh-lookup-link" onClick={() => goToPage(page - 1)}>Previous pressings</button>}
          {page < lastPage && <button type="button" className="rh-lookup-link" onClick={() => goToPage(page + 1)}>More pressings</button>}
        </div>
      )}
      {(visible.length > 1 || showRunouts) && <details className="rh-pressing-secondary">
        <summary>Runouts on this page</summary>
        <p id={runoutHelpId} className="text-xs text-gray-600">{runoutClue}</p>
        <button type="button" className="rh-lookup-link rh-pressing-compare"
          aria-expanded={showRunouts} aria-controls={candidatesId} aria-describedby={runoutHelpId} onClick={toggleRunouts}>
          {showRunouts ? 'Hide runout marks' : 'Check runout marks'}
        </button>
      </details>}
      {morePressingsUrl && <a href={morePressingsUrl} className="rh-comparison-source" target="_blank" rel="noreferrer">
        Find more on Discogs<span className="sr-only"> (opens in a new tab)</span>
      </a>}
      {showComparison && canCompare && <div hidden={!showTools}>{savedComparison}</div>}
      {showComparison && firstPin && (
        <section id={shortlistId} aria-labelledby={`${shortlistId}-title`} className="rh-pressing-evidence-tools grid min-w-0 gap-2">
          <div className="rh-pressing-chooser-heading">
            <h3 id={`${shortlistId}-title`} ref={shortlistHeading} tabIndex={-1} className="text-sm font-semibold"
              aria-describedby={pinnedMissing ? pinnedRunoutStatusId : undefined}>{secondPin ? 'Pinned pressing evidence' : 'Pinned pressings'}</h3>
            <button type="button" className="rh-lookup-link" aria-controls={candidatesId}
              onClick={() => returnToChoices(shortlistOrigin.current)}>Back to pressing choices</button>
          </div>
          {secondPin && <>
            <p className="text-xs text-gray-600">
              {pinnedCue?.cue ?? runoutClue}
            </p>
            <PressingPreview showAll searchedNumber={searchedNumber}
              reference={{ choice: firstPin, label: 'First pin', state: evidenceState(firstPin) }}
              target={{ choice: secondPin, label: 'Second pin', state: evidenceState(secondPin) }} />
          </>}
          <p id={pinHintId} role="status" className="text-xs text-gray-600">
            {secondPin ? 'Unpin one to compare another pressing.' : 'Pin one more pressing to compare across pages.'}
          </p>
          <p id={pinnedRunoutStatusId} role="status" aria-atomic="true" className="empty:sr-only text-sm text-gray-600">
            {pinnedMissing && missingRunoutMessage(pinned, 'the pinned pressings', uncertainAction)}
          </p>
          <ul className="grid min-w-0 gap-2 @min-[30rem]:grid-cols-2">
            {pinned.map(choice => {
              const { releaseId } = choice;
              const checked = releaseId === selectedId;
              const outsideMedia = !matchesPressingFilters(choice, medium, releaseType);
              return <li key={releaseId} className="grid min-w-0 content-start gap-1 border-t border-gray-200 px-2 py-2 text-sm">
                {secondPin ? <p className="font-semibold">Discogs release {releaseId}</p>
                  : <div><PressingFacts choice={choice} formats={formats} searchedNumber={searchedNumber} /></div>}
                {releaseId === savedReleaseId && <p className="text-gray-600">Your saved pressing</p>}
                {outsideMedia && <p className="text-gray-600">Outside the current filters</p>}
                <PressingListingDetails choice={choice} />
                {!pinnedMissing && <CandidateRunout choice={choice} result={evidence[releaseId]} onRetry={retry} disabled={disabled} />}
                <div className="flex flex-wrap gap-x-1">
                  <button type="button" className="rh-lookup-link -ml-2 text-left aria-disabled:opacity-60" aria-disabled={checked || outsideMedia}
                    aria-label={`${checked ? 'Selected pressing' : 'Select pressing'} · ${candidateLabel(choice, searchedNumber, formats)}`}
                    onClick={() => { if (!checked && !outsideMedia) choosePressing(releaseId); }}>
                    {checked ? 'Selected pressing' : 'Select pressing'}
                  </button>
                  <button type="button" className="rh-lookup-link" aria-label={`Unpin pressing · ${candidateLabel(choice, searchedNumber, formats)}`}
                    onClick={() => {
                      const control = secondPin ? shortlistHeading.current : compareToggle.current;
                      if (control) {
                        control.focus({ preventScroll: true });
                        revealPressingEvidence(control, 'nearest');
                      }
                      togglePin(releaseId);
                    }}>Unpin</button>
                </div>
              </li>;
            })}
          </ul>
        </section>
      )}
      {selectedOffPage && <details className="rh-pressing-secondary">
        <summary>Selected pressing details</summary>
        <PressingSelectionSummary choice={selection} formats={formats} searchedNumber={searchedNumber} />
      </details>}
    </fieldset>
  );
}
