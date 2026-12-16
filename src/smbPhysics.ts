/**
 * SMB1-inspired player movement physics (land / non-water subset).
 *
 * Derived from:
 * - SMBDIS.ASM (gist 1wErt3r/4048722) routine/table names and control flow
 * - Static analysis of reference/smb_prg_8000.bin (PRG mapped at $8000)
 *
 * Fixed-point representation (byte-oriented 6502 arithmetic):
 * - Horizontal (X): 16-bit pixel position `(xPage, xPos)`. Signed `xSpeed` is in
 *   1/16 px/frame (4.4 fixed point). A single unsigned byte `xFraction` (0..255)
 *   accumulates both acceleration carries into `xSpeed` and sub-pixel movement
 *   carries into `xPos`.
 * - Vertical (Y): 16-bit pixel position `(yHigh, yPos)` plus an 8-bit
 *   `ySubPixel` remainder (1/256 px). Signed `ySpeed` (px/frame, negative = up)
 *   pairs with unsigned `ySubSpeed` (1/256 px/frame), accelerated each frame by
 *   `gravity`.
 * - 6502 carry rule: 8-bit unsigned additions produce a 0/1 carry into the next
 *   byte; high bytes apply sign-extension (-1 for negative deltas) separately.
 */

import {
  addWithCarry,
  s8,
  signExtensionDelta,
  subWithBorrow,
  u8,
} from './byteMath';
import type { Buttons } from './controls';

export { signedByte } from './byteMath';

/** Player_State ($1D): movement sub dispatch. */
export const PlayerMotionState = {
  OnGround: 0,
  Jumping: 1, // SMB1: JumpSwimSub (land jump in this demo)
  Falling: 2,
} as const;

export type PlayerMotionStateValue = (typeof PlayerMotionState)[keyof typeof PlayerMotionState];

/** Direction encoding used by SMB movement logic: 1 = right, 2 = left. */
export const Direction = {
  Right: 1,
  Left: 2,
} as const;

export type DirectionValue = (typeof Direction)[keyof typeof Direction];

export interface PlayerState {
  // --- Position (16-bit pixel coordinates via high/page byte + low byte) ---
  /** Low byte of horizontal position in pixels. SMB1: Player_X_Position ($86) */
  xPos: number;
  /** High (page) byte of horizontal position. SMB1: Player_PageLoc ($6D) */
  xPage: number;
  /** Low byte of vertical position in pixels. SMB1: Player_Y_Position ($CE) */
  yPos: number;
  /** High byte of vertical position. SMB1: Player_Y_HighPos ($B5) */
  yHigh: number;

  // --- Horizontal velocity (4.4 fixed-point px/frame) ---
  /** Signed horizontal speed in 1/16 px/frame (stored as u8). SMB1: Player_X_Speed ($57) */
  xSpeed: number;
  /** Shared 8-bit fractional accumulator (acceleration -> xSpeed, sub-pixel -> xPos). SMB1: Player_X_MoveForce ($0705) */
  xFraction: number;
  /** Unsigned magnitude of xSpeed in 1/16 px/frame. SMB1: Player_XSpeedAbsolute ($0700) */
  xSpeedAbs: number;

  // --- Vertical velocity (8.8 fixed-point px/frame) ---
  /** Signed vertical speed in px/frame (stored as u8, negative = up). SMB1: Player_Y_Speed ($9F) */
  ySpeed: number;
  /** Unsigned fractional vertical speed (1/256 px/frame). SMB1: Player_Y_MoveForce ($0433) */
  ySubSpeed: number;
  /** Unsigned sub-pixel vertical position remainder (1/256 px). SMB1: Player_Y_MF_Dummy ($0416) */
  ySubPixel: number;

  // --- Mode & direction ---
  /** Current movement state: 0 ground, 1 jumping, 2 falling. SMB1: Player_State ($1D) */
  playerState: PlayerMotionStateValue;
  /** Visual/input facing direction (1 right, 2 left). SMB1: PlayerFacingDir */
  facingDir: DirectionValue;
  /** Direction of horizontal momentum (1 right, 2 left). SMB1: Player_MovingDir */
  movingDir: DirectionValue;

  // --- Jump & gravity parameters ---
  /** Low byte of Y position where current jump started. SMB1: JumpOrigin_Y_Position ($0708) */
  jumpOriginYPos: number;
  /** Active gravity added to ySubSpeed each airborne frame. SMB1: VerticalForce ($0709) */
  gravity: number;
  /** Heavier gravity used after releasing A or passing apex. SMB1: VerticalForceDown ($070A) */
  fallGravity: number;

  // --- Horizontal limits & acceleration (selected by updateHorizontalLimits) ---
  /** Low byte of horizontal acceleration/deceleration step (1/256 unit). SMB1: FrictionAdderLow */
  xAccelLow: number;
  /** High byte of horizontal acceleration/deceleration step (0 or 1 when skidding). SMB1: FrictionAdderHigh */
  xAccelHigh: number;
  /** Signed maximum leftward speed (stored as u8). SMB1: MaximumLeftSpeed ($0450) */
  maxLeftSpeed: number;
  /** Signed maximum rightward speed (stored as u8). SMB1: MaximumRightSpeed ($0456) */
  maxRightSpeed: number;
  /** Signed whole-pixel X displacement from last integration (stored as u8). SMB1: Player_X_Scroll */
  lastXDelta: number;

  // --- Run state ---
  /** Frames remaining in B-button run grace window. SMB1: RunningTimer ($0780) */
  runningTimer: number;
  /** Latched high running speed used for post-run deceleration profile. SMB1: RunningSpeed ($0703) */
  runningSpeed: number;

  /** Previous A-button state for rising-edge jump and hold checks. */
  prevA: boolean;
  /** Demo collision flag (SMB1 resolves ground via background tile collision). */
  onGround: boolean;
}

// ---------------------------------------------------------------------------
// SMB1 physics tables & thresholds (SMBDIS.ASM, land-only subset)
// ---------------------------------------------------------------------------

interface JumpTier {
  readonly minXSpeedAbs: number;
  /** Initial upward ySpeed (signed byte stored as u8). SMB1: PlayerYSpdData */
  readonly initialYSpeed: number;
  /** Gravity while holding A while rising. SMB1: JumpMForceData */
  readonly holdGravity: number;
  /** Gravity when falling or after jump cut. SMB1: FallMForceData */
  readonly fallGravity: number;
  /** Initial ySubSpeed on takeoff. SMB1: InitMForceData */
  readonly initialYSubSpeed: number;
}

/**
 * Land jump tiers 0..4 indexed by horizontal speed magnitude.
 * Water/swim tiers 5..6 in SMB1's 7-entry tables are omitted in this land demo.
 */
const LAND_JUMP_TIERS: readonly JumpTier[] = [
  { minXSpeedAbs: 0x00, initialYSpeed: 0xfc, holdGravity: 0x20, fallGravity: 0x70, initialYSubSpeed: 0x00 },
  { minXSpeedAbs: 0x09, initialYSpeed: 0xfc, holdGravity: 0x20, fallGravity: 0x70, initialYSubSpeed: 0x00 },
  { minXSpeedAbs: 0x10, initialYSpeed: 0xfc, holdGravity: 0x1e, fallGravity: 0x60, initialYSubSpeed: 0x00 },
  { minXSpeedAbs: 0x19, initialYSpeed: 0xfb, holdGravity: 0x28, fallGravity: 0x90, initialYSubSpeed: 0x00 },
  { minXSpeedAbs: 0x1c, initialYSpeed: 0xfb, holdGravity: 0x28, fallGravity: 0x90, initialYSubSpeed: 0x00 },
];

interface HorizontalProfile {
  /** Signed max left speed (u8): -40 ($D8) or -24 ($E8). SMB1: MaxLeftXSpdData */
  readonly maxLeftSpeed: number;
  /** Signed max right speed (u8): 40 ($28) or 24 ($18). SMB1: MaxRightXSpdData */
  readonly maxRightSpeed: number;
  /** Base fractional acceleration step. SMB1: FrictionData */
  readonly accelLow: number;
}

const HORIZONTAL_PROFILES = {
  run: { maxLeftSpeed: 0xd8, maxRightSpeed: 0x28, accelLow: 0xe4 },
  walk: { maxLeftSpeed: 0xe8, maxRightSpeed: 0x18, accelLow: 0x98 },
  walkFromRun: { maxLeftSpeed: 0xe8, maxRightSpeed: 0x18, accelLow: 0xd0 },
} as const satisfies Record<string, HorizontalProfile>;

/** Speed magnitude (1/16 px/f) that latches `runningSpeed`. */
const RUN_SPEED_THRESHOLD = 0x1c;
/** Opposing-input skid snap threshold: below this speed, X velocity zeroes immediately. */
const SKID_STOP_THRESHOLD = 0x0b;
/** Airborne speed threshold that preserves run-tier horizontal limits. */
const FAST_AIR_SPEED_THRESHOLD = 0x19;
/** Speed threshold that selects the stronger `walkFromRun` deceleration profile. */
const FAST_COAST_SPEED_THRESHOLD = 0x21;
/** Number of grace frames run momentum remains available after releasing B. */
const RUN_TIMER_FRAMES = 0x0a;
/** Minimum upward rise in pixels before releasing A can cut a jump short. SMB1: DiffToHaltJump ($0706) */
const MIN_RISE_TO_CUT_JUMP_PX = 1;
/** Maximum downward speed in px/frame. */
const MAX_FALL_SPEED = 0x04;
/** Sub-speed threshold at `MAX_FALL_SPEED` where vertical speed clamps (4.5 px/f). */
const MAX_FALL_SUB_SPEED_THRESHOLD = 0x80;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function createPlayer(): PlayerState {
  return {
    xPos: 0x30,
    xPage: 0x00,
    yPos: 0xb0,
    yHigh: 0x00,

    xSpeed: 0,
    xFraction: 0,
    xSpeedAbs: 0,

    ySpeed: 0,
    ySubSpeed: 0,
    ySubPixel: 0,

    playerState: PlayerMotionState.OnGround,
    facingDir: Direction.Right,
    movingDir: Direction.Right,

    jumpOriginYPos: 0,
    gravity: LAND_JUMP_TIERS[0].holdGravity,
    fallGravity: LAND_JUMP_TIERS[0].fallGravity,

    xAccelLow: HORIZONTAL_PROFILES.run.accelLow,
    xAccelHigh: 0,
    maxLeftSpeed: HORIZONTAL_PROFILES.walk.maxLeftSpeed,
    maxRightSpeed: HORIZONTAL_PROFILES.walk.maxRightSpeed,
    lastXDelta: 0,

    runningTimer: 0,
    runningSpeed: 0,

    prevA: false,
    onGround: true,
  };
}

/** 16-bit horizontal position in pixels (demo units). */
export function getPlayerPixelX(p: PlayerState): number {
  return p.xPage * 256 + p.xPos;
}

/** 16-bit vertical position in pixels (demo units). */
export function getPlayerPixelY(p: PlayerState): number {
  return p.yHigh * 256 + p.yPos;
}

export function setPlayerPixelX(p: PlayerState, px: number): void {
  const v = Math.max(0, Math.min(0xffff, Math.round(px)));
  p.xPage = (v >> 8) & 0xff;
  p.xPos = v & 0xff;
}

export function setPlayerPixelY(p: PlayerState, py: number): void {
  const v = Math.max(0, Math.min(0xffff, Math.round(py)));
  p.yHigh = (v >> 8) & 0xff;
  p.yPos = v & 0xff;
}

/** True while physics still considers the player to be moving. */
export function hasActiveMotion(p: PlayerState): boolean {
  return (
    p.xSpeed !== 0 ||
    p.ySpeed !== 0 ||
    !p.onGround ||
    p.playerState !== PlayerMotionState.OnGround
  );
}

/** Shared landing cleanup for ground and platform collisions. */
export function landPlayerAt(p: PlayerState, py: number): void {
  setPlayerPixelY(p, py);
  p.ySpeed = 0;
  p.ySubSpeed = 0;
  p.ySubPixel = 0;
  p.playerState = PlayerMotionState.OnGround;
  p.onGround = true;
}

/**
 * Advance one SMB-physics frame (core movement dispatch).
 *
 * SMB1: `PlayerPhysicsSub` + dispatch by `Player_State` to the active movement
 * subroutine. Demo/environment collision (ground/platforms) is resolved by the caller.
 */
export function stepPlayerPhysics(p: PlayerState, btn: Buttons): void {
  if (p.onGround) {
    p.playerState = PlayerMotionState.OnGround;
  }

  // Must run before updateHorizontalLimits so the jump-takeoff frame uses airborne X limits.
  if (btn.a && !p.prevA) {
    startJump(p);
  }

  updateHorizontalLimits(p, btn);

  // Decrement after updateHorizontalLimits so the final grace frame still selects run speed.
  if (p.runningTimer > 0) {
    p.runningTimer--;
  }

  if (p.playerState === PlayerMotionState.OnGround) {
    stepOnGround(p, btn);
  } else if (p.playerState === PlayerMotionState.Jumping) {
    stepJumping(p, btn);
  } else {
    stepFalling(p, btn);
  }

  p.prevA = btn.a;
}

/**
 * Demo collision/landing against a flat ground line and ledge/fall transitions.
 * SMB1 resolves this via BG/tile collision in-engine.
 */
export function resolveDemoGround(p: PlayerState, groundY: number, playerHeight: number): void {
  const py = getPlayerPixelY(p);

  if (py + playerHeight >= groundY) {
    landPlayerAt(p, groundY - playerHeight);
    return;
  }

  p.onGround = false;

  if (p.playerState === PlayerMotionState.OnGround) {
    // Walked off a ledge
    p.playerState = PlayerMotionState.Falling;
    ensureFallGravity(p);
  } else if (p.playerState === PlayerMotionState.Jumping && s8(p.ySpeed) >= 0) {
    p.playerState = PlayerMotionState.Falling;
  }
}

export function debugInfo(p: PlayerState, btn: Buttons): string {
  return [
    `pos: (${getPlayerPixelX(p).toFixed(1)}, ${getPlayerPixelY(p).toFixed(1)})`,
    `xSpeed(s): ${s8(p.xSpeed)}  xFrac: ${p.xFraction}  xAbs: ${p.xSpeedAbs}`,
    `ySpeed(s): ${s8(p.ySpeed)}  ySubSpeed: ${p.ySubSpeed}  ySubPixel: ${p.ySubPixel}`,
    `gravity: ${p.gravity}  fallGravity: ${p.fallGravity}  cutRisePx: ${MIN_RISE_TO_CUT_JUMP_PX}`,
    `state: ${p.playerState} (0=gnd,1=jump,2=fall)  onGround: ${p.onGround}`,
    `facing: ${p.facingDir}  moving: ${p.movingDir}`,
    `runTimer: ${p.runningTimer}  runningSpeed: ${p.runningSpeed}`,
    `maxL(s): ${s8(p.maxLeftSpeed)}  maxR(s): ${s8(p.maxRightSpeed)}`,
    `xAccel: lo=${p.xAccelLow} hi=${p.xAccelHigh}  dx: ${s8(p.lastXDelta)}`,
    `input: L:${btn.left} R:${btn.right} U:${btn.up} D:${btn.down} A(jump):${btn.a} B(run):${btn.b}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Per-state movement subroutines
// ---------------------------------------------------------------------------

/** SMB1: `OnGroundStateSub` */
function stepOnGround(p: PlayerState, btn: Buttons): void {
  updateRunAndSkidState(p, btn);
  updateDirections(p, btn);
  applyHorizontalAcceleration(p, btn);
  integrateHorizontalPosition(p);
}

/** SMB1: `JumpSwimSub` (land jump subset) */
function stepJumping(p: PlayerState, btn: Buttons): void {
  updateJumpGravity(p, btn);
  stepAirborneMotion(p, btn);
}

/** SMB1: `FallingSub` */
function stepFalling(p: PlayerState, btn: Buttons): void {
  ensureFallGravity(p);
  p.gravity = p.fallGravity;
  stepAirborneMotion(p, btn);
}

/** Shared airborne tail: apply air steering only while L/R is held, then integrate X and Y. */
function stepAirborneMotion(p: PlayerState, btn: Buttons): void {
  const heldDir = updateDirections(p, btn);
  if (heldDir !== null) {
    applyHorizontalAcceleration(p, btn);
  }
  integrateHorizontalPosition(p);
  integrateVerticalMotion(p);
}

// ---------------------------------------------------------------------------
// Horizontal physics
// ---------------------------------------------------------------------------

/**
 * Movement side-effects of SMB1 `GetPlayerAnimSpeed`:
 * latches `runningSpeed` at high speed, clears it when pressing non-opposing
 * buttons at lower speed, and snaps speed to zero when skidding at low speed.
 */
function updateRunAndSkidState(p: PlayerState, btn: Buttons): void {
  if (p.xSpeedAbs >= RUN_SPEED_THRESHOLD) {
    p.runningSpeed = p.xSpeedAbs;
    return;
  }

  const anyDirectionalOrB = btn.b || btn.up || btn.down || btn.left || btn.right;
  if (!anyDirectionalOrB) return;

  const heldDir = readHorizontalInput(btn);
  if (heldDir !== null && heldDir !== p.movingDir) {
    // Low-speed skid stops cleanly instead of creeping backward before reversing.
    if (p.xSpeedAbs < SKID_STOP_THRESHOLD) {
      p.movingDir = p.facingDir;
      p.xSpeed = 0;
      p.xFraction = 0;
      p.xSpeedAbs = 0;
    }
    // Intentionally keep runningSpeed on opposing-input skids (even >= SKID_STOP_THRESHOLD).
  } else {
    p.runningSpeed = 0;
  }
}

/** SMB1: `X_Physics` */
function updateHorizontalLimits(p: PlayerState, btn: Buttons): void {
  const profile = selectHorizontalProfile(p, btn);

  p.maxLeftSpeed = u8(profile.maxLeftSpeed);
  p.maxRightSpeed = u8(profile.maxRightSpeed);
  p.xAccelLow = profile.accelLow;
  p.xAccelHigh = 0x00;

  // Double the 16-bit acceleration step when skidding/turning against current momentum.
  if (p.facingDir !== p.movingDir) {
    const doubled = p.xAccelLow << 1;
    p.xAccelLow = u8(doubled);
    p.xAccelHigh = (doubled >>> 8) & 1;
  }
}

function selectWalkOrPostRunProfile(p: PlayerState): HorizontalProfile {
  return p.runningSpeed !== 0 || p.xSpeedAbs >= FAST_COAST_SPEED_THRESHOLD
    ? HORIZONTAL_PROFILES.walkFromRun
    : HORIZONTAL_PROFILES.walk;
}

function selectHorizontalProfile(p: PlayerState, btn: Buttons): HorizontalProfile {
  if (p.playerState !== PlayerMotionState.OnGround) {
    if (p.xSpeedAbs >= FAST_AIR_SPEED_THRESHOLD) {
      return HORIZONTAL_PROFILES.run;
    }
    return selectWalkOrPostRunProfile(p);
  }

  const heldDir = readHorizontalInput(btn);
  const holdingMovingDir = heldDir !== null && heldDir === p.movingDir;
  if (holdingMovingDir) {
    if (btn.b) {
      p.runningTimer = RUN_TIMER_FRAMES;
      return HORIZONTAL_PROFILES.run;
    }
    if (p.runningTimer !== 0) {
      return HORIZONTAL_PROFILES.run;
    }
  }

  return selectWalkOrPostRunProfile(p);
}

/**
 * Accelerate toward held direction, or decelerate toward 0 when neutral.
 * SMB1: `ImposeFriction`
 */
function applyHorizontalAcceleration(p: PlayerState, btn: Buttons): void {
  const heldDir = readHorizontalInput(btn);

  if (heldDir === null) {
    if (p.xSpeed === 0) {
      p.xSpeedAbs = 0;
      return;
    }
    if (s8(p.xSpeed) > 0) accelerateLeft(p);
    else accelerateRight(p);
    return;
  }

  if (heldDir === Direction.Left) accelerateLeft(p);
  else accelerateRight(p);
}

/** Increase X velocity toward +X (rightward accel or leftward decel). SMB1: `LeftFrict` */
function accelerateRight(p: PlayerState): void {
  const { value, carry } = addWithCarry(p.xFraction, p.xAccelLow);
  p.xFraction = value;

  const nextSpeed = s8(p.xSpeed) + s8(p.xAccelHigh) + carry;
  p.xSpeed = u8(nextSpeed);

  if (s8(p.xSpeed) >= s8(p.maxRightSpeed)) {
    p.xSpeed = u8(p.maxRightSpeed);
  }
  syncXSpeedAbs(p);
}

/** Decrease X velocity toward -X (leftward accel or rightward decel). SMB1: `RghtFrict` */
function accelerateLeft(p: PlayerState): void {
  const { value, borrow } = subWithBorrow(p.xFraction, p.xAccelLow);
  p.xFraction = value;

  const nextSpeed = s8(p.xSpeed) - s8(p.xAccelHigh) - borrow;
  p.xSpeed = u8(nextSpeed);

  if (s8(p.xSpeed) < s8(p.maxLeftSpeed)) {
    p.xSpeed = u8(p.maxLeftSpeed);
  }
  syncXSpeedAbs(p);
}

/**
 * Split 4.4 `xSpeed` into whole pixels and 1/16-px remainder, accumulate into
 * `xFraction`, and advance 16-bit `(xPage, xPos)`. SMB1: `MovePlayerHorizontally`
 */
function integrateHorizontalPosition(p: PlayerState): void {
  const speed = u8(p.xSpeed);
  const wholePixels = s8(speed) >> 4;
  const subPixelDelta = u8(speed << 4);

  const { value: nextFraction, carry: carryFromFraction } = addWithCarry(p.xFraction, subPixelDelta);
  p.xFraction = nextFraction;

  const { low, high } = addSignedDeltaTo16Bit(p.xPos, p.xPage, wholePixels, carryFromFraction);
  p.xPos = low;
  p.xPage = high;

  p.lastXDelta = u8(carryFromFraction + wholePixels);
}

// ---------------------------------------------------------------------------
// Vertical physics
// ---------------------------------------------------------------------------

function selectJumpTier(xSpeedAbs: number): JumpTier {
  let selected = LAND_JUMP_TIERS[0];
  for (const tier of LAND_JUMP_TIERS) {
    if (xSpeedAbs >= tier.minXSpeedAbs) {
      selected = tier;
    }
  }
  return selected;
}

/** Initialize jump velocity and gravity tier from ground. SMB1: `ProcJumping` */
function startJump(p: PlayerState): void {
  if (p.playerState !== PlayerMotionState.OnGround) return;

  const tier = selectJumpTier(p.xSpeedAbs);
  p.playerState = PlayerMotionState.Jumping;
  p.jumpOriginYPos = p.yPos;
  p.gravity = tier.holdGravity;
  p.fallGravity = tier.fallGravity;
  p.ySpeed = u8(tier.initialYSpeed);
  p.ySubSpeed = tier.initialYSubSpeed;
  p.ySubPixel = 0;
}

/** Select light hold gravity vs heavy fall gravity for variable jump height. */
function updateJumpGravity(p: PlayerState, btn: Buttons): void {
  if (s8(p.ySpeed) >= 0) {
    p.gravity = p.fallGravity;
    return;
  }

  // Keep light jump gravity while A remains held across frames, or before rising
  // MIN_RISE_TO_CUT_JUMP_PX from the jump origin (also protects takeoff frame when prevA is false).
  const holdingJump = btn.a && p.prevA;
  if (!holdingJump) {
    const riseFromOrigin = u8(p.jumpOriginYPos - p.yPos);
    if (riseFromOrigin >= MIN_RISE_TO_CUT_JUMP_PX) {
      p.gravity = p.fallGravity;
    }
  }
}

/** Ensure fall gravity is initialized (e.g., walking off a ledge without jumping). */
function ensureFallGravity(p: PlayerState): void {
  if (p.fallGravity === 0) p.fallGravity = LAND_JUMP_TIERS[0].fallGravity;
  if (p.gravity === 0) p.gravity = p.fallGravity;
}

/**
 * Velocity-first vertical integration with 8.8 fixed-point speed and terminal clamp.
 * SMB1: `MovePlayerVertically` / `ImposeGravity`
 */
function integrateVerticalMotion(p: PlayerState): void {
  // 1) Advance sub-pixel Y accumulator by current fractional Y speed.
  const { value: nextSubPixel, carry: subPixelCarry } = addWithCarry(p.ySubPixel, p.ySubSpeed);
  p.ySubPixel = nextSubPixel;

  // 2) Advance 16-bit Y position by signed ySpeed plus sub-pixel carry.
  const ySpeedSigned = s8(p.ySpeed);
  const { low, high } = addSignedDeltaTo16Bit(p.yPos, p.yHigh, ySpeedSigned, subPixelCarry);
  p.yPos = low;
  p.yHigh = high;

  // 3) Accelerate vertical speed by gravity.
  const { value: nextSubSpeed, carry: gravityCarry } = addWithCarry(p.ySubSpeed, p.gravity);
  p.ySubSpeed = nextSubSpeed;
  p.ySpeed = u8(ySpeedSigned + gravityCarry);

  // 4) Clamp terminal downward velocity at 4.5 px/frame.
  if (s8(p.ySpeed) >= MAX_FALL_SPEED && p.ySubSpeed >= MAX_FALL_SUB_SPEED_THRESHOLD) {
    p.ySpeed = u8(MAX_FALL_SPEED);
    p.ySubSpeed = 0x00;
  }
}

// ---------------------------------------------------------------------------
// Low-level direction & 6502 byte-math helpers
// ---------------------------------------------------------------------------

/** Return the held horizontal direction, or null when neither or both are pressed. */
function readHorizontalInput(btn: Buttons): DirectionValue | null {
  if (btn.right === btn.left) return null;
  return btn.right ? Direction.Right : Direction.Left;
}

/** Update facingDir from input and movingDir from signed X speed (or held input when stopped). */
function updateDirections(p: PlayerState, btn: Buttons): DirectionValue | null {
  const heldDir = readHorizontalInput(btn);
  if (heldDir !== null) {
    p.facingDir = heldDir;
  }

  const xs = s8(p.xSpeed);
  if (xs > 0) p.movingDir = Direction.Right;
  else if (xs < 0) p.movingDir = Direction.Left;
  else if (heldDir !== null) p.movingDir = heldDir;

  return heldDir;
}

function syncXSpeedAbs(p: PlayerState): void {
  const v = s8(p.xSpeed);
  p.xSpeedAbs = v >= 0 ? u8(v) : u8(-v);
}

/** Add a signed byte delta + carry into an unsigned 16-bit (high, low) position pair. */
function addSignedDeltaTo16Bit(
  low: number,
  high: number,
  signedDelta: number,
  carryIn = 0,
): { low: number; high: number } {
  const { value: nextLow, carry } = addWithCarry(low, u8(signedDelta), carryIn);
  const nextHigh = u8(high + signExtensionDelta(signedDelta) + carry);
  return { low: nextLow, high: nextHigh };
}
