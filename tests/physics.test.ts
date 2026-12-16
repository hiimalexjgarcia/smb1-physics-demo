import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GROUND_Y, PLAYER_HEIGHT } from '../src/config';
import { IDLE_BUTTONS, type Buttons } from '../src/controls';
import {
  Direction,
  PlayerMotionState,
  createPlayer,
  getPlayerPixelX,
  getPlayerPixelY,
  hasActiveMotion,
  landPlayerAt,
  resolveDemoGround,
  setPlayerPixelX,
  setPlayerPixelY,
  signedByte,
  stepPlayerPhysics,
  type PlayerState,
} from '../src/smbPhysics';

const START_X = 0x1000;
const GROUND_TOP_Y = GROUND_Y - PLAYER_HEIGHT;

function createGroundedPlayer(): PlayerState {
  const player = createPlayer();
  setPlayerPixelX(player, START_X);
  landPlayerAt(player, GROUND_TOP_Y);
  return player;
}

function stepFrames(player: PlayerState, frames: number, input: Partial<Buttons> = {}): void {
  const buttons: Buttons = { ...IDLE_BUTTONS, ...input };
  for (let frame = 0; frame < frames; frame++) {
    stepPlayerPhysics(player, buttons);
  }
}

function simulateJump(
  prepSteps: ReadonlyArray<readonly [number, Partial<Buttons>]>,
  holdFrames: number,
): { height: number; airFrames: number; finalX: number } {
  const player = createGroundedPlayer();
  for (const [frames, input] of prepSteps) {
    stepFrames(player, frames, input);
  }

  const startY = getPlayerPixelY(player);
  let minY = startY;
  let airFrames = 0;

  for (let frame = 0; frame < 120; frame++) {
    stepPlayerPhysics(player, { ...IDLE_BUTTONS, a: frame < holdFrames });
    resolveDemoGround(player, GROUND_Y, PLAYER_HEIGHT);
    minY = Math.min(minY, getPlayerPixelY(player));
    if (!player.onGround) airFrames++;
  }

  return { height: startY - minY, airFrames, finalX: getPlayerPixelX(player) };
}

test('a short A hold produces a smaller jump than a sustained hold', () => {
  const shortHop = simulateJump([], 5);
  const fullJump = simulateJump([], 40);

  assert.ok(shortHop.height > 0, 'short hop should leave the ground');
  assert.ok(fullJump.height > shortHop.height, 'sustained hold should jump higher');
});

test('horizontal acceleration is near-symmetric left and right', () => {
  const rightPlayer = createGroundedPlayer();
  stepFrames(rightPlayer, 60, { right: true });

  const leftPlayer = createGroundedPlayer();
  stepFrames(leftPlayer, 60, { left: true });

  const rightTravel = getPlayerPixelX(rightPlayer) - START_X;
  const leftTravel = getPlayerPixelX(leftPlayer) - START_X;

  assert.ok(rightTravel > 0);
  assert.ok(leftTravel < 0);
  // NES borrow timing lets left acceleration lead by roughly one frame.
  assert.ok(Math.abs(Math.abs(leftTravel) - rightTravel) <= 2);

  assert.equal(getPlayerPixelX(rightPlayer), 4156);
  assert.equal(signedByte(rightPlayer.xSpeed), 24);
  assert.equal(rightPlayer.xFraction, 48);
  assert.equal(rightPlayer.xSpeedAbs, 24);
  assert.equal(signedByte(rightPlayer.lastXDelta), 2);

  assert.equal(getPlayerPixelX(leftPlayer), 4035);
  assert.equal(signedByte(leftPlayer.xSpeed), -24);
  assert.equal(leftPlayer.xFraction, 160);
  assert.equal(leftPlayer.xSpeedAbs, 24);
  assert.equal(signedByte(leftPlayer.lastXDelta), -2);
});

test('run acceleration, grace timer, coasting, and skidding preserve SMB1 behavior', () => {
  const runner = createGroundedPlayer();
  stepFrames(runner, 60, { right: true, b: true });

  assert.equal(getPlayerPixelX(runner), 4186);
  assert.equal(signedByte(runner.xSpeed), 40);
  assert.equal(runner.xFraction, 160);
  assert.equal(runner.runningTimer, 9);
  assert.equal(runner.runningSpeed, 40);

  // Releasing B while still holding right keeps run speed during the grace window.
  const gracePlayer = createGroundedPlayer();
  stepFrames(gracePlayer, 60, { right: true, b: true });
  stepFrames(gracePlayer, 5, { right: true });

  assert.equal(getPlayerPixelX(gracePlayer), 4199);
  assert.equal(signedByte(gracePlayer.xSpeed), 40);
  assert.equal(gracePlayer.xFraction, 148);
  assert.equal(gracePlayer.runningTimer, 4);

  // Releasing all input coasts down with post-run friction.
  const coastPlayer = createGroundedPlayer();
  stepFrames(coastPlayer, 60, { right: true, b: true });
  stepFrames(coastPlayer, 20);

  assert.equal(getPlayerPixelX(coastPlayer), 4224);
  assert.equal(signedByte(coastPlayer.xSpeed), 27);
  assert.equal(coastPlayer.xFraction, 208);
  assert.equal(coastPlayer.runningSpeed, 28);

  // Opposing input at high speed faces the new direction while decelerating momentum.
  const skidTurnPlayer = createGroundedPlayer();
  stepFrames(skidTurnPlayer, 60, { right: true, b: true });
  stepFrames(skidTurnPlayer, 10, { left: true });

  assert.equal(getPlayerPixelX(skidTurnPlayer), 4206);
  assert.equal(signedByte(skidTurnPlayer.xSpeed), 24);
  assert.equal(skidTurnPlayer.xFraction, 224);
  assert.equal(skidTurnPlayer.facingDir, Direction.Left);
  assert.equal(skidTurnPlayer.movingDir, Direction.Right);

  // Opposing input below the skid-stop threshold snaps velocity and immediately reverses.
  const skidStopPlayer = createGroundedPlayer();
  stepFrames(skidStopPlayer, 12, { right: true });
  stepFrames(skidStopPlayer, 1, { left: true });

  assert.equal(getPlayerPixelX(skidStopPlayer), 4097);
  assert.equal(signedByte(skidStopPlayer.xSpeed), -1);
  assert.equal(skidStopPlayer.xFraction, 88);
  assert.equal(skidStopPlayer.facingDir, Direction.Left);
  assert.equal(skidStopPlayer.movingDir, Direction.Left);
});

test('jump tiers select exact takeoff values and apex heights', () => {
  const standing = createGroundedPlayer();
  stepFrames(standing, 1, { a: true });
  assert.equal(getPlayerPixelY(standing), 364);
  assert.equal(signedByte(standing.ySpeed), -4);
  assert.equal(standing.ySubSpeed, 32);
  assert.equal(standing.gravity, 32);
  assert.equal(standing.fallGravity, 112);

  const walking = createGroundedPlayer();
  stepFrames(walking, 60, { right: true });
  stepFrames(walking, 1, { right: true, a: true });
  assert.equal(getPlayerPixelY(walking), 364);
  assert.equal(signedByte(walking.ySpeed), -4);
  assert.equal(walking.ySubSpeed, 30);
  assert.equal(walking.gravity, 30);
  assert.equal(walking.fallGravity, 96);

  const running = createGroundedPlayer();
  stepFrames(running, 60, { right: true, b: true });
  stepFrames(running, 1, { right: true, b: true, a: true });
  assert.equal(getPlayerPixelY(running), 363);
  assert.equal(signedByte(running.ySpeed), -5);
  assert.equal(running.ySubSpeed, 40);
  assert.equal(running.gravity, 40);
  assert.equal(running.fallGravity, 144);

  assert.deepEqual(simulateJump([], 5), { height: 34, airFrames: 26, finalX: 4096 });
  assert.deepEqual(simulateJump([], 40), { height: 66, airFrames: 52, finalX: 4096 });
  assert.deepEqual(simulateJump([[60, { right: true }]], 40), { height: 71, airFrames: 57, finalX: 4272 });
  assert.deepEqual(simulateJump([[60, { right: true, b: true }]], 40), { height: 83, airFrames: 56, finalX: 4388 });
});

test('terminal fall velocity clamps cleanly and ledge drop enters falling state', () => {
  const faller = createPlayer();
  setPlayerPixelY(faller, 0);
  faller.onGround = false;
  faller.playerState = PlayerMotionState.Falling;

  let maxYSpeed = -Infinity;
  for (let frame = 0; frame < 120; frame++) {
    stepPlayerPhysics(faller, IDLE_BUTTONS);
    maxYSpeed = Math.max(maxYSpeed, signedByte(faller.ySpeed));
  }

  assert.equal(getPlayerPixelY(faller), 483);
  assert.equal(signedByte(faller.ySpeed), 4);
  assert.equal(faller.ySubSpeed, 112);
  assert.equal(faller.ySubPixel, 176);
  assert.equal(maxYSpeed, 4);

  // Walking off a ledge transitions OnGround -> Falling with non-zero fallGravity.
  const ledgeWalker = createGroundedPlayer();
  ledgeWalker.fallGravity = 0;
  setPlayerPixelY(ledgeWalker, 100);
  resolveDemoGround(ledgeWalker, GROUND_Y, PLAYER_HEIGHT);

  assert.equal(ledgeWalker.onGround, false);
  assert.equal(ledgeWalker.playerState, PlayerMotionState.Falling);
  assert.ok(ledgeWalker.fallGravity > 0);
});

test('landPlayerAt resets vertical state consistently', () => {
  const player = createPlayer();
  setPlayerPixelY(player, 100);
  player.ySpeed = 0x80;
  player.ySubSpeed = 0x55;
  player.ySubPixel = 0xaa;
  player.playerState = PlayerMotionState.Jumping;
  player.onGround = false;

  landPlayerAt(player, 200);

  assert.equal(getPlayerPixelY(player), 200);
  assert.equal(player.ySpeed, 0);
  assert.equal(player.ySubSpeed, 0);
  assert.equal(player.ySubPixel, 0);
  assert.equal(player.playerState, PlayerMotionState.OnGround);
  assert.equal(player.onGround, true);
  assert.equal(hasActiveMotion(player), false);
});

test('signedByte is available for demo collision callers', () => {
  assert.equal(signedByte(0xff), -1);
  assert.equal(signedByte(0x01), 1);
});
