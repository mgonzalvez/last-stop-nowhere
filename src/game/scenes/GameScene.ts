import Phaser from 'phaser'
import { worldMap, MAP_SIZE } from '../../world/WorldMap'
import { TileType } from '../../world/TileTypes'
import { setOrigin, tileToScreen, screenToTile, TILE_W, TILE_H } from '../../world/IsoProjection'
import { createPlayer, SPRINT_MULT, type PlayerState } from '../../world/Player'
import { createZombie, type ZombieState } from '../../world/Zombie'
import {
  createLootContainers,
  CONTAINER_INTERACT_RANGE,
  type LootContainerState,
} from '../../world/LootContainer'
import { ZOMBIE_SPAWNS, ZOMBIE_SEED } from '../../data/zombieSpawns'
import { type InputState } from '../../systems/MovementSystem'
import { moveWithCollision } from '../../systems/CollisionSystem'
import { updateZombie, type ZombieContext } from '../../systems/ZombieAI'
import { noiseRadius, NOISE_STILL, NOISE_SWING } from '../../systems/Noise'
import {
  pickAttackTarget,
  applyHit,
  swingDamage,
  applySwingCost,
  heldWeapon,
  ATTACK_COOLDOWN_S,
} from '../../systems/CombatSystem'
import { tickSurvival, HUNGER_LOW_AT } from '../../systems/StatsSystem'
import { useHotbarSlot } from '../../systems/ItemUse'
import { openContainerLoot } from '../../systems/LootSystem'
import {
  createInventory,
  add,
  INVENTORY_SIZE,
  STORAGE_SIZE,
  type Inventory,
} from '../../world/Inventory'
import { STARTING_ITEMS, getItem } from '../../data/items'
import {
  createTutorialState,
  deliver,
  setEnabled,
  type TutorialState,
} from '../../systems/TutorialSystem'
import type { TutorialMessage } from '../../data/tutorialMessages'
import { formatDebugStats } from '../../systems/DebugStats'
import { computeBuildingIndex, buildingAt, tileKey, type BuildingIndex } from '../../world/Buildings'
import { TEX } from '../../rendering/ProceduralAssets'
import { depthFor } from '../../rendering/DepthSorting'
import {
  createSafehouse,
  claim,
  build,
  safehouseSlots,
  slotTile,
  isBarricaded,
  type SafehouseState,
} from '../../world/Safehouse'
import {
  SAFEHOUSE_SLOTS,
  IMPROVEMENTS,
  type ImprovementId,
} from '../../data/safehouseSpawns'

// Ground colors by tile type (rim + fill), matching ProceduralAssets palette.
const GROUND_COLORS: Partial<Record<TileType, [number, number]>> = {
  [TileType.ROAD]: [0x3d3d44, 0x4c4c55],
  [TileType.SIDEWALK]: [0x7a7a74, 0x9a9a92],
  [TileType.WOOD_FLOOR]: [0x5e4026, 0x7d5a33],
}
const GRASS: [number, number] = [0x3a6d36, 0x4c8a46]

// M5 (C42): safehouse interaction range (tiles) + build order (workbench
// precedes barricade, which is workbench-gated).
const SAFEHOUSE_INTERACT_RANGE = 1.6
const IMPROVEMENT_ORDER: readonly ImprovementId[] = [
  'workbench',
  'barricade',
  'storage',
  'sleeping',
]

/** What E would do at a safehouse door/slot, if anything (C42). */
type SafehouseAction =
  | { kind: 'claim'; door: readonly [number, number] }
  | { kind: 'build'; id: ImprovementId }

/** "2 Wooden planks, 1 Nail" — a recipe cost in player-facing words. */
function formatCost(id: ImprovementId): string {
  return Object.entries(IMPROVEMENTS[id].cost)
    .map(([itemId, qty]) => {
      const name = getItem(itemId)?.name ?? itemId
      const label = qty === 1 && name.endsWith('s') ? name.slice(0, -1) : name
      return `${qty} ${label}`
    })
    .join(', ')
}

/** Passability predicate for pure systems (A*, zombie AI). */
const passableTile = (x: number, y: number) => worldMap.isPassable(x, y)

// Roof fade speed (alpha units per second) -> ~0.25s full fade.
const ROOF_FADE_PER_SEC = 4

export class GameScene extends Phaser.Scene {
  private player!: PlayerState
  private playerSprite!: Phaser.GameObjects.Image
  /** Milestone 2: zombie entities + sprites (M4: per-seed tint + hit-flash countdown). */
  private zombies: {
    z: ZombieState
    sprite: Phaser.GameObjects.Image
    tint: number
    flashS?: number
  }[] = []
  /** Milestone 3: loot containers (C30) + [E] prompt. */
  private containers: { c: LootContainerState; sprite: Phaser.GameObjects.Image }[] = []
  private containerPrompt!: Phaser.GameObjects.Text
  /** M5 (C42): safehouse state + claim/build prompt + built-slot sprites. */
  private safehouse!: SafehouseState
  private safehousePrompt!: Phaser.GameObjects.Text
  private safehouseSprites!: Map<ImprovementId, Phaser.GameObjects.Image>
  /** C43: zombie passability — the barricaded door blocks zombies (pathing +
   *  sight) but not the player, whose collision reads worldMap directly. */
  private zombiePassable = (x: number, y: number): boolean =>
    worldMap.isPassable(x, y) && !isBarricaded(this.safehouse, x, y)
  /** Casual mode: zombies never detect or attack (C toggles). */
  private casual = false
  private casualText!: Phaser.GameObjects.Text
  /** Milestone 4: groovy mode (G): weapon damage x2 (?groovy pre-sets). */
  private groovy = false
  private groovyText!: Phaser.GameObjects.Text
  /** Milestone 4: attack cooldown, swing FX, kill count, swing noise pulse. */
  private attackCooldownS = 0
  private swingFx!: Phaser.GameObjects.Graphics
  private swingFxS = 0
  private kills = 0
  private swingNoiseS = 0
  /** Milestone 2: player health HUD + death state. */
  private dead = false
  private healthBar!: Phaser.GameObjects.Container
  private healthFill!: Phaser.GameObjects.Rectangle
  private healthText!: Phaser.GameObjects.Text
  /** Milestone 3: survival HUD (hunger + stamina bars under health). */
  private hungerBar!: Phaser.GameObjects.Container
  private hungerFill!: Phaser.GameObjects.Rectangle
  private hungerText!: Phaser.GameObjects.Text
  private staminaBar!: Phaser.GameObjects.Container
  private staminaFill!: Phaser.GameObjects.Rectangle
  private staminaText!: Phaser.GameObjects.Text
  /** Milestone 3: inventory (16 slots) + overlay UI. */
  private inventory!: Inventory
  private inventoryOpen = false
  private inventoryOverlay!: Phaser.GameObjects.Container
  private inventorySlotTexts: Phaser.GameObjects.Text[] = []
  /** C44: storage-slot fills, dimmed until the storage improvement is built. */
  private storageSlotFills: Phaser.GameObjects.Rectangle[] = []
  /** Milestone 3: hotbar keys 1-8. */
  private hotbarKeys: Phaser.Input.Keyboard.Key[] = []
  private deathOverlay!: Phaser.GameObjects.Container
  private roofIndex!: BuildingIndex
  private roofByBuilding = new Map<number, Phaser.GameObjects.Image[]>()
  /** Current roof alpha per building (0 hidden, 1 shown). */
  private roofAlpha = new Map<number, number>()
  private paused = false
  private tutorial!: TutorialState
  private debugText!: Phaser.GameObjects.Text
  private debugVisible = false
  private _dbgTick = 0
  private pauseOverlay!: Phaser.GameObjects.Container
  private keys!: {
    W: Phaser.Input.Keyboard.Key
    A: Phaser.Input.Keyboard.Key
    S: Phaser.Input.Keyboard.Key
    D: Phaser.Input.Keyboard.Key
    R: Phaser.Input.Keyboard.Key
    T: Phaser.Input.Keyboard.Key
    C: Phaser.Input.Keyboard.Key
    G: Phaser.Input.Keyboard.Key
    E: Phaser.Input.Keyboard.Key
    F3: Phaser.Input.Keyboard.Key
    ESC: Phaser.Input.Keyboard.Key
    UP: Phaser.Input.Keyboard.Key
    DOWN: Phaser.Input.Keyboard.Key
    LEFT: Phaser.Input.Keyboard.Key
    RIGHT: Phaser.Input.Keyboard.Key
    SHIFT: Phaser.Input.Keyboard.Key
    I: Phaser.Input.Keyboard.Key
  }

  constructor() {
    super('GameScene')
  }

  create(): void {
    setOrigin(0, 0) // tile (0,0) top corner at world (0,0)

    this.roofIndex = computeBuildingIndex(worldMap)
    this.drawGround()
    this.drawObjects()
    this.drawRoofs()

    this.spawnPlayer()
    this.createZombies()
    this.createContainers()
    this.setupCamera()
    this.buildPauseOverlay()
    this.keys = this.input.keyboard!.addKeys(
      'W,A,S,D,R,T,C,G,E,F3,ESC,UP,DOWN,LEFT,RIGHT,SHIFT,I',
    ) as unknown as GameScene['keys']
    this.hotbarKeys = [
      Phaser.Input.Keyboard.KeyCodes.ONE,
      Phaser.Input.Keyboard.KeyCodes.TWO,
      Phaser.Input.Keyboard.KeyCodes.THREE,
      Phaser.Input.Keyboard.KeyCodes.FOUR,
      Phaser.Input.Keyboard.KeyCodes.FIVE,
      Phaser.Input.Keyboard.KeyCodes.SIX,
      Phaser.Input.Keyboard.KeyCodes.SEVEN,
      Phaser.Input.Keyboard.KeyCodes.EIGHT,
    ].map((code) => this.input.keyboard!.addKey(code))

    // Debug overlay (F3): FPS, tile coords, world pos, entity count, renderer.
    this.debugText = this.add
      .text(0, 0, '', {
        fontFamily: 'monospace',
        fontSize: '13px',
        color: '#9ad0a0',
        backgroundColor: '#15171e',
        padding: { x: 8, y: 6 },
        lineSpacing: 2,
      })
      .setDepth(4000)
      .setVisible(false)

    this.tutorial = createTutorialState()
    // 'welcome' event fires once, on game start.
    this.showTutorial(deliver(this.tutorial, 'welcome'))

    this.buildCasualIndicator()
    // Milestone 4: groovy mode (?groovy pre-sets the G toggle).
    this.groovy = new URLSearchParams(window.location.search).has('groovy')
    this.buildGroovyIndicator()
    // Milestone 4: swing FX layer (tick-cleared; line primitives only —
    // canvas-fallback safe).
    this.swingFx = this.add.graphics().setDepth(3000)
    // Left-click aims a swing at the clicked tile (M4).
    this.input.on('pointerdown', (p: Phaser.Input.Pointer) => {
      if (p.leftButtonDown()) this.onAttackClick()
    })
    this.buildHealthBar()
    this.buildSurvivalBars()
    this.inventory = createInventory(STARTING_ITEMS, INVENTORY_SIZE + STORAGE_SIZE)
    this.buildInventoryOverlay()
    this.setupSafehouse()
  }

  /** Milestone 2: spawn the fixed zombie set (wander from C18+). */
  private createZombies(): void {
    const tints = [0xe8f0e0, 0xf0ece0, 0xe0e8f0] // subtle per-zombie variance
    ZOMBIE_SPAWNS.forEach(([x, y], i) => {
      const z = createZombie(i, x, y, ZOMBIE_SEED + i)
      const s = tileToScreen(z.x, z.y)
      const tint = tints[z.seed % tints.length]
      const sprite = this.add
        .image(s.x, s.y + TILE_H / 2, TEX.zombie)
        .setOrigin(0.5, 1)
        .setDepth(depthFor(z.x, z.y))
        .setTint(tint)
      this.zombies.push({ z, sprite, tint })
    })
  }

  /** "CASUAL" indicator, pinned to the view top-right while casual mode is on. */
  private buildCasualIndicator(): void {
    this.casualText = this.add
      .text(0, 0, 'CASUAL', {
        fontFamily: 'monospace',
        fontSize: '14px',
        color: '#d8c9a0',
        backgroundColor: '#15171e',
        padding: { x: 8, y: 4 },
      })
      .setOrigin(1, 0)
      .setDepth(4000)
      .setVisible(false)
  }

  /** C toggles casual mode: zombies never detect or attack the player. */
  private toggleCasual(): void {
    this.casual = !this.casual
    this.casualText.setVisible(this.casual)
  }

  /** M4: "GROOVY" indicator, pinned under the casual one (top-right). */
  private buildGroovyIndicator(): void {
    this.groovyText = this.add
      .text(0, 0, 'GROOVY', {
        fontFamily: 'monospace',
        fontSize: '14px',
        color: '#c9a0d8',
        backgroundColor: '#15171e',
        padding: { x: 8, y: 4 },
      })
      .setOrigin(1, 0)
      .setDepth(4000)
      .setVisible(this.groovy)
  }

  /** G toggles groovy mode: weapon damage x2 (Ash-approved). */
  private toggleGroovy(): void {
    this.groovy = !this.groovy
    this.groovyText.setVisible(this.groovy)
  }

  /** Pause overlay: dim + PAUSED text, frozen at the view center. */
  private buildPauseOverlay(): void {
    const mid = this.cameras.main.midPoint
    const dim = this.add.rectangle(mid.x, mid.y, 8192, 8192, 0x000000, 0.55)
    const title = this.add
      .text(mid.x, mid.y - 50, 'PAUSED', {
        fontFamily: 'monospace',
        fontSize: '48px',
        fontStyle: 'bold',
        color: '#c9b189',
      })
      .setOrigin(0.5)
    const hint = this.add
      .text(mid.x, mid.y + 20, 'ESC resume   ·   R restart', {
        fontFamily: 'monospace',
        fontSize: '20px',
        color: '#9a9a92',
      })
      .setOrigin(0.5)
    this.pauseOverlay = this.add
      .container(0, 0, [dim, title, hint])
      .setDepth(2000)
      .setVisible(false)
  }

  private togglePause(): void {
    this.paused = !this.paused
    this.pauseOverlay.setVisible(this.paused)
  }

  /** Camera: clamped to the map diamond, smooth follow, mouse-wheel zoom. */
  private setupCamera(): void {
    const cam = this.cameras.main
    const halfW = TILE_W / 2
    const halfH = TILE_H / 2
    const left = -((MAP_SIZE.h - 1) * halfW) - halfW
    const width = (MAP_SIZE.w - 1) * TILE_W + TILE_W
    const height = (MAP_SIZE.w + MAP_SIZE.h - 2) * halfH + TILE_H
    cam.setBounds(left, 0, width, height)

    // Start on the player (no opening pan), then follow smoothly.
    const s = tileToScreen(this.player.x, this.player.y)
    cam.centerOn(s.x, s.y + TILE_H / 2)
    cam.startFollow(this.playerSprite, false, 0.12)

    // Mouse wheel: zoom in (up) / out (down), clamped to 0.5-2.0.
    this.input.on(
      'wheel',
      (_p: unknown, _over: unknown, _dx: number, dy: number) => {
        cam.setZoom(Phaser.Math.Clamp(cam.zoom - Math.sign(dy) * 0.1, 0.5, 2))
      },
    )

  }

  private spawnPlayer(): void {
    this.player = createPlayer(20, 24) // sidewalk at the street's south edge
    const s = tileToScreen(this.player.x, this.player.y)
    this.playerSprite = this.add
      .image(s.x, s.y + TILE_H / 2, TEX.player)
      .setOrigin(0.5, 1)
      .setDepth(depthFor(this.player.x, this.player.y))
  }

  update(_time: number, delta: number): void {
    let input: InputState = {
      up: this.keys.W.isDown || this.keys.UP.isDown,
      down: this.keys.S.isDown || this.keys.DOWN.isDown,
      left: this.keys.A.isDown || this.keys.LEFT.isDown,
      right: this.keys.D.isDown || this.keys.RIGHT.isDown,
    }
    // Debug overlay (F3) — works even while paused.
    if (Phaser.Input.Keyboard.JustDown(this.keys.F3)) {
      this.debugVisible = !this.debugVisible
      this.debugText.setVisible(this.debugVisible)
      this.updateDebug()
    }
    // Casual mode (C) — works even while paused.
    if (Phaser.Input.Keyboard.JustDown(this.keys.C)) this.toggleCasual()
    if (this.casual) {
      const cam = this.cameras.main
      this.casualText.setPosition(
        cam.scrollX + this.scale.width - 10,
        cam.scrollY + 10,
      )
    }
    // Groovy mode (G) — works even while paused (M4).
    if (Phaser.Input.Keyboard.JustDown(this.keys.G)) this.toggleGroovy()
    if (this.groovy) {
      const cam = this.cameras.main
      this.groovyText.setPosition(
        cam.scrollX + this.scale.width - 10,
        cam.scrollY + 34,
      )
    }
    if (this.debugVisible) {
      this._dbgTick++
      if (this._dbgTick % 6 === 0) this.updateDebug() // ~10Hz text refresh
    }
    // Death is terminal: only R works.
    if (this.dead) {
      if (Phaser.Input.Keyboard.JustDown(this.keys.R)) this.scene.restart()
      return
    }
    // Milestone 3: inventory overlay (I opens; I or ESC closes). The world
    // freezes while it is open (same early-return as pause).
    if (this.inventoryOpen) {
      if (
        Phaser.Input.Keyboard.JustDown(this.keys.I) ||
        Phaser.Input.Keyboard.JustDown(this.keys.ESC)
      ) {
        this.toggleInventory(false)
      }
      return
    }
    if (Phaser.Input.Keyboard.JustDown(this.keys.I)) this.toggleInventory(true)
    // Pause controls work in both states; the world freezes while paused.
    if (Phaser.Input.Keyboard.JustDown(this.keys.ESC)) this.togglePause()
    if (Phaser.Input.Keyboard.JustDown(this.keys.T)) this.toggleTutorial()
    if (this.paused) {
      if (Phaser.Input.Keyboard.JustDown(this.keys.R)) this.scene.restart()
      return
    }
    // Milestone 4: attack cooldown + swing FX countdown (tick-based).
    this.attackCooldownS = Math.max(0, this.attackCooldownS - delta / 1000)
    if (this.swingFxS > 0) {
      this.swingFxS -= delta / 1000
      if (this.swingFxS <= 0) this.swingFx.clear()
    }
    // Milestone 3: hotbar 1-8 uses a consumable (carry-only items stay put).
    for (let i = 0; i < this.hotbarKeys.length; i++) {
      if (Phaser.Input.Keyboard.JustDown(this.hotbarKeys[i])) {
        this.useHotbar(i)
        break
      }
    }
    // M5 (C42): E priority is claim > build > container. The safehouse prompt
    // takes over from the container prompt when a door/slot is in range.
    const shAction = this.computeSafehouseAction()
    this.updateSafehousePrompt(shAction)
    if (shAction) {
      this.containerPrompt.setVisible(false)
    } else {
      this.updateContainerPrompt()
    }
    if (Phaser.Input.Keyboard.JustDown(this.keys.E)) {
      if (shAction) {
        if (shAction.kind === 'claim') this.doClaim(shAction.door)
        else this.doBuild(shAction.id)
      } else {
        const nearest = this.nearestUnlootedContainer()
        if (nearest) this.openContainer(nearest)
      }
    }
    const sprinting = this.keys.SHIFT.isDown && !this.player.sprintExhausted
    const speed = this.player.speed * (sprinting ? SPRINT_MULT : 1)
    this.player = moveWithCollision(this.player, input, worldMap, delta / 1000, speed)
    const s = tileToScreen(this.player.x, this.player.y)
    this.playerSprite.setPosition(s.x, s.y + TILE_H / 2)
    this.playerSprite.setDepth(depthFor(this.player.x, this.player.y))
    this.updateZombies(delta / 1000, input, sprinting)
    // Milestone 3: survival tick (hunger/stamina/starvation). Starvation can
    // finish the player off the same way zombie damage does. Casual mode
    // freezes the hunger axis entirely.
    const survival = tickSurvival(
      this.player,
      delta / 1000,
      sprinting,
      this.casual,
    )
    this.player = survival.player
    if (this.player.health <= 0 && !this.dead) this.die()
    this.updateHealthBar()
    this.updateSurvivalBars(survival.starving, survival.exhausted)
    if (this.player.hunger < HUNGER_LOW_AT) {
      this.showTutorial(deliver(this.tutorial, 'hunger.low'))
    }
    this.updateRoofs(delta)
  }

  /** Milestone 3: fixed loot containers (C30); opening lands in C31. */
  private createContainers(): void {
    this.containers = createLootContainers().map((c) => {
      const s = tileToScreen(c.x, c.y)
      const sprite = this.add
        .image(s.x + TILE_W / 2, s.y + TILE_H / 2, TEX.crate)
        .setOrigin(0.5, 1)
        .setDepth(depthFor(c.x, c.y))
      return { c, sprite }
    })
    this.containerPrompt = this.add
      .text(0, 0, '[E] Search', {
        fontFamily: 'monospace',
        fontSize: '13px',
        color: '#d8c9a0',
        backgroundColor: '#15171e',
        padding: { x: 6, y: 4 },
      })
      .setOrigin(0.5)
      .setDepth(4500)
      .setVisible(false)
  }

  /** Nearest unlooted container within search range, or null. */
  private nearestUnlootedContainer():
    | { c: LootContainerState; sprite: Phaser.GameObjects.Image }
    | null {
    let nearest: { c: LootContainerState; sprite: Phaser.GameObjects.Image } | null = null
    let best = CONTAINER_INTERACT_RANGE
    for (const entry of this.containers) {
      if (entry.c.looted) continue
      const d = Math.hypot(entry.c.x - this.player.x, entry.c.y - this.player.y)
      if (d <= best) {
        best = d
        nearest = entry
      }
    }
    return nearest
  }

  /** Show [E] Search over the nearest unlooted container in range. */
  private updateContainerPrompt(): void {
    const nearest = this.nearestUnlootedContainer()
    if (!nearest) {
      this.containerPrompt.setVisible(false)
      return
    }
    const s = tileToScreen(nearest.c.x, nearest.c.y)
    // The crate texture rises ~48px from the tile center; float the prompt
    // above the crate, not on top of it.
    this.containerPrompt.setPosition(s.x + TILE_W / 2, s.y - 36)
    this.containerPrompt.setVisible(true)
  }

  /** C44: loot fills the main 16 slots, plus the 8 storage slots once the
   *  safehouse storage improvement is built. */
  private inventoryUnlocked(): number {
    return this.safehouse.built.has('storage')
      ? INVENTORY_SIZE + STORAGE_SIZE
      : INVENTORY_SIZE
  }

  /** Open a container: deterministic loot, overflow lost, dimmed crate. */
  private openContainer(
    entry: { c: LootContainerState; sprite: Phaser.GameObjects.Image },
  ): void {
    openContainerLoot(entry.c, this.inventory, this.inventoryUnlocked())
    entry.sprite.setTint(0x555555) // spent crate: dimmed, never re-rolls
    this.showTutorial(deliver(this.tutorial, 'first.loot'))
    this.refreshInventoryOverlay()
  }

  /**
   * M5 (C42): safehouse setup — state, prompt, and the temporary ?home hook.
   * Runs at the end of create() (inventory and camera are already live).
   */
  private setupSafehouse(): void {
    this.safehouse = createSafehouse()
    this.safehouseSprites = new Map()
    this.safehousePrompt = this.add
      .text(0, 0, '', {
        fontFamily: 'monospace',
        fontSize: '13px',
        color: '#d8c9a0',
        backgroundColor: '#15171e',
        padding: { x: 6, y: 4 },
      })
      .setOrigin(0.5)
      .setDepth(4500)
      .setVisible(false)
    // TEMP (C42 — remove in C47): ?home claims house 1 with a full buildout
    // so a headless run can screenshot the built slots.
    if (new URLSearchParams(window.location.search).has('home')) {
      this.applyHomeDebug()
    }
  }

  /** TEMP (C42 — remove in C47): ?home buildout + camera framing. */
  private applyHomeDebug(): void {
    const door = SAFEHOUSE_SLOTS[0].door
    claim(this.safehouse, door)
    add(this.inventory, 'planks', 10)
    add(this.inventory, 'nails', 10)
    add(this.inventory, 'duct_tape', 10)
    for (const id of IMPROVEMENT_ORDER) {
      build(this.safehouse, this.inventory, id)
    }
    this.renderClaimedSlots()
    // Stand just inside the claimed building so the follow-camera frames it.
    this.player = createPlayer(door[0], door[1] - 1)
    const s = tileToScreen(this.player.x, this.player.y)
    this.playerSprite.setPosition(s.x, s.y + TILE_H / 2)
    this.playerSprite.setDepth(depthFor(this.player.x, this.player.y))
    this.cameras.main.centerOn(s.x, s.y + TILE_H / 2)
    this.refreshInventoryOverlay()
  }

  /**
   * M5 (C42): what E would do right now at a safehouse door/slot, if anything.
   * Priority: claim an unclaimed building > build an unbuilt improvement.
   * (Sleeping-area *rest* lands in C45; C42 builds the bed like any slot.)
   */
  private computeSafehouseAction(): SafehouseAction | null {
    if (!this.safehouse.claimedDoor) {
      let best = SAFEHOUSE_INTERACT_RANGE
      let door: readonly [number, number] | null = null
      for (const slot of SAFEHOUSE_SLOTS) {
        const d = Math.hypot(
          slot.door[0] - this.player.x,
          slot.door[1] - this.player.y,
        )
        if (d <= best) {
          best = d
          door = slot.door
        }
      }
      return door ? { kind: 'claim', door } : null
    }
    const slots = safehouseSlots(this.safehouse)
    if (!slots) return null
    let best = SAFEHOUSE_INTERACT_RANGE
    let id: ImprovementId | null = null
    for (const imp of IMPROVEMENT_ORDER) {
      if (this.safehouse.built.has(imp)) continue
      const [tx, ty] = slotTile(slots, imp)
      const d = Math.hypot(tx - this.player.x, ty - this.player.y)
      if (d <= best) {
        best = d
        id = imp
      }
    }
    return id ? { kind: 'build', id } : null
  }

  /** Show [E] Claim / [E] Build above the active safehouse interaction. */
  private updateSafehousePrompt(action: SafehouseAction | null): void {
    if (!action) {
      this.safehousePrompt.setVisible(false)
      return
    }
    let tx: number
    let ty: number
    let text: string
    if (action.kind === 'claim') {
      tx = action.door[0]
      ty = action.door[1]
      text = '[E] Claim'
    } else {
      const slots = safehouseSlots(this.safehouse)
      if (!slots) {
        this.safehousePrompt.setVisible(false)
        return
      }
      const tile = slotTile(slots, action.id)
      tx = tile[0]
      ty = tile[1]
      text = `[E] Build: ${IMPROVEMENTS[action.id].name} — ${formatCost(action.id)}`
    }
    const s = tileToScreen(tx, ty)
    this.safehousePrompt.setText(text)
    this.safehousePrompt.setPosition(s.x + TILE_W / 2, s.y - 36)
    this.safehousePrompt.setVisible(true)
  }

  /** Claim the building at this door: S.A.F.E. + reveal its (dim) slots. */
  private doClaim(door: readonly [number, number]): void {
    if (!claim(this.safehouse, door)) return
    this.showTutorial(deliver(this.tutorial, 'first.claim'))
    this.renderClaimedSlots()
  }

  /** Build the improvement at its slot: pay, light the sprite, S.A.F.E. */
  private doBuild(id: ImprovementId): void {
    if (!build(this.safehouse, this.inventory, id)) return
    this.safehouseSprites.get(id)?.clearTint()
    if (id === 'workbench') {
      this.showTutorial(deliver(this.tutorial, 'safehouse.workbench'))
    }
    if (id === 'barricade') {
      this.showTutorial(deliver(this.tutorial, 'safehouse.barricade'))
    }
    this.refreshInventoryOverlay()
  }

  /** Render the claimed building's four slots: dim until built, lit after. */
  private renderClaimedSlots(): void {
    const slots = safehouseSlots(this.safehouse)
    if (!slots) return
    for (const spr of this.safehouseSprites.values()) spr.destroy()
    this.safehouseSprites.clear()
    const texFor: Record<ImprovementId, string> = {
      workbench: TEX.workbench,
      storage: TEX.storage,
      sleeping: TEX.bed,
      barricade: TEX.barricade,
    }
    for (const imp of IMPROVEMENT_ORDER) {
      const [tx, ty] = slotTile(slots, imp)
      const s = tileToScreen(tx, ty)
      const spr = this.add
        .image(s.x + TILE_W / 2, s.y + TILE_H / 2, texFor[imp])
        .setOrigin(0.5, 1)
        .setDepth(depthFor(tx, ty))
      if (!this.safehouse.built.has(imp)) spr.setTint(0x555555)
      this.safehouseSprites.set(imp, spr)
    }
  }

  /** Milestone 2: zombies wander (C18), investigate noise (C19). */
  private updateZombies(dt: number, input: InputState, sprinting: boolean): void {
    const moving = input.up || input.down || input.left || input.right
    // M4: a recent swing adds a one-shot noise pulse (zombies investigate).
    let noise = this.casual ? NOISE_STILL : noiseRadius(moving, sprinting)
    if (this.swingNoiseS > 0) {
      this.swingNoiseS = Math.max(0, this.swingNoiseS - dt)
      if (!this.casual) noise = Math.max(noise, NOISE_SWING)
    }
    const ctx: ZombieContext = {
      playerX: this.player.x,
      playerY: this.player.y,
      noiseRadius: noise,
      casual: this.casual,
    }
    let damage = 0
    for (const e of this.zombies) {
      const { z, sprite, tint } = e
      damage += updateZombie(z, this.zombiePassable, dt, ctx)
      const s = tileToScreen(z.x, z.y)
      sprite.setPosition(s.x, s.y + TILE_H / 2)
      sprite.setDepth(depthFor(z.x, z.y))
      // M4: hit-flash countdown (tick-based, headless-safe)
      if (e.flashS !== undefined) {
        e.flashS -= dt
        if (e.flashS <= 0) {
          e.flashS = undefined
          sprite.setTint(tint)
        }
      }
    }
    if (damage > 0) {
      this.player.health = Math.max(0, this.player.health - damage)
      if (this.player.health <= 0) this.die()
    }
    this.updateHealthBar()
    // S.A.F.E. advisory on first contact: deliver() is one-shot per session.
    const threatened = this.zombies.some(
      ({ z }) => z.state === 'CHASE' || z.state === 'ATTACK',
    )
    if (threatened) this.showTutorial(deliver(this.tutorial, 'zombie.chased'))
  }

  /** M4: left-click → tile → swing at the targeted zombie. */
  private onAttackClick(): void {
    if (this.dead || this.paused || this.inventoryOpen || this.casual) return
    if (this.attackCooldownS > 0) return
    const cam = this.cameras.main
    const p = this.input.activePointer
    // camera-space pointer → world px → logical tile (screenToTile is the
    // exact inverse of tileToScreen)
    const t = screenToTile(
      cam.scrollX + p.x / cam.zoom,
      cam.scrollY + p.y / cam.zoom,
    )
    this.doAttack(t.x, t.y)
  }

  /** M4: swing at the zombie nearest the click (whiff = no swing, no noise). */
  private doAttack(clickX: number, clickY: number): void {
    const zombies = this.zombies.map((e) => e.z)
    const target = pickAttackTarget(this.player, zombies, clickX, clickY)
    if (!target) return
    this.attackCooldownS = ATTACK_COOLDOWN_S
    this.swingNoiseS = 0.25 // one-shot noise pulse (updateZombies applies it)
    const swing = swingDamage(this.inventory, this.groovy)
    const r = applyHit(
      target,
      swing.damage,
      this.player.x,
      this.player.y,
      passableTile,
    )
    // M4 C37: durability cost; on break → S.A.F.E. one-shot + automatic
    // fallback (the next swingDamage re-resolves the held weapon).
    const cost =
      swing.slot !== null ? applySwingCost(this.inventory, swing.slot) : null
    if (cost?.broken) {
      this.showTutorial(deliver(this.tutorial, 'weapon.broke'))
    }
    this.playSwingFx(clickX, clickY)
    const entry = this.zombies.find((e) => e.z === target)
    if (entry) entry.flashS = 0.12 // hit flash (restored in updateZombies)
    if (r.dead) {
      this.kills += 1
      // M4 C38: S.A.F.E. first-kill advisory (one-shot per session).
      this.showTutorial(deliver(this.tutorial, 'first.kill'))
      this.fadeOutZombie(target)
    }
  }

  /** M4: short arc of line segments from the player toward the click. */
  private playSwingFx(clickX: number, clickY: number): void {
    const g = this.swingFx
    g.clear()
    const from = tileToScreen(this.player.x, this.player.y)
    const to = tileToScreen(clickX, clickY)
    const fx = from.x
    const fy = from.y + TILE_H / 2
    const ang = Math.atan2(to.y + TILE_H / 2 - fy, to.x - fx)
    g.lineStyle(3, 0xd8c9a0, 0.9)
    for (let i = 0; i < 4; i++) {
      const a = ang - 0.45 + (i / 3) * 0.9 // ~51-degree fan
      g.lineBetween(
        fx + Math.cos(a) * 14,
        fy + Math.sin(a) * 14,
        fx + Math.cos(a) * 34,
        fy + Math.sin(a) * 34,
      )
    }
    this.swingFxS = 0.1
  }

  /** M4: dead zombie leaves the authoritative state immediately; the
   *  sprite is scene-only FX that fades out and is destroyed. */
  private fadeOutZombie(z: ZombieState): void {
    const idx = this.zombies.findIndex((e) => e.z === z)
    if (idx === -1) return
    const sprite = this.zombies[idx].sprite
    this.zombies.splice(idx, 1)
    this.tweens.add({
      targets: sprite,
      alpha: 0,
      duration: 500,
      onComplete: () => sprite.destroy(),
    })
  }

  /** M4: nearest zombie to a tile point. */
  private nearestZombieTo(
    x: number,
    y: number,
  ): {
      z: ZombieState
      sprite: Phaser.GameObjects.Image
      tint: number
      flashS?: number
    } | null {
    let best: {
      z: ZombieState
      sprite: Phaser.GameObjects.Image
      tint: number
      flashS?: number
    } | null = null
    let dist = Infinity
    for (const e of this.zombies) {
      const d = Math.hypot(e.z.x - x, e.z.y - y)
      if (d < dist) {
        best = e
        dist = d
      }
    }
    return best
  }

  /** Small health bar pinned to the view top-left. */
  private buildHealthBar(): void {
    this.healthFill = this.add.rectangle(0, 0, 130, 10, 0xc0392b)
    this.healthFill.setOrigin(0, 0.5)
    this.healthText = this.add
      .text(138, 0, '', {
        fontFamily: 'monospace',
        fontSize: '13px',
        color: '#d8c9a0',
      })
      .setOrigin(0, 0.5)
    const bg = this.add.rectangle(0, 0, 134, 18, 0x15171e, 0.9)
      .setOrigin(0, 0)
      .setX(-4)
      .setY(-9)
    const pad = this.add.rectangle(0, 0, 132, 12, 0x3a1f1a)
      .setOrigin(0, 0)
      .setX(-2)
      .setY(-6)
    this.healthBar = this.add
      .container(0, 0, [bg, pad, this.healthFill, this.healthText])
      .setDepth(4000)
  }

  private updateHealthBar(): void {
    const cam = this.cameras.main
    this.healthBar.setPosition(cam.scrollX + 14, cam.scrollY + 14)
    this.healthFill.setScale(Math.max(0.01, this.player.health / 100), 1)
    this.healthText.setText(`${Math.ceil(this.player.health)} / 100`)
  }

  /** Milestone 3: hunger + stamina bars stacked under the health bar. */
  private buildSurvivalBars(): void {
    const hunger = this.makeStatBar(0xd08a3e, 0x3a2f1a)
    this.hungerBar = hunger.bar
    this.hungerFill = hunger.fill
    this.hungerText = hunger.text
    const stamina = this.makeStatBar(0x5c9a50, 0x22331f)
    this.staminaBar = stamina.bar
    this.staminaFill = stamina.fill
    this.staminaText = stamina.text
  }

  /** One stat bar (bg + pad + fill + value text), pinned to the view. */
  private makeStatBar(
    fillColor: number,
    padColor: number,
  ): { bar: Phaser.GameObjects.Container; fill: Phaser.GameObjects.Rectangle; text: Phaser.GameObjects.Text } {
    const fill = this.add.rectangle(0, 0, 130, 10, fillColor).setOrigin(0, 0.5)
    const text = this.add
      .text(138, 0, '', {
        fontFamily: 'monospace',
        fontSize: '13px',
        color: '#d8c9a0',
      })
      .setOrigin(0, 0.5)
    const bg = this.add.rectangle(0, 0, 134, 18, 0x15171e, 0.9)
      .setOrigin(0, 0)
      .setX(-4)
      .setY(-9)
    const pad = this.add.rectangle(0, 0, 132, 12, padColor)
      .setOrigin(0, 0)
      .setX(-2)
      .setY(-6)
    const bar = this.add.container(0, 0, [bg, pad, fill, text]).setDepth(4000)
    return { bar, fill, text }
  }

  private updateSurvivalBars(starving: boolean, exhausted: boolean): void {
    const cam = this.cameras.main
    this.hungerBar.setPosition(cam.scrollX + 14, cam.scrollY + 42)
    this.staminaBar.setPosition(cam.scrollX + 14, cam.scrollY + 70)
    this.hungerFill.setScale(Math.max(0.01, this.player.hunger / 100), 1)
    this.hungerFill.setFillStyle(starving ? 0xc0392b : 0xd08a3e)
    this.hungerText.setText(
      starving ? 'STARVED' : `${Math.ceil(this.player.hunger)} / 100`,
    )
    this.staminaFill.setScale(Math.max(0.01, this.player.stamina / 100), 1)
    this.staminaFill.setFillStyle(exhausted ? 0xc0392b : 0x5c9a50)
    this.staminaText.setText(
      exhausted ? 'EXHAUSTED' : `${Math.ceil(this.player.stamina)} / 100`,
    )
  }

  /** Milestone 3/44: 4x4 main grid + 2x4 storage row; slots 1-8 are the
   *  hotbar. Children are laid out around the container origin; toggleInventory
   *  positions the container at the view centre when it opens. */
  private buildInventoryOverlay(): void {
    const SLOT = 56
    const GAP = 8
    const ROW = SLOT + GAP
    const gridW = 4 * SLOT + 3 * GAP
    const gridTop = -200 // main row 0 top edge, relative to the origin
    const storageTop = gridTop + 4 * ROW + 24 // 24px gap after the main grid
    const dim = this.add.rectangle(0, 0, 8192, 8192, 0x000000, 0.55)
    const title = this.add
      .text(0, gridTop - 30, 'INVENTORY', {
        fontFamily: 'monospace',
        fontSize: '28px',
        fontStyle: 'bold',
        color: '#c9b189',
      })
      .setOrigin(0.5)
    const hint = this.add
      .text(0, storageTop + 2 * ROW + 16, '1-8 use item   ·   I / ESC close', {
        fontFamily: 'monospace',
        fontSize: '15px',
        color: '#9a9a92',
      })
      .setOrigin(0.5)
    const kids: Phaser.GameObjects.GameObject[] = [dim, title, hint]
    for (let i = 0; i < 24; i++) {
      const isStorage = i >= 16
      const row = isStorage ? Math.floor((i - 16) / 4) : Math.floor(i / 4)
      const topEdge = isStorage ? storageTop : gridTop
      const cx = -gridW / 2 + SLOT / 2 + (i % 4) * ROW
      const cy = topEdge + SLOT / 2 + row * ROW
      kids.push(
        this.add.rectangle(cx, cy, SLOT + 4, SLOT + 4, 0x3a4030).setOrigin(0.5),
      )
      const fill = this.add
        .rectangle(cx, cy, SLOT, SLOT, 0x1c1f26)
        .setOrigin(0.5)
      kids.push(fill)
      if (isStorage) this.storageSlotFills.push(fill)
      if (i < 8) {
        kids.push(
          this.add
            .text(cx - SLOT / 2 + 8, cy - SLOT / 2 + 8, String(i + 1), {
              fontFamily: 'monospace',
              fontSize: '11px',
              color: '#9ad0a0',
            })
            .setOrigin(0),
        )
      }
      const label = this.add
        .text(cx, cy, '', {
          fontFamily: 'monospace',
          fontSize: '11px',
          color: '#d8c9a0',
          align: 'center',
          wordWrap: { width: SLOT - 8 },
        })
        .setOrigin(0.5)
      this.inventorySlotTexts.push(label)
      kids.push(label)
    }
    this.inventoryOverlay = this.add
      .container(0, 0, kids)
      .setDepth(2500)
      .setVisible(false)
  }

  /** Hotbar slot 1-8: consume one consumable, apply restores, S.A.F.E. note. */
  private useHotbar(index: number): void {
    const result = useHotbarSlot(this.inventory, this.player, index)
    if (!result.consumed) return
    this.player = result.player
    this.updateHealthBar()
    this.updateSurvivalBars(
      this.player.hunger <= 0,
      this.player.sprintExhausted,
    )
    if (result.event) this.showTutorial(deliver(this.tutorial, result.event))
  }

  private toggleInventory(open: boolean): void {
    this.inventoryOpen = open
    if (open) {
      // C44: centre the panel on the current view. The world freezes while
      // it is open, so positioning once on open keeps it pinned.
      const m = this.cameras.main.midPoint
      this.inventoryOverlay.setPosition(m.x, m.y)
      this.refreshInventoryOverlay()
    }
    this.inventoryOverlay.setVisible(open)
  }

  private refreshInventoryOverlay(): void {
    const storageBuilt = this.safehouse.built.has('storage')
    for (const r of this.storageSlotFills) {
      // Locked storage reads as faded + near-black; built storage lights up
      // solid so the "lights up when built" beat is actually visible.
      r.setFillStyle(storageBuilt ? 0x1c1f26 : 0x0a0c10)
      r.setAlpha(storageBuilt ? 1 : 0.4)
    }
    this.inventorySlotTexts.forEach((t, i) => {
      const slot = this.inventory[i]
      if (!slot) {
        t.setText('')
        return
      }
      const item = getItem(slot.itemId)
      t.setText(`${item ? item.name : slot.itemId}\n\u00d7 ${slot.qty}`)
    })
  }

  /** Death: the world freezes; R restarts the run. */
  private die(): void {
    if (this.dead) return
    this.dead = true
    const mid = this.cameras.main.midPoint
    const dim = this.add.rectangle(mid.x, mid.y, 8192, 8192, 0x000000, 0.6)
    const title = this.add
      .text(mid.x, mid.y - 40, 'YOU HAVE JOINED THE NEIGHBORHOOD', {
        fontFamily: 'monospace',
        fontSize: '34px',
        fontStyle: 'bold',
        color: '#c9b189',
        align: 'center',
      })
      .setOrigin(0.5)
    const body = this.add
      .text(
        mid.x,
        mid.y + 12,
        'S.A.F.E. Advisory: You are now a resident of Nowhere.\nPlease keep your moaning to a minimum — the others are still adjusting.',
        {
          fontFamily: 'monospace',
          fontSize: '15px',
          color: '#9a9a92',
          align: 'center',
        },
      )
      .setOrigin(0.5)
    // M4 C38: kill count on the death overlay.
    const kills = this.add
      .text(
        mid.x,
        mid.y + 44,
        this.kills > 0
          ? 'You accounted for ' + this.kills + ' of the neighborhood\'s '
            + ZOMBIE_SPAWNS.length + '. They have since moved on.'
          : 'You accounted for none of the neighborhood. They have since noticed.',
        {
          fontFamily: 'monospace',
          fontSize: '14px',
          color: '#c9a0d8',
          align: 'center',
        },
      )
      .setOrigin(0.5)
    const retry = this.add
      .text(mid.x, mid.y + 70, 'R — TRY AGAIN', {
        fontFamily: 'monospace',
        fontSize: '18px',
        fontStyle: 'bold',
        color: '#4c8a46',
      })
      .setOrigin(0.5)
    this.tweens.add({
      targets: retry,
      alpha: 0.3,
      duration: 600,
      yoyo: true,
      repeat: -1,
    })
    this.deathOverlay = this.add.container(0, 0, [dim, title, body, kills, retry]).setDepth(3000)
  }

  /** S.A.F.E. banner: one message at a time, auto-dismisses (no spam). */
  private showTutorial(msg: TutorialMessage | null): void {
    if (!msg) return
    const mid = this.cameras.main.midPoint
    const t = this.add
      .text(mid.x, mid.y - 190, 'S.A.F.E. \u2014 ' + msg.text, {
        fontFamily: 'monospace',
        fontSize: '15px',
        color: '#d8c9a0',
        backgroundColor: '#15171e',
        padding: { x: 14, y: 10 },
        align: 'center',
        wordWrap: { width: 520 },
      })
      .setOrigin(0.5)
      .setDepth(3000)
      .setAlpha(0)
    this.tweens.add({ targets: t, alpha: 1, duration: 250 })
    this.time.delayedCall(6000, () => {
      this.tweens.add({
        targets: t,
        alpha: 0,
        duration: 500,
        onComplete: () => t.destroy(),
      })
    })
  }

  /** T toggles the S.A.F.E. system at runtime. */
  private toggleTutorial(): void {
    setEnabled(this.tutorial, !this.tutorial.enabled)
  }

  /** Refresh the debug overlay: position pinned to the view, values live. */
  private updateDebug(): void {
    const cam = this.cameras.main
    const s = tileToScreen(this.player.x, this.player.y)
    this.debugText
      .setPosition(cam.scrollX + 10, cam.scrollY + 42) // below the health bar
      .setText(
        formatDebugStats({
          fps: this.game.loop.actualFps,
          tileX: this.player.x,
          tileY: this.player.y,
          worldX: s.x,
          worldY: s.y + TILE_H / 2,
          entityCount: this.children.list.length,
          renderer:
            this.game.renderer.type === Phaser.WEBGL ? 'webgl' : 'canvas',
          casual: this.casual,
          heldWeapon: this.heldWeaponLabel(),
          hunger: this.player.hunger,
          stamina: this.player.stamina,
          zombies: this.zombies.map(({ z }) => ({
            id: z.id,
            state: z.state,
            x: z.x,
            y: z.y,
            health: z.health,
          })),
          containers: this.containers.map(({ c }) => ({
            id: c.id,
            location: c.location,
            looted: c.looted,
          })),
        }),
      )
  }

  /** M4 C38: debug label for the held weapon (name + durability). */
  private heldWeaponLabel(): string {
    const w = heldWeapon(this.inventory)
    if (!w) return 'bare hands'
    const slot = this.inventory[w.slot]
    const item = getItem(w.itemId)
    const dur = slot?.durability
    return (item?.name ?? w.itemId) + (dur !== undefined ? ' (' + dur + ')' : '')
  }

  /** Hide the roof of the building the player is inside; fade the rest back. */
  private updateRoofs(delta: number): void {
    const inside = buildingAt(this.roofIndex, this.player.x, this.player.y)
    const step = ROOF_FADE_PER_SEC * (delta / 1000)
    for (const b of this.roofIndex.buildings) {
      const target = inside === b.id ? 0 : 1
      const cur = this.roofAlpha.get(b.id) ?? 1
      if (cur === target) continue
      const next = target < cur ? Math.max(target, cur - step) : Math.min(target, cur + step)
      this.roofAlpha.set(b.id, next)
      for (const spr of this.roofByBuilding.get(b.id) ?? []) spr.setAlpha(next)
    }
  }

  /** All 2304 ground diamonds baked into ONE Graphics object (single draw call). */
  private drawGround(): void {
    const g = this.add.graphics()
    g.setDepth(0)

    for (let y = 0; y < MAP_SIZE.h; y++) {
      for (let x = 0; x < MAP_SIZE.w; x++) {
        const [rim, fill] = GROUND_COLORS[worldMap.grid[y][x]] ?? GRASS
        const s = tileToScreen(x, y)
        this.drawDiamond(g, s.x, s.y, rim, fill)
      }
    }
  }

  /**
   * 64x32 diamond with top corner at (sx, sy): dark rim + inner fill.
   * Drawn as two triangles per layer — fillPoints is unreliable in the
   * headless canvas fallback used for automated verification.
   */
  private drawDiamond(
    g: Phaser.GameObjects.Graphics,
    sx: number,
    sy: number,
    rim: number,
    fill: number,
  ): void {
    const hw = TILE_W / 2 // 32
    const hh = TILE_H / 2 // 16
    // rim (full diamond)
    g.fillStyle(rim)
    g.fillTriangle(sx, sy, sx + hw, sy + hh, sx, sy + TILE_H)
    g.fillTriangle(sx, sy, sx, sy + TILE_H, sx - hw, sy + hh)
    // inner fill (slightly inset)
    const iw = hw - 4
    const iy = 3
    g.fillStyle(fill)
    g.fillTriangle(sx, sy + iy, sx + iw, sy + hh, sx, sy + TILE_H - iy)
    g.fillTriangle(sx, sy + iy, sx, sy + TILE_H - iy, sx - iw, sy + hh)
  }

  private drawObjects(): void {
    const W = MAP_SIZE.w
    const H = MAP_SIZE.h
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const t = worldMap.grid[y][x]
        const s = tileToScreen(x, y)
        const cx = s.x + TILE_W / 2
        const cy = s.y + TILE_H / 2
        switch (t) {
          case TileType.WALL_OUT:
          case TileType.WALL_IN:
            this.add.image(cx, cy, TEX.wallPlain).setDepth(depthFor(x, y))
            break
          case TileType.DOOR:
            this.add.image(cx, cy, TEX.wallDoor).setDepth(depthFor(x, y))
            break
          case TileType.WINDOW:
            this.add.image(cx, cy, TEX.wallWindow).setDepth(depthFor(x, y))
            break
          case TileType.FENCE:
            this.add.image(cx, cy, TEX.fence).setOrigin(0.5, 1).setDepth(depthFor(x, y))
            break
          case TileType.TREE:
            this.add.image(cx, cy, TEX.tree).setOrigin(0.5, 1).setDepth(depthFor(x, y))
            break
          case TileType.CAR:
            // one sprite per parked car, anchored on its leftmost tile
            if (worldMap.getTile(x - 1, y) !== TileType.CAR) {
              this.add
                .image(cx + TILE_W / 4, cy + 6, TEX.car)
                .setOrigin(0.5, 0.9)
                .setDepth(depthFor(x + 0.5, y))
            }
            break
        }
      }
    }
  }

  private drawRoofs(): void {
    for (const idx of worldMap.roofTiles()) {
      const x = idx % MAP_SIZE.w
      const y = Math.floor(idx / MAP_SIZE.w)
      const s = tileToScreen(x, y)
      const sprite = this.add
        .image(s.x + TILE_W / 2, s.y - TILE_H / 2, TEX.roof) // float 32px (wall height)
        .setDepth(depthFor(x, y, 5))
      const b = this.roofIndex.tileToBuilding.get(tileKey(x, y))
      if (b !== undefined) {
        const arr = this.roofByBuilding.get(b) ?? []
        arr.push(sprite)
        this.roofByBuilding.set(b, arr)
      }
    }
  }
}
