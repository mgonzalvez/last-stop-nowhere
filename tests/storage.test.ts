import { describe, it, expect } from 'vitest'
import {
  createInventory,
  add,
  slotCount,
  INVENTORY_SIZE,
  STORAGE_SIZE,
} from '../src/world/Inventory'
import { openContainerLoot } from '../src/systems/LootSystem'
import { createLootContainers } from '../src/world/LootContainer'

const TOTAL = INVENTORY_SIZE + STORAGE_SIZE // 24

describe('storage slots (C44)', () => {
  it('STORAGE_SIZE is 8 and the full inventory is 24 slots', () => {
    expect(STORAGE_SIZE).toBe(8)
    expect(createInventory([], TOTAL)).toHaveLength(TOTAL)
  })

  it('createInventory still defaults to 16 slots (M3 unchanged)', () => {
    expect(createInventory()).toHaveLength(INVENTORY_SIZE)
  })

  it('add respects unlockedCount: only the first N slots are eligible', () => {
    const inv = createInventory([], TOTAL)
    const dropped = add(inv, 'water', 9999, INVENTORY_SIZE)
    expect(dropped).toBeGreaterThan(0) // 9999 far exceeds 16 slots (160)
    for (let i = INVENTORY_SIZE; i < TOTAL; i++) expect(inv[i]).toBeNull()
  })

  it('overflow is lost only past the unlocked count', () => {
    const a = createInventory([], TOTAL)
    const dropped16 = add(a, 'water', 9999, INVENTORY_SIZE)
    const b = createInventory([], TOTAL)
    const dropped24 = add(b, 'water', 9999, TOTAL)
    expect(dropped24).toBeLessThan(dropped16) // 24 slots absorb more
    let storageFilled = 0
    for (let i = INVENTORY_SIZE; i < TOTAL; i++) if (b[i]) storageFilled++
    expect(storageFilled).toBe(STORAGE_SIZE) // all 8 storage slots used
  })

  it('default unlockedCount is the whole array (existing callers unchanged)', () => {
    const inv = createInventory() // 16 slots
    add(inv, 'water', 9999) // no unlockedCount passed
    expect(slotCount(inv)).toBe(INVENTORY_SIZE)
  })

  it('loot overflow fills storage once it is unlocked', () => {
    // Main 16 packed with water; the haul only has somewhere to land if the
    // 8 storage slots are unlocked.
    const inv = createInventory([], TOTAL)
    add(inv, 'water', 9999, INVENTORY_SIZE) // pack the main 16
    const { drops, lost } = openContainerLoot(
      createLootContainers()[0],
      inv,
      TOTAL,
    )

    const inv16 = createInventory([], TOTAL)
    add(inv16, 'water', 9999, INVENTORY_SIZE)
    const { lost: lost16 } = openContainerLoot(
      createLootContainers()[0],
      inv16,
      INVENTORY_SIZE,
    )

    expect(drops.length).toBeGreaterThan(0)
    expect(lost).toBeLessThan(lost16) // storage rescues part of the haul
    let storageItems = 0
    for (let i = INVENTORY_SIZE; i < TOTAL; i++) if (inv[i]) storageItems++
    expect(storageItems).toBeGreaterThan(0) // loot landed in storage
  })
})