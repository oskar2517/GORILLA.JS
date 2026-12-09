import type { CPUDifficulty } from "../lib/game-session";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./constants";
import { qbasicRound } from "./runtime";
import type { Building, GameState, Gorilla } from "./types";

interface Hitbox {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

/**
 * Separate hitboxes for the gorilla's head and body.
 * When treating the entire gorilla as a single rectangle,
 * many calculated shots would actually miss by going past
 * their heads and then over their shoulders.
 */
const GORILLA_HITBOXES: Hitbox[] = [
    { left: 10, right: 19, top: 1, bottom: 8 },
    { left: 3, right: 26, top: 9, bottom: 29 },
];

const MIN_ANGLE = 1;
const MAX_ANGLE = 85;

const MIN_VELOCITY = 2;
const MAX_VELOCITY = 200;

const FALLBACK_THROW: Throw = { angle: 45, velocity: 50 };

export interface Throw {
    angle: number;
    velocity: number;
}

function isInsideGorilla(gorilla: Gorilla, x: number, y: number): boolean {
    return GORILLA_HITBOXES.some(hitbox =>
        x >= gorilla.x + hitbox.left && x <= gorilla.x + hitbox.right
        && y >= gorilla.y + hitbox.top && y <= gorilla.y + hitbox.bottom
    );
}

function isInsideBuilding(buildings: Building[], x: number, y: number): boolean {
    return buildings.some(building =>
        x >= building.x && x <= building.x + building.width
        && y >= building.y && y <= building.y + building.height
    );
}

type SimulationResult =
    | { kind: "directHit" }
    | { kind: "drillHit", samples: number }
    | { kind: "miss" };

function simulateThrowCandidate(state: GameState, playerNumber: 0 | 1, candidate: Throw): SimulationResult {
    const player = state.players[playerNumber];
    const opponent = state.players[1 - playerNumber];

    const angleDegrees = playerNumber === 1
        ? 180 - candidate.angle
        : candidate.angle;
    const angle = angleDegrees / 180 * Math.PI;
    const initialXVelocity = Math.cos(angle) * candidate.velocity;
    const initialYVelocity = Math.sin(angle) * candidate.velocity;

    const adjustment = 4;
    let startXPosition = player.x;
    const startYPosition = player.y - adjustment - 3;
    const collisionSampleDirection = playerNumber === 1 ? 4 : -4;

    if (playerNumber === 1) {
        startXPosition += 25;
    }

    let buildingSamples = 0;

    /**
     * NOTE: Gravity is always positive, so the banana eventually leaves the
     * screen at the bottom and this loop terminates.
     */
    for (let time = 0; ; time += 0.1) {
        const x = startXPosition
            + initialXVelocity * time
            + 0.5 * (state.wind / 5) * time * time;
        const y = startYPosition
            + (-initialYVelocity * time
                + 0.5 * state.gravity * time * time)
            * (SCREEN_HEIGHT / 350);

        if (x >= SCREEN_WIDTH - 10 || x <= 3 || y >= SCREEN_HEIGHT - 3) {
            return { kind: "miss" };
        }

        if (y <= 0) {
            continue;
        }

        let sampleY = 0;
        let sampleX = 8 * (1 - playerNumber);

        do {
            // NOTE: Same rounding as getPixelAt.
            const pixelX = qbasicRound(x + sampleX);
            const pixelY = qbasicRound(y + sampleY);

            if (isInsideGorilla(opponent, pixelX, pixelY)) {
                return buildingSamples === 0
                    ? { kind: "directHit" }
                    : { kind: "drillHit", samples: buildingSamples };
            }
            if (isInsideGorilla(player, pixelX, pixelY)) {
                return { kind: "miss" };
            }

            if (isInsideBuilding(state.buildings, pixelX, pixelY)) {
                buildingSamples++;
            }

            sampleX += collisionSampleDirection;
            sampleY += 6;
        } while (sampleX === 4);
    }
}

/**
 * Represents an error added to CPU throws.
 * Angle error in degrees, velocity as a fraction.
 * Dampener reduces the effect of a randomly selected
 * error so that consecutive throws tend to get more
 * accurate.
 */
interface ThrowError {
    angle: number;
    velocity: number;
    dampener: number;
}

/**
 * Maximum error per difficulty.
 */
const THROW_ERRORS: Record<CPUDifficulty, ThrowError> = {
    Easy: { angle: 7, velocity: 0.14, dampener: 0.1 },
    Medium: { angle: 4.5, velocity: 0.065, dampener: 0.1 },
    Hard: { angle: 2.5, velocity: 0.035, dampener: 0.15 },
    Impossible: { angle: 0, velocity: 0, dampener: 0 },
};

/**
 * Chance that a drill throw follows the planned path exactly.
 */
const DRILL_ACCURACY: Record<CPUDifficulty, number> = {
    Easy: 0.2,
    Medium: 0.4,
    Hard: 0.65,
    Impossible: 1,
};

/**
 * Produces random error between -maximum and +maximum.
 */
function randomError(maximum: number): number {
    return (Math.random() * 2 - 1) * maximum;
}

function scaleWithError(
    candidate: Throw, 
    difficulty: CPUDifficulty, 
    attempt: number,
): Throw {
    const error = THROW_ERRORS[difficulty];

    const dampener = 1 - Math.min(1, attempt * error.dampener);

    const angle = Math.round(candidate.angle + randomError(error.angle) * dampener);
    const velocity = Math.round(
        candidate.velocity * (1 + randomError(error.velocity) * dampener),
    );

    return {
        angle: Math.min(MAX_ANGLE, Math.max(MIN_ANGLE, angle)),
        velocity: Math.max(MIN_VELOCITY, velocity),
    };
}

/**
 * Centers a throw candidate within the range of possible velocity values.
 * Otherwise, even tiny errors might cause it to no longer connect.
 */
function centerThrow(
    state: GameState,
    playerNumber: 0 | 1,
    candidate: Throw,
): Throw {
    let maxVelocity = candidate.velocity;

    while (
        maxVelocity < MAX_VELOCITY
        && simulateThrowCandidate(state, playerNumber, {
            angle: candidate.angle,
            velocity: maxVelocity + 1,
        }).kind === "directHit"
    ) {
        maxVelocity++;
    }

    return {
        angle: candidate.angle,
        velocity: Math.round((candidate.velocity + maxVelocity) / 2),
    };
}

export function calculateThrow(
    state: GameState,
    playerNumber: 0 | 1,
    difficulty: CPUDifficulty,
    attempt: number,
): Throw {
    let bestDrillThrow: Throw | null = null;
    let bestDrillSamples = Number.MAX_SAFE_INTEGER;

    for (let velocity = MIN_VELOCITY; velocity <= MAX_VELOCITY; velocity++) {
        for (let angle = MIN_ANGLE; angle <= MAX_ANGLE; angle++) {
            const candidate = { angle, velocity };
            const result = simulateThrowCandidate(state, playerNumber, candidate);

            if (result.kind === "directHit") {
                const centeredCandidate = centerThrow(state, playerNumber, candidate);

                return scaleWithError(centeredCandidate, difficulty, attempt);
            }

            if (result.kind === "drillHit" && (bestDrillSamples > result.samples)) {
                bestDrillThrow = candidate;
                bestDrillSamples = result.samples;
            }
        }
    }

    if (bestDrillThrow !== null) {
        if (Math.random() < DRILL_ACCURACY[difficulty]) {
            return bestDrillThrow;
        }

        return scaleWithError(bestDrillThrow, difficulty, attempt);
    }

    return FALLBACK_THROW;
}
