import { describe, it, expect } from 'vitest'
import { worldMap } from '../src/world/WorldMap'
import { findPath } from '../src/systems/Pathfinding'
import { losClear } from '../src/systems/LineOfSight'
import { updateZombie, type ZombieContext } from '../src/systems/ZombieAI'
import { createZombie } from '../src/world/Zombie'
import { SAFEHOUSE_SLOTS } from '../src/data/safehouseSpawns'
import {
  createSafehouse,
  claim,
  build,
  isBarricaded,
  type SafehouseState,
} from '../src/world/Safehouse'
import { createInventory } from '../src/world/Inventory'

const DT = 1 / 60

// House 1 (SAFEHOUSE_SLOTS[0]): the door [9,19] is the only entrance; the
// interior is x7-10 / y15-18 and outside the door is y >= 20 (map-verified).
const HOUSE1 = SAFEHOUSE_SLOTS[0]
const DOOR = HOUSE1.door
const OUTSIDE: readonly [number, number] = [9, 21]
const INSIDE: readonly [number, number] = [9, 17]

/** House 1 claimed and fully built (workbench gates the barricade). */
function barricadedHouse1(): SafehouseState {
  const sh = createSafehouse()
  const inv = createInventory([
    ['planks', 10],
    ['nails', 10],
    ['duct_tape', 10],
  ])
  expect(claim(sh, HOUSE1.door)).toBe(true)
  expect(build(sh, inv, 'workbench')).toBe(true)
  expect(build(sh, inv, 'barricade')).toBe(true)
  return sh
}

/** The C43 zombie passability fn: map passability minus the barricaded door. */
function zombiePassable(sh: SafehouseState) {
  return (x: number, y: number): boolean =>
    worldMap.isPassable(x, y) && !isBarricaded(sh, x, y)
}

const inHouse1 = (x: number, y: number): boolean =>
  x >= 7 && x <= 10 && y >= 15 && y <= 18

describe('barricade gameplay (C43)', () => {
  it('blocks A* into the claimed, barricaded house', () => {
    const sh = barricadedHouse1()
    expect(isBarricaded(sh, DOOR[0], DOOR[1])).toBe(true)
    expect(findPath(zombiePassable(sh), OUTSIDE, INSIDE)).toBeNull()
  })

  it('blocks line of sight across the barricade', () => {
    const sh = barricadedHouse1()
    expect(losClear(zombiePassable(sh), OUTSIDE, INSIDE)).toBe(false)
  })

  it('leaves player passability unchanged', () => {
    const sh = barricadedHouse1()
    // The barricade is a zombie-only passable fn — the map itself is untouched,
    // so the door stays a passable DOOR tile for player collision to read.
    expect(worldMap.isPassable(DOOR[0], DOOR[1])).toBe(true)
    // The barricaded door blocks zombies...
    expect(zombiePassable(sh)(DOOR[0], DOOR[1])).toBe(false)
    // ...while an unclaimed safehouse (no barricade) leaves it open to them
    // too — the block comes from the barricade, not the map.
    expect(zombiePassable(createSafehouse())(DOOR[0], DOOR[1])).toBe(true)
  })

  it('does not affect buildings without a barricade', () => {
    const sh = barricadedHouse1() // only house 1 is claimed + barricaded
    const passable = zombiePassable(sh)
    const h2 = SAFEHOUSE_SLOTS[1] // house 2, door [19,19]
    const out: readonly [number, number] = [h2.door[0], h2.door[1] + 2]
    const inn: readonly [number, number] = [h2.door[0], h2.door[1] - 2]
    expect(isBarricaded(sh, h2.door[0], h2.door[1])).toBe(false)
    expect(findPath(passable, out, inn)).not.toBeNull()
    expect(losClear(passable, out, inn)).toBe(true)
  })

  it('keeps zombies outside a barricaded house for 60s of simulated AI', () => {
    const sh = barricadedHouse1()
    const passable = zombiePassable(sh)
    // Player inside the safehouse; sprint-level noise pulls the zombies
    // toward it. They investigate, but the barricaded door is unreachable.
    const ctx: ZombieContext = {
      playerX: INSIDE[0],
      playerY: INSIDE[1],
      noiseRadius: 9,
      casual: false,
    }
    const zs = [
      createZombie(0, 9, 22, 101),
      createZombie(1, 7, 21, 102),
      createZombie(2, 11, 21, 103),
      createZombie(3, 9, 20, 104),
    ]
    let breached = false
    let t = 0
    while (t < 60) {
      for (const z of zs) updateZombie(z, passable, DT, ctx)
      t += DT
      for (const z of zs) {
        if (inHouse1(Math.round(z.x), Math.round(z.y))) breached = true
      }
    }
    expect(breached).toBe(false)
  })
})