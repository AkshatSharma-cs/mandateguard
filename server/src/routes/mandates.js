// server/src/routes/mandates.js
import { Router } from 'express';
import { z } from 'zod';
import { db, getMandate, listMandates, saveMandate, updateMandateVersioned } from '../db.js';
import { append } from '../audit.js';
import { parseInstruction, buildMandate } from '../llm/mandateParser.js';
import { getMerchants } from '../catalogue/index.js';

export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function validate(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const error = new Error('Invalid request input');
    error.status = 400;
    error.code = 'VALIDATION_ERROR';
    throw error;
  }
  return parsed.data;
}
const idParams = z.object({ id: z.string().min(1).max(128) }).strict();
const patchMandateSchema = z.object({
  expected_version: z.number().int().positive(),
  max_unit_price_cents: z.number().int().positive().max(100000000).optional(),
  max_total_cents: z.number().int().positive().max(100000000).optional(),
  quantity_max: z.number().int().positive().max(100).optional(),
  currency: z.string().length(3).optional(),
  allowed_merchant_ids: z.array(z.string().min(1).max(128)).max(100).optional(),
  allowed_domains: z.array(z.string().min(1).max(253)).max(50).optional(),
  allow_bundles: z.boolean().optional(),
  allow_addons: z.boolean().optional(),
  require_first_party: z.boolean().optional(),
  item_category: z.string().min(1).max(100).nullable().optional(),
  item_query: z.string().trim().min(1).max(300).nullable().optional(),
  category_terms: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  expires_at: z.string().datetime().optional(),
  notes: z.array(z.string().max(500)).max(20).optional(),
}).strict();

const router = Router();
router.get('/active', asyncHandler(async (req, res) => {
  validate(z.object({}).strict(), req.query);
  return res.json({ mandates: await listMandates({ status: 'active' }) });
}));
router.post('/parse', asyncHandler(async (req, res) => {
  const body = validate(z.object({ instruction: z.string().trim().min(1).max(10000) }).strict(), req.body);
  let built;
  let parserNotes;
  let parsedResult;
  try {
    parsedResult = await parseInstruction(body.instruction);
    parserNotes = parsedResult.notes;
    built = buildMandate(parsedResult.parsed, {
      merchants: getMerchants(), now: new Date(), owner_id: 'local-user', instruction: body.instruction,
    });
  } catch (cause) {
    const error = new Error(cause?.code === 'PARSE_ERROR' ? cause.message : 'Mandate parsing failed');
    error.status = cause?.code === 'PARSE_ERROR' ? 422 : 503;
    error.code = cause?.code === 'PARSE_ERROR' ? 'PARSE_FAILED' : 'LLM_UNAVAILABLE';
    throw error;
  }
  const { mandate, notes } = built;
  mandate.parsed_from = parsedResult.parsed_from;
  await db.transaction(async (tx) => {
    await saveMandate(mandate, tx);
    await append({ actor: 'user', event_type: 'MANDATE_PROPOSED', mandate_id: mandate.mandate_id, payload: { version: mandate.version } }, tx);
  });
  return res.status(201).json({ mandate, notes: [...parserNotes, ...notes], parsed_from: parsedResult.parsed_from });
}));
router.post('/:id/confirm', asyncHandler(async (req, res) => {
  const { id } = validate(idParams, req.params);
  validate(z.object({}).strict(), req.body ?? {});
  const mandate = await getMandate(id);
  if (!mandate) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Mandate not found' } });
  if (mandate.status !== 'pending_confirmation') return res.status(409).json({ error: { code: 'INVALID_MANDATE_STATE', message: 'Only a pending mandate can be confirmed' } });
  const active = await db.transaction(async (tx) => {
    const updated = await updateMandateVersioned(
      id,
      { status: 'active', confirmed_at: new Date().toISOString(), confirmed_by: 'user' },
      { expectedVersion: mandate.version, database: tx },
    );
    await append({ actor: 'user', event_type: 'MANDATE_CONFIRMED', mandate_id: id,
      payload: { version: updated.newVersion, previous_version: updated.previousVersion } }, tx);
    return updated.mandate;
  });
  return res.json(active);
}));
router.post('/:id/revoke', asyncHandler(async (req, res) => {
  const { id } = validate(idParams, req.params);
  validate(z.object({}).strict(), req.body ?? {});
  const mandate = await getMandate(id);
  if (!mandate) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Mandate not found' } });
  if (mandate.status === 'revoked') return res.status(409).json({ error: { code: 'INVALID_MANDATE_STATE', message: 'Mandate is already revoked' } });
  const revoked = await db.transaction(async (tx) => {
    const updated = await updateMandateVersioned(id, { status: 'revoked' }, { expectedVersion: mandate.version, database: tx });
    await append({ actor: 'user', event_type: 'MANDATE_REVOKED', mandate_id: id,
      payload: { version: updated.newVersion, previous_version: updated.previousVersion } }, tx);
    return updated.mandate;
  });
  return res.json(revoked);
}));
router.patch('/:id', asyncHandler(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { expected_version, ...patch } = validate(patchMandateSchema, req.body ?? {});
  const result = await db.transaction(async (tx) => {
    const updated = await updateMandateVersioned(id, patch, { expectedVersion: expected_version, database: tx });
    if (updated.versionChanged) {
      await append({ actor: 'user', event_type: 'MANDATE_UPDATED', mandate_id: id,
        payload: { previous_version: updated.previousVersion, version: updated.newVersion, changed_fields: Object.keys(patch) } }, tx);
    }
    return updated;
  });
  return res.json({ mandate: result.mandate, version_changed: result.versionChanged });
}));
router.get('/:id', asyncHandler(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const mandate = await getMandate(id);
  if (!mandate) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Mandate not found' } });
  return res.json(mandate);
}));
export default router;
