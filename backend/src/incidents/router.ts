import { Router } from 'express';
import type { IncidentInfo } from '@cockpit/protocol';
import type { IncidentError, IncidentStore } from './store.js';

export interface IncidentRouterHooks {
  onIncidentChanged: (shareToken: string, incident: IncidentInfo) => void;
  onParticipantLeft: (shareToken: string, socketIds: string[]) => void;
  onIncidentEnded: (shareToken: string, incident: IncidentInfo) => void;
}

function bearerToken(authHeader: string | undefined): string {
  if (!authHeader) return '';
  const [scheme, value] = authHeader.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !value) return '';
  return value.trim();
}

function statusForError(reason: IncidentError): { status: number; message: string } {
  switch (reason) {
    case 'not_found':
      return { status: 404, message: 'incident not found' };
    case 'ended':
      return { status: 410, message: 'incident has ended' };
    case 'unauthorized':
      return { status: 403, message: 'invalid token' };
    case 'invalid_name':
      return { status: 400, message: 'name must be 1 to 60 characters' };
    case 'left':
      return { status: 403, message: 'participant has left' };
    case 'invalid_location':
      return { status: 400, message: 'invalid location' };
    case 'invalid_annotation':
      return { status: 400, message: 'invalid annotation' };
    case 'invalid_message':
      return { status: 400, message: 'invalid message' };
    case 'photo_too_large':
      return { status: 413, message: 'photo too large' };
  }
}

export function incidentsRouter(store: IncidentStore, hooks: IncidentRouterHooks): Router {
  const router = Router();

  router.post('/', (_req, res) => {
    const created = store.create();
    res.status(201).json(created);
  });

  router.get('/:token', (req, res) => {
    const result = store.get(req.params.token);
    if (!result.ok) {
      const err = statusForError(result.reason);
      return res.status(err.status).json({ error: err.message });
    }
    res.json({ incident: result.incident });
  });

  router.post('/:token/join', (req, res) => {
    const result = store.join(req.params.token, req.body ?? {});
    if (!result.ok) {
      const err = statusForError(result.reason);
      return res.status(err.status).json({ error: err.message });
    }
    if (result.created) {
      hooks.onIncidentChanged(req.params.token, result.incident);
    }
    res.status(result.created ? 201 : 200).json({
      participantId: result.participantId,
      participantToken: result.participantToken,
      incident: result.incident,
    });
  });

  router.post('/:token/leave', (req, res) => {
    const token = bearerToken(req.get('authorization')) || (typeof req.body?.participantToken === 'string' ? req.body.participantToken : '');
    const result = store.leave(req.params.token, token);
    if (!result.ok) {
      const err = statusForError(result.reason);
      return res.status(err.status).json({ error: err.message });
    }
    if (result.changed) {
      hooks.onParticipantLeft(req.params.token, result.socketIds);
      hooks.onIncidentChanged(req.params.token, result.incident);
    }
    res.json({ incident: result.incident });
  });

  router.post('/:token/end', (req, res) => {
    const ownerToken = bearerToken(req.get('authorization')) || (typeof req.body?.ownerToken === 'string' ? req.body.ownerToken : '');
    const result = store.end(req.params.token, ownerToken);
    if (!result.ok) {
      const err = statusForError(result.reason);
      return res.status(err.status).json({ error: err.message });
    }
    hooks.onIncidentEnded(req.params.token, result.incident);
    res.json({ incident: result.incident });
  });

  return router;
}
