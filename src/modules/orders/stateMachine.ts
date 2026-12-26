import type { Role } from '../../auth.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

export const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'], CANCELLED: ['admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export function allowedNext(from: Status): Status[] {
  return Object.keys(TRANSITIONS[from]) as Status[];
}

export function isLegal(from: Status, to: Status): boolean {
  return to in TRANSITIONS[from];
}

export function rolesFor(from: Status, to: Status): Role[] {
  return TRANSITIONS[from][to] ?? [];
}

export const ACTIVE_STATUSES: Status[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'];
