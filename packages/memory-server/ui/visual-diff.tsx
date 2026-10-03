import { useMemo, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Pagination } from '@astryxdesign/core/Pagination';
import { HStack, VStack, StackItem } from '@astryxdesign/core/Stack';
import { Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { splitDiff, type SplitDiffCell } from './split-diff.js';

const PAGE_SIZE = 200;

function ComparisonCell({ cell, side }: { cell: SplitDiffCell | null; side: 'Before' | 'After' }) {
  const tone = cell?.kind === 'del' ? 'red' : cell?.kind === 'add' ? 'green' : null;
  return <TableCell aria-description={tone ? cell?.kind === 'del' ? 'Removed line' : 'Added line' : undefined} style={tone ? { backgroundColor: 'var(--color-background-' + tone + ')', color: 'var(--color-text-' + tone + ')' } : undefined}>
    {cell ? <HStack gap={2} vAlign="start">
      <StackItem size="static"><Text type="code" color="secondary" aria-label={side + ' line ' + cell.lineNumber}>{cell.lineNumber}</Text></StackItem>
      <StackItem size="fill"><Text type="code" color="inherit" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{cell.text || ' '}</Text></StackItem>
    </HStack> : <Text type="code" color="secondary" aria-label="No corresponding line"> </Text>}
  </TableCell>;
}

/** Both versions share table rows: wrapping and insertion gaps cannot desynchronize the panes. */
export function VisualDiff({ before, after, compact }: { before: string | null; after: string | null; compact: boolean }) {
  const difference = useMemo(() => splitDiff(before, after), [before, after]);
  // Keeping the page with its source prevents a newly selected comparison inheriting an old page.
  const [position, setPosition] = useState({ before, after, page: 1 });
  const page = position.before === before && position.after === after
    ? Math.min(position.page, Math.max(1, Math.ceil(difference.rows.length / PAGE_SIZE))) : 1;
  const visible = difference.rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  return <VStack gap={3}>
    <Text type="supporting" color="secondary">{difference.added} added · {difference.removed} removed. Red highlights earlier text; green highlights later text. Unchanged context stays aligned.</Text>
    {!difference.complete && <Banner status="warning" title="Large comparison" description="Detailed matching exceeded its work budget. The changed region is aligned as a replacement; neither version is truncated." />}
    <Table aria-label="Visual memory comparison" density="compact" dividers="columns" hasHover={false} verticalAlign="top" textOverflow="wrap" style={{ tableLayout: 'fixed', width: '100%' }}>
      <TableHeader><TableRow>
        <TableHeaderCell scope="col" style={{ width: '50%' }}>Before{before === null ? ' — file absent' : before === '' ? ' — empty file' : ''}</TableHeaderCell>
        <TableHeaderCell scope="col" style={{ width: '50%' }}>After{after === null ? ' — file absent' : after === '' ? ' — empty file' : ''}</TableHeaderCell>
      </TableRow></TableHeader>
      <TableBody>{visible.map((row, index) => <TableRow key={(page - 1) * PAGE_SIZE + index}>
        <ComparisonCell cell={row.before} side="Before" /><ComparisonCell cell={row.after} side="After" />
      </TableRow>)}</TableBody>
    </Table>
    {!difference.rows.length && <EmptyState title="No file content" description="There are no lines to compare in either version." isCompact />}
    {difference.rows.length > PAGE_SIZE && <Pagination label="Comparison rows" variant={compact ? 'compact' : 'count'} size="sm" page={page} totalItems={difference.rows.length} pageSize={PAGE_SIZE} onChange={next => setPosition({ before, after, page: next })} />}
  </VStack>;
}
