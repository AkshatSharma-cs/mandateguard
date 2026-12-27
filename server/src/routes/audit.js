// server/src/routes/audit.js
import { Router } from 'express';
import { asyncHandler } from './mandates.js';
import { z } from 'zod';
import { list, verifyChain } from '../audit.js';

const router = Router();
router.get('/', asyncHandler(async (req, res) => {
  const querySchema = z.object({
    proposal_id: z.string().min(1).max(128).optional(),
    mandate_id: z.string().min(1).max(128).optional(),
    chain_id: z.string().min(1).max(128).optional(),
  }).strict();
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    const error = new Error('Invalid request input'); error.status = 400; error.code = 'VALIDATION_ERROR'; throw error;
  }
  const { chain_id, ...filters } = parsed.data;
  const [events, chain] = await Promise.all([list(filters), verifyChain(chain_id ? { chain_id } : undefined)]);
  return res.json({ events, chain_ok: chain.ok, chain_broken_at: chain.broken_at ?? null });
}));
export default router;
