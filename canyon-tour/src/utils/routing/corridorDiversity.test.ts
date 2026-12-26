import { describe, expect, test, vi } from 'vitest';
import { buildRoadGraph } from './roadGraph';
import {
  CORE_SCENIC_PROFILE,
  findBestPath,
  pathOverlapFraction,
} from './graphRouter';
import {
  buildDiversityPenaltySpecs,
  escalateUntilDistinct,
  OVERLAP_ESCALATION_MULTIPLIERS,
  selectCorridorDiversePaths,
  type DiversityPassOutcome,
} from './corridorDiversity';
import { findScenicPathWithCorridorCompletion } from './scenicSpur';
import {
  buildStickySecondLegEscalationNetwork,
  NODE_A_ID,
  NODE_B_ID,
} from '../../testUtils/syntheticOsm';

describe('escalateUntilDistinct', () => {
  test('escalates while overlap/duplicate, keeps first accepted multiplier', () => {
    const outcomes: DiversityPassOutcome[] = ['overlap', 'overlap', 'accepted'];
    const seen: number[] = [];
    const accepted = escalateUntilDistinct(3.5, [4.5, 6.0], mult => {
      seen.push(mult);
      return outcomes[seen.length - 1]!;
    });
    expect(accepted).toBe(6.0);
    expect(seen).toEqual([3.5, 4.5, 6.0]);
  });

  test('stops immediately when a stronger multiplier fails the scenic quality bar', () => {
    const outcomes: DiversityPassOutcome[] = ['overlap', 'quality'];
    const seen: number[] = [];
    const accepted = escalateUntilDistinct(3.5, OVERLAP_ESCALATION_MULTIPLIERS, mult => {
      seen.push(mult);
      return outcomes[seen.length - 1]!;
    });
    expect(accepted).toBeNull();
    // Must not continue to 6.0 after quality failure at 4.5.
    expect(seen).toEqual([3.5, 4.5]);
  });

  test('does not escalate when the base multiplier already accepts', () => {
    const evaluate = vi.fn((_mult: number): DiversityPassOutcome => 'accepted');
    const accepted = escalateUntilDistinct(3.5, OVERLAP_ESCALATION_MULTIPLIERS, evaluate);
    expect(accepted).toBe(3.5);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledWith(3.5);
  });

  test('stops on retrace / null without further escalation', () => {
    for (const stop of ['retrace', 'null'] as const) {
      const seen: number[] = [];
      const accepted = escalateUntilDistinct(3.5, [4.5, 6.0], mult => {
        seen.push(mult);
        return seen.length === 1 ? 'overlap' : stop;
      });
      expect(accepted).toBeNull();
      expect(seen).toEqual([3.5, 4.5]);
    }
  });
});

describe('adaptive diversity penalty escalation (integration)', () => {
  test('escalation surfaces a sticky second-leg alternate that base 3.5× still overlaps', () => {
    const graph = buildRoadGraph(buildStickySecondLegEscalationNetwork());
    const primary =
      findScenicPathWithCorridorCompletion(
        graph,
        NODE_A_ID,
        NODE_B_ID,
        CORE_SCENIC_PROFILE,
        null
      ) ?? findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;

    expect(primary.edges.some(e => e.tags.name === 'Shared Canyon Rd')).toBe(true);
    expect(primary.edges.some(e => e.tags.name === 'Preferred Mesa Rd')).toBe(true);
    expect(primary.edges.some(e => e.tags.name === 'Sticky Ridge Rd')).toBe(false);

    // Prove the root cause: base second-half penalty still collapses onto Option 1.
    const specs = buildDiversityPenaltySpecs(graph, primary, null, null);
    // First spec is second-half interior at SEGMENT_INTERIOR_PENALTY.
    const interiorSecondHalf = specs[0];
    expect(interiorSecondHalf).toBeDefined();
    const basePenalties = new Map<string, number>();
    for (const edge of interiorSecondHalf.corridorEdges) {
      basePenalties.set(edge.id, interiorSecondHalf.baseMultiplier);
    }
    const atBase =
      findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE, basePenalties)!;
    expect(pathOverlapFraction(atBase, primary)).toBeGreaterThan(0.75);
    expect(atBase.edges.some(e => e.tags.name === 'Preferred Mesa Rd')).toBe(true);

    const atEscalatedPenalties = new Map<string, number>();
    for (const edge of interiorSecondHalf.corridorEdges) {
      atEscalatedPenalties.set(edge.id, 4.5);
    }
    const atEscalated =
      findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE, atEscalatedPenalties)!;
    expect(pathOverlapFraction(atEscalated, primary)).toBeLessThanOrEqual(0.75);
    expect(atEscalated.edges.some(e => e.tags.name === 'Sticky Ridge Rd')).toBe(true);
    expect(atEscalated.edges.some(e => e.tags.name === 'Shared Canyon Rd')).toBe(true);
    expect(atEscalated.edges.some(e => e.tags.name === 'Preferred Mesa Rd')).toBe(false);

    const kept = selectCorridorDiversePaths(
      graph,
      NODE_A_ID,
      NODE_B_ID,
      CORE_SCENIC_PROFILE,
      null,
      primary
    );

    // Option 1 untouched.
    expect(kept[0].edges.map(e => e.id)).toEqual(primary.edges.map(e => e.id));
    expect(kept.length).toBeGreaterThanOrEqual(2);

    const hasPartialSticky = kept.some(
      (p, i) =>
        i > 0 &&
        p.edges.some(e => e.tags.name === 'Shared Canyon Rd') &&
        p.edges.some(e => e.tags.name === 'Sticky Ridge Rd') &&
        !p.edges.some(e => e.tags.name === 'Preferred Mesa Rd')
    );
    expect(hasPartialSticky).toBe(true);

    for (let i = 0; i < kept.length; i++) {
      for (let j = i + 1; j < kept.length; j++) {
        expect(pathOverlapFraction(kept[i], kept[j])).toBeLessThanOrEqual(0.75);
      }
    }
  });
});
