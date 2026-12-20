// §3.1 Configurable Settings schema (zod) with validate + defaults.

import { z } from 'zod';

// A clock string is parsed at every phase transition; an invalid one used to
// land in the DB and then throw mid-dawn, leaving the game unplayable (D3).
const clockString = z
  .string()
  // A single-digit hour (0:00, 9:00) is accepted and normalised by the
  // scheduler, so the message must not claim a strict HH:MM shape.
  .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'expected a 24h clock time, HH:MM or H:MM (00:00-23:59)')
  .default('08:00');

const scheduleSchema = z.object({
  morningStart: clockString,
  nightStart: clockString.default('20:00'),
  dawnLockoutMinutes: z.number().int().min(0).max(180).default(30),
  phaseLockReminder: z.boolean().default(false),
  timezone: z.string().default('America/New_York'),
});

const votingSchema = z.object({
  mode: z.enum(['public', 'anon']).default('public'),
  // No Lynch / Random are the modes the runtime implements; a third "Revote"
  // value was accepted and stored but never re-opened the ballot.
  tie: z.enum(['No Lynch', 'Random']).default('No Lynch'),
});

const rumorSchema = z.object({
  enabled: z.boolean().default(true),
  maxPerDay: z.number().int().min(0).max(25).default(1),
  allowedPhases: z.enum(['Day Only', 'Anytime']).default('Day Only'),
  silencerBlocks: z.boolean().default(true),
});

export const roleTweaksSchema = z.object({
  drunkAwakenNight: z.number().int().min(1).max(10).default(3),
  tannerMode: z.enum(['Instant Solo Win', 'Shared Win on Night 3 Death', 'Shared Win on Rolled-Night Hang']).default('Instant Solo Win'),
  doctorRepeat: z.boolean().default(false),
  trapperCharges: z.number().int().min(0).max(10).default(1),
  collaboratorDenAccess: z.boolean().default(false),
  alphaMasonRevoke: z.boolean().default(false), // default: infected Masons keep the lodge as double agents
  forgerMode: z.enum(['Replace Last Words', 'Mangle Role Reveal', 'Choice']).default('Replace Last Words'),
});

const aiSchema = z.object({
  enabled: z.boolean().default(true),
  theme: z.string().min(1).max(80).default('Gothic Village'),
  tone: z.string().min(1).max(80).default('Atmospheric'),
});

const settingsSchema = z.object({
  schedule: scheduleSchema.default({}),
  voting: votingSchema.default({}),
  rumor: rumorSchema.default({}),
  roleTweaks: roleTweaksSchema.default({}),
  ai: aiSchema.default({}),
});

export const defaultSettings = settingsSchema.parse({});

export function validateSettings(input) {
  return settingsSchema.parse(input ?? {});
}
