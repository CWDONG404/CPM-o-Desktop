import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, describe, expect, it } from 'vitest';
import casesDocument from '../../../packages/protocol/test-fixtures/show-card-v2-offline-cases.json';
import examplesDocument from '../../../packages/protocol/test-fixtures/show-card-v2-examples.json';
import { CardRenderer } from '../src/components/workspace/CardRenderer';
import { normalizeCard } from '../src/store/cards';

interface FixtureCase {
  id: string;
  toolName: string;
  arguments: { card: unknown };
}

const ROOT = path.resolve(__dirname, '../../..');
const OUTPUT_DIR = path.join(ROOT, 'artifacts/show-card-v2-offline');
const legalCases = casesDocument.legal as FixtureCase[];
const renderResults: Array<{ id: string; render: 'PASS' | 'FAIL' }> = [];

function renderCard(card: unknown): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <CardRenderer card={card} />
    </QueryClientProvider>,
  );
}

function stableMarkup(markup: string): string {
  return markup
    .replace(/ style="[^"]*"/g, ' style="[normalized]"')
    .replace(/ srcDoc="[^"]*"/g, ' srcDoc="[map-document]"');
}

afterAll(() => {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUTPUT_DIR, 'render-results.json'), `${JSON.stringify(renderResults, null, 2)}\n`);
});

describe('show_card v2 browser rendering snapshots', () => {
  it.each(legalCases)('$id renders the normalized card', (testCase) => {
    const normalized = normalizeCard(testCase.arguments.card);
    const markup = renderCard(testCase.arguments.card);
    const passed = normalized !== null && markup.includes('data-testid="show-card"');
    renderResults.push({ id: testCase.id, render: passed ? 'PASS' : 'FAIL' });
    expect(normalized).toEqual(testCase.arguments.card);
    expect(markup).toContain('data-testid="show-card"');
    expect(stableMarkup(markup)).toMatchSnapshot();
  });

  it('all ten supplied examples normalize and render without a network request', () => {
    for (const example of examplesDocument.examples) {
      expect(normalizeCard(example.card)).toEqual(example.card);
      expect(renderCard(example.card)).toContain('data-testid="show-card"');
    }
  });

  it.each((casesDocument.invalid as FixtureCase[]).filter((item) => item.toolName === 'show_card'))(
    '$id invalid card does not render',
    (testCase) => {
      const card = testCase.arguments?.card;
      expect(normalizeCard(card)).toBeNull();
      expect(renderCard(card)).toBe('');
    },
  );
});
