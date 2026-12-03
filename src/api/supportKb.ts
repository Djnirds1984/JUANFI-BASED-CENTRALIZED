import { Router, Request, Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { deleteArticle, loadArticles, saveArticle } from '../services/supportKb';

/*
 * The help articles the support responder answers from.
 *
 * Admin-only, and deliberately small: the operator needs to fix a wrong answer
 * during the day without a deploy, so the editor is a plain list with add,
 * edit, and delete. Nothing here touches a customer or a device.
 */

const router = Router();
router.use(authMiddleware);

router.get('/', (_req: Request, res: Response) => {
  try {
    res.json(loadArticles(false));
  } catch (error: any) {
    console.error('List support articles error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/', (req: Request, res: Response) => {
  try {
    const article = saveArticle(null, req.body || {});
    res.status(201).json(article);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/:id', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid article id' });
      return;
    }
    res.json(saveArticle(id, req.body || {}));
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/:id', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid article id' });
      return;
    }
    const removed = deleteArticle(id);
    res.status(removed ? 200 : 404).json({ ok: removed });
  } catch (error: any) {
    console.error('Delete support article error:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
