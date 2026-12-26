import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { auth, me } from '../../auth.js';
import { answer } from './agent.js';
import { getOrderFor } from '../orders/service.js';
import { analyzeDelay } from './delays.js';

export async function supportRoutes(app: FastifyInstance) {
  app.post('/api/support/ask', {
    preHandler: auth('customer', 'admin'),
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } } as any,
    schema: {
      tags: ['support'], summary: 'Ask the AI support assistant about an order',
      description: 'Answers "where is my order?" / "why is it late?" with tool calls over live order data. Response includes the grounded facts, the delay classification and the tool calls made. Without ANTHROPIC_API_KEY the same tools drive a rules-based answer.',
      security: [{ bearer: [] }],
      body: Type.Object({
        question: Type.String({ minLength: 1, maxLength: 1000 }),
        order_id: Type.Optional(Type.String({ format: 'uuid' })),
      }),
    },
  }, async (req) => {
    const b = req.body as { question: string; order_id?: string };
    return answer(me(req), b.question, b.order_id);
  });

  app.get('/api/support/orders/:id/delay', {
    preHandler: auth(),
    schema: {
      tags: ['support'], summary: 'Delay classification for one order',
      security: [{ bearer: [] }], params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
    },
  }, async (req) => {
    const { id } = req.params as { id: string };
    return analyzeDelay(await getOrderFor(me(req), id));
  });
}
