// Run only as an IPC child in the integration runner's disposable schema.
// Exit after the mocked provider write, before a response can reach the router.
import express from 'express';
import { db } from '../../src/db.js';
import { runWithUser } from '../../src/requestContext.js';
import { createPaymentsRouter } from '../../src/routes/payments.js';
import { fixtureOffer } from './purchase-evidence.js';

if (!process.send || process.env.NODE_ENV !== 'test' || !process.env.TEST_DATABASE_URL) process.exit(2);
process.once('message', async ({ userId, product, env, order, proposalId }) => {
  const { rows } = await db.query('SELECT current_schema() AS name, current_database() AS db');
  if (!/^mg_test_[a-f0-9]{32}$/.test(rows[0].name) || !/(^|[_-])test([_-]|$)|testing/i.test(rows[0].db)
    || rows[0].db !== decodeURIComponent(new URL(process.env.TEST_DATABASE_URL).pathname.slice(1))) process.exit(2);
  const app = express();
  app.use(express.json(), (_req, _res, next) => runWithUser(userId, next), createPaymentsRouter({
    resolveOffer: fixtureOffer, env, catalogueProducts: () => new Map([[product.product_id, product]]),
    paypal: {
      getOrder: async () => order,
      captureOrder: async (_, key, beforeDispatch) => {
        await beforeDispatch();
        process.send(key, () => process.exit(0));
        await new Promise(() => {});
      },
    },
  }));
  const server = app.listen(0, '127.0.0.1', async () => {
    await fetch('http://127.0.0.1:' + server.address().port + '/proposals/' + proposalId + '/capture',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order_id: order.id }) });
    process.exit(1);
  });
});
