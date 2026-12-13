import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  REGIONAL_HARVEST_CALENDARS,
  evaluateMaturityEvidence,
  findHarvestCalendars,
  normalizeHarvestCrop,
  normalizeHarvestState,
  requiresPaddyClarification,
} from '../agent/lib/harvest/index.ts';

describe('Harvest Data Foundation & Regional Calendar (H2)', () => {
  it('1. keeps rice and paddy/dhan strictly distinct and flags rice for clarification', () => {
    assert.equal(normalizeHarvestCrop('rice'), 'rice');
    assert.equal(normalizeHarvestCrop('chawal'), 'rice');
    assert.equal(normalizeHarvestCrop('paddy'), 'paddy');
    assert.equal(normalizeHarvestCrop('dhan'), 'paddy');
    assert.equal(normalizeHarvestCrop('tomato'), 'tomato');
    assert.equal(normalizeHarvestCrop('onion'), 'onion');
    assert.equal(normalizeHarvestCrop('wheat'), 'wheat');
    assert.equal(normalizeHarvestCrop('mango'), null);

    assert.equal(requiresPaddyClarification('rice'), true);
    assert.equal(requiresPaddyClarification('paddy'), false);
    assert.equal(requiresPaddyClarification('wheat'), false);

    assert.deepEqual(findHarvestCalendars('bihar', 'rice'), []);
    assert.ok(findHarvestCalendars('bihar', 'paddy').length >= 2);
  });

  it('2. covers Maharashtra and Bihar with estimated provenance, confidence rationale, and durationBasis', () => {
    assert.equal(normalizeHarvestState('Maharashtra'), 'maharashtra');
    assert.equal(normalizeHarvestState('Bihar'), 'bihar');

    for (const state of ['maharashtra', 'bihar'] as const) {
      for (const crop of ['tomato', 'onion', 'wheat', 'paddy'] as const) {
        const entries = findHarvestCalendars(state, crop);
        assert.ok(entries.length >= 1, `Expected harvest calendar entries for ${state}/${crop}`);
      }
    }

    for (const entry of REGIONAL_HARVEST_CALENDARS) {
      assert.equal(entry.provenance, 'estimated');
      assert.ok(entry.confidence === 'low' || entry.confidence === 'medium');
      assert.ok(entry.confidenceRationale.length > 0);
      assert.ok(entry.maturityIndicators.length > 0);
      if (entry.expectedDurationDays) {
        assert.ok(
          entry.durationBasis === 'days_after_sowing' ||
            entry.durationBasis === 'days_after_transplanting'
        );
      }
    }
  });

  it('3. distinguishes farmer_reported_ready from unconfirmed age-only estimates', () => {
    const asOfDate = new Date('2026-12-12T10:00:00+05:30');

    const ageOnly = evaluateMaturityEvidence({
      crop: 'wheat',
      state: 'bihar',
      sowingDate: '120 days ago',
      asOfDate,
    });
    assert.equal(ageOnly.status, 'age_estimated_window');
    assert.equal(ageOnly.sowingDerivedAgeDays, 120);

    const farmerReady = evaluateMaturityEvidence({
      crop: 'wheat',
      state: 'bihar',
      sowingDate: '120 days ago',
      farmerMaturityStatus: 'ready',
      maturityObservations: 'Golden earheads and hard grain',
      asOfDate,
    });
    assert.equal(farmerReady.status, 'farmer_reported_ready');
    assert.equal(farmerReady.farmerObservations, 'Golden earheads and hard grain');
  });

  it('4. preserves and flags conflicts between sowingDate and approximateAgeDays', () => {
    const asOfDate = new Date('2026-12-12T10:00:00+05:30');
    const result = evaluateMaturityEvidence({
      crop: 'wheat',
      state: 'bihar',
      sowingDate: '30 days ago',
      approximateAgeDays: 115,
      asOfDate,
    });

    assert.equal(result.ageConflictDetected, true);
    assert.equal(result.sowingDerivedAgeDays, 30);
    assert.equal(result.farmerReportedAgeDays, 115);
    assert.equal(result.status, 'conflicting_evidence');
    assert.ok(result.ageConflictNote && result.ageConflictNote.includes('30'));
  });

  it('5. detects maturity conflict when farmer reports ready too early in crop cycle', () => {
    const asOfDate = new Date('2026-12-12T10:00:00+05:30');
    const result = evaluateMaturityEvidence({
      crop: 'wheat',
      state: 'maharashtra',
      sowingDate: '30 days ago',
      farmerMaturityStatus: 'ready',
      asOfDate,
    });

    assert.equal(result.maturityConflictDetected, true);
    assert.equal(result.status, 'conflicting_evidence');
    assert.ok(result.maturityConflictNote);
  });

  it('6. rejects future sowing dates without producing negative crop age', () => {
    const asOfDate = new Date('2026-12-12T10:00:00+05:30');
    const result = evaluateMaturityEvidence({
      crop: 'wheat',
      state: 'bihar',
      sowingDate: '2026-12-25',
      asOfDate,
    });

    assert.equal(result.futureSowingDateDetected, true);
    assert.equal(result.sowingDateClarificationNeeded, true);
    assert.equal(result.sowingDerivedAgeDays, null);
    assert.equal(result.status, 'conflicting_evidence');
  });

  it('7. flags ambiguous and invalid sowing dates for clarification', () => {
    const asOfDate = new Date('2026-12-12T10:00:00+05:30');
    const invalid = evaluateMaturityEvidence({
      crop: 'wheat',
      state: 'bihar',
      sowingDate: '2026-02-30',
      asOfDate,
    });
    assert.equal(invalid.sowingDateClarificationNeeded, true);
    assert.equal(invalid.status, 'unconfirmed');

    const ambiguous = evaluateMaturityEvidence({
      crop: 'wheat',
      state: 'bihar',
      sowingDate: 'November or December',
      asOfDate,
    });
    assert.equal(ambiguous.sowingDateClarificationNeeded, true);
    assert.equal(ambiguous.status, 'unconfirmed');
  });
});
