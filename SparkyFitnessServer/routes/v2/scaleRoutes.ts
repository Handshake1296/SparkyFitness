import express, { type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authMiddleware.js';
import { requireSelfActor } from '../../middleware/requireSelfMiddleware.js';
import { demoGuard } from '../../middleware/demoGuardMiddleware.js';
import { resolveIsAdmin } from '../../utils/adminCheck.js';
import {
  getCurrentScaleReading,
  isHaScaleAvailable,
  subscribeToScale,
} from '../../services/haScaleService.js';

const router = express.Router();
const MAX_STREAMS_PER_USER = 3;
const streamCountByUser = new Map<string, number>();

async function adminOnlyIfConfigured(
  req: Request,
  res: Response
): Promise<boolean> {
  if (process.env.SPARKY_FITNESS_HA_SCALE_ADMIN_ONLY !== 'true') return true;
  const isAdmin = await resolveIsAdmin(req.user, req.authenticatedUserId);
  if (isAdmin) return true;
  res.status(403).json({ error: 'Administrator access is required.' });
  return false;
}

router.get(
  '/status',
  authenticate,
  requireSelfActor,
  demoGuard,
  async (req, res, next) => {
    try {
      if (!(await adminOnlyIfConfigured(req, res))) return;
      res.status(200).json({ available: isHaScaleAvailable() });
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  '/current',
  authenticate,
  requireSelfActor,
  demoGuard,
  async (req, res, next) => {
    try {
      if (!(await adminOnlyIfConfigured(req, res))) return;
      if (!isHaScaleAvailable()) {
        return res.status(404).json({ error: 'Scale is not configured.' });
      }
      res.status(200).json(await getCurrentScaleReading());
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  '/stream',
  authenticate,
  requireSelfActor,
  demoGuard,
  async (req, res, next) => {
    try {
      if (!(await adminOnlyIfConfigured(req, res))) return;
      if (!isHaScaleAvailable()) {
        return res.status(404).json({ error: 'Scale is not configured.' });
      }
      const userId =
        req.authenticatedUserId ?? req.userId ?? req.originalUserId;
      if (!userId) return res.status(401).json({ error: 'Unauthorized.' });
      const streamCount = streamCountByUser.get(userId) ?? 0;
      if (streamCount >= MAX_STREAMS_PER_USER) {
        return res.status(429).json({ error: 'Too many scale streams.' });
      }
      streamCountByUser.set(userId, streamCount + 1);

      res.status(200);
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();

      let closed = false;
      const finish = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        const count = (streamCountByUser.get(userId) ?? 1) - 1;
        if (count <= 0) streamCountByUser.delete(userId);
        else streamCountByUser.set(userId, count);
      };
      const unsubscribe = subscribeToScale((reading) => {
        if (!closed && !res.writableEnded) {
          res.write(`data: ${JSON.stringify(reading)}\n\n`);
        }
      });
      const heartbeat = setInterval(() => {
        if (!closed && !res.writableEnded) res.write(': ping\n\n');
      }, 25_000);
      res.on('close', finish);
      req.on('aborted', finish);
    } catch (error) {
      next(error);
    }
  }
);

export default router;
