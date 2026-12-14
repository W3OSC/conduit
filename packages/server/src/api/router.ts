import { Router } from 'express';
import { getConnectionManager, type ServiceName } from '../connections/manager.js';
import { optionalAuth, writeAuditLog, type AuthedRequest } from '../auth/middleware.js';
import messagesRouter from './messages.js';
import accountReceiptsRouter from './account-receipts.js';
import digestRouter from './digest.js';
import outboxRouter from './outbox.js';
import notifyRouter from './notify.js';
import agentSlackRouter from './agent-slack.js';
import permissionsRouter from './permissions.js';
import auditRouter from './audit.js';
import metricsRouter from './metrics.js';
import settingsRouter from './settings.js';
import cloudAgentRouter from './cloud-agent.js';
import aiRunnerRouter from './ai-runner.js';
import keysRouter from './keys.js';
import testRouter from './test.js';
import credentialsRouter from './credentials.js';
import telegramAuthRouter from './telegram-auth.js';
import telegramQrRouter from './telegram-qr.js';
import serviceDataRouter from './service-data.js';
import contactsRouter from './contacts.js';
import identityRouter from './identity.js';
import googleAuthRouter from './google-auth.js';
import gmailRouter from './gmail.js';
import calendarRouter from './calendar.js';
import twitterRouter from './twitter.js';
import meetNotesRouter from './meet-notes.js';
import notionRouter from './notion.js';
import obsidianRouter from './obsidian.js';
import smbRouter from './smb.js';
import gdriveRouter from './gdrive.js';
import openapiRouter from './openapi.js';
import aiRouter from './ai.js';
import updateRouter from './update.js';
import contextRouter from './context.js';
import topologyRouter from './topology.js';
import skillRouter from './skill.js';

const router = Router();

// Health
router.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Connection status
router.get('/connections', optionalAuth, (req, res) => {
  const manager = getConnectionManager();
  res.json(manager.getAllStatuses());
});

// GET per-account Gmail/Calendar statuses
router.get('/connections/gmail/accounts', optionalAuth, (req, res) => {
  const manager = getConnectionManager();
  res.json(manager.getGmailAccountStatuses());
});

// Per-account Gmail connect/disconnect/sync
router.post('/connections/gmail/accounts/:email/connect', optionalAuth, async (req, res) => {
  const email = decodeURIComponent(req.params['email'] as string);
  const manager = getConnectionManager();
  try {
    const { getGmailCredsByEmail } = await import('./google-auth.js');
    const creds = getGmailCredsByEmail(email);
    if (!creds) return res.status(400).json({ error: `No credentials found for ${email}` });
    await manager.connectGmailAccount(creds);
    res.json({ success: true, statuses: manager.getGmailAccountStatuses() });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

router.post('/connections/gmail/accounts/:email/disconnect', optionalAuth, (req, res) => {
  const email = decodeURIComponent(req.params['email'] as string);
  const manager = getConnectionManager();
  manager.disconnectGmailAccount(email);
  res.json({ success: true });
});

router.post('/connections/gmail/accounts/:email/sync', optionalAuth, async (req, res) => {
  const email = decodeURIComponent(req.params['email'] as string);
  const manager = getConnectionManager();
  try {
    const gmail    = manager.getAllGmailInstances().find((g) => g.accountInfo?.email === email);
    const calendar = manager.getAllCalendarInstances().find((c) => c.accountInfo?.email === email);
    if (!gmail) return res.status(404).json({ error: `${email} not connected` });
    gmail.initialFullSync().catch(console.error);
    calendar?.initialFullSync().catch(console.error);
    res.json({ success: true, message: `Sync started for ${email}` });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

router.post('/connections/:service/connect', optionalAuth, async (req, res) => {
  const service = (req.params['service'] as string) as ServiceName;
  const manager = getConnectionManager();
  try {
    if (service === 'slack') await manager.connectSlack();
    else if (service === 'discord') await manager.connectDiscord();
    else if (service === 'telegram') await manager.connectTelegram();
    else if (service === 'gmail' || service === 'calendar') await manager.connectGmail();
    else if (service === 'twitter') {
      const { getDb } = await import('../db/client.js');
      const { settings } = await import('../db/schema.js');
      const { eq } = await import('drizzle-orm');
      const row = getDb().select().from(settings).where(eq(settings.key, 'credentials.twitter')).get();
      if (!row) return res.status(400).json({ error: 'Twitter credentials not configured' });
      const creds = JSON.parse(row.value);
      await manager.connectTwitter(creds);
    }
    else if (service === 'notion') {
      await manager.connectNotion();
    }
    res.json({ success: true, status: manager.getStatus(service) });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

router.post('/connections/:service/disconnect', optionalAuth, async (req, res) => {
  const service = (req.params['service'] as string) as ServiceName;
  const manager = getConnectionManager();
  // Cancel any in-progress sync before disconnecting
  manager.cancelSync(service);
  if (service === 'slack') await manager.getSlack()?.disconnect();
  else if (service === 'discord') await manager.getDiscord()?.disconnect();
  else if (service === 'telegram') manager.getTelegram()?.disconnect();
  else if (service === 'gmail' || service === 'calendar') manager.disconnectAllGmailAccounts();
  else if (service === 'twitter') manager.getTwitter()?.disconnect();
  else if (service === 'notion') manager.getNotion()?.disconnect();
  else if (service === 'smb') manager.disconnectAllSmbShares();
  res.json({ success: true });
});

// Sync trigger
router.post('/sync/:service', optionalAuth, async (req, res) => {
  const service = (req.params['service'] as string) as ServiceName;
  const forceFull = req.query.force_full === 'true';
  const manager = getConnectionManager();
  const result = await manager.triggerSync(service, forceFull);
  res.json(result);
});

router.post('/sync/:service/cancel', optionalAuth, (req, res) => {
  const service = (req.params['service'] as string) as ServiceName;
  const manager = getConnectionManager();
  const result = manager.cancelSync(service);
  res.json(result);
});

router.use('/', messagesRouter);
router.use('/', accountReceiptsRouter);
router.use('/digest', digestRouter);
router.use('/outbox', outboxRouter);
router.use('/notify', notifyRouter);
router.use('/agent/slack', agentSlackRouter);
router.use('/permissions', permissionsRouter);
router.use('/audit-log', auditRouter);
router.use('/metrics', metricsRouter);
router.use('/settings', settingsRouter);
router.use('/cloud-agent', cloudAgentRouter);
router.use('/ai-runner', aiRunnerRouter);
router.use('/keys', keysRouter);
router.use('/test', testRouter);
router.use('/credentials', credentialsRouter);
router.use('/connections/telegram/auth', telegramAuthRouter);
router.use('/connections/telegram/auth', telegramQrRouter);
// identityRouter adds POST /contacts/resolve and GET /contacts/:source/:platformId/chats;
// contactsRouter is tried first and has no conflicting patterns.
router.use('/contacts', identityRouter);
router.use('/contacts', contactsRouter);
router.use('/google', googleAuthRouter);
router.use('/gmail', gmailRouter);
router.use('/calendar', calendarRouter);
router.use('/twitter', twitterRouter);
router.use('/meet-notes', meetNotesRouter);
router.use('/notion', notionRouter);
router.use('/obsidian', obsidianRouter);
router.use('/smb', smbRouter);
router.use('/gdrive', gdriveRouter);
router.use('/ai', aiRouter);
router.use('/update', updateRouter);
router.use('/', contextRouter);
router.use('/', topologyRouter);
router.use('/', skillRouter);
router.use('/', openapiRouter);
router.use('/', serviceDataRouter);

export default router;
