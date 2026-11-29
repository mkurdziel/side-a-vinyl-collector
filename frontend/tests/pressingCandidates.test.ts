import { createElement, useState, type ComponentProps } from 'react';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PressingDetails } from '../src/services/api';
import { PressingCandidates, PressingSelectionSummary, type PressingCandidate } from '../src/components/PressingCandidates';
import { usePressingPreparation } from '../src/hooks/usePressingPreparation';
import { createPressingDetailsLoader, distinguishingPressingClue, sharedCatalogNumber, summarizePressingFormat } from '../src/services/pressingEvidence';

const { getPressingDetails } = vi.hoisted(() => ({ getPressingDetails: vi.fn() }));
vi.mock('../src/services/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/api')>(),
  default: { getPressingDetails },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('requires a checked clue that separates the pressing from the listed alternatives', () => {
  const summary = { catalogNumber: 'CAT-1', label: 'Same Label', format: 'Vinyl · LP' };
  const rival = { releaseId: 2, catalogNumberMatch: 'exact' as const, pressing: summary };
  const options = { searchedNumber: 'CAT-1' };
  expect(distinguishingPressingClue(summary, [rival], () => undefined, options)).toBeUndefined();
  expect(distinguishingPressingClue({ format: 'Vinyl' }, [], () => undefined)).toBeUndefined();
  expect(distinguishingPressingClue({ catalogNumber: 'CAT-1 · ALT-2' }, [rival], () => undefined, options))
    .toEqual({ label: 'Catalog number', value: 'ALT-2', sharedNumber: 'CAT-1' });
  expect(distinguishingPressingClue({ catalogNumber: 'CAT-1 · ALT-2' }, [rival],
    () => ({ catalogNumber: 'ALT 2' }), options)).toBeUndefined();
  const checkedAlias = { catalogNumber: 'ALT-2' };
  expect(distinguishingPressingClue(checkedAlias, [rival], () => undefined, { ...options, listed: rival }))
    .toEqual({ label: 'Catalog number', value: 'ALT-2', sharedNumber: 'CAT-1' });
  const checked = { ...summary, matrixRunouts: [{ value: 'ETCH-A1', description: 'Side A' }] };
  expect(distinguishingPressingClue(checked, [rival], () => undefined, options)).toBeUndefined();
  expect(distinguishingPressingClue(checked, [rival],
    () => ({ matrixRunouts: [{ value: 'ETCH-A2', description: 'Runout A' }] }), options))
    .toEqual({ label: 'Runout · Side A', value: 'ETCH-A1' });
});
it('compares the names printed on the record across listing and release label data', () => {
  const rival = { releaseId: 2, pressing: { label: 'Sunrise Records' } };
  const checked = { label: 'Sunrise Records (4)' };
  expect(distinguishingPressingClue(checked, [rival], () => undefined)).toBeUndefined();
  expect(distinguishingPressingClue(checked, [rival], () => ({ label: 'Sunrise Records (6)' }))).toBeUndefined();
  expect(distinguishingPressingClue(checked, [rival], () => ({ label: 'Different listing label' }))).toBeUndefined();
  expect(distinguishingPressingClue({ label: 'Sunrise Records (4) · Another Company' }, [rival], () => undefined))
    .toBeUndefined();
  expect(distinguishingPressingClue({ label: 'Distributor: Another Company' }, [rival], () => undefined))
    .toBeUndefined();
  expect(distinguishingPressingClue({ label: 'New Label (2) · Distributed by Another Company' }, [rival], () => undefined))
    .toEqual({ label: 'Label', value: 'New Label' });
});

let renderer: ReturnType<typeof create> | undefined;
const textOf = (node: ReactTestInstance): string => node.children.map(child => typeof child === 'string' ? child : textOf(child)).join('');
const button = (label: string) => renderer!.root.findAllByType('button').find(control =>
  control.props['aria-label'] === label || textOf(control) === label)!;
const toggleComparison = () => act(async () => button('Compare listings').props.onClick());
const status = () => renderer!.root.findAllByProps({ role: 'status' }).map(textOf);
const radios = () => renderer!.root.findAllByProps({ type: 'radio' }).map(control => control.props.value);
const radioLabels = () => renderer!.root.findAllByType('label').filter(node => node.findAllByProps({ type: 'radio' }).length > 0);
const selectByLabel = (label: string) => {
  const id = renderer!.root.findAllByType('label').find(control => textOf(control) === label)!.props.htmlFor;
  return renderer!.root.findByProps({ id });
};

function CandidatePicker({ reviewKey, ...props }: Omit<ComponentProps<typeof PressingCandidates>, 'preparation'> & { reviewKey?: string }) {
  const preparation = usePressingPreparation(reviewKey, props.choices);
  return createElement(PressingCandidates, { ...props, preparation });
}

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const choices: PressingCandidate[] = [
  { releaseId: 1, pressing: { catalogNumber: 'S-5233 · ALT-12', label: 'Alshire', format: 'LP · Stereo' } },
  { releaseId: 2, pressing: { catalogNumber: 'S 5233', label: 'Alshire', format: 'LP · Mono', country: 'Canada' } },
  { releaseId: 3, year: 1972, pressing: { catalogNumber: 'S-5233' } },
  { releaseId: 4, pressing: { catalogNumber: 'ALT-42' } },
  { releaseId: 5, pressing: { catalogNumber: 'ALT-55' } },
];

describe('pressing candidate evidence', () => {
  it.each([
    { name: 'one known listing', editions: choices.slice(0, 1), expectedColumns: 2 },
    { name: 'one listing from a partial response', editions: choices.slice(0, 1), sampled: true, expectedColumns: 2 },
    { name: 'one listing matching the saved release', editions: choices.slice(0, 1), savedReleaseId: 1, expectedColumns: 2 },
    { name: 'one listing and a different saved release', editions: choices.slice(0, 1), savedReleaseId: 44, expectedColumns: 3 },
    { name: 'a saved candidate selected beside another available listing', editions: choices.slice(0, 2), savedReleaseId: 1,
      selectedId: 1, expectedColumns: 3 },
  ])('names the evidence action accurately for $name', async ({ editions, savedReleaseId, selectedId, sampled, expectedColumns }) => {
    const focusEvidence = vi.fn();
    const onSelect = vi.fn();
    const morePressingsUrl = sampled ? 'https://www.discogs.com/search/?q=Artist+Album&type=release' : undefined;
    getPressingDetails.mockResolvedValue({ pressing: null });
    await act(async () => {
      renderer = create(createElement(CandidatePicker, { choices: editions, savedReleaseId, selectedId, morePressingsUrl, onSelect }), {
        createNodeMock: node => node.type === 'h3' && node.props.children === 'Listing evidence'
          ? { focus: focusEvidence, closest: () => null } : null,
      });
    });
    const single = expectedColumns === 2;
    expect(button(single ? 'Compare listings' : 'Inspect listing evidence')).toBeUndefined();
    await act(async () => button(single ? 'Inspect listing evidence' : 'Compare listings').props.onClick());
    expect(focusEvidence).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(renderer!.root.findByType('thead').findAllByType('th')).toHaveLength(expectedColumns);
    expect(radios()).toEqual(editions.map(edition => edition.releaseId));
    expect(onSelect).not.toHaveBeenCalled();
    if (single) {
      const marks = renderer!.root.findByProps({ 'aria-label': 'Runout marks on this listing' });
      expect(marks.props.hidden).not.toBe(true);
      expect(textOf(renderer!.root)).toContain('Look just inside the last track for etched or stamped marks.');
      expect(getPressingDetails.mock.calls.map(([id]) => id)).toEqual([editions[0].releaseId]);
    }
    if (sampled) {
      const link = renderer!.root.findByProps({ href: morePressingsUrl });
      expect(textOf(link)).toContain('Find more on Discogs');
      const chooser = renderer!.root.findByType('fieldset');
      expect(textOf(chooser.findByProps({ id: chooser.props['aria-describedby'] }))).toBe('One listing shown from a partial Discogs result.');
    }
  });

  it('finds a compared release on another page and explicitly reveals a filtered release without selecting it', async () => {
    const editions = Array.from({ length: 6 }, (_, index) => ({
      releaseId: 501 + index, pressing: { format: index === 4 ? 'CD' : 'Vinyl · LP', catalogNumber: `ABC-${index + 1}` },
    }));
    const found = vi.fn();
    const focus = vi.fn();
    const onSelect = vi.fn();
    const onChangeFilters = vi.fn();
    getPressingDetails.mockResolvedValue({ pressing: null });
    await act(async () => {
      renderer = create(createElement(CandidatePicker, { choices: editions, selectedId: 502, onSelect, onChangeFilters }), {
        createNodeMock: node => node.type === 'ul' ? { querySelector: (query: string) => {
          found(query);
          return { focus, closest: () => null };
        } } : null,
      });
    });
    await toggleComparison();
    const pin = renderer!.root.findAllByType('button').find(control => control.props['aria-label']?.startsWith('Pin for comparison · ABC-2,'))!;
    await act(async () => pin.props.onClick());
    await act(async () => selectByLabel('Media').props.onChange({ target: { value: 'Vinyl' } }));
    await act(async () => selectByLabel('First listing').props.onChange({ target: { value: '504' } }));
    await act(async () => selectByLabel('Second listing').props.onChange({ target: { value: '505' } }));
    expect(selectByLabel('Media').props.value).toBe('Vinyl');
    expect(radios()).toEqual([501, 502, 503]);
    expect(renderer!.root.findByProps({ type: 'radio', value: 502 }).props.checked).toBe(true);

    await act(async () => button('Show release 504 in list · page 2').props.onClick());
    expect(found).toHaveBeenLastCalledWith('input[value="504"]');
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(radios()).toEqual([504, 506]);
    expect(selectByLabel('Media').props.value).toBe('Vinyl');
    expect(onChangeFilters).toHaveBeenCalledTimes(1);

    await act(async () => button('Show release 505 in list · clear filters · page 2').props.onClick());
    expect(found).toHaveBeenLastCalledWith('input[value="505"]');
    expect(radios()).toEqual([504, 505, 506]);
    expect(selectByLabel('Media').props.value).toBe('');
    expect(onChangeFilters).toHaveBeenCalledTimes(2);
    expect(renderer!.root.findByProps({ type: 'radio', value: 505 }).props.checked).toBe(false);
    await toggleComparison();
    await toggleComparison();
    expect(textOf(renderer!.root.findByType('thead'))).toBe('EvidenceListing A 504Listing B 505');
    expect(button('Go to 1 pinned pressing')).toBeDefined();
    await act(async () => button('Previous pressings').props.onClick());
    const retained = renderer!.root.findByProps({ type: 'radio', value: 502 });
    expect(retained.props.checked).toBe(true);
    expect(textOf(retained.parent!)).toContain('Selected pressing · Pinned');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('leads a Suntones pair with physical marks when only edition descriptors differ', async () => {
    const firstRead = Promise.withResolvers<{ pressing: PressingDetails | null }>();
    const secondRead = Promise.withResolvers<{ pressing: PressingDetails | null }>();
    const listing = { catalogNumber: 'LPS 7309', format: 'Vinyl · LP · Album', label: 'Suntones' };
    const firstId = 6578705;
    const secondId = 30082665;
    const onSelect = vi.fn();
    getPressingDetails.mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(secondRead.promise);
    await act(async () => {
      renderer = create(createElement(CandidatePicker, {
        choices: [{ releaseId: firstId, pressing: listing }, { releaseId: secondId,
          pressing: { ...listing, format: 'Vinyl · LP · Album · Reissue · Repress' } }], searchedNumber: 'LPS 7309', onSelect,
      }));
    });
    expect(getPressingDetails).not.toHaveBeenCalled();
    await toggleComparison();
    expect(getPressingDetails.mock.calls.map(([id]) => id)).toEqual([firstId, secondId]);
    const table = renderer!.root.findByType('table');
    expect(status()).toContain('Checking Discogs for listing differences.');
    const runouts = table.findByProps({ 'aria-label': 'Runout marks for this pair' });
    expect(runouts.props.hidden).not.toBe(true);
    expect(button('Hide pair runouts').props['aria-description']).toBe('Look just inside the last track for etched or stamped marks.');
    await act(async () => {
      firstRead.resolve({ pressing: { ...listing, catalogNumber: 'LPS 7309 · LP 7309', matrixRunouts: [{ value: 'ETCH-A' }] } });
      secondRead.resolve({ pressing: { ...listing, format: 'Vinyl · LP · Album · Reissue · Repress' } });
    });
    expect(table.findByType('tbody').findAllByType('tr').map(textOf)[0]).toBe('Catalog numberLists differLPS 7309 · LP 7309LPS 7309');
    expect(runouts.props.hidden).not.toBe(true);
    expect(textOf(runouts)).toContain('ETCH-A');
    expect(textOf(runouts)).toContain('Discogs lists no runout markings for this release.');
    expect(textOf(renderer!.root)).toContain('Both listings match LPS 7309. Check whether your copy also shows the additional number.');
    const details = renderer!.root.findAllByType('details').find(node => textOf(node.findAllByType('summary')[0]) === 'Discogs listing details')!;
    await act(async () => details.props.onToggle({ currentTarget: { open: true } }));
    expect(textOf(details)).toContain('LPS 7309 · LP 7309');
    expect(textOf(details)).toContain('Reissue · Repress');
    expect(getPressingDetails.mock.calls.map(([id]) => id)).toEqual([firstId, secondId]);
    expect(textOf(radioLabels()[0])).toContain('Listing A');
    expect(textOf(radioLabels()[0])).toContain('Runout · ETCH-A');
    expect(textOf(radioLabels()[1])).toContain('Listing B');
    expect(textOf(radioLabels()[1])).toContain('No runouts listed');
    expect(renderer!.root.findAllByProps({ type: 'radio' }).every(radio => !radio.props.checked)).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps the additional catalog number or an explicit empty state visible when runouts are hidden', async () => {
    const listing = { catalogNumber: 'S-5233', format: 'Vinyl · LP' };
    const additional = { ...listing, catalogNumber: 'ALS-5233 · S-5233' };
    getPressingDetails.mockImplementation(async releaseId => ({ pressing: releaseId === 11603241 ? additional : listing }));
    await act(async () => {
      renderer = create(createElement(CandidatePicker, { choices: [
        { releaseId: 1030075, pressing: listing },
        { releaseId: 11603241, pressing: { ...listing, catalogNumber: 'ALS-5233' } },
        { releaseId: 13837228, pressing: listing },
      ], savedReleaseId: 1030075, onSelect: vi.fn() }));
    });
    await toggleComparison();
    await act(async () => selectByLabel('Second listing').props.onChange({ target: { value: '11603241' } }));
    const preview = () => renderer!.root.findByType('table').findByType('tbody');
    expect(textOf(preview())).toContain('Catalog numberDiffersS-5233ALS-5233');
    await act(async () => button('Check pair runouts').props.onClick());
    await act(async () => button('Hide pair runouts').props.onClick());
    expect(textOf(preview())).toBe('Catalog numberLists differS-5233ALS-5233 · S-5233');
    expect(textOf(renderer!.root)).toContain('Both listings match S-5233.');
    await act(async () => selectByLabel('Second listing').props.onChange({ target: { value: '13837228' } }));
    expect(textOf(preview())).toBe('No confirmed differences in the available facts.');
  });

  it('selects the exact release from an explicit pair without navigating to its radio', async () => {
    getPressingDetails.mockResolvedValue({ pressing: null });
    const choices = [
      { releaseId: 951, pressing: { label: 'Blue Note' } },
      { releaseId: 952, pressing: { label: 'Blue Note' } },
      { releaseId: 953, pressing: { label: 'Contemporary' } },
    ];
    const onSelect = vi.fn();
    const render = (selectedId: number) => createElement(CandidatePicker, { choices, selectedId, onSelect });
    await act(async () => { renderer = create(render(953)); });
    await toggleComparison();
    const second = selectByLabel('Second listing');
    await act(async () => second.props.onChange({ target: { value: '952' } }));
    const checked = (id: number) => button(`Select this pressing · Discogs release ${id}`).props['aria-pressed'];
    expect(checked(951)).toBe(false);
    expect(checked(952)).toBe(false);
    expect(textOf(renderer!.root)).toContain('Selected to save · Discogs release 953');
    await act(async () => {
      button('Select this pressing · Discogs release 952').props.onClick();
      renderer!.update(render(952));
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(952);
    expect(checked(952)).toBe(true);
    expect(checked(951)).toBe(false);
    expect(selectByLabel('Second listing').props.value).toBe(952);
  });

  it('uses physical label names in pair guidance and preserves the source labels in listing details', async () => {
    const pressing = { catalogNumber: 'PAIR-5', format: 'Vinyl · LP' };
    const choices = [
      { releaseId: 951, pressing: { ...pressing, label: 'Blue Note' } },
      { releaseId: 952, pressing: { ...pressing, label: 'Blue Note (4) · Distributor' } },
      { releaseId: 953, pressing: { ...pressing, label: 'Contemporary (2)' } },
    ];
    getPressingDetails.mockImplementation(async id => ({ pressing: choices.find(choice => choice.releaseId === id)?.pressing }));
    await act(async () => {
      renderer = create(createElement(CandidatePicker, { choices, onSelect: vi.fn() }));
    });
    await toggleComparison();
    await act(async () => selectByLabel('Second listing').props.onChange({ target: { value: '952' } }));
    expect(textOf(renderer!.root.findByType('tbody'))).toContain('Discogs lists no runout markings');
    expect(textOf(renderer!.root.findByType('tbody'))).not.toContain('LabelDiffers');
    const details = renderer!.root.findAllByType('details').find(node =>
      textOf(node.findAllByType('summary')[0]) === 'Discogs listing details')!;
    await act(async () => details.props.onToggle({ currentTarget: { open: true } }));
    const tables = renderer!.root.findAllByType('tbody');
    expect(textOf(tables[1])).toContain('LabelBlue NoteBlue Note (4) · Distributor');
    expect(textOf(tables[1])).not.toContain('LabelDiffers');
    await act(async () => selectByLabel('Second listing').props.onChange({ target: { value: '953' } }));
    expect(textOf(renderer!.root.findAllByType('tbody')[0])).toContain('LabelDiffersBlue NoteContemporary');
    expect(textOf(renderer!.root.findAllByType('tbody')[0])).not.toContain('Contemporary (2)');
  });

  it('leads with the matched runout even when both source lists put it third', async () => {
    const summary = { catalogNumber: 'SAME-41', format: 'Vinyl · LP' };
    getPressingDetails.mockImplementation(async id => ({ pressing: { ...summary, matrixRunouts: [
      { value: 'COMMON-A', description: 'Side A' },
      { value: 'COMMON-B', description: 'Side B' },
      { value: `ETCH-C-${id}`, description: id === 501 ? 'Runout C' : 'Runout side C' },
    ] } }));
    await act(async () => {
      renderer = create(createElement(CandidatePicker, {
        choices: [{ releaseId: 501, pressing: summary }, { releaseId: 502, pressing: summary }], onSelect: vi.fn(),
      }));
    });
    await toggleComparison();
    const row = renderer!.root.findByType('table').findByType('tbody').findAllByType('tr')[0];
    expect(textOf(row.findByType('th'))).toBe('Runout · Side CDiffers');
    for (const [index, cell] of row.findAllByType('td').entries()) {
      const [visible, other] = cell.findAllByType('ul');
      const disclosure = cell.findByType('details');
      expect(textOf(visible)).toContain(`ETCH-C-${501 + index}`);
      expect(textOf(other)).toBe('COMMON-ASide ACOMMON-BSide B');
      expect(disclosure.findByType('ul')).toBe(other);
      expect(disclosure.props.open).toBeUndefined();
    }
    expect(textOf(radioLabels()[0])).toContain('Runout · Side C · ETCH-C-501');
    expect(textOf(radioLabels()[1])).toContain('Runout · Side C · ETCH-C-502');
  });

  it('scopes shared numbers and partial results before the choices and distinguishes Discogs markets', async () => {
    const more = 'https://www.discogs.com/search/?q=Artist+Album+S-5233&type=release';
    const onSelect = vi.fn();
    const focusFirstChoice = vi.fn();
    const querySelector = vi.fn(() => ({ focus: focusFirstChoice, closest: () => null }));
    getPressingDetails.mockResolvedValue({ pressing: null });
    await act(async () => {
      renderer = create(createElement(CandidatePicker, {
        choices: [
          { releaseId: 21, pressing: { catalogNumber: 'S 5233', format: 'Vinyl · LP · Album', country: 'USA & Canada' } },
          { releaseId: 22, pressing: { catalogNumber: 'S-5233', format: 'Vinyl · LP · Stereo', country: 'US' } },
        ],
        savedReleaseId: 22,
        searchedNumber: 'S-5233',
        morePressingsUrl: more,
        onSelect,
      }), { createNodeMock: node => node.type === 'ul' ? { querySelector } : null });
    });
    const chooser = renderer!.root.findByType('fieldset');
    expect(textOf(chooser.findByProps({ id: chooser.props['aria-labelledby'] }))).toBe('Choose a pressing');
    expect(textOf(chooser)).toContain('Look just inside the last track for etched or stamped marks.');
    const link = chooser.findByType('a');
    expect(link.props.href).toBe(more);
    const descriptions = chooser.props['aria-describedby'].split(' ').map((id: string) => chooser.findByProps({ id }));
    expect(descriptions.map(textOf)).toEqual([
      '2 listings share S-5233.', 'Discogs returned a partial list for this album.',
    ]);
    const choiceList = chooser.findByType('ul');
    expect(chooser.children.indexOf(descriptions[0].parent!.parent!)).toBeLessThan(chooser.children.indexOf(choiceList));
    expect(chooser.children.indexOf(button('Compare listings').parent!)).toBeLessThan(chooser.children.indexOf(choiceList));
    expect(querySelector).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(chooser.findAllByType('table')).toHaveLength(0);
    await toggleComparison();
    const comparison = chooser.findByType('table');
    expect(textOf(comparison.findByType('thead'))).toContain('Listing A 22Saved pressing');
    expect(textOf(comparison.findByType('thead'))).toContain('Listing B 21');
    const evidenceRows = comparison.findByType('tbody').findAllByType('tr');
    expect(evidenceRows.map(row => textOf(row.findByType('th')))).toEqual(['Runout marks']);
    const details = chooser.findAllByType('details').find(node => textOf(node.findAllByType('summary')[0]) === 'Discogs listing details')!;
    await act(async () => details.props.onToggle({ currentTarget: { open: true } }));
    expect(textOf(details)).toContain('Release countryDiffersUSUSA & Canada');
    expect(textOf(details)).toContain('The release market is where it was sold.');
    await act(async () => button('Show release 21 in list').props.onClick());
    expect(querySelector).toHaveBeenCalledExactlyOnceWith('input[value="21"]');
    expect(focusFirstChoice).toHaveBeenCalledOnce();
    expect(renderer!.root.findAllByProps({ type: 'radio' }).every(radio => !radio.props.checked)).toBe(true);
  });

  it('focuses listing evidence, shows the first difference, and returns to the selected choice on the same page', async () => {
    const focusHeading = vi.fn();
    const focusRadio = vi.fn();
    const evidence = {
      scrollTop: 0, clientTop: 0, clientHeight: 222,
      getBoundingClientRect: () => ({ top: 91, bottom: 313 }),
      closest: vi.fn(),
    };
    const inEvidence = (selector: string) => selector === '.rh-pressing-review__evidence' ? evidence : null;
    const label = { closest: inEvidence, getBoundingClientRect: () => ({ top: 230 - evidence.scrollTop, bottom: 306 - evidence.scrollTop }) };
    const querySelector = vi.fn(() => ({ focus: focusRadio, closest: () => label }));
    vi.stubGlobal('getComputedStyle', () => ({
      overflowY: 'auto', scrollPaddingBlockStart: '12px', scrollPaddingBlockEnd: '12px', scrollMarginBlockStart: '0px',
    }));
    const onSelect = vi.fn();
    getPressingDetails.mockResolvedValue({ pressing: null });
    const editions = Array.from({ length: 7 }, (_, index) => ({
      releaseId: index + 1,
      pressing: { catalogNumber: 'ABC-123', format: index < 6 ? 'Vinyl · LP' : 'CD', country: index === 4 ? 'USA & Canada' : 'US' },
    }));
    const picker = (selectedId?: number) => createElement(CandidatePicker, { choices: editions, selectedId, onSelect });
    await act(async () => {
      renderer = create(picker(), { createNodeMock: node => {
        if (node.type === 'h3' && node.props.children === 'Listing evidence') return {
          focus: focusHeading, closest: inEvidence, getBoundingClientRect: () => ({ top: 600 - evidence.scrollTop }),
        };
        return node.type === 'ul' ? { querySelector } : null;
      } });
    });

    await toggleComparison();
    expect(focusHeading).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(evidence.scrollTop).toBe(497);
    expect(evidence.closest).not.toHaveBeenCalled();
    expect(renderer!.root.findAllByProps({ type: 'radio' }).every(radio => !radio.props.checked)).toBe(true);
    await act(async () => selectByLabel('Media').props.onChange({ target: { value: 'Vinyl' } }));
    await act(async () => button('More pressings').props.onClick());
    await act(async () => button('Pin').props.onClick());
    await toggleComparison();
    await act(async () => button('Check runout marks').props.onClick());
    await act(async () => renderer!.update(picker(5)));
    focusHeading.mockClear();
    querySelector.mockClear();
    focusRadio.mockClear();

    await toggleComparison();
    const comparison = renderer!.root.findByProps({ role: 'region' });
    expect(textOf(comparison.findByProps({ id: comparison.props['aria-labelledby'] }))).toBe('Listing evidence');
    expect(textOf(comparison.findByType('tbody').findByType('th'))).toBe('Runout marks');
    expect(focusHeading).toHaveBeenCalledOnce();
    expect(evidence.scrollTop).toBe(497);
    await act(async () => button('Jump to candidates').props.onClick());
    expect(querySelector).toHaveBeenCalledExactlyOnceWith('input[value="5"]');
    expect(focusRadio).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(evidence.scrollTop).toBe(127);
    expect(evidence.closest).not.toHaveBeenCalled();
    expect(radios()).toEqual([4, 5, 6]);
    expect(renderer!.root.findByProps({ type: 'radio', value: 5 }).props.checked).toBe(true);
    expect(selectByLabel('Media').props.value).toBe('Vinyl');
    expect(button('Hide runout marks')).toBeDefined();
    expect(button('Go to 1 pinned pressing')).toBeDefined();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('compares the second and third listings in a three-release picker without choosing a pressing', async () => {
    const focusRadio = vi.fn();
    const querySelector = vi.fn(() => ({ focus: focusRadio, closest: () => null }));
    const onSelect = vi.fn();
    const editions: PressingCandidate[] = [
      { releaseId: 101, pressing: { catalogNumber: 'ABC-1', label: 'Blue Note', format: 'Vinyl · LP', country: 'US' } },
      { releaseId: 102, pressing: { catalogNumber: 'ABC-1', label: 'Blue Note', format: 'Vinyl · LP · Mono', country: 'US' } },
      { releaseId: 103, pressing: { catalogNumber: 'ABC-1', label: 'Contemporary', format: 'Vinyl · LP · Stereo', country: 'Canada' } },
    ];
    const firstRead = Promise.withResolvers<{ pressing: PressingDetails | null }>();
    getPressingDetails.mockImplementationOnce(() => firstRead.promise)
      .mockResolvedValueOnce({ pressing: null })
      .mockResolvedValueOnce({ pressing: { matrixRunouts: [{ value: 'ETCH-102' }], year: 1963, format: 'Vinyl · LP · Mono · Blue' } });
    await act(async () => {
      renderer = create(createElement(CandidatePicker, { choices: editions, onSelect }), {
        createNodeMock: node => node.type === 'ul' ? { querySelector } : null,
      });
    });

    await toggleComparison();
    const first = selectByLabel('First listing');
    const second = selectByLabel('Second listing');
    expect(first.props.value).toBe(101);
    expect(second.props.value).toBe(103);
    expect(first.findAllByType('option').map(option => option.props.value)).toEqual([101, 102]);
    expect(textOf(first.findAllByType('option').find(option => option.props.value === 102)!))
      .toMatch(/^Blue Note · Vinyl · LP · Mono · US · Discogs 102/);
    expect(textOf(second.findAllByType('option').find(option => option.props.value === 103)!))
      .toMatch(/^Contemporary · Vinyl · LP · Stereo · Canada · Discogs 103/);

    await act(async () => first.props.onChange({ target: { value: '102' } }));
    expect(selectByLabel('First listing')).toBe(first);
    expect(selectByLabel('Second listing')).toBe(second);
    expect(second.findAllByType('option').map(option => option.props.value)).toEqual([101, 103]);
    expect(textOf(renderer!.root.findByType('thead'))).toBe('EvidenceListing A 102Listing B 103');
    expect(textOf(renderer!.root.findByType('tbody').findAllByType('tr')[0])).toBe('LabelDiffersBlue NoteContemporary');
    expect(textOf(renderer!.root.findByType('caption'))).toBe('Physical evidence');
    expect(textOf(renderer!.root)).toContain('Check the center label.');
    expect(textOf(button('Check pair runouts').parent!)).toContain('Discogs listing details');
    expect(status()).toContain('Comparing Discogs releases 102 and 103. Label differs, Blue Note and Contemporary.');
    expect(getPressingDetails).not.toHaveBeenCalled();
    const moreEvidence = renderer!.root.findAllByType('details').find(disclosure => (
      textOf(disclosure.findAllByType('summary')[0]) === 'Discogs listing details'
    ))!;
    await act(async () => button('Check pair runouts').props.onClick());
    expect(getPressingDetails.mock.calls.map(([id]) => id)).toEqual([102, 103]);
    expect(status()).toContain('Discogs release 102. Checking Discogs…');
    expect(status()).toContain('Discogs release 103. Discogs lists no runout markings for this release.');
    await act(async () => firstRead.reject(new Error('Offline')));
    expect(status()).toContain('Discogs release 102. Couldn’t load runout markings.');
    await act(async () => button('Retry runout markings for Discogs release 102').props.onClick());
    expect(getPressingDetails.mock.calls.map(([id]) => id)).toEqual([102, 103, 102]);
    expect(textOf(renderer!.root.findByProps({ 'aria-label': 'Runout marks for this pair' }))).toContain('ETCH-102');
    await act(async () => moreEvidence.props.onToggle({ currentTarget: { open: true } }));
    expect(textOf(moreEvidence)).toContain('Vinyl · LP · Mono · Blue');
    expect(textOf(moreEvidence)).toContain('1963');
    expect(moreEvidence.findAllByType('a').map(link => link.props.href)).toEqual([
      'https://www.discogs.com/release/102', 'https://www.discogs.com/release/103',
    ]);
    getPressingDetails.mockResolvedValueOnce({ pressing: { matrixRunouts: [{ value: 'ETCH-101' }] } });
    await act(async () => first.props.onChange({ target: { value: '101' } }));
    expect(getPressingDetails.mock.calls.map(([id]) => id)).toEqual([102, 103, 102, 101]);
    const marks = renderer!.root.findByProps({ 'aria-label': 'Runout marks for this pair' });
    expect(textOf(marks)).toContain('ETCH-101');
    expect(textOf(marks)).not.toContain('ETCH-102');
    await act(async () => first.props.onChange({ target: { value: '102' } }));
    expect(getPressingDetails).toHaveBeenCalledTimes(4);
    expect(textOf(marks)).toContain('ETCH-102');
    expect(textOf(marks)).not.toContain('ETCH-101');
    for (const id of [102, 103]) {
      querySelector.mockClear();
      focusRadio.mockClear();
      await act(async () => button(`Show release ${id} in list`).props.onClick());
      expect(querySelector).toHaveBeenCalledExactlyOnceWith(`input[value="${id}"]`);
      expect(focusRadio).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    }
    querySelector.mockClear();
    focusRadio.mockClear();
    await act(async () => button('Jump to candidates').props.onClick());
    expect(querySelector).toHaveBeenCalledExactlyOnceWith('input[value="101"]');
    expect(focusRadio).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(radios()).toEqual([101, 102, 103]);
    expect(renderer!.root.findAllByProps({ type: 'radio' }).every(radio => !radio.props.checked)).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('opens runout evidence directly from the same-number clue without selecting the example', async () => {
    const onSelect = vi.fn();
    const focusRunouts = vi.fn();
    const focusExample = vi.fn();
    const querySelector = vi.fn(() => ({ focus: focusExample, closest: () => null }));
    getPressingDetails.mockImplementation(async (releaseId: number) => ({
      pressing: { matrixRunouts: [{ value: `ETCH-${releaseId}` }] },
    }));
    await act(async () => {
      renderer = create(createElement(CandidatePicker, {
        choices: [
          { releaseId: 31, pressing: { catalogNumber: 'ABC-123', format: 'Vinyl · LP' } },
          { releaseId: 32, pressing: { catalogNumber: 'ABC-123', format: 'Vinyl · LP' } },
        ],
        onSelect,
      }), { createNodeMock: node => {
        if (node.type === 'h3' && node.props.children === 'Runout marks on these pressings') return { focus: focusRunouts, closest: () => null };
        if (node.type === 'ul') return { querySelector };
        return null;
      } });
    });

    const shortcut = button('Check runout marks');
    expect(shortcut.props['aria-expanded']).toBe(false);
    expect(getPressingDetails).not.toHaveBeenCalled();
    await act(async () => shortcut.props.onClick());
    expect(button('Compare listings').props['aria-expanded']).toBe(false);
    expect(shortcut.props['aria-expanded']).toBe(true);
    expect(button('Check runout marks')).toBeUndefined();
    expect(focusRunouts).toHaveBeenCalledOnce();
    expect(getPressingDetails.mock.calls.map(([releaseId]) => releaseId)).toEqual([31, 32]);
    expect(textOf(renderer!.root)).toContain('ETCH-32');

    await toggleComparison();
    expect(button('Hide runout marks')).toBe(shortcut);
    await act(async () => button('Show release 32 in list').props.onClick());
    expect(querySelector).toHaveBeenCalledExactlyOnceWith('input[value="32"]');
    expect(focusExample).toHaveBeenCalledOnce();
    await act(async () => shortcut.props.onClick());
    expect(button('Check runout marks')).toBe(shortcut);
    expect(button('Compare listings').props['aria-expanded']).toBe(true);
    expect(renderer!.root.findAllByType('h3').map(textOf)).not.toContain('Runout marks on these pressings');
    const pair = renderer!.root.findByProps({ 'aria-label': 'Runout marks for this pair' });
    expect(pair.findAllByType('td').map(textOf)).toEqual([expect.stringContaining('ETCH-31'), expect.stringContaining('ETCH-32')]);
    expect(renderer!.root.findAllByProps({ type: 'radio' }).every(radio => !radio.props.checked)).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('shows a listed physical difference beside the first pressing choices', async () => {
    await act(async () => {
      renderer = create(createElement(CandidatePicker, {
        choices: [
          { releaseId: 23, pressing: { catalogNumber: 'S-5233', format: 'Vinyl · LP · Stereo', country: 'USA & Canada' } },
          { releaseId: 21, pressing: { catalogNumber: 'S-5233', format: 'Vinyl · LP · Mono' } },
          { releaseId: 22, pressing: { catalogNumber: 'S-5233', format: 'Vinyl · LP · Stereo', country: 'US' } },
        ],
        savedReleaseId: 22,
        onSelect: vi.fn(),
      }));
    });
    expect(textOf(renderer!.root.findByType('fieldset'))).toContain('Check the sleeve or label. Stereo / Mono.');
    expect(radios()).toEqual([23, 21, 22]);
  });

  it('surfaces a long format qualifier when its shorter sibling already fits', () => {
    const mono = 'Vinyl · LP · Album · Reissue · Mono';
    const stereo = 'Vinyl · LP · Album · Reissue · Remastered · Stereo';
    expect(summarizePressingFormat(stereo, [mono, stereo], 36)).toBe('Vinyl · LP · Remastered · Stereo');
    expect(summarizePressingFormat(mono, [mono, stereo], 36)).toContain('Mono');
  });

  it('counts normalized numbers per distinct release and ignores placeholder values', () => {
    expect(sharedCatalogNumber([
      { releaseId: 1, pressing: { catalogNumber: 'CÁT-12 · CAT 12 · alt 1 · none' } },
      { releaseId: 2, pressing: { catalogNumber: 'CAT-12 · NONE' } },
      { releaseId: 3, pressing: { catalogNumber: 'ALT1 · None' } },
    ], 'cat 12')).toEqual({ number: 'cat 12', count: 2 });
    expect(sharedCatalogNumber([
      { releaseId: 1, pressing: { catalogNumber: 'none · ALT-1 · ALT 1' } },
      { releaseId: 2, pressing: { catalogNumber: 'NONE' } },
    ])).toBeUndefined();
  });

  it('puts matching numbers and distinguishing physical facts ahead of long Discogs credits', async () => {
    const credits = 'Apple Records · Universal Music Group · EMI Records · Capitol Records · Abbey Road Studios · Calderstone Productions · Optimal Media GmbH · Universal Music Operations';
    const vinyl: PressingCandidate = {
      releaseId: 9269057, year: 2016,
      pressing: { catalogNumber: '0602547298819 · PCS 7088', format: 'Vinyl · LP · Album', country: 'UK & Ireland', label: credits },
    };
    const compactDisc: PressingCandidate = {
      releaseId: 1840188, year: 1987,
      pressing: { catalogNumber: 'PCS 7088', format: 'CD · Album', country: 'Japan', label: credits },
    };
    const matching = [vinyl, ...choices.slice(0, 2), compactDisc];
    getPressingDetails.mockResolvedValue({ pressing: null });
    await act(async () => {
      renderer = create(createElement(CandidatePicker, { choices: matching, onSelect: vi.fn(), searchedNumber: 'PCS 7088' }));
    });

    const vinylRadio = radioLabels()[0];
    expect(textOf(vinylRadio)).toMatch(/Catalog number PCS 7088.*Format Vinyl · LP · Album.*Release country UK & Ireland.*Release year 2016.*Discogs release 9269057.*Label Apple Records/);
    expect(textOf(vinylRadio)).not.toContain('Universal Music Group');
    expect(renderer!.root.findAllByType('summary').map(textOf)).toEqual(['Runouts on this page']);
    await toggleComparison();
    const listing = renderer!.root.findAllByType('details').find(node => textOf(node).includes('release 9269057'))!;
    expect(listing.props.open).toBeUndefined();
    expect(textOf(listing)).toContain(credits);
    expect(textOf(listing)).toContain('0602547298819 · PCS 7088');
    const pinVinyl = renderer!.root.findByProps({ 'aria-label': 'Pin for comparison · PCS 7088, Vinyl · LP · Album, UK & Ireland, 2016, Discogs release 9269057' });
    await act(async () => pinVinyl.props.onClick());
    await act(async () => button('More pressings').props.onClick());

    const cdRadio = radioLabels()[0];
    expect(textOf(cdRadio)).toMatch(/Catalog number PCS 7088.*Format CD · Album.*Release country Japan.*Release year 1987.*Discogs release 1840188/);
    const pinCd = renderer!.root.findByProps({ 'aria-label': 'Pin for comparison · PCS 7088, CD · Album, Japan, 1987, Discogs release 1840188' });
    await act(async () => pinCd.props.onClick());
    const shortlist = renderer!.root.findByType('section');
    expect(shortlist.findByProps({ 'aria-label': 'Select pressing · PCS 7088, CD · Album, Japan, 1987, Discogs release 1840188' })).toBeDefined();
    expect(shortlist.findByProps({ 'aria-label': 'Unpin pressing · PCS 7088, Vinyl · LP · Album, UK & Ireland, 2016, Discogs release 9269057' })).toBeDefined();

    await act(async () => renderer!.update(createElement(PressingSelectionSummary, {
      choice: vinyl, searchedNumber: 'PCS 7088', compact: true,
    })));
    expect(textOf(renderer!.root)).toMatch(/Catalog number PCS 7088.*Format Vinyl · LP · Album.*Release country UK & Ireland.*Release year 2016.*Discogs release 9269057/);
    expect(textOf(renderer!.root)).not.toContain('Apple Records');
    expect(renderer!.root.findAllByType('details')).toHaveLength(0);
  });

  it('surfaces distinguishing format qualifiers and groups full facts with the Discogs link', async () => {
    const prefix = 'Vinyl · LP · Album · Reissue · Limited Edition';
    const formats = [`${prefix} · Remastered · Stereo`, `${prefix} · Mono`];
    const onSelect = vi.fn();
    await act(async () => {
      renderer = create(createElement(CandidatePicker, {
        choices: formats.map((format, index) => ({
          releaseId: index + 10, pressing: { catalogNumber: 'PCS 7088', format },
        })),
        onSelect,
      }));
    });

    expect(radioLabels().map(textOf)).toEqual([
      expect.stringContaining('Format Vinyl · LP · Remastered · Stereo'),
      expect.stringContaining('Format Vinyl · LP · Mono'),
    ]);
    expect(radioLabels().map(textOf).every(label => !label.includes('Limited Edition'))).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    await toggleComparison();
    const rows = renderer!.root.findAllByType('li');
    rows.forEach((row, index) => {
      const listing = row.findByType('details');
      expect(listing.props.open).toBeUndefined();
      expect(textOf(listing.findByType('summary'))).toBe(`Listing details for Discogs release ${index + 10}`);
      expect(listing.findByType('a').props.href).toBe(`https://www.discogs.com/release/${index + 10}`);
      expect(row.findAllByType('a')).toEqual([listing.findByType('a')]);
      expect(textOf(listing)).toContain(formats[index]);
    });
  });

  it('offers release-type narrowing before comparison and pairs equivalent formats first', async () => {
    const editions = [
      { releaseId: 11, pressing: { format: 'Vinyl · LP · Album', catalogNumber: 'A-11' } },
      { releaseId: 12, pressing: { format: 'Vinyl · 12" · Maxi-Single', catalogNumber: 'A-11' } },
      { releaseId: 13, pressing: { format: 'Vinyl · LP', catalogNumber: 'A-13' } },
      { releaseId: 14, pressing: { format: 'CD · Album', catalogNumber: 'A-14' } },
    ];
    getPressingDetails.mockResolvedValue({ pressing: null });
    await act(async () => { renderer = create(createElement(CandidatePicker, { choices: editions, onSelect: vi.fn() })); });
    expect(selectByLabel('Media').props.value).toBe('');
    const types = selectByLabel('Release type');
    expect(types.findAllByType('option').map(textOf)).toEqual(['All release types', 'Albums / LPs', 'Singles']);
    expect(button('Compare listings').props['aria-expanded']).toBe(false);
    await toggleComparison();
    expect(textOf(renderer!.root.findByType('thead'))).toBe('EvidenceListing A 11Listing B 13');
    await toggleComparison();
    await act(async () => types.props.onChange({ target: { value: 'Singles' } }));
    expect(radios()).toEqual([12]);
    expect(button('Inspect listing evidence').props['aria-expanded']).toBe(false);
  });

  it('narrows a mixed-media list by actual medium without dropping a pin or selection', async () => {
    const matching = [
      { releaseId: 1, pressing: { format: 'Vinyl · LP · Album' } },
      { releaseId: 2, pressing: { format: 'Vinyl · 12" · Reissue' } },
      { releaseId: 3, pressing: { format: 'Cassette · Album' } },
      { releaseId: 4, pressing: { format: 'CD · Album' } },
      { releaseId: 5, pressing: { format: 'Vinyl · CD · Limited Edition' } },
    ];
    getPressingDetails.mockResolvedValue({ pressing: null });
    const onSelect = vi.fn();
    await act(async () => {
      renderer = create(createElement(CandidatePicker, { choices: matching, selectedId: 2, onSelect }));
    });
    const mediumFilter = selectByLabel('Media');
    expect(mediumFilter.props.value).toBe('');
    await toggleComparison();
    expect(mediumFilter.findAllByType('option').map(textOf)).toEqual(['All media', 'Vinyl', 'Cassette', 'CD']);
    expect(renderer!.root.findAll(node => node === mediumFilter || node.props.id === mediumFilter.props['aria-controls'])
      .map(node => node.type)).toEqual(['select', 'ul']);
    await act(async () => button('Pin').props.onClick());
    await act(async () => mediumFilter.props.onChange({ target: { value: 'CD' } }));
    expect(radios()).toEqual([4, 5]);
    expect(status()).toContain('2 CD pressings');
    expect(textOf(renderer!.root.findByType('table').findByType('thead'))).toBe('EvidenceListing A 4Listing B 5');
    expect(textOf(renderer!.root.findByType('section'))).toContain('Discogs release 1');
    expect(button('Show selected pressing')).toBeDefined();
    const pinnedSelection = renderer!.root.findAllByType('button').find(control => control.props['aria-label']?.startsWith('Select pressing ·'))!;
    expect(pinnedSelection.props['aria-disabled']).toBe(true);
    await act(async () => pinnedSelection.props.onClick());
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => button('Show selected pressing').props.onClick());
    expect(mediumFilter.props.value).toBe('');
    expect(renderer!.root.findByProps({ type: 'radio', value: 2 }).props.checked).toBe(true);
    await act(async () => mediumFilter.props.onChange({ target: { value: 'Vinyl' } }));
    expect(radios()).toEqual([1, 2, 5]);
    expect(renderer!.root.findByProps({ type: 'radio', value: 2 }).props.checked).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('resumes comparison preparation for the same lookup and fetches evidence again without selecting a release', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) });
    getPressingDetails.mockResolvedValue({ pressing: { matrixRunouts: [{ value: 'TEST-RUNOUT' }] } });
    const matching = Array.from({ length: 8 }, (_, index) => ({
      releaseId: index + 1,
      pressing: { format: index < 7 ? 'Vinyl · LP' : 'CD' },
    }));
    const onSelect = vi.fn();
    const picker = (reviewKey: string, choices = matching, selectedId?: number) =>
      createElement(CandidatePicker, { choices, reviewKey, onSelect, selectedId });
    await act(async () => { renderer = create(picker('album-and-number')); });
    await toggleComparison();
    await act(async () => selectByLabel('Media').props.onChange({ target: { value: 'Vinyl' } }));
    await act(async () => button('Pin').props.onClick());
    await act(async () => button('Check runout marks').props.onClick());
    await act(async () => button('More pressings').props.onClick());
    await act(async () => button('Pin').props.onClick());
    await act(async () => renderer!.update(picker('album-and-number', matching, 5)));
    expect(renderer!.root.findByProps({ type: 'radio', value: 5 }).props.checked).toBe(true);

    await act(async () => renderer!.unmount());
    getPressingDetails.mockClear();
    await act(async () => { renderer = create(picker('album-and-number')); });
    expect(radios()).toEqual([4, 5, 6]);
    expect(selectByLabel('Media').props.value).toBe('Vinyl');
    expect(button('Compare listings').props['aria-expanded']).toBe(true);
    expect(textOf(button('Compare 2 pinned pressings'))).toBe('Compare 2 pins');
    expect(button('Hide runout marks')).toBeDefined();
    expect(getPressingDetails.mock.calls.map(([releaseId]) => releaseId)).toEqual([1, 4, 5, 6]);
    expect(renderer!.root.findAllByProps({ type: 'radio' }).every(radio => !radio.props.checked)).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();

    await act(async () => renderer!.update(picker('album-and-number', matching.slice(1))));
    expect(textOf(button('Go to 1 pinned pressing'))).toContain('1 pinned');
    await act(async () => renderer!.update(picker('different-album')));
    expect(radios()).toEqual([1, 2, 3]);
    expect(selectByLabel('Media').props.value).toBe('');
    expect(selectByLabel('Release type').props.value).toBe('');
    expect(button('Compare listings').props['aria-expanded']).toBe(false);
    expect(textOf(button('Compare listings'))).toBe('Compare listings');
  });

  it('links the preview to the correct radio without selecting it and distinguishes saved and selected pressings', async () => {
    const onSelect = vi.fn();
    const focus = vi.fn();
    const querySelector = vi.fn(() => ({ focus, closest: () => null }));
    const savedReleaseId = 1;
    const picker = (selectedId?: number) => createElement(CandidatePicker, { choices, savedReleaseId, selectedId, onSelect });
    await act(async () => {
      renderer = create(picker(), { createNodeMock: node => node.type === 'ul' ? { querySelector } : null });
    });
    const preview = () => textOf(renderer!.root.findByType('table').findByType('thead'));
    expect(textOf(radioLabels()[1])).not.toContain('Catalog example');
    await toggleComparison();
    const findAction = button('Show release 2 in list');
    expect(textOf(findAction)).toBe('Show release 2 in list');
    await act(async () => findAction.props.onClick());
    expect(querySelector).toHaveBeenCalledExactlyOnceWith('input[value="2"]');
    expect(focus).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
    expect(renderer!.root.findByProps({ type: 'radio', value: 2 }).props.checked).toBe(false);
    expect(preview()).toBe('EvidenceListing A 1Saved pressingListing B 2');

    await act(async () => renderer!.update(picker(2)));
    expect(preview()).toBe('EvidenceListing A 1Saved pressingListing B 2Selected pressing');
    expect(textOf(radioLabels()[1])).toContain('Selected pressing');
    expect(renderer!.root.findByProps({ type: 'radio', value: 2 }).props.checked).toBe(true);

    await act(async () => renderer!.update(picker(1)));
    expect(preview()).toBe('EvidenceListing A 2Listing B 1Saved pressing selected');
    expect(textOf(radioLabels()[0])).toContain('Saved pressing selected');
    expect(textOf(renderer!.root.findByType('table'))).toContain('MixDiffersMonoStereo');
  });

  it('preserves a legacy closed comparison and can resume runouts independently', async () => {
    let stored = JSON.stringify({ comparing: false, checkingRunouts: true, page: 1, pins: [2] });
    vi.stubGlobal('sessionStorage', { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } });
    getPressingDetails.mockResolvedValue({ pressing: null });
    const picker = () => createElement(CandidatePicker, { choices, reviewKey: 'legacy', onSelect: vi.fn() });

    await act(async () => { renderer = create(picker()); });
    expect(radios()).toEqual([4, 5]);
    expect(button('Go to 1 pinned pressing')).toBeDefined();
    expect(button('Check runout marks')).toBeDefined();
    expect(getPressingDetails).not.toHaveBeenCalled();
    await act(async () => button('Check runout marks').props.onClick());
    await act(async () => renderer!.unmount());

    getPressingDetails.mockClear();
    await act(async () => { renderer = create(picker()); });
    expect(button('Compare listings').props['aria-expanded']).toBe(false);
    expect(button('Hide runout marks')).toBeDefined();
    expect(getPressingDetails.mock.calls.map(([releaseId]) => releaseId)).toEqual([4, 5]);
  });

  it('offers comparison before the list and only fetches runouts on request when the pair has a physical difference', async () => {
    const pending = Promise.withResolvers<{ pressing: PressingDetails | null }>();
    const onSelect = vi.fn();
    getPressingDetails.mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ pressing: null })
      .mockResolvedValueOnce({ pressing: { matrixRunouts: [{ value: 'YEX-102' }] } });
    await act(async () => { renderer = create(createElement(CandidatePicker, { choices, onSelect, searchedNumber: 'S-5233' })); });
    const fieldset = renderer!.root.findByType('fieldset');
    const initialText = textOf(fieldset);
    expect(initialText).toContain('3 listings share S-5233.');
    expect(initialText).toContain('Choose a pressing');
    expect(initialText).not.toContain('Where to check your record');
    const listPosition = fieldset.children.indexOf(fieldset.findByType('ul'));
    const note = fieldset.findByProps({ id: fieldset.props['aria-describedby'] });
    expect(listPosition).toBeGreaterThan(fieldset.children.indexOf(note.parent!.parent!));
    expect(listPosition).toBeGreaterThan(fieldset.children.indexOf(button('Compare listings').parent!));
    expect(button('Check runout marks').props['aria-expanded']).toBe(false);
    expect(button('Compare listings').props['aria-expanded']).toBe(false);
    expect(textOf(fieldset)).toContain('LP · Mono');
    expect(radios()).toEqual([1, 2, 3]);
    expect(getPressingDetails).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();

    await toggleComparison();
    expect(button('Compare listings').props['aria-expanded']).toBe(true);
    expect(textOf(fieldset)).toContain('Check the sleeve or label.');
    expect(textOf(fieldset)).toContain('Discogs listing details');
    expect(getPressingDetails).not.toHaveBeenCalled();
    await act(async () => button('Check runout marks').props.onClick());
    expect(getPressingDetails.mock.calls.map(([releaseId]) => releaseId)).toEqual([1, 2, 3]);
    expect(status()).toContain('Discogs release 1. Checking Discogs…');
    expect(status()).toContain('Discogs release 2. Couldn’t load runout markings.');
    expect(status()).toContain('Discogs release 3. Discogs lists no runout markings for this release.');

    await act(async () => pending.resolve({ pressing: { catalogNumber: 'ALTERNATE-11', country: 'US', matrixRunouts: [{ value: 'YEX-101' }] } }));
    await act(async () => button('Retry runout markings').props.onClick());
    expect(getPressingDetails.mock.calls.map(([releaseId]) => releaseId)).toEqual([1, 2, 3, 2]);
    expect(textOf(fieldset)).toContain('3 listings share S-5233.');
    expect(textOf(fieldset)).toContain('S-5233 · ALT-12');
    expect(textOf(fieldset)).toContain('Release country US');
    expect(textOf(fieldset)).toContain('YEX-101');
    expect(textOf(fieldset)).toContain('YEX-102');
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => renderer!.root.findByProps({ type: 'radio', value: 2 }).props.onChange());
    expect(onSelect).toHaveBeenCalledWith(2);
  });

  it('aborts evidence reads for pressings that leave view', async () => {
    getPressingDetails.mockImplementation(() => new Promise(() => {}));
    await act(async () => { renderer = create(createElement(CandidatePicker, { choices, onSelect: vi.fn() })); });
    await toggleComparison();
    await act(async () => button('Check runout marks').props.onClick());
    await act(async () => button('More pressings').props.onClick());
    expect(radios()).toEqual([4, 5]);
    expect(getPressingDetails.mock.calls.map(([releaseId]) => releaseId)).toEqual([1, 2, 3, 4, 5]);
    expect(getPressingDetails.mock.calls.map(([, signal]) => signal.aborted)).toEqual([true, true, true, false, false]);
    await act(async () => button('Hide runout marks').props.onClick());
    expect(getPressingDetails.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
  });

  it('keeps two pinned pressings and their evidence together across pages without selecting either', async () => {
    const firstRead = Promise.withResolvers<{ pressing: PressingDetails | null }>();
    getPressingDetails.mockReturnValueOnce(firstRead.promise)
      .mockResolvedValueOnce({ pressing: { country: 'US', matrixRunouts: [{ value: 'RUNOUT-4' }] } });
    const onSelect = vi.fn();
    const focusShortlist = vi.fn();
    const focusChoice = vi.fn();
    const querySelector = vi.fn(() => ({ focus: focusChoice, closest: () => null }));
    const pin = (number: string) => renderer!.root.findAllByType('button').find(control => (
      control.props['aria-label']?.startsWith(`Pin for comparison · ${number}`)
    ))!;
    function Chooser() {
      const [selectedId, setSelectedId] = useState<number>();
      return createElement(CandidatePicker, { choices, selectedId, onSelect: id => {
        onSelect(id);
        setSelectedId(id);
      } });
    }

    await act(async () => {
      renderer = create(createElement(Chooser), { createNodeMock: node => {
        if (node.type === 'h3') return { focus: focusShortlist, closest: () => null };
        return node.type === 'ul' ? { querySelector } : null;
      } });
    });
    await toggleComparison();
    await act(async () => pin('S 5233').props.onClick());
    await act(async () => button('More pressings').props.onClick());
    expect(getPressingDetails.mock.calls[0][1].aborted).toBe(false);
    await act(async () => pin('ALT-42').props.onClick());
    await act(async () => firstRead.resolve({ pressing: { matrixRunouts: [{ value: 'RUNOUT-2' }] } }));
    const shortlist = renderer!.root.findByType('section');
    const pairEvidence = shortlist.findByType('table');
    expect(textOf(pairEvidence.findByType('thead'))).toBe('EvidenceFirst pin 2Second pin 4');
    expect(pairEvidence.findByType('tbody').findAllByType('tr').map(textOf)).toEqual([
      'Catalog numberDiffersS 5233ALT-42', 'Release countryDiffersCanadaUS', 'FormatVinylUnlisted',
      'MixMonoUnlisted', 'Record typeLPUnlisted', 'LabelAlshireUnlisted',
    ]);
    expect(textOf(shortlist)).toContain('RUNOUT-2');
    expect(textOf(shortlist)).toContain('RUNOUT-4');
    expect(radios()).toEqual([4, 5]);
    expect(pin('ALT-55').props['aria-disabled']).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    focusShortlist.mockClear();
    await act(async () => button('Compare pinned pressings').props.onClick());
    expect(focusShortlist).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    querySelector.mockClear();
    focusChoice.mockClear();
    await act(async () => button('Back to pressing choices').props.onClick());
    expect(querySelector).toHaveBeenCalledExactlyOnceWith('input[value="4"]');
    expect(focusChoice).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(radios()).toEqual([4, 5]);
    expect(onSelect).not.toHaveBeenCalled();

    const select = shortlist.findAllByType('button').find(control => control.props['aria-label']?.startsWith('Select pressing · S 5233'))!;
    await act(async () => select.props.onClick());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(2);
    await act(async () => button('Previous pressings').props.onClick());
    expect(renderer!.root.findByProps({ type: 'radio', value: 2 }).props.checked).toBe(true);
    expect(textOf(shortlist)).toContain('RUNOUT-4');
    expect(getPressingDetails.mock.calls.map(([releaseId]) => releaseId)).toEqual([2, 4]);

    await toggleComparison();
    expect(renderer!.root.findAllByType('section')).toHaveLength(0);
    focusShortlist.mockClear();
    await act(async () => button('Compare 2 pinned pressings').props.onClick());
    expect(focusShortlist).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    querySelector.mockClear();
    await act(async () => button('Back to pressing choices').props.onClick());
    expect(querySelector).toHaveBeenCalledExactlyOnceWith('input[value="2"]');
    expect(renderer!.root.findByProps({ type: 'radio', value: 2 }).props.checked).toBe(true);
    expect(textOf(renderer!.root.findByType('section'))).toContain('RUNOUT-4');
    expect(getPressingDetails.mock.calls.map(([releaseId]) => releaseId)).toEqual([2, 4]);

    await act(async () => button('More pressings').props.onClick());
    const unpin = renderer!.root.findByType('section').findAllByType('button')
      .find(control => control.props['aria-label']?.startsWith('Unpin pressing · S 5233'))!;
    await act(async () => unpin.props.onClick());
    const offPage = renderer!.root.findByType(PressingSelectionSummary);
    expect(textOf(offPage)).toMatch(/Selected pressing.*S 5233.*Format LP · Mono.*Release country Canada.*Discogs release 2.*Label Alshire/);
  });

  it('announces missing runouts once and keeps retry separate from known absence', async () => {
    getPressingDetails.mockResolvedValueOnce({ pressing: null })
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValue({ pressing: null });
    await act(async () => { renderer = create(createElement(CandidatePicker, {
      choices, onSelect: vi.fn(), uncertainAction: 'If you’re unsure, save the album without a pressing.',
    })); });
    await toggleComparison();
    await act(async () => button('Check runout marks').props.onClick());
    const heading = renderer!.root.findAllByType('h3').find(node => textOf(node) === 'Runout marks on these pressings')!;
    const announcement = heading.parent!.findByProps({ role: 'status' });
    const fieldset = renderer!.root.findByType('fieldset');
    expect(fieldset.children.indexOf(heading.parent!)).toBeLessThan(fieldset.children.indexOf(fieldset.findByType('ul')));
    expect(announcement.props['aria-atomic']).toBe('true');
    expect(textOf(announcement)).toBe('');
    expect(status()).toContain('Discogs release 2. Couldn’t load runout markings.');
    expect(status().some(message => message.includes('for these pressings'))).toBe(false);

    await act(async () => button('Retry runout markings').props.onClick());
    const missing = () => status().filter(message => message.includes('Discogs lists no runout markings'));
    expect(missing()).toEqual(['Discogs lists no runout markings for these pressings. Compare the format on your sleeve or label. If you’re unsure, save the album without a pressing.']);
    expect(heading.parent!.findByProps({ role: 'status' })).toBe(announcement);
    expect(heading.props['aria-describedby']).toBe(announcement.props.id);
    expect(textOf(announcement)).toBe(missing()[0]);

    await act(async () => button('More pressings').props.onClick());
    await act(async () => button('Pin').props.onClick());
    await act(async () => button('Pin').props.onClick());
    expect(radios()).toEqual([4, 5]);
    expect(missing()).toEqual(['Discogs lists no runout markings for the pinned pressings. Check the catalog number and label on your copy. If you’re unsure, save the album without a pressing.']);
    expect(textOf(announcement)).toBe('');
    expect(heading.props['aria-describedby']).toBeUndefined();
  });

  it('keeps the no-runout guidance scoped when a pinned pressing still has markings', async () => {
    const sameNumber = choices.map(choice => ({ releaseId: choice.releaseId, pressing: { catalogNumber: 'S-5233' } }));
    const onSelect = vi.fn();
    getPressingDetails.mockImplementation(async (releaseId: number) => ({
      pressing: releaseId === 2 ? { matrixRunouts: [{ value: 'S-5233 B2' }] } : null,
    }));
    await act(async () => { renderer = create(createElement(CandidatePicker, {
      choices: sameNumber, onSelect, uncertainAction: 'If you’re unsure, keep the current pressing.',
    })); });
    await toggleComparison();
    const pin = renderer!.root.findByProps({ 'aria-label': 'Pin for comparison · S-5233, Discogs release 2' });
    await act(async () => pin.props.onClick());
    await act(async () => button('Check runout marks').props.onClick());

    const heading = renderer!.root.findAllByType('h3').find(node => textOf(node) === 'Runout marks on these pressings')!;
    const announcement = heading.parent!.findByProps({ role: 'status' });
    expect(textOf(announcement)).toBe('Discogs lists no runout markings for the unpinned pressings shown here. Check the catalog number and label on your copy. If you’re unsure, keep the current pressing.');
    const shortlist = renderer!.root.findByType('section');
    expect(textOf(shortlist)).toContain('S-5233 B2');
    expect(textOf(shortlist)).not.toContain('Discogs lists no runout markings');
    expect(renderer!.root.findAllByProps({ type: 'radio' }).every(radio => !radio.props.checked)).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('shares an in-flight and completed lookup with the comparison table without sharing cancellation', async () => {
    const request = Promise.withResolvers<{ pressing: PressingDetails | null }>();
    getPressingDetails.mockReturnValueOnce(request.promise);
    const loadDetails = createPressingDetailsLoader();
    const first = new AbortController();
    const second = new AbortController();
    const firstRead = loadDetails(1, first.signal);
    const secondRead = loadDetails(1, second.signal);
    const sharedSignal: AbortSignal = getPressingDetails.mock.calls[0][1];
    expect(getPressingDetails).toHaveBeenCalledTimes(1);
    first.abort();
    await expect(firstRead).rejects.toMatchObject({ name: 'AbortError' });
    expect(sharedSignal.aborted).toBe(false);

    const evidence = { pressing: { matrixRunouts: [{ value: 'YEX-101' }] } };
    request.resolve(evidence);
    await expect(secondRead).resolves.toEqual(evidence);
    await expect(loadDetails(1, new AbortController().signal)).resolves.toEqual(evidence);
    expect(getPressingDetails).toHaveBeenCalledTimes(1);
  });
});
