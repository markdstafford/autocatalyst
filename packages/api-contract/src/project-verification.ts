import { z } from 'zod';

const command = z.string().max(4096).refine(value => value.trim().length > 0 && !value.includes('\0'));
export const verificationPlatformSchema = z.enum(['linux', 'darwin']);
export const projectVerificationSchema = z.array(z.object({
  name: z.string().trim().min(1).max(80),
  command,
  platform: verificationPlatformSchema.optional(),
  timeoutSeconds: z.number().int().min(1).max(3600).default(900),
  setup: z.object({
    command,
    timeoutSeconds: z.number().int().min(1).max(900).default(300)
  }).strict().optional()
}).strict()).min(1).max(20).refine(
  entries => new Set(entries.map(entry => entry.name)).size === entries.length,
  'Verification check names must be unique.'
);
export type ProjectVerification = z.output<typeof projectVerificationSchema>;
