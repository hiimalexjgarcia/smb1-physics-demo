import { CANVAS_HEIGHT, CANVAS_WIDTH, FIXED_STEP_MS, MAX_FRAME_DELTA_MS } from './config';
import { createCamera, resetCamera, updateCamera } from './camera';
import { createIdleState, resetIdle, updateIdle } from './idleBehavior';
import { initInput, readInput } from './input';
import { render } from './render';
import { placePlayerOnGround, stepSimulation } from './simulation';
import { createPlayer, debugInfo, getPlayerPixelX, hasActiveMotion, type PlayerState } from './smbPhysics';

interface SimState {
  player: PlayerState;
}

function getRequiredCanvasContext(): CanvasRenderingContext2D {
  const canvas = document.getElementById('game');
  if (!(canvas instanceof HTMLCanvasElement)) {
    throw new Error('Canvas element #game not found');
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable');
  }
  return ctx;
}

function getRequiredDebugElement(): HTMLPreElement {
  const el = document.getElementById('debug-state');
  if (!(el instanceof HTMLPreElement)) {
    throw new Error('Debug element #debug-state not found');
  }
  return el;
}

export function startApp(): void {
  const ctx = getRequiredCanvasContext();
  const debugStateEl = getRequiredDebugElement();

  const sim: SimState = { player: createPlayer() };
  const camera = createCamera();
  const idle = createIdleState(performance.now());

  function resetSession(now = performance.now()): void {
    sim.player = createPlayer();
    placePlayerOnGround(sim.player);
    resetCamera(camera);
    resetIdle(idle, now);
  }

  initInput(() => resetSession(performance.now()));

  let lastTime = performance.now();
  let accumulator = 0;
  resetSession(lastTime);

  function frame(now: number): void {
    accumulator += Math.min(MAX_FRAME_DELTA_MS, now - lastTime);
    lastTime = now;

    const input = readInput();
    const idleFrame = updateIdle(idle, {
      now,
      userInput: input,
      playerMoving: hasActiveMotion(sim.player),
      playerOnGround: sim.player.onGround,
    });

    while (accumulator >= FIXED_STEP_MS) {
      stepSimulation(sim.player, idleFrame.physicsInput);
      accumulator -= FIXED_STEP_MS;
    }

    updateCamera(camera, getPlayerPixelX(sim.player), CANVAS_WIDTH);

    render(
      ctx,
      {
        player: sim.player,
        cameraX: camera.x,
        blinking: idleFrame.blinking,
        idleLooking: idleFrame.idleLooking,
        runHighlight: input.b,
      },
      CANVAS_WIDTH,
      CANVAS_HEIGHT,
    );

    debugStateEl.textContent = `${debugInfo(sim.player, input)}\nattention: ${idleFrame.attentionState}`;
    requestAnimationFrame(frame);
  }

  requestAnimationFrame(frame);
}
