/** Shared local recording event schema (timestamps in microseconds). */

export interface RawMove { t: number; type: "move"; x: number; y: number; dx: number; dy: number }
export interface RawButton { t: number; type: "down" | "up"; x: number; y: number; button: number }
export interface RawWheel { t: number; type: "wheel"; x: number; y: number; axis: 0 | 1; value: number }
export type RawEvent = RawMove | RawButton | RawWheel;
