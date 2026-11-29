import api, { type PressingDetails } from './api';

export interface PressingCandidate {
  releaseId: number;
  pressing?: PressingDetails;
  year?: number;
  catalogNumberMatch?: 'exact' | 'unverified';
}

function formatParts(value: string) {
  return value.split('·').map(part => part.trim()).filter(Boolean);
}

export function concisePressingValue(value: string, limit: number) {
  if (value.length <= limit) return value;
  const boundary = value.lastIndexOf(' · ', limit - 1);
  return `${value.slice(0, boundary > 0 ? boundary : limit - 1).trimEnd()}…`;
}

export function summarizePressingFormat(value: string, formats: readonly string[], limit: number): string {
  const summary = concisePressingValue(value, limit);
  if (summary === value) return value;

  // A shorter sibling can fit a deciding qualifier that this value would hide.
  const visiblePrefix = summary.slice(0, -1).toLowerCase();
  const peers = formats.filter(format => {
    const normalized = format.toLowerCase();
    return normalized !== value.toLowerCase() &&
      (normalized === visiblePrefix || normalized.startsWith(`${visiblePrefix} · `) ||
        concisePressingValue(format, limit).toLowerCase() === summary.toLowerCase());
  });
  if (!peers.length) return summary;

  const [medium, ...qualifiers] = formatParts(value);
  if (!medium || !qualifiers.length) return summary;
  const peerParts = peers.map(format => new Set(formatParts(format).map(part => part.toLowerCase())));
  const differences = qualifiers.map(part => ({
    part,
    occurrences: peerParts.filter(parts => parts.has(part.toLowerCase())).length,
  })).filter(({ occurrences }) => occurrences < peers.length)
    .sort((a, b) => a.occurrences - b.occurrences);
  if (!differences.length) return summary;

  const facts = [medium];
  // Keep LP or other short physical format data when it leaves room for the differences.
  const physicalFormat = qualifiers[0];
  if (/^(LP|EP|Single|\d{1,2}")$/i.test(physicalFormat) && physicalFormat !== differences[0].part &&
    [medium, physicalFormat, differences[0].part].join(' · ').length <= limit) {
    facts.push(physicalFormat);
  }
  for (const { part } of differences) {
    const room = limit - facts.join(' · ').length - ' · '.length;
    if (part.length <= room) facts.push(part);
    else if (facts.length === 1 && room >= 6) facts.push(concisePressingValue(part, room));
  }
  return facts.join(' · ');
}

const mediumNames = new Map([
  ['vinyl', 'Vinyl'], ['lp', 'Vinyl'], ['cd', 'CD'], ['cdr', 'CDr'], ['cassette', 'Cassette'],
  ['shellac', 'Shellac'], ['file', 'File'], ['dvd', 'DVD'], ['blu-ray', 'Blu-ray'], ['minidisc', 'MiniDisc'],
]);

export function pressingMedia(format = ''): string[] {
  return Array.from(new Set(formatParts(format).flatMap(part => {
    const medium = mediumNames.get(part.toLowerCase());
    return medium ? [medium] : [];
  })));
}

export function matchesPressingMedium(choice: PressingCandidate, medium: string) {
  return !medium || pressingMedia(choice.pressing?.format).includes(medium);
}

export function pressingReleaseType(format = '') {
  const parts = formatParts(format).map(part => part.toLowerCase());
  if (parts.includes('box set')) return 'Box sets';
  if (parts.some(part => /^(?:maxi[- ]?)?single$/.test(part))) return 'Singles';
  if (parts.includes('ep')) return 'EPs';
  if (parts.includes('compilation')) return 'Compilations';
  if (parts.includes('album') || parts.includes('lp')) return 'Albums / LPs';
  return '';
}

export function matchesPressingFilters(choice: PressingCandidate, medium: string, releaseType: string) {
  return matchesPressingMedium(choice, medium) &&
    (!releaseType || pressingReleaseType(choice.pressing?.format) === releaseType);
}

export function pressingFormatFacts(value: string) {
  const parts = formatParts(value);
  const size = parts.find(part => /^\d{1,2}\s*(?:"|″|inch(?:es)?)$/i.test(part));
  return {
    format: pressingMedia(value).join(' · '),
    size: size ? `${Number.parseInt(size, 10)}"` : '',
    type: parts.find(part => /^(LP|EP)$/i.test(part)) ?? '',
    mix: parts.find(part => /^(mono|stereo|quadraphonic)$/i.test(part)) ?? '',
    speed: parts.find(part => /^(?:16|33|45|78)[\d\s./⅓¼]*\s*rpm$/i.test(part)) ?? '',
  };
}

export function withPressingEvidence(choice: PressingCandidate, details?: PressingDetails | null,
  priority: 'listing' | 'release' = 'listing'): PressingCandidate {
  if (!details) return choice;
  const summary = { ...choice.pressing, year: choice.pressing?.year ?? choice.year };
  const [first, fallback] = priority === 'release' ? [details, summary] : [summary, details];
  return { ...choice, pressing: {
    catalogNumber: first.catalogNumber?.trim() || fallback.catalogNumber?.trim(),
    label: first.label?.trim() || fallback.label?.trim(),
    country: first.country?.trim() || fallback.country?.trim(),
    format: first.format?.trim() || fallback.format?.trim(),
    year: first.year ?? fallback.year,
    matrixRunouts: details.matrixRunouts?.length ? details.matrixRunouts : summary.matrixRunouts,
  } };
}

export function catalogNumberKey(value: string) {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join('') ?? '';
}

function listedCatalogNumbers(value?: string) {
  return (value ?? '').split('·').map(part => part.trim()).filter(part => {
    const key = catalogNumberKey(part);
    return key && key !== 'none';
  });
}

export function additionalCatalogNumber(proposed: string | undefined, current: string | undefined, shared: string) {
  const currentNumbers = listedCatalogNumbers(current).map(catalogNumberKey);
  if (!currentNumbers.length) return;
  const sharedKey = catalogNumberKey(shared);
  return listedCatalogNumbers(proposed).find(number => {
    const key = catalogNumberKey(number);
    return key !== sharedKey && !currentNumbers.includes(key);
  });
}

export function catalogNumberListKey(value: string) {
  return [...new Set(listedCatalogNumbers(value).map(catalogNumberKey))].sort().join('·');
}

type Runout = NonNullable<PressingDetails['matrixRunouts']>[number];

function runoutKey(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function explicitRunoutSide(text: string) {
  const sides = Array.from(text.matchAll(/\bside\s*[-:]?\s*([A-Z]|\d{1,2})\b(?!\s*(?:\/|&|and\b)\s*(?:[A-Z]|\d{1,2})\b)|\b([A-Z]|\d{1,2})[\s-]+side\b/gi),
    match => (match[1] ?? match[2]).toUpperCase());
  return [...new Set(sides)];
}

function runoutsBySide(markings: readonly Runout[]) {
  const bySide = new Map<string, Map<string, Runout>>();
  for (const mark of markings) {
    const value = mark.value.trim();
    if (!value) continue;
    const description = mark.description ?? '';
    const sides = new Set([...explicitRunoutSide(description), ...explicitRunoutSide(value)]);
    // Discogs also uses labels such as "Runout A" without the word "side".
    const runoutSide = description.match(/^\s*\(?runout\s*[-:]?\s*([A-Z])\b(?!\s*(?:\/|&|and\b)\s*[A-Z]\b)/i)?.[1];
    if (runoutSide) sides.add(runoutSide.toUpperCase());
    if (sides.size !== 1) continue;
    const [side] = sides;
    const sideMarks = bySide.get(side) ?? new Map<string, Runout>();
    sideMarks.set(runoutKey(value), { ...mark, value });
    bySide.set(side, sideMarks);
  }
  return bySide;
}

export function differingSameSideRunouts(current: readonly Runout[], proposed: readonly Runout[]) {
  const currentBySide = runoutsBySide(current);
  const proposedBySide = runoutsBySide(proposed);
  for (const [side, marks] of currentBySide) {
    const alternatives = proposedBySide.get(side);
    if (!alternatives || [...marks.keys()].some(value => alternatives.has(value))) continue;
    const [currentMark] = marks.values();
    const [proposedMark] = alternatives.values();
    return { label: `Runout · Side ${side}`, current: currentMark, proposed: proposedMark };
  }
}

export function physicalPressingLabels(value = '') {
  // Discogs appends a number to disambiguate label entries with the same name.
  return value.split('·').map(label => label.trim().replace(/\s+\(\d+\)$/, '')).filter(label =>
    label && !/^(?:distribut(?:or|ion)(?:$|\s*[:–-])|distributed by\b)/i.test(label));
}

function pressingLabelKeys(value?: string) {
  return physicalPressingLabels(value).map(runoutKey);
}

export function pressingLabelsDiffer(left?: string, right?: string) {
  const first = pressingLabelKeys(left);
  const second = pressingLabelKeys(right);
  return first.length > 0 && second.length > 0 && first.every(label => !second.includes(label));
}

type PressingClue = { label: string; value: string; sharedNumber?: string };

export function distinguishingPressingClue(
  checked: PressingDetails | null | undefined,
  alternatives: readonly PressingCandidate[],
  evidenceFor: (releaseId: number) => PressingDetails | undefined,
  { searchedNumber, sampled, listed }: { searchedNumber?: string; sampled?: boolean; listed?: PressingCandidate } = {},
): PressingClue | undefined {
  if (!checked) return;
  const rivals = alternatives.map(choice => {
    const evidence = evidenceFor(choice.releaseId);
    const pressing = withPressingEvidence(choice, evidence, 'release').pressing;
    const catalog = [choice.pressing?.catalogNumber, evidence?.catalogNumber, choice.catalogNumberMatch === 'exact' && searchedNumber]
      .filter(Boolean).join(' · ');
    const labels = [choice.pressing?.label, evidence?.label].filter(Boolean).join(' · ');
    return { pressing, labels, numbers: listedCatalogNumbers(catalog).map(catalogNumberKey), sides: runoutsBySide(pressing?.matrixRunouts ?? []) };
  });
  if (!rivals.length) {
    const mark = checked.matrixRunouts?.find(({ value }) => runoutKey(value));
    if (mark) return { label: 'Runout', value: mark.value.trim() };
  }
  for (const [side, marks] of runoutsBySide(checked.matrixRunouts ?? [])) {
    for (const [key, mark] of marks) {
      if (rivals.every(rival => rival.sides.has(side) && !rival.pressing?.matrixRunouts?.some(other => runoutKey(other.value) === key))) {
        return { label: `Runout · Side ${side}`, value: mark.value };
      }
    }
  }
  if (sampled) return;

  const checkedNumbers = listedCatalogNumbers(checked.catalogNumber);
  const number = checkedNumbers.find(value =>
    rivals.every(rival => rival.numbers.length > 0 && !rival.numbers.includes(catalogNumberKey(value))));
  const selectedNumbers = [...checkedNumbers, ...listedCatalogNumbers(listed?.pressing?.catalogNumber)];
  if (searchedNumber && listed?.catalogNumberMatch === 'exact') selectedNumbers.unshift(searchedNumber);
  const sharedNumber = selectedNumbers.find(value => rivals.some(rival => rival.numbers.includes(catalogNumberKey(value))));
  if (number && !sharedNumber) return { label: 'Catalog number', value: number };
  if (!rivals.length) return;

  const normalized = (value?: string) => value?.trim().toLowerCase().replace(/\s+/g, ' ');
  const [label] = physicalPressingLabels(checked.label);
  if (label && rivals.every(({ labels }) => pressingLabelsDiffer(checked.label, labels))) return { label: 'Label', value: label };

  const chosenFormat = pressingFormatFacts(checked.format ?? '');
  const otherFormats = rivals.map(({ pressing }) => pressingFormatFacts(pressing?.format ?? ''));
  const formatFields = [['size', 'Record size'], ['mix', 'Mix'], ['speed', 'Speed'], ['type', 'Record type']] as const;
  for (const [field, title] of formatFields) {
    const value = chosenFormat[field];
    if (value && otherFormats.every(format => format[field] && normalized(format[field]) !== normalized(value))) {
      return { label: title, value };
    }
  }
  if (number) return { label: 'Catalog number', value: number, sharedNumber };
}

export function preferredCatalogNumber(value?: string, searchedNumber = '') {
  const numbers = listedCatalogNumbers(value);
  const searchedKey = catalogNumberKey(searchedNumber);
  return numbers.find(number => catalogNumberKey(number) === searchedKey) ?? numbers[0];
}

export function sharedCatalogNumber(choices: readonly PressingCandidate[], searchedNumber?: string) {
  const entered = searchedNumber?.trim() ?? '';
  const enteredKey = catalogNumberKey(entered);
  const numbers = new Map<string, { number: string; releases: Set<number> }>();

  for (const choice of choices) {
    const parts = listedCatalogNumbers(choice.pressing?.catalogNumber);
    if (enteredKey && choice.catalogNumberMatch === 'exact') parts.push(entered);
    for (const part of parts) {
      const key = catalogNumberKey(part);
      if (!key || key === 'none') continue;
      const group = numbers.get(key) ?? { number: key === enteredKey ? entered : part.trim(), releases: new Set<number>() };
      group.releases.add(choice.releaseId);
      numbers.set(key, group);
    }
  }

  const enteredGroup = numbers.get(enteredKey);
  const shared = enteredGroup && enteredGroup.releases.size > 1 ? enteredGroup :
    [...numbers.values()].filter(group => group.releases.size > 1).sort((a, b) => b.releases.size - a.releases.size)[0];
  return shared && { number: shared.number, count: shared.releases.size };
}

type PressingResponse = { pressing: PressingDetails | null };
export type LoadPressingDetails = (releaseId: number, signal: AbortSignal) => Promise<PressingResponse>;
type PendingRead = { controller: AbortController; promise: Promise<PressingResponse>; listeners: number };

// Keep completed evidence for this dialog. A canceled subscriber must not interrupt another view of the same release.
export function createPressingDetailsLoader(): LoadPressingDetails {
  const pending = new Map<number, PendingRead>();
  const completed = new Map<number, PressingResponse>();

  return (releaseId, signal) => {
    if (signal.aborted) return Promise.reject(signal.reason);
    const cached = completed.get(releaseId);
    if (cached) return Promise.resolve(cached);

    let read = pending.get(releaseId);
    if (!read) {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
      const promise = api.getPressingDetails(releaseId, signal);
      const started: PendingRead = { controller, promise, listeners: 0 };
      pending.set(releaseId, started);
      read = started;
      void promise.then(result => {
        if (pending.get(releaseId) !== started) return;
        pending.delete(releaseId);
        completed.set(releaseId, result);
      }, () => {
        if (pending.get(releaseId) === started) pending.delete(releaseId);
      });
    }

    const active = read;
    active.listeners += 1;
    return new Promise((resolve, reject) => {
      const release = () => {
        signal.removeEventListener('abort', abort);
        active.listeners -= 1;
      };
      const abort = () => {
        release();
        if (!active.listeners && pending.get(releaseId) === active) {
          pending.delete(releaseId);
          active.controller.abort();
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      void active.promise.then(result => {
        if (signal.aborted) return;
        release();
        resolve(result);
      }, error => {
        if (signal.aborted) return;
        release();
        reject(error);
      });
    });
  };
}
