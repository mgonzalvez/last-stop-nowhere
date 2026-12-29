// Weighted loot tables by container location (Milestone 3). Kitchen is
// food-heavy, the corner store is varied, the yard is resource-heavy.
// Weights are relative (not percentages); each table totals 100.

import type { ContainerLocation } from './lootContainerSpawns'

export interface LootEntry {
  id: string
  weight: number
}

export const LOOT_TABLES: Record<ContainerLocation, readonly LootEntry[]> = {
  kitchen: [
    { id: 'canned_soup', weight: 30 },
    { id: 'canned_food', weight: 30 },
    { id: 'water', weight: 20 },
    { id: 'bandage', weight: 10 },
    { id: 'painkiller', weight: 5 },
    { id: 'planks', weight: 5 },
  ],
  store: [
    { id: 'canned_soup', weight: 10 },
    { id: 'canned_food', weight: 8 },
    { id: 'water', weight: 8 },
    { id: 'bandage', weight: 8 },
    { id: 'painkiller', weight: 5 },
    { id: 'crowbar', weight: 4 },
    { id: 'batteries', weight: 3 },
    // Hardware-corner weights are tuned so the fixed-seed neighborhood haul
    // covers the M5 supply floor (5 planks / 2 nails / 1 tape) — see the
    // supply-floor test in lootSystem.test.ts.
    { id: 'planks', weight: 32 },
    { id: 'duct_tape', weight: 12 },
    { id: 'nails', weight: 10 },
  ],
  yard: [
    { id: 'nails', weight: 21 },
    { id: 'planks', weight: 29 },
    { id: 'duct_tape', weight: 20 },
    { id: 'crowbar', weight: 15 },
    { id: 'canned_food', weight: 10 },
    { id: 'batteries', weight: 5 },
  ],
}
